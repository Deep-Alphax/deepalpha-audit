import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DevSnipe, Prisma, SnipeStatus } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { copyWalletLabel } from '../../tracker/tracker.constants';
import { W1Service, W1View } from '../custody/w1.service';
import { CopyPriceService } from '../engine/copy-price.service';
import { ExecConfig, ExecMode, execConfigFromEnv, filledDecisions, isSimulated, modeFor } from '../engine/execution-config';
import { PumpLaunchesService } from './pump-launches.service';
import { SnipeConfig, checkSnipeConfig } from './snipe-config';
import { SnipeConfigDto } from './snipe.dto';
import { DevStats } from './snipe.rules';

/** Snipes não encerrados por usuário (cada um vigia um dev no stream). */
export const MAX_ACTIVE_SNIPES = 20;
const FIRED_LIMIT = 20;
/** Dev com menos lançamentos conhecidos que isto → tenta o backfill da pump.fun. */
const BACKFILL_BELOW = 3;

export interface SnipeView {
  id: string;
  dev: string;
  label: string;
  status: SnipeStatus;
  config: SnipeConfig;
  sniped: number;
  resultSol: number | null;
  createdAt: string;
}

export interface SnipeFire {
  snipeId: string;
  dev: string;
  label: string;
  mint: string;
  symbol: string | null;
  resultSol: number | null;
  multiple: number | null;
  open: boolean;
  at: string;
}

export interface SnipeOverview {
  mode: ExecMode;
  w1: W1View | null;
  waiting: SnipeView[];
  fired: SnipeFire[];
}

export interface LaunchRow {
  mint: string;
  symbol: string | null;
  name: string | null;
  dev: string;
  devLabel: string;
  createdAt: string;
  mcUsd: number | null;
  devHistory: { migrated: number; tokens: number };
  snipes: number;
  mine: boolean;
}

/**
 * Snipes do usuário (decisão 2026-10-22): prévia do dev, criar/ajustar/
 * pausar/retomar/encerrar e as leituras da aba Dev Snipe (home, disparos,
 * lançamentos recentes). A execução fica no motor + signer.
 */
@Injectable()
export class SnipesService {
  private readonly exec: ExecConfig;

  constructor(
    private readonly prisma: PrismaService,
    private readonly w1: W1Service,
    private readonly launches: PumpLaunchesService,
    private readonly prices: CopyPriceService,
    config: ConfigService,
  ) {
    this.exec = execConfigFromEnv((k) => config.get<string>(k));
  }

  // ───────────────────────────── Prévia ─────────────────────────────

  /** "Dev encontrado": histórico do stream; pouco histórico → backfill antes. */
  async resolve(address: string): Promise<{ address: string; stats: DevStats | null }> {
    await this.assertNotW1(address);
    let stats = await this.launches.statsOf(address);
    if (!stats || stats.tokens < BACKFILL_BELOW) {
      await this.launches.backfill(address);
      stats = await this.launches.statsOf(address);
    }
    return { address, stats };
  }

  // ───────────────────────────── Gestão ─────────────────────────────

  async create(userId: string, dev: string, dto: SnipeConfigDto): Promise<SnipeView> {
    const config = checkSnipeConfig(dto as SnipeConfig);
    await this.assertNotW1(dev);
    const db = this.prisma.getWriteClient();
    const open = await db.devSnipe.findMany({
      where: { userId, status: { in: ['ACTIVE', 'PAUSED'] } },
      select: { dev: true },
    });
    if (open.some((s) => s.dev === dev)) throw new ConflictException('You already snipe this dev.');
    if (open.length >= MAX_ACTIVE_SNIPES) {
      throw new BadRequestException(`You can have up to ${MAX_ACTIVE_SNIPES} active snipes.`);
    }
    await this.w1.ensure(userId);
    const s = await db.devSnipe.create({
      data: { userId, dev, label: copyWalletLabel(dev), config: config as unknown as Prisma.InputJsonValue },
    });
    return (await this.views([s]))[0];
  }

  /**
   * Ajustar. Snipe que tinha batido o limite (DONE) volta a esperar se o novo
   * limite deixar vaga — subir o "Para depois de N tokens" é o jeito de continuar.
   */
  async update(userId: string, id: string, dto: SnipeConfigDto): Promise<SnipeView> {
    const s = await this.mine(userId, id);
    if (s.status === 'ENDED') throw new BadRequestException('This snipe has ended.');
    const config = checkSnipeConfig(dto as SnipeConfig);
    const reopen = s.status === 'DONE' && (config.maxTokens == null || config.maxTokens > s.sniped);
    const capped = s.status === 'ACTIVE' && config.maxTokens != null && s.sniped >= config.maxTokens;
    const status: SnipeStatus = reopen ? 'ACTIVE' : capped ? 'DONE' : s.status;
    const updated = await this.prisma.getWriteClient().devSnipe.update({
      where: { id: s.id },
      data: {
        config: config as unknown as Prisma.InputJsonValue,
        ...(status !== s.status ? { status, statusAt: new Date() } : {}),
      },
    });
    return (await this.views([updated]))[0];
  }

