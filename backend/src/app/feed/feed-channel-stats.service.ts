import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { CapturedMessage, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { isGroupPlatform } from './feed-access.service';

/** Um canal da árvore de grupos, já somado sobre os monitores do recorte. */
export interface ChannelStatRow {
  guildName: string | null;
  channelId: string;
  channelName: string | null;
  guildIconUrl: string | null;
  count: number;
}

/**
 * Reconstrói `FeedChannelStat` a partir das capturas. MESMO SQL do backfill da
 * migration `20260928140000_feed_channel_stats` — se um mudar, o outro muda.
 *
 * Contagem por GROUP BY (sem ordenar) e nome/ícone mais recentes NÃO-NULOS
 * (mesma regra do upsert ao vivo) por LATERAL
 * `LIMIT 1` sobre o índice (channelId, createdAt): uma leitura por canal.
 */
const REBUILD_SQL = Prisma.sql`
  INSERT INTO "FeedChannelStat"
    ("monitorId", "channelId", "guildName", "channelName", "guildIconUrl", "count", "lastAt")
  SELECT g."monitorId", g."channelId", gn."guildName", cn."channelName",
         icon."guildIconUrl", g."count", g."lastAt"
  FROM (
    SELECT COALESCE("monitorId", '') AS "monitorId", "channelId",
           COUNT(*)::int AS "count", MAX("createdAt") AS "lastAt"
    FROM "CapturedMessage"
    -- pump.fun / FOMO não são grupos (NON_GROUP_PLATFORMS, decisão 2026-10-08)
    WHERE "platform"::text NOT IN ('PUMPFUN', 'FOMO')
    GROUP BY 1, 2
  ) g
  LEFT JOIN LATERAL (
    SELECT cm."guildName" FROM "CapturedMessage" cm
    WHERE cm."channelId" = g."channelId" AND cm."guildName" IS NOT NULL
    ORDER BY cm."createdAt" DESC
    LIMIT 1
  ) gn ON TRUE
  LEFT JOIN LATERAL (
    SELECT cm."channelName" FROM "CapturedMessage" cm
    WHERE cm."channelId" = g."channelId" AND cm."channelName" IS NOT NULL
    ORDER BY cm."createdAt" DESC
    LIMIT 1
  ) cn ON TRUE
  LEFT JOIN LATERAL (
    SELECT cm."guildIconUrl" FROM "CapturedMessage" cm
    WHERE cm."channelId" = g."channelId" AND cm."guildIconUrl" IS NOT NULL
    ORDER BY cm."createdAt" DESC
    LIMIT 1
  ) icon ON TRUE
`;

/**
 * Contadores da árvore de grupos do Radar (servidor → canais), mantidos na
 * ESCRITA. Ver o model `FeedChannelStat` para o porquê.
 */
@Injectable()
export class FeedChannelStatsService {
  private readonly logger = new Logger(FeedChannelStatsService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Soma uma captura. Upsert atômico (`ON CONFLICT`): capturas simultâneas do
   * mesmo canal não perdem incremento. Nome/ícone só são trocados por uma
   * captura MAIS NOVA que a última vista, e `null` nunca apaga o que já havia.
   *
   * Falha aqui não derruba a captura (a mensagem já foi gravada): fica logada
   * e a reconstrução diária corrige a contagem.
   */
  async record(msg: CapturedMessage): Promise<void> {
    // pump.fun / FOMO não são grupos: não entram na árvore do Radar.
    if (!isGroupPlatform(msg.platform)) return;
    try {
      await this.prisma.getWriteClient().$executeRaw`
        INSERT INTO "FeedChannelStat" AS s
          ("monitorId", "channelId", "guildName", "channelName", "guildIconUrl", "count", "lastAt")
        VALUES (${msg.monitorId ?? ''}, ${msg.channelId}, ${msg.guildName}, ${msg.channelName},
                ${msg.guildIconUrl}, 1, ${msg.createdAt})
        ON CONFLICT ("monitorId", "channelId") DO UPDATE SET
          "count" = s."count" + 1,
          "lastAt" = GREATEST(s."lastAt", EXCLUDED."lastAt"),
          "guildName" = CASE WHEN EXCLUDED."lastAt" >= s."lastAt"
            THEN COALESCE(EXCLUDED."guildName", s."guildName") ELSE s."guildName" END,
          "channelName" = CASE WHEN EXCLUDED."lastAt" >= s."lastAt"
            THEN COALESCE(EXCLUDED."channelName", s."channelName") ELSE s."channelName" END,
          "guildIconUrl" = CASE WHEN EXCLUDED."lastAt" >= s."lastAt"
            THEN COALESCE(EXCLUDED."guildIconUrl", s."guildIconUrl") ELSE s."guildIconUrl" END
      `;
    } catch (err) {
      this.logger.warn(
        `Contador do canal ${msg.channelId} não atualizado (a reconstrução diária corrige): ${
          (err as Error).message
        }`,
      );
    }
  }

  /**
   * Canais do recorte, somados sobre os monitores. Lê dezenas de linhas, não a
   * tabela de capturas. Nome do servidor/canal e ícone: os da linha mais
   * recente que tenha o campo (um canal pode ter sido renomeado).
   */
  async channels(scope: Prisma.Sql): Promise<ChannelStatRow[]> {
    return this.prisma.getReadClient().$queryRaw<ChannelStatRow[]>`
      SELECT
        "channelId",
        (array_agg("guildName" ORDER BY "lastAt" DESC)
          FILTER (WHERE "guildName" IS NOT NULL))[1] AS "guildName",
        (array_agg("channelName" ORDER BY "lastAt" DESC)
          FILTER (WHERE "channelName" IS NOT NULL))[1] AS "channelName",
        (array_agg("guildIconUrl" ORDER BY "lastAt" DESC)
          FILTER (WHERE "guildIconUrl" IS NOT NULL))[1] AS "guildIconUrl",
        SUM("count")::int AS "count"
      FROM "FeedChannelStat"
      WHERE ${scope}
      GROUP BY "channelId"
      ORDER BY "count" DESC
    `;
  }

  /**
   * Reconstrói os contadores do zero, 1× por dia fora do pico. Corrige deriva
   * de upsert que falhou e de monitor apagado (as capturas dele passam a
   * `monitorId = null`).
   *
   * Numa transação: quem lê no meio vê a tabela antiga inteira, nunca vazia.
   * O advisory lock impede duas instâncias reconstruindo ao mesmo tempo.
   * Deriva residual aceita: uma captura gravada durante a reconstrução pode
   * ser contada duas vezes (entra no SELECT e ainda soma no upsert) — some na
   * reconstrução seguinte.
   */
  @Cron('15 4 * * *')
  async reconcile(): Promise<void> {
    try {
      const started = Date.now();
      const rebuilt = await this.prisma.getWriteClient().$transaction(
        async (tx) => {
          const [{ locked }] = await tx.$queryRaw<{ locked: boolean }[]>`
            SELECT pg_try_advisory_xact_lock(hashtext('feed-channel-stats')) AS locked
          `;
          if (!locked) return false;
          await tx.$executeRaw`DELETE FROM "FeedChannelStat"`;
          await tx.$executeRaw(REBUILD_SQL);
          return true;
        },
        { timeout: 120_000, maxWait: 10_000 },
      );
      if (rebuilt) {
        this.logger.log(
          `Contadores do feed reconstruídos em ${Date.now() - started} ms`,
        );
      }
    } catch (err) {
      // Cron que rejeita derruba o processo — e a tabela antiga continua válida.
      this.logger.error(
        `Falha ao reconstruir contadores do feed: ${(err as Error).message}`,
      );
    }
  }
}
