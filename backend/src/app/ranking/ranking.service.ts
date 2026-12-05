import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma, RankingSeason } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CacheRedisService } from '../../common/services/cache-redis.service';
import { CronTimeout } from '../../common/decorators/cron-timeout.decorator';
import { TrackerWalletsService } from '../tracker/tracker-wallets.service';
import { HIT_WINDOW_MS } from '../tracker/tracker.constants';
import {
  CallOutcomeRow,
  accuracyPct,
  buildStandings,
  pickSeason,
  positionChange,
  prizeFor,
  searchPattern,
  seasonStatus,
  xHandle,
} from './ranking.rules';
import { RankingStandingsQueryDto } from './dto/ranking.dto';

const RECOMPUTE_LOCK = 'ranking:recompute';
const SNAPSHOT_LOCK = 'ranking:daily-ref';
const LOCK_TTL_S = 120;

/**
 * Depois do fim, a temporada ainda é recalculada por 24h + folga: as calls
 * da última noite só fecham a janela de 24h depois do encerramento.
 */
const SETTLE_MS = HIT_WINDOW_MS + 60 * 60 * 1000;

/** Linha da classificação como a tela usa. */
export interface RankingRow {
  position: number;
  /** >0 subiu, <0 caiu desde 00:00 UTC; null = sem base de comparação. */
  change: number | null;
  kol: {
    id: string;
    name: string;
    /** Handle exibido ("@…"): X, senão Telegram/Discord. */
    handle: string | null;
    /** Handle do X validado (vira link); null = sem X. */
    x: string | null;
    relevance: number;
  };
  points: number;
  calls: number;
  /** % de calls com acerto (0–100). */
  accuracy: number;
  /** Prêmio da posição em USD; null = sem prêmio. */
  prize: number | null;
}

export interface RankingSeasonView {
  id: string;
  name: string;
  startsAt: string;
  endsAt: string;
  status: ReturnType<typeof seasonStatus>;
}

interface StandingSqlRow {
  kolId: string;
  position: number;
  points: number;
  calls: number;
  hits: number;
  refPosition: number | null;
  name: string;
  twitter: string;
  telegramHandle: string;
  discordHandle: string;
  relevance: number;
}

/**
 * Deep Ranking (decisão 2026-10-09): classificação dos KOLs do ÍNDICE pelas
 * calls que fazem nos grupos/fontes, numa temporada cadastrada pelo admin.
 *
 * Escrita: cron de 5 min recalcula a temporada inteira a partir de
 * `TrackerCallOutcome` e grava `RankingStanding` (materializado). Leitura:
 * só `RankingStanding` ⨝ `KolPreset`, paginado — nada agrega na requisição.
 */
@Injectable()
export class RankingService {
  private readonly logger = new Logger(RankingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: CacheRedisService,
    private readonly wallets: TrackerWalletsService,
  ) {}

  // ───────────────────────────── Leitura ─────────────────────────────

  async overview(): Promise<{
    season: RankingSeasonView | null;
    podium: RankingRow[];
    total: number;
    updatedAt: string | null;
  }> {
    const season = await this.currentSeason();
    if (!season) return { season: null, podium: [], total: 0, updatedAt: null };
    const [podium, total, last] = await Promise.all([
      this.rows(season, { offset: 0, limit: 3 }),
      this.count(season.id, null),
      this.prisma.getReadClient().rankingStanding.findFirst({
        where: { seasonId: season.id },
        orderBy: { updatedAt: 'desc' },
        select: { updatedAt: true },
      }),
    ]);
    return {
      season: this.view(season),
      podium,
      total,
      updatedAt: last?.updatedAt.toISOString() ?? null,
    };
  }

  async standings(q: RankingStandingsQueryDto): Promise<{ rows: RankingRow[]; total: number }> {
    const season = await this.currentSeason();
    if (!season) return { rows: [], total: 0 };
    const pattern = searchPattern(q.q);
    const [rows, total] = await Promise.all([
      this.rows(season, { offset: q.offset ?? 0, limit: q.limit ?? 20, pattern }),
      this.count(season.id, pattern),
    ]);
    return { rows, total };
  }

