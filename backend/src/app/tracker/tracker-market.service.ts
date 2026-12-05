import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Chain, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CacheRedisService } from '../../common/services/cache-redis.service';
import { DexScreenerClient } from './market/dexscreener.client';
import { TokenMetadataService } from './market/token-metadata.service';
import {
  HIT_MULTIPLE,
  HIT_WINDOW_MS,
  RUG_FLOOR_LIQ_USD,
  RUG_MIN_PEAK_LIQ_USD,
  RUG_PEAK_FRACTION,
  RUNNER_MULTIPLE,
  RUNNER_WINDOW_MS,
  TICK_RETENTION_MS,
} from './tracker.constants';

/** Teto de tokens atualizados por ciclo (~20 chamadas de 30 ao DexScreener). */
const MAX_TOKENS_PER_TICK = 600;
/** Token de 1–7 dias (só runner): atualiza no máx. a cada 15 min. */
const WARM_REFRESH_MS = 15 * 60_000;
const LOCK_KEY = 'tracker:market';
const LOCK_TTL_S = 55;

/**
 * Mercado do Tracker, a cada minuto:
 *  1) atualiza MC/preço dos tokens ATIVOS (trade/call nos últimos 7 dias —
 *     a janela do runner), mais recentes primeiro, com teto por ciclo;
 *  2) mantém o pico de MC e marca `runnerAt` (≥5x do 1º MC em 7 dias);
 *  3) resolve os desfechos abertos (calls e compras): acerto = pico ≥2x do MC
 *     do momento em até 24h — fecha como acerto assim que bate, ou como erro
 *     quando a janela vence.
 *
 * Trade-off: o pico é amostrado por minuto — um pavio de segundos entre dois
 * ciclos não conta. Aceito: o critério é de 2x/5x, não de precisão de tick.
 *
 * Tudo em SQL de conjunto (UPDATE … FROM), sem N+1. Lock no Redis: duas
 * instâncias não martelam o DexScreener em dobro.
 */
