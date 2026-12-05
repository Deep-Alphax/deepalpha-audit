import { Injectable, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma, CapturedMessage, FeedPlatform } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { FeedQueryDto } from './dto/monitor.dto';
import { FeedAccessService, NON_GROUP_PLATFORMS } from './feed-access.service';
import { FeedChannelStatsService } from './feed-channel-stats.service';
import { FEED_ORDER, olderThan, pageOf, parseFeedCursor } from './feed-cursor';
import { extractCalls } from './ca-extract';
import { FEED_PUBLIC_SELECT, PublicCapture, toPublicCapture } from './feed-public';

/** Emitido quando uma captura é persistida → gateway empurra ao feed em tempo real. */
export const FEED_CAPTURED_EVENT = 'feed.captured';

/** Dados de uma captura a persistir. */
export interface CaptureInput {
  monitorId?: string | null;
  guildName?: string | null;
  guildId?: string | null;
  guildIconUrl?: string | null;
  channelId: string;
  channelName?: string | null;
  authorTag?: string | null;
  authorId?: string | null;
  matchedPattern?: string | null;
  discordMessageId?: string | null;
  text: string;
  embed?: unknown; // JSON serializável dos embeds (ou null)
  links: string[];
  sentToTelegram: boolean;
  telegramError?: string | null;
  /** Origem (default Discord — o self-bot). O leitor do Telegram manda TELEGRAM. */
  platform?: FeedPlatform;
}

/**
 * Autor normalizado da call (casa com `KolPreset.telegramHandle/discordHandle`):
 * sem "@", sem discriminator "#1234", minúsculo. Mesma regra do
 * `normalizeHandle` do índice — duplicada aqui para o feed não depender do
 * módulo de KOLs.
 */