  async pause(userId: string, id: string): Promise<SnipeView> {
    const s = await this.mine(userId, id);
    if (s.status !== 'ACTIVE') throw new BadRequestException('Only an active snipe can be paused.');
    return this.setStatus(s, 'PAUSED');
  }

  async resume(userId: string, id: string): Promise<SnipeView> {
    const s = await this.mine(userId, id);
    if (s.status !== 'PAUSED') throw new BadRequestException('Only a paused snipe can be resumed.');
    return this.setStatus(s, 'ACTIVE');
  }

  /** Encerrar só para de comprar: posições abertas seguem nas regras de venda. */
  async end(userId: string, id: string): Promise<SnipeView> {
    const s = await this.mine(userId, id);
    if (s.status === 'ENDED') return (await this.views([s]))[0];
    return this.setStatus(s, 'ENDED');
  }

  private async setStatus(s: DevSnipe, status: SnipeStatus): Promise<SnipeView> {
    const updated = await this.prisma.getWriteClient().devSnipe.update({
      where: { id: s.id },
      data: { status, statusAt: new Date(), endedAt: status === 'ENDED' ? new Date() : null },
    });
    return (await this.views([updated]))[0];
  }

  private async mine(userId: string, id: string): Promise<DevSnipe> {
    const s = await this.prisma.getReadClient().devSnipe.findFirst({ where: { id, userId } });
    if (!s) throw new NotFoundException('Snipe not found');
    return s;
  }

  /** Snipar uma W1 não faz sentido (W1 não lança token) e abriria espaço para abuso. */
  private async assertNotW1(address: string): Promise<void> {
    const w = await this.prisma.getReadClient().tradingWallet.findUnique({ where: { address }, select: { id: true } });
    if (w) throw new BadRequestException("This is a Deep Alpha W1 wallet. It can't be sniped.");
  }

  // ───────────────────────────── Leitura ─────────────────────────────