@Injectable()
export class TrackerMarketService {
  private readonly logger = new Logger(TrackerMarketService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly dex: DexScreenerClient,
    private readonly cache: CacheRedisService,
    private readonly metadata: TokenMetadataService,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async tick(): Promise<void> {
    if (!(await this.cache.tryLock(LOCK_KEY, LOCK_TTL_S))) return;
    try {
      await this.refreshMarkets();
      await this.resolveOutcomes();
      // Token sem símbolo (pump.fun na bonding curve não está no DexScreener).
      await this.metadata.fillMissing();
    } catch (e: any) {
      this.logger.error(`Tracker market tick falhou: ${e?.message}`);
    } finally {
      await this.cache.unlock(LOCK_KEY);
    }
  }

  async refreshMarkets(): Promise<void> {
    const now = Date.now();
    const since = new Date(now - RUNNER_WINDOW_MS);
    // Dois ritmos (economiza chamadas): token com atividade nas últimas 24h
    // (janela que decide acerto de call/compra) é atualizado todo minuto; o de
    // 1–7 dias só serve à detecção de runner e é atualizado a cada 15 min.
    const hotSince = new Date(now - HIT_WINDOW_MS);
    const warmStale = new Date(now - WARM_REFRESH_MS);
    const tokens = await this.prisma.getReadClient().trackerToken.findMany({
      where: {
        OR: [
          { lastActivityAt: { gte: hotSince } },
          {
            lastActivityAt: { gte: since },
            OR: [{ marketAt: null }, { marketAt: { lt: warmStale } }],
          },
        ],
      },
      orderBy: { lastActivityAt: 'desc' },
      take: MAX_TOKENS_PER_TICK,
      select: { chain: true, mint: true },
    });
    if (!tokens.length) return;

    const byChain = new Map<Chain, string[]>();
    for (const t of tokens) {
      const list = byChain.get(t.chain) ?? [];
      list.push(t.mint);
      byChain.set(t.chain, list);
    }

    const rows: Array<{
      chain: Chain;
      mint: string;
      price: string | null;
      mc: string;
      liq: string | null;
      sym: string | null;
      name: string | null;
      img: string | null;
      dex: string | null;
    }> = [];
    for (const [chain, mints] of byChain) {
      const markets = await this.dex.markets(chain, mints);
      for (const [mint, m] of markets) {
        if (!m?.mcUsd) continue;
        rows.push({
          chain,
          mint,
          price: m.priceUsd != null ? m.priceUsd.toPrecision(18) : null,
          mc: m.mcUsd.toFixed(2),
          liq: m.liquidityUsd != null ? m.liquidityUsd.toFixed(2) : null,
          sym: m.symbol,
          name: m.name,
          img: m.imageUrl,
          dex: m.dexId ?? null,
        });
      }
    }
    if (!rows.length) return;

    // Um UPDATE para o lote inteiro (VALUES), com pico, runner e rug na mesma passada.
    const values = Prisma.join(
      rows.map(
        (r) =>
          Prisma.sql`(${r.chain}::"Chain", ${r.mint}, ${r.price}::numeric, ${r.mc}::numeric, ${r.liq}::numeric, ${r.sym}::text, ${r.name}::text, ${r.img}::text, ${r.dex}::text)`,
      ),
    );
    const runnerWindow = new Date(Date.now() - RUNNER_WINDOW_MS);
    const db = this.prisma.getWriteClient();
    await db.$executeRaw`
      UPDATE "TrackerToken" t
         SET "priceUsd" = COALESCE(v.price, t."priceUsd"),
             -- Token que nasceu sem nome ganha quando o DexScreener passa a conhecê-lo.
             "symbol" = COALESCE(t."symbol", v.sym),
             "name" = COALESCE(t."name", v.name),
             "imageUrl" = COALESCE(t."imageUrl", v.img),
             "mcUsd" = v.mc,
             "liquidityUsd" = COALESCE(v.liq, t."liquidityUsd"),
             "marketAt" = NOW(),
             "firstMcUsd" = COALESCE(t."firstMcUsd", v.mc),
             "peakAt" = CASE WHEN v.mc > COALESCE(t."peakMcUsd", 0) THEN NOW() ELSE t."peakAt" END,
             "peakMcUsd" = GREATEST(COALESCE(t."peakMcUsd", 0), v.mc),
             "runnerAt" = CASE
               WHEN t."runnerAt" IS NULL
                AND t."firstSeenAt" >= ${runnerWindow}
                AND COALESCE(t."firstMcUsd", v.mc) > 0
                AND GREATEST(COALESCE(t."peakMcUsd", 0), v.mc) >= COALESCE(t."firstMcUsd", v.mc) * ${RUNNER_MULTIPLE}
               THEN NOW() ELSE t."runnerAt" END,
             "peakLiquidityUsd" = GREATEST(COALESCE(t."peakLiquidityUsd", 0), COALESCE(v.liq, 0)),
             -- Rug: a liquidez sumiu depois de um pico relevante. A bonding
             -- curve da pump.fun fica de fora: não tem LP para puxar, e na
             -- migração ela zera por desenho (o par novo assume).
             "rugAt" = CASE
               WHEN t."rugAt" IS NULL
                AND v.liq IS NOT NULL
                AND COALESCE(v.dex, '') <> 'pumpfun'
                AND COALESCE(t."peakLiquidityUsd", 0) >= ${RUG_MIN_PEAK_LIQ_USD}
                AND v.liq <= GREATEST(${RUG_FLOOR_LIQ_USD}, t."peakLiquidityUsd" * ${RUG_PEAK_FRACTION})
               THEN NOW() ELSE t."rugAt" END,
             "updatedAt" = NOW()
        FROM (VALUES ${values}) AS v(chain, mint, price, mc, liq, sym, name, img, dex)
       WHERE t."chain" = v.chain AND t."mint" = v.mint`;

    // Série do gráfico: um ponto por token por ciclo (mesmo lote, 1 INSERT).
    // `at` truncado no minuto: rodar duas vezes no mesmo minuto não duplica.
    await db.$executeRaw`
      INSERT INTO "TrackerTokenTick" ("chain", "mint", "at", "mcUsd", "liquidityUsd")
      SELECT v.chain, v.mint, date_trunc('minute', NOW()), v.mc, v.liq
        FROM (VALUES ${values}) AS v(chain, mint, price, mc, liq, sym, name, img, dex)
      ON CONFLICT ("chain", "mint", "at") DO NOTHING`;
  }

  /** Retenção da série (poucas horas): roda a cada 10 min, pelo índice de `at`. */
  @Cron(CronExpression.EVERY_10_MINUTES)
  async pruneTicks(): Promise<void> {
    try {
      const before = new Date(Date.now() - TICK_RETENTION_MS);
      await this.prisma.getWriteClient().trackerTokenTick.deleteMany({ where: { at: { lt: before } } });
    } catch (e: any) {
      this.logger.warn(`Limpeza da série de mercado falhou: ${e?.message}`);
    }
  }

  async resolveOutcomes(): Promise<void> {
    const db = this.prisma.getWriteClient();
    const windowStart = new Date(Date.now() - HIT_WINDOW_MS);
    // Pico só é amostrado na janela (+ folga); o FECHAMENTO não tem limite
    // inferior: o que ficou aberto (ex.: servidor fora do ar) fecha no próximo ciclo.
    const scanFrom = new Date(Date.now() - HIT_WINDOW_MS - 6 * 60 * 60 * 1000);

    // ── Calls ──
    // O pico continua subindo DEPOIS do acerto até fechar as 24h: o Deep
    // Ranking pontua pelo múltiplo (5x, 10x…), não só pelo "bateu 2x". Só
    // escreve quando o MC passou o pico (sem regravar a linha a cada ciclo).
    await db.$executeRaw`
      UPDATE "TrackerCallOutcome" o
         SET "peakMcUsd" = t."mcUsd",
             "multiple" = CASE WHEN o."hit" AND o."mcAtCall" > 0
                               THEN ROUND(t."mcUsd" / o."mcAtCall", 2) ELSE o."multiple" END
        FROM "TrackerToken" t
       WHERE ((o."hit" IS NULL AND o."calledAt" >= ${scanFrom})
           OR (o."hit" = TRUE AND o."calledAt" >= ${windowStart}))
         AND t."chain" = o."chain" AND t."mint" = o."mint" AND t."mcUsd" IS NOT NULL
         AND t."mcUsd" > COALESCE(o."peakMcUsd", 0)`;
    await db.$executeRaw`
      UPDATE "TrackerCallOutcome"
         SET "hit" = ("peakMcUsd" >= "mcAtCall" * ${HIT_MULTIPLE}),
             "multiple" = ROUND("peakMcUsd" / NULLIF("mcAtCall", 0), 2)
       WHERE "hit" IS NULL AND "mcAtCall" > 0
         AND ("peakMcUsd" >= "mcAtCall" * ${HIT_MULTIPLE} OR "calledAt" < ${windowStart})`;

    // ── Compras dos KOLs ──
    await db.$executeRaw`
      UPDATE "TrackerTrade" tr
         SET "peakMcUsd" = GREATEST(COALESCE(tr."peakMcUsd", 0), t."mcUsd")
        FROM "TrackerToken" t
       WHERE tr."side" = 'BUY' AND tr."hit" IS NULL AND tr."blockTime" >= ${scanFrom}
         AND tr."mcUsd" IS NOT NULL
         AND t."chain" = tr."chain" AND t."mint" = tr."mint" AND t."mcUsd" IS NOT NULL`;
    await db.$executeRaw`
      UPDATE "TrackerTrade"
         SET "hit" = ("peakMcUsd" >= "mcUsd" * ${HIT_MULTIPLE})
       WHERE "side" = 'BUY' AND "hit" IS NULL AND "mcUsd" > 0
         AND ("peakMcUsd" >= "mcUsd" * ${HIT_MULTIPLE} OR "blockTime" < ${windowStart})`;
  }
}
