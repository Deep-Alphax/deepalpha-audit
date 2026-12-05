import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { Cron } from '@nestjs/schedule';
import { Chain, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { CacheRedisService } from '../../../common/services/cache-redis.service';
import { CronTimeout } from '../../../common/decorators/cron-timeout.decorator';
import { DexScreenerClient } from '../../tracker/market/dexscreener.client';
import {
  PUMP_LAUNCH_EVENT,
  PUMP_MIGRATION_EVENT,
  PUMP_TRADE_EVENT,
  PumpLaunchEvent,
  PumpMigrationEvent,
  PumpTradeEvent,
} from '../../solana-stream/pump.events';
import {
  DEV_WINDOW_DAYS,
  DevStats,
  LaunchFact,
  TRENDING_COUNT,
  TRENDING_MIN_LAUNCHES,
  devStats,
} from './snipe.rules';

const DAY_MS = 24 * 60 * 60 * 1000;
const FLUSH_MS = 1_000;
const MC_FLUSH_MS = 5_000;
const TRENDING_KEY = 'snipe:trending:v1';
const TRENDING_TTL_S = 5 * 60;
/** Devs "acompanhados" além dos snipados: os primeiros da taxa de migração. */
const WATCHED_TOP = 50;
const DEV_HISTORY_LIMIT = 500;
/** Tokens que nunca migraram somem depois disto (o stream traz ~dezenas de milhares por dia). */
const RETENTION_DAYS = 90;
/** Refresh do MC dos migrados (base do "melhor múltiplo") — por rodada. */
const REFRESH_BATCH = 300;
/**
 * MC inicial de todo token da pump.fun (reservas virtuais fixas: 30 SOL ÷
 * 1,073 bi de tokens × 1 bi de supply ≈ 27,96 SOL). Usado no backfill, que não
 * traz o MC do lançamento.
 */
const PUMP_INITIAL_MC_SOL = 27.96;
/** Backfill na API pública da pump.fun: cache por dev e respeito ao 429. */
const BACKFILL_TTL_S = 6 * 60 * 60;
const BACKFILL_URL = 'https://frontend-api-v3.pump.fun/coins/user-created-coins';
const PENALTY_KEY = 'snipe:pumpfun:penalty';

export interface TrendingDev {
  address: string;
  stats: DevStats;
}

interface McUpdate {
  last: number;
  peak: number;
  at: Date;
}

/**
 * Lançamentos da pump.fun (decisão 2026-10-22): grava o stream da pump.fun (gRPC; era o PumpPortal até 30/11)
 * em lote (`createMany`), marca migrações, acompanha o MC dos tokens
 * observados e responde as leituras do Dev Snipe (histórico do dev, "Devs em
 * alta", lançamentos recentes). Nada aqui segura o disparo do snipe: o motor
 * ouve o MESMO evento de lançamento e não espera a gravação.
 */
@Injectable()
export class PumpLaunchesService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PumpLaunchesService.name);
  private pending: PumpLaunchEvent[] = [];
  private mc = new Map<string, McUpdate>();
  private timers: NodeJS.Timeout[] = [];

  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: CacheRedisService,
    private readonly dex: DexScreenerClient,
  ) {}

  onModuleInit(): void {
    const every = (ms: number, fn: () => Promise<void>) => {
      const t = setInterval(() => void fn().catch((e) => this.logger.warn(`Lançamentos: ${e?.message}`)), ms);
      t.unref();
      this.timers.push(t);
    };
    every(FLUSH_MS, () => this.flushLaunches());
    every(MC_FLUSH_MS, () => this.flushMc());
  }

  async onModuleDestroy(): Promise<void> {
    this.timers.forEach(clearInterval);
    await this.flushLaunches().catch(() => undefined);
  }

  // ───────────────────────────── Stream ─────────────────────────────

  @OnEvent(PUMP_LAUNCH_EVENT)
  onLaunch(ev: PumpLaunchEvent): void {
    this.pending.push(ev);
  }

  @OnEvent(PUMP_TRADE_EVENT)
  onTrade(ev: PumpTradeEvent): void {
    if (ev.mcSol == null) return;
    const cur = this.mc.get(ev.mint);
    this.mc.set(ev.mint, { last: ev.mcSol, peak: Math.max(cur?.peak ?? 0, ev.mcSol), at: ev.at });
  }

  @OnEvent(PUMP_MIGRATION_EVENT, { async: true })
  async onMigration(ev: PumpMigrationEvent): Promise<void> {
    try {
      // O token pode ainda estar no buffer: grava antes de marcar.
      if (this.pending.some((p) => p.mint === ev.mint)) await this.flushLaunches();
      await this.prisma.getWriteClient().pumpLaunch.updateMany({
        where: { mint: ev.mint, migrated: false },
        data: { migrated: true, migratedAt: ev.at },
      });
    } catch (e: any) {
      this.logger.warn(`Migração de ${ev.mint} não gravada: ${e?.message}`);
    }
  }

  private async flushLaunches(): Promise<void> {
    if (!this.pending.length) return;
    const batch = this.pending.splice(0, this.pending.length);
    await this.prisma.getWriteClient().pumpLaunch.createMany({
      skipDuplicates: true,
      data: batch.map((l) => ({
        mint: l.mint,
        creator: l.creator,
        symbol: l.symbol,
        name: l.name,
        signature: l.signature,
        createdAt: l.at,
        launchMcSol: l.mcSol == null ? null : dec(l.mcSol),
        lastMcSol: l.mcSol == null ? null : dec(l.mcSol),
        peakMcSol: l.mcSol == null ? null : dec(l.mcSol),
        mcAt: l.mcSol == null ? null : l.at,
      })),
    });
  }

  private async flushMc(): Promise<void> {
    if (!this.mc.size) return;
    const batch = [...this.mc.entries()];
    this.mc.clear();
    const db = this.prisma.getWriteClient();
    for (const [mint, u] of batch) {
      await db.$executeRaw`
        UPDATE "PumpLaunch"
           SET "lastMcSol" = ${dec(u.last)}, "mcAt" = ${u.at},
               "peakMcSol" = GREATEST(COALESCE("peakMcSol", 0), ${dec(u.peak)})
         WHERE "mint" = ${mint}`;
    }
  }

  // ───────────────────────────── Leituras ─────────────────────────────

  /** Histórico de UM dev; null = nenhum lançamento conhecido. */
  async statsOf(creator: string, now = new Date()): Promise<DevStats | null> {
    return devStats(await this.factsOf([creator]).then((m) => m.get(creator) ?? []), now);
  }

  /** Histórico de vários devs numa consulta (lista "Devs em alta", tabela de lançamentos). */
  async statsOfMany(creators: string[], now = new Date()): Promise<Map<string, DevStats>> {
    const facts = await this.factsOf(creators);
    const out = new Map<string, DevStats>();
    for (const [c, f] of facts) {
      const s = devStats(f, now);
      if (s) out.set(c, s);
    }
    return out;
  }

  private async factsOf(creators: string[]): Promise<Map<string, LaunchFact[]>> {
    const out = new Map<string, LaunchFact[]>();
    if (!creators.length) return out;
    const rows = await this.prisma.getReadClient().$queryRaw<
      Array<{ creator: string; createdAt: Date; migrated: boolean; launchMcSol: number | null; peakMcSol: number | null }>
    >`
      SELECT l."creator", l."createdAt", l."migrated",
             l."launchMcSol"::float8 AS "launchMcSol", l."peakMcSol"::float8 AS "peakMcSol"
        FROM unnest(${creators}::text[]) AS c(addr)
        CROSS JOIN LATERAL (
          SELECT * FROM "PumpLaunch" p WHERE p."creator" = c.addr
           ORDER BY p."createdAt" DESC LIMIT ${DEV_HISTORY_LIMIT}
        ) l`;
    for (const r of rows) {
      const list = out.get(r.creator) ?? [];
      list.push({ createdAt: r.createdAt, migrated: r.migrated, launchMcSol: r.launchMcSol, peakMcSol: r.peakMcSol });
      out.set(r.creator, list);
    }
    return out;
  }

  /**
   * Devs com a maior taxa de migração em 30 dias (mínimo de tokens para a taxa
   * valer). Os primeiros `WATCHED_TOP` também alimentam "Lançamentos recentes".
   * Agregado em SQL sobre o índice de `createdAt`, 5 min no Redis.
   */
  async trending(): Promise<{ top: TrendingDev[]; watched: string[] }> {
    const hit = await this.cache.getJson<{ top: TrendingDev[]; watched: string[] }>(TRENDING_KEY);
    if (hit) return hit;
    const since = new Date(Date.now() - DEV_WINDOW_DAYS * DAY_MS);
    const rows = await this.prisma.getReadClient().$queryRaw<Array<{ creator: string }>>`
      SELECT "creator"
        FROM "PumpLaunch"
       WHERE "createdAt" >= ${since}
       GROUP BY "creator"
      HAVING COUNT(*) >= ${TRENDING_MIN_LAUNCHES} AND COUNT(*) FILTER (WHERE "migrated") >= 1
       ORDER BY COUNT(*) FILTER (WHERE "migrated")::float8 / COUNT(*) DESC,
                COUNT(*) FILTER (WHERE "migrated") DESC,
                MAX("createdAt") DESC
       LIMIT ${WATCHED_TOP}`;
    const watched = rows.map((r) => r.creator);
    const head = watched.slice(0, TRENDING_COUNT);
    const stats = await this.statsOfMany(head);
    const out = {
      top: head.filter((a) => stats.has(a)).map((address) => ({ address, stats: stats.get(address)! })),
      watched,
    };
    await this.cache.setJson(TRENDING_KEY, out, TRENDING_TTL_S);
    return out;
  }

  /** Página de lançamentos dos devs informados (mais novo primeiro) + total. */
  async launchesOf(devs: string[], page: number, pageSize: number) {
    if (!devs.length) return { rows: [], total: 0 };
    const db = this.prisma.getReadClient();
    const where = { creator: { in: devs } };
    const [rows, total] = await Promise.all([
      db.pumpLaunch.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { mint: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      db.pumpLaunch.count({ where }),
    ]);
    return { rows, total };
  }

  /** Tokens recentes dos devs (trades em tempo real para o MC da tabela). */
  async recentMints(devs: string[], sinceMs: number): Promise<string[]> {
    if (!devs.length) return [];
    const rows = await this.prisma.getReadClient().pumpLaunch.findMany({
      where: { creator: { in: devs }, createdAt: { gte: new Date(Date.now() - sinceMs) } },
      select: { mint: true },
      take: 500,
    });
    return rows.map((r) => r.mint);
  }

  async solUsd(): Promise<number | null> {
    return this.dex.nativeUsd(Chain.SOLANA);
  }

  async migratedSet(mints: string[]): Promise<Set<string>> {
    if (!mints.length) return new Set();
    const rows = await this.prisma.getReadClient().pumpLaunch.findMany({
      where: { mint: { in: mints }, migrated: true },
      select: { mint: true },
    });
    return new Set(rows.map((r) => r.mint));
  }

  // ───────────────────────────── Backfill ─────────────────────────────

  /**
   * Histórico de um dev colado que o stream ainda não viu: API pública da
   * pump.fun, best-effort. Ela pune rajada sem login (429 com Retry-After que
   * escala — ver lessons): uma chamada por dev a cada 6 h, e ninguém chama
   * enquanto o castigo vale. Falha = fica com o que o stream já gravou.
   */
  async backfill(creator: string): Promise<void> {
    const doneKey = `snipe:backfill:${creator}`;
    if (await this.cache.getJson<number>(doneKey)) return;
    const penalty = await this.cache.getJson<number>(PENALTY_KEY);
    if (penalty && penalty > Date.now()) return;
    await this.cache.setJson(doneKey, Date.now(), BACKFILL_TTL_S);

    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 8_000);
    try {
      const res = await fetch(`${BACKFILL_URL}/${creator}?offset=0&limit=50&includeNsfw=true`, {
        signal: ctl.signal,
        headers: { accept: 'application/json' },
      });
      if (res.status === 429) {
        const wait = Math.max(60, Number(res.headers.get('retry-after')) || 600);
        await this.cache.setJson(PENALTY_KEY, Date.now() + wait * 1000, wait);
        this.logger.warn(`pump.fun 429 no backfill — pausa de ${wait} s.`);
        return;
      }
      if (!res.ok) return;
      const body: unknown = await res.json();
      const list = Array.isArray(body) ? body : Array.isArray((body as any)?.coins) ? (body as any).coins : [];
      const data = list.map((c: any) => backfillRow(c, creator)).filter((r: unknown) => r != null) as Prisma.PumpLaunchCreateManyInput[];
      if (data.length) await this.prisma.getWriteClient().pumpLaunch.createMany({ data, skipDuplicates: true });
    } catch (e: any) {
      this.logger.debug(`Backfill de ${creator} falhou: ${e?.message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  // ───────────────────────────── Crons ─────────────────────────────

  /** MC dos migrados (DexScreener) — o "melhor múltiplo" depende do pico pós-migração. */
  @Cron('*/30 * * * *')
  @CronTimeout(10 * 60 * 1000)
  async refreshMigrated(): Promise<void> {
    if (!(await this.cache.tryLock('snipe:refresh-migrated', 25 * 60))) return;
    const solUsd = await this.solUsd();
    if (!solUsd) return;
    const stale = await this.prisma.getReadClient().pumpLaunch.findMany({
      where: {
        migrated: true,
        createdAt: { gte: new Date(Date.now() - DEV_WINDOW_DAYS * DAY_MS) },
        OR: [{ mcAt: null }, { mcAt: { lt: new Date(Date.now() - 60 * 60 * 1000) } }],
      },
      select: { mint: true },
      orderBy: { mcAt: { sort: 'asc', nulls: 'first' } },
      take: REFRESH_BATCH,
    });
    const markets = await this.dex.markets(Chain.SOLANA, stale.map((s) => s.mint));
    const now = new Date();
    for (const [mint, m] of markets) {
      if (!m?.mcUsd) continue;
      this.mc.set(mint, { last: m.mcUsd / solUsd, peak: Math.max(this.mc.get(mint)?.peak ?? 0, m.mcUsd / solUsd), at: now });
    }
    await this.flushMc();
  }

  @Cron('17 4 * * *')
  async retention(): Promise<void> {
    if (!(await this.cache.tryLock('snipe:launch-retention', 3600))) return;
    const r = await this.prisma.getWriteClient().pumpLaunch.deleteMany({
      where: { migrated: false, createdAt: { lt: new Date(Date.now() - RETENTION_DAYS * DAY_MS) } },
    });
    if (r.count) this.logger.log(`Lançamentos antigos sem migração apagados: ${r.count}.`);
  }
}

/** Linha da API da pump.fun → PumpLaunch. Campos conferidos de forma defensiva. */
export function backfillRow(c: any, creator: string): Prisma.PumpLaunchCreateManyInput | null {
  const mint = typeof c?.mint === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(c.mint) ? c.mint : null;
  const ts = Number(c?.created_timestamp);
  if (!mint || !Number.isFinite(ts) || ts <= 0) return null;
  if (typeof c?.creator === 'string' && c.creator !== creator) return null;
  const mcSol = Number(c?.market_cap);
  const migrated = c?.complete === true || !!c?.raydium_pool || !!c?.pump_swap_pool;
  const mc = Number.isFinite(mcSol) && mcSol > 0 ? dec(mcSol) : null;
  return {
    mint,
    creator,
    symbol: typeof c?.symbol === 'string' ? c.symbol.slice(0, 32) : null,
    name: typeof c?.name === 'string' ? c.name.slice(0, 64) : null,
    signature: null,
    createdAt: new Date(ts < 1e12 ? ts * 1000 : ts),
    launchMcSol: dec(PUMP_INITIAL_MC_SOL),
    lastMcSol: mc,
    peakMcSol: mc,
    mcAt: mc ? new Date() : null,
    migrated,
    migratedAt: null,
  };
}

function dec(n: number): Prisma.Decimal {
  return new Prisma.Decimal(n.toFixed(6));
}