  async overview(userId: string): Promise<SnipeOverview> {
    const db = this.prisma.getReadClient();
    const mode = modeFor(this.exec, userId);
    const [snipes, w1] = await Promise.all([
      db.devSnipe.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 100 }),
      this.w1.get(userId),
    ]);
    const [views, fired] = await Promise.all([
      this.views(snipes.filter((s) => s.status === 'ACTIVE' || s.status === 'PAUSED')),
      this.fired(userId, mode),
    ]);
    return { mode, w1, waiting: views, fired };
  }

  /** Últimos tokens comprados pelos snipes do usuário (modo atual), com o resultado. */
  private async fired(userId: string, mode: ExecMode): Promise<SnipeFire[]> {
    const db = this.prisma.getReadClient();
    const positions = await db.snipePosition.findMany({
      where: { snipe: { userId }, simulated: isSimulated(mode) },
      orderBy: { openedAt: 'desc' },
      take: FIRED_LIMIT,
      include: { snipe: { select: { dev: true, label: true } } },
    });
    if (!positions.length) return [];
    const [values, symbols, buys] = await Promise.all([
      this.prices.valueSol(
        positions.map((p) => ({ mint: p.mint, rawTokens: p.closedAt ? '0' : new Prisma.Decimal(p.tokens).toFixed(0) })),
      ),
      this.symbols(positions.map((p) => p.mint)),
      // Custo ORIGINAL (a posição só guarda o custo do que ainda resta).
      db.snipeEvent.groupBy({
        by: ['snipeId', 'mint'],
        where: {
          snipeId: { in: [...new Set(positions.map((p) => p.snipeId))] },
          side: 'BUY',
          decision: { in: filledDecisions(mode) },
        },
        _sum: { filledSol: true },
      }),
    ]);
    const invested = new Map(buys.map((b) => [`${b.snipeId}|${b.mint}`, Number(b._sum.filledSol ?? 0)]));
    return positions.map((p, i) => {
      const open = !p.closedAt;
      const value = open ? values[i] : 0;
      // Realizado (vendas − custo vendido) + valor do que resta − custo do que resta.
      const resultSol = value == null ? null : round(Number(p.realizedSol) + value - Number(p.costSol));
      const put = invested.get(`${p.snipeId}|${p.mint}`) ?? 0;
      return {
        snipeId: p.snipeId,
        dev: p.snipe.dev,
        label: p.snipe.label,
        mint: p.mint,
        symbol: symbols.get(p.mint) ?? null,
        resultSol,
        multiple: resultSol != null && put > 0 ? round((put + resultSol) / put, 2) : null,
        open,
        at: p.openedAt.toISOString(),
      };
    });
  }

  /** "Lançamentos recentes": tokens dos devs snipados (por qualquer usuário) e dos devs em alta. */
  async launchPage(userId: string, page: number, pageSize: number): Promise<{ items: LaunchRow[]; total: number; page: number }> {
    const db = this.prisma.getReadClient();
    const [snipers, trending] = await Promise.all([
      db.devSnipe.findMany({ where: { status: { not: 'ENDED' } }, select: { dev: true }, distinct: ['dev'], take: 2_000 }),
      this.launches.trending(),
    ]);
    const devs = [...new Set([...snipers.map((s) => s.dev), ...trending.watched])];
    const { rows, total } = await this.launches.launchesOf(devs, page, pageSize);
    if (!rows.length) return { items: [], total, page };

    const mints = rows.map((r) => r.mint);
    const filled = [...filledDecisions('live'), ...filledDecisions('shadow')];
    const [history, buys, mine, solUsd] = await Promise.all([
      this.launches.statsOfMany([...new Set(rows.map((r) => r.creator))]),
      db.snipeEvent.groupBy({
        by: ['mint'],
        where: { mint: { in: mints }, side: 'BUY', decision: { in: filled } },
        _count: { _all: true },
      }),
      db.snipeEvent.findMany({
        where: { mint: { in: mints }, side: 'BUY', userId, decision: { in: filled } },
        select: { mint: true },
      }),
      this.launches.solUsd(),
    ]);
    const buysBy = new Map(buys.map((b) => [b.mint, b._count._all]));
    const mineSet = new Set(mine.map((m) => m.mint));
    return {
      page,
      total,
      items: rows.map((r) => {
        const h = history.get(r.creator);
        const mcSol = r.lastMcSol == null ? null : Number(r.lastMcSol);
        return {
          mint: r.mint,
          symbol: r.symbol,
          name: r.name,
          dev: r.creator,
          devLabel: copyWalletLabel(r.creator),
          createdAt: r.createdAt.toISOString(),
          mcUsd: mcSol != null && solUsd ? Math.round(mcSol * solUsd) : null,
          devHistory: { migrated: h?.migrated ?? 0, tokens: h?.tokens ?? 0 },
          snipes: buysBy.get(r.mint) ?? 0,
          mine: mineSet.has(r.mint),
        };
      }),
    };
  }

  // ───────────────────────────── Montagem ─────────────────────────────

  /** Resultado de cada snipe (realizado + aberto) no modo atual do dono. */
  private async views(snipes: DevSnipe[]): Promise<SnipeView[]> {
    if (!snipes.length) return [];
    const positions = await this.prisma.getReadClient().snipePosition.findMany({
      where: { snipeId: { in: snipes.map((s) => s.id) } },
    });
    const open = positions.filter((p) => !p.closedAt);
    const values = await this.prices.valueSol(open.map((p) => ({ mint: p.mint, rawTokens: new Prisma.Decimal(p.tokens).toFixed(0) })));
    const valueOf = new Map(open.map((p, i) => [`${p.snipeId}|${p.mint}|${p.simulated}`, values[i]]));
    return snipes.map((s) => {
      const simulated = isSimulated(modeFor(this.exec, s.userId));
      let result = 0;
      let unpriced = false;
      for (const p of positions) {
        if (p.snipeId !== s.id || p.simulated !== simulated) continue;
        result += Number(p.realizedSol);
        if (p.closedAt) continue;
        const v = valueOf.get(`${p.snipeId}|${p.mint}|${p.simulated}`);
        if (v == null) unpriced = true;
        else result += v - Number(p.costSol);
      }
      return {
        id: s.id,
        dev: s.dev,
        label: s.label,
        status: s.status,
        config: s.config as unknown as SnipeConfig,
        sniped: s.sniped,
        resultSol: unpriced ? null : round(result),
        createdAt: s.createdAt.toISOString(),
      };
    });
  }

  private async symbols(mints: string[]): Promise<Map<string, string | null>> {
    const rows = await this.prisma.getReadClient().pumpLaunch.findMany({
      where: { mint: { in: [...new Set(mints)] } },
      select: { mint: true, symbol: true },
    });
    return new Map(rows.map((r) => [r.mint, r.symbol]));
  }
}

function round(n: number, digits = 3): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}