  private async currentSeason(): Promise<RankingSeason | null> {
    // Tabela minúscula (uma linha por temporada): ler as recentes e decidir
    // em memória com a mesma regra testada (`pickSeason`).
    const seasons = await this.prisma.getReadClient().rankingSeason.findMany({
      orderBy: { startsAt: 'desc' },
      take: 24,
    });
    return pickSeason(seasons, new Date());
  }

  private view(s: RankingSeason): RankingSeasonView {
    return {
      id: s.id,
      name: s.name,
      startsAt: s.startsAt.toISOString(),
      endsAt: s.endsAt.toISOString(),
      status: seasonStatus(s, new Date()),
    };
  }

  private searchSql(pattern: string | null): Prisma.Sql {
    if (!pattern) return Prisma.empty;
    return Prisma.sql`AND (k."name" ILIKE ${pattern} OR k."twitter" ILIKE ${pattern}
      OR k."telegramHandle" ILIKE ${pattern} OR k."discordHandle" ILIKE ${pattern})`;
  }

  private async rows(
    season: RankingSeason,
    p: { offset: number; limit: number; pattern?: string | null },
  ): Promise<RankingRow[]> {
    const rows = await this.prisma.getReadClient().$queryRaw<StandingSqlRow[]>`
      SELECT s."kolId", s."position", s."points", s."calls", s."hits", s."refPosition",
             k."name", k."twitter", k."telegramHandle", k."discordHandle", k."relevance"
        FROM "RankingStanding" s
        JOIN "KolPreset" k ON k."id" = s."kolId" AND k."deletedAt" IS NULL
       WHERE s."seasonId" = ${season.id} ${this.searchSql(p.pattern ?? null)}
       ORDER BY s."position"
       LIMIT ${p.limit} OFFSET ${p.offset}`;
    return rows.map((r) => {
      const x = xHandle(r.twitter);
      return {
        position: r.position,
        change: positionChange(r.position, r.refPosition),
        kol: {
          id: r.kolId,
          name: r.name,
          handle: x ?? (r.telegramHandle || r.discordHandle || null),
          x,
          relevance: r.relevance,
        },
        points: r.points,
        calls: r.calls,
        accuracy: accuracyPct(r.hits, r.calls),
        prize: prizeFor(season.prizes, r.position),
      };
    });
  }

  private async count(seasonId: string, pattern: string | null): Promise<number> {
    const [{ n }] = await this.prisma.getReadClient().$queryRaw<[{ n: number }]>`
      SELECT COUNT(*)::int AS n
        FROM "RankingStanding" s
        JOIN "KolPreset" k ON k."id" = s."kolId" AND k."deletedAt" IS NULL
       WHERE s."seasonId" = ${seasonId} ${this.searchSql(pattern)}`;
    return n;
  }

  // ───────────────────────────── Escrita (cron) ─────────────────────────────

  @Cron('*/5 * * * *')
  @CronTimeout(4 * 60 * 1000)
  async cron(): Promise<void> {
    if (!(await this.cache.tryLock(RECOMPUTE_LOCK, LOCK_TTL_S))) return;
    try {
      await this.recomputeOpen();
    } catch (e: any) {
      this.logger.error(`Deep Ranking: recálculo falhou: ${e?.message}`, e?.stack);
    } finally {
      await this.cache.unlock(RECOMPUTE_LOCK);
    }
  }

