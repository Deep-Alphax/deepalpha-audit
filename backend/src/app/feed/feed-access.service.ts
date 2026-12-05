import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { FeedPlatform, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CacheRedisService } from '../../common/services/cache-redis.service';
import { EntitlementsService } from '../billing/entitlements.service';
import { MONITORS_CHANGED_EVENT } from './monitors.service';

/**
 * Fontes que NÃO são grupos (decisão 2026-10-08): callouts da pump.fun e
 * theses do FOMO viram captura só para alimentar o Tracker (balão do card,
 * calls do token). Ficam fora do Radar inteiro — lista, detalhe, perfil,
 * árvore de grupos, socket e alertas — e do ranking Top sources.
 */
export const NON_GROUP_PLATFORMS: FeedPlatform[] = [
  FeedPlatform.PUMPFUN,
  FeedPlatform.FOMO,
];

export const isGroupPlatform = (p: FeedPlatform): boolean =>
  !NON_GROUP_PLATFORMS.includes(p);

/** Chave (Redis) dos ids de monitores liberados para o FREE. */
export const FREE_MONITORS_CACHE_KEY = 'feed:free-monitors:v1';
/**
 * Teto de validade. A invalidação é EXPLÍCITA (evento de mudança de monitor);
 * o TTL só limita o estrago se um evento se perder.
 */
const FREE_MONITORS_TTL_S = 300;

/**
 * Recorte do feed por plano — a ÚNICA regra, usada pelo REST (lista, detalhe,
 * grupos, autor, favoritos) e pelo socket (`feed:new`). Duas cópias da regra
 * divergiriam, e o socket é justamente o caminho que ninguém testa na mão.
 *
 * PRO vê tudo. FREE vê só capturas de monitores com `freeTier = true`. Captura
 * sem monitor (regra apagada, `monitorId` null) NÃO é gratuita: na dúvida, fecha.
 *
 * Os ids dos monitores gratuitos ficam no Redis (toda requisição de FREE os
 * lia do banco). A troca feita pelo admin continua valendo na requisição
 * seguinte: `MonitorsService` emite `discord.monitors.changed` a cada escrita e
 * a chave é apagada aqui. Redis fora do ar = leitura direta do banco (fail-open
 * do `CacheRedisService`), nunca recorte errado.
 */
@Injectable()
export class FeedAccessService {
  private readonly logger = new Logger(FeedAccessService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly entitlements: EntitlementsService,
    private readonly cache: CacheRedisService,
  ) {}

  /** Ids dos monitores liberados para o FREE. */
  async freeMonitorIds(): Promise<string[]> {
    const cached = await this.cache.getJson<string[]>(FREE_MONITORS_CACHE_KEY);
    if (cached) return cached;
    const rows = await this.prisma.getReadClient().discordMonitor.findMany({
      where: { freeTier: true },
      select: { id: true },
    });
    const ids = rows.map((r) => r.id);
    await this.cache.setJson(FREE_MONITORS_CACHE_KEY, ids, FREE_MONITORS_TTL_S);
    return ids;
  }

  /** Admin mexeu num monitor (liberação FREE inclusive) → recorte relido. */
  @OnEvent(MONITORS_CHANGED_EVENT)
  async onMonitorsChanged(): Promise<void> {
    try {
      await this.cache.del(FREE_MONITORS_CACHE_KEY);
    } catch (err) {
      // Listener async que rejeita derruba o processo.
      this.logger.warn(
        `Falha ao invalidar monitores FREE: ${(err as Error).message}`,
      );
    }
  }

  /**
   * `null` = sem recorte (PRO). Array = só estes monitores (FREE) — pode vir
   * vazio, e aí o FREE não vê nada até o admin liberar algum grupo.
   */
  async allowedMonitorIds(userId: string): Promise<string[] | null> {
    const { allGroups } = await this.entitlements.limitsFor(userId);
    return allGroups ? null : this.freeMonitorIds();
  }

  /** Filtro Prisma para somar ao `where` de qualquer leitura de capturas. */
  async whereFor(userId: string): Promise<Prisma.CapturedMessageWhereInput> {
    return FeedAccessService.whereForIds(await this.allowedMonitorIds(userId));
  }

  /**
   * O recorte como filtro Prisma a partir dos ids já resolvidos. PRO vê todo
   * GRUPO (pump.fun/FOMO não são grupos); o FREE já não os vê (sem monitor).
   */
  static whereForIds(ids: string[] | null): Prisma.CapturedMessageWhereInput {
    return ids === null
      ? { platform: { notIn: NON_GROUP_PLATFORMS } }
      : { monitorId: { in: ids } };
  }

  /** Mesmo recorte em SQL cru (para os `$queryRaw` de agregação). */
  async sqlFor(userId: string, alias = ''): Promise<Prisma.Sql> {
    return FeedAccessService.sqlForIds(
      await this.allowedMonitorIds(userId),
      alias,
    );
  }

  /**
   * O recorte em SQL a partir dos ids já resolvidos (`null` = sem recorte de
   * plano). Serve tanto `CapturedMessage` quanto `FeedChannelStat` (que não
   * tem `platform`: lá as fontes que não são grupo nem entram — ver
   * `FeedChannelStatsService.record`).
   */
  static sqlForIds(ids: string[] | null, alias = ''): Prisma.Sql {
    if (ids === null) return Prisma.sql`TRUE`;
    if (ids.length === 0) return Prisma.sql`FALSE`;
    const col = Prisma.raw(alias ? `${alias}."monitorId"` : `"monitorId"`);
    return Prisma.sql`${col} IN (${Prisma.join(ids)})`;
  }
}