export function authorKeyOf(authorTag: string | null | undefined): string | null {
  const k = (authorTag ?? '')
    .trim()
    .replace(/^@+/, '')
    .replace(/#\d{1,4}$/, '')
    .toLowerCase();
  return k || null;
}

const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 100;

/** Um servidor da árvore de grupos, com os canais dele. */
export interface FeedGroupNode {
  guildName: string | null;
  guildIconUrl: string | null;
  count: number;
  channels: Array<{
    channelId: string;
    channelName: string | null;
    count: number;
  }>;
}

/**
 * Uma página do feed. `total`/`totalPages` só com `withTotal`.
 * `items` sai no recorte público (`feed-public.ts`); a linha inteira só para o ADMIN.
 */
export interface FeedListPage {
  items: Array<PublicCapture | CapturedMessage>;
  page: number;
  limit: number;
  hasMore: boolean;
  /** Cursor da próxima página (ver `feed-cursor.ts`); ausente na última. */
  nextCursor?: string;
  total?: number;
  totalPages?: number;
}

/** Persistência e consulta do feed de capturas (mensagens do Discord). */
@Injectable()
export class FeedService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventEmitter2,
    private readonly access: FeedAccessService,
    private readonly stats: FeedChannelStatsService,
  ) {}

  async create(input: CaptureInput): Promise<CapturedMessage> {
    const created = await this.prisma.getWriteClient().capturedMessage.create({
      data: {
        monitorId: input.monitorId ?? null,
        guildName: input.guildName ?? null,
        guildId: input.guildId ?? null,
        guildIconUrl: input.guildIconUrl ?? null,
        channelId: input.channelId,
        channelName: input.channelName ?? null,
        authorTag: input.authorTag ?? null,
        authorId: input.authorId ?? null,
        matchedPattern: input.matchedPattern ?? null,
        discordMessageId: input.discordMessageId ?? null,
        text: input.text,
        embed:
          input.embed == null
            ? Prisma.JsonNull
            : (input.embed as Prisma.InputJsonValue),
        links: input.links,
        sentToTelegram: input.sentToTelegram,
        telegramError: input.telegramError ?? null,
        platform: input.platform ?? FeedPlatform.DISCORD,
      },
    });
    const platform = input.platform ?? FeedPlatform.DISCORD;
    const authorKey = authorKeyOf(input.authorTag);
    // Deriva as "calls" (CA/mint + ticker) para o cruzamento trade × call (fontes).
    const refs = extractCalls(input.text, input.links);
    if (refs.mints.length || refs.tickers.length) {
      await this.prisma.getWriteClient().messageCall.createMany({
        data: [
          ...refs.mints.map((r) => ({
            capturedMessageId: created.id,
            chainType: r.chainType,
            mint: r.mint,
            guildName: input.guildName ?? null,
            channelId: input.channelId,
            calledAt: created.createdAt,
            platform,
            authorKey,
          })),
          ...refs.tickers.map((t) => ({
            capturedMessageId: created.id,
            ticker: t,
            guildName: input.guildName ?? null,
            channelId: input.channelId,
            calledAt: created.createdAt,
            platform,
            authorKey,
          })),
        ],
      });
    }

    // Contador da árvore de grupos (não lança: falha só é logada).
    await this.stats.record(created);

    this.events.emit(FEED_CAPTURED_EVENT, created); // feed em tempo real (WS)
    return created;
  }

  /**
   * Lista paginada (mais recentes primeiro) com filtros opcionais, já no
   * recorte do plano (FREE só vê os grupos liberados — `FeedAccessService`).
   *
   * Dois modos de paginação:
   *  - `before` (cursor, rolagem infinita do Radar): custo constante em
   *    qualquer profundidade — ver `feed-cursor.ts`;
   *  - `page` (offset, paginação numerada do admin): mantido por compatibilidade.
   * `hasMore` sai de UMA linha a mais na própria página; o COUNT (que varre o
   * filtro inteiro) só acontece com `withTotal` (padrão `true`).
   *
   * `full` (só ADMIN) devolve a linha inteira; os demais recebem o recorte
   * público, sem os ids de origem da mensagem.
   */
  async list(userId: string, query: FeedQueryDto, full = false): Promise<FeedListPage> {
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(
      MAX_LIMIT,
      Math.max(1, query.limit ?? DEFAULT_LIMIT),
    );
    const cursor = parseFeedCursor(query.before);

    // O recorte do plano entra num AND separado: `query.monitorId` e o
    // `monitorId: { in }` do FREE são a mesma chave e um sobrescreveria o outro.
    const where: Prisma.CapturedMessageWhereInput = {
      AND: [await this.access.whereFor(userId)],
      ...(query.channelId ? { channelId: query.channelId } : {}),
      ...(query.guildName ? { guildName: query.guildName } : {}),
      ...(query.monitorId ? { monitorId: query.monitorId } : {}),
      ...(query.authorId ? { authorId: query.authorId } : {}),
      ...(query.authorTag ? { authorTag: query.authorTag } : {}),
      // Busca por conteúdo OU por autor (mensagens ou usuários). Coberta pelos
      // índices trigram de `text` e `authorTag`.
      ...(query.search
        ? {
            OR: [
              {
                text: { contains: query.search, mode: 'insensitive' as const },
              },
              {
                authorTag: {
                  contains: query.search,
                  mode: 'insensitive' as const,
                },
              },
            ],
          }
        : {}),
    };
    // O cursor entra num AND à parte (o OR dele colidiria com o OR da busca),
    // e o COUNT o ignora: é o total do filtro, não "o que falta".
    const pageWhere: Prisma.CapturedMessageWhereInput = cursor
      ? { AND: [where, olderThan(cursor)] }
      : where;

    const read = this.prisma.getReadClient();
    const withTotal = query.withTotal !== false;
    const [rows, total] = await Promise.all([
      read.capturedMessage.findMany({
        where: pageWhere,
        orderBy: FEED_ORDER,
        ...(cursor ? {} : { skip: (page - 1) * limit }),
        take: limit + 1,
        ...(full ? {} : { select: FEED_PUBLIC_SELECT }),
      }),
      withTotal ? read.capturedMessage.count({ where }) : Promise.resolve(undefined),
    ]);

    const current = pageOf<PublicCapture | CapturedMessage>(rows, limit);
    return {
      ...current,
      items: full ? current.items : current.items.map(toPublicCapture),
      page,
      limit,
      ...(total !== undefined && { total, totalPages: Math.ceil(total / limit) }),
    };
  }

  /**
   * Árvore de grupos (servidores) → subgrupos (canais) com contagens reais de
   * TODAS as capturas (independente do scroll do feed), no recorte do plano.
   *
   * Lê a tabela de contadores `FeedChannelStat` (dezenas de linhas, mantida a
   * cada captura), não a de capturas: a agregação na leitura custava ~2 s com
   * 500 mil mensagens e crescia com o histórico. Por isso não há cache — a
   * árvore sai exata a cada chamada.
   */
  async getGroups(userId: string): Promise<FeedGroupNode[]> {
    const ids = await this.access.allowedMonitorIds(userId);
    const rows = await this.stats.channels(FeedAccessService.sqlForIds(ids));
    return buildGroupTree(rows);
  }

  /**
   * Fora do recorte do plano responde 404, não 403: não confirma que existe.
   * `full` (só ADMIN) devolve a linha inteira; os demais, o recorte público.
   */
  async getById(
    userId: string,
    id: string,
    full = false,
  ): Promise<PublicCapture | CapturedMessage> {
    const where = { AND: [{ id }, await this.access.whereFor(userId)] };
    const read = this.prisma.getReadClient();
    if (full) {
      const row = await read.capturedMessage.findFirst({ where });
      if (!row) throw new NotFoundException('Capture not found');
      return row;
    }
    const row = await read.capturedMessage.findFirst({ where, select: FEED_PUBLIC_SELECT });
    if (!row) throw new NotFoundException('Capture not found');
    return toPublicCapture(row);
  }

  /**
   * Estatísticas do perfil de um autor (identidade por `authorTag`, presente em
   * 100% das capturas): total de mensagens, tokens distintos citados (via
   * `MessageCall`, cada CA/mint OU ticker único) e a primeira captura (idade "no
   * radar"). Indexado por `[authorTag, createdAt]`.
   */
  async getAuthorStats(
    userId: string,
    authorTag: string,
  ): Promise<{
    authorTag: string;
    messages: number;
    tokens: number;
    firstSeenAt: string | null;
  }> {
    const read = this.prisma.getReadClient();
    // Mesmo recorte do feed: senão o perfil contaria mensagens que o FREE não vê.
    // O recorte (plano + monitores liberados) é resolvido UMA vez e servido
    // nas duas formas — antes eram duas resoluções por chamada.
    const ids = await this.access.allowedMonitorIds(userId);
    const scopeWhere = FeedAccessService.whereForIds(ids);
    const scopeSql = FeedAccessService.sqlForIds(ids, 'cm');
    const where = { AND: [{ authorTag }, scopeWhere] };

    const [messages, first, tokenRows] = await Promise.all([
      read.capturedMessage.count({ where }),
      read.capturedMessage.findFirst({
        where,
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true },
      }),
      // Tokens únicos = COALESCE(mint, ticker) distintos nas calls do autor.
      read.$queryRaw<{ tokens: bigint }[]>`
        SELECT COUNT(DISTINCT COALESCE(mc."mint", mc."ticker")) AS tokens
        FROM "MessageCall" mc
        JOIN "CapturedMessage" cm ON cm."id" = mc."capturedMessageId"
        WHERE cm."authorTag" = ${authorTag} AND ${scopeSql}
          AND cm."platform"::text NOT IN (${Prisma.join(NON_GROUP_PLATFORMS)})
      `,
    ]);

    return {
      authorTag,
      messages,
      tokens: Number(tokenRows[0]?.tokens ?? 0),
      firstSeenAt: first?.createdAt.toISOString() ?? null,
    };
  }
}

/**
 * Canais → árvore por servidor, ordenada por volume (servidores e canais).
 * Servidor `null` (captura sem servidor) vira um grupo próprio.
 */
export function buildGroupTree(
  rows: Array<{
    guildName: string | null;
    guildIconUrl: string | null;
    channelId: string;
    channelName: string | null;
    count: number;
  }>,
): FeedGroupNode[] {
  const byGuild = new Map<string | null, FeedGroupNode>();
  for (const r of rows) {
    let group = byGuild.get(r.guildName);
    if (!group) {
      group = { guildName: r.guildName, guildIconUrl: null, count: 0, channels: [] };
      byGuild.set(r.guildName, group);
    }
    group.count += r.count;
    if (!group.guildIconUrl && r.guildIconUrl) group.guildIconUrl = r.guildIconUrl;
    group.channels.push({ channelId: r.channelId, channelName: r.channelName, count: r.count });
  }
  for (const g of byGuild.values()) g.channels.sort((a, b) => b.count - a.count);
  return [...byGuild.values()].sort((a, b) => b.count - a.count);
}