  /**
   * Fechamento diário (00:00 UTC): a posição atual vira a base da seta ▲▼
   * ("subiu 2 desde ontem"). Uma escrita por temporada ativa.
   */
  @Cron('0 0 * * *', { timeZone: 'UTC' })
  @CronTimeout(60 * 1000)
  async dailyReference(): Promise<void> {
    if (!(await this.cache.tryLock(SNAPSHOT_LOCK, LOCK_TTL_S))) return;
    try {
      // Recalcula antes: a base tem que ser a posição de agora, não a de 5 min atrás.
      await this.recomputeOpen();
      const now = new Date();
      await this.prisma.getWriteClient().$executeRaw`
        UPDATE "RankingStanding" s SET "refPosition" = s."position"
          FROM "RankingSeason" rs
         WHERE rs."id" = s."seasonId" AND rs."startsAt" <= ${now} AND rs."endsAt" > ${now}`;
    } catch (e: any) {
      this.logger.error(`Deep Ranking: fechamento diário falhou: ${e?.message}`);
    } finally {
      await this.cache.unlock(SNAPSHOT_LOCK);
    }
  }

  /** Temporadas que ainda podem mudar: começaram e não assentaram. */
  async recomputeOpen(): Promise<void> {
    const now = new Date();
    const open = await this.prisma.getReadClient().rankingSeason.findMany({
      where: { startsAt: { lte: now }, endsAt: { gt: new Date(now.getTime() - SETTLE_MS) } },
    });
    for (const s of open) await this.recompute(s);
  }

  /** Recalcula UMA temporada do zero (idempotente). Público para o admin. */
  async recompute(season: Pick<RankingSeason, 'id' | 'startsAt' | 'endsAt'>): Promise<void> {
    const keys = this.wallets.authorKeys();
    const db = this.prisma.getWriteClient();
    if (!keys.length) {
      await db.rankingStanding.deleteMany({ where: { seasonId: season.id } });
      return;
    }

    // 1ª call de cada (autor, plataforma, token) já no SQL — o resto da
    // deduplicação (mesmo KOL em plataformas diferentes) é em memória.
    const raw = await this.prisma.getReadClient().$queryRaw<
      Array<Omit<CallOutcomeRow, 'multiple'> & { multiple: Prisma.Decimal | null }>
    >`
      SELECT DISTINCT ON (mc."platform", mc."authorKey", o."chain", o."mint")
             mc."platform"::text AS "platform", mc."authorKey", o."chain"::text AS "chain",
             o."mint", o."calledAt", o."multiple", o."hit"
        FROM "MessageCall" mc
        JOIN "TrackerCallOutcome" o ON o."callId" = mc."id"
       WHERE mc."authorKey" = ANY(${keys}::text[])
         AND mc."calledAt" >= ${season.startsAt} AND mc."calledAt" < ${season.endsAt}
       ORDER BY mc."platform", mc."authorKey", o."chain", o."mint", o."calledAt" ASC`;

    const rows: CallOutcomeRow[] = raw.map((r) => ({
      ...r,
      multiple: r.multiple == null ? null : Number(r.multiple),
    }));
    const standings = buildStandings(rows, (platform, key) =>
      this.wallets.kolForAuthor(platform as any, key),
    );

    await db.$transaction([
      db.rankingStanding.deleteMany({
        where: { seasonId: season.id, kolId: { notIn: standings.map((s) => s.kolId) } },
      }),
      ...(standings.length
        ? [
            // Upsert em lote: uma ida ao banco, e `refPosition` é preservado.
            db.$executeRaw`
              INSERT INTO "RankingStanding"
                ("seasonId", "kolId", "position", "points", "calls", "hits", "updatedAt")
              SELECT ${season.id}, u.kol, u.pos, u.pts, u.calls, u.hits, NOW()
                FROM unnest(${standings.map((s) => s.kolId)}::text[],
                            ${standings.map((s) => s.position)}::int[],
                            ${standings.map((s) => s.points)}::int[],
                            ${standings.map((s) => s.calls)}::int[],
                            ${standings.map((s) => s.hits)}::int[])
                     AS u(kol, pos, pts, calls, hits)
              ON CONFLICT ("seasonId", "kolId") DO UPDATE
                 SET "position" = EXCLUDED."position", "points" = EXCLUDED."points",
                     "calls" = EXCLUDED."calls", "hits" = EXCLUDED."hits",
                     "updatedAt" = NOW()`,
          ]
        : []),
    ]);
  }
}
