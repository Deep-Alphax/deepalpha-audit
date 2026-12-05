import { CapturedMessage, Prisma } from '@prisma/client';

/*
 * Paginação por CURSOR das listas de capturas (feed, favoritos).
 *
 * Com `skip`, a página N obriga o Postgres a ler e descartar (N-1)×limit linhas
 * — o custo cresce com a profundidade do scroll. O cursor aponta a última
 * captura vista e a próxima página começa DEPOIS dela, pelo índice: custo
 * constante em qualquer profundidade. De quebra, uma captura nova no topo não
 * desloca as páginas seguintes (com offset, ela empurrava um item já visto
 * para a página seguinte).
 *
 * Formato: `<createdAt ISO com ms>|<id>`. O id desempata capturas no MESMO
 * milissegundo — sem ele, uma delas cairia entre duas páginas.
 */

/** Validação do DTO: timestamp ISO em UTC com ms + id (cuid). */
export const FEED_CURSOR_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\|[A-Za-z0-9_-]{1,64}$/;

export interface FeedCursor {
  createdAt: Date;
  id: string;
}

export function encodeFeedCursor(
  m: Pick<CapturedMessage, 'createdAt' | 'id'>,
): string {
  return `${m.createdAt.toISOString()}|${m.id}`;
}

/** `null` para cursor malformado ou data impossível (o DTO já barra o formato). */
export function parseFeedCursor(raw: string | undefined): FeedCursor | null {
  if (!raw || !FEED_CURSOR_RE.test(raw)) return null;
  const [iso, id] = raw.split('|');
  const createdAt = new Date(iso);
  return Number.isNaN(createdAt.getTime()) ? null : { createdAt, id };
}

/**
 * Capturas estritamente MAIS ANTIGAS que o cursor, na ordem (createdAt, id) desc.
 *
 * Equivale a `(createdAt, id) < (c.createdAt, c.id)`, escrito como
 * `createdAt <= x AND (createdAt < x OR id < y)`. O `<=` solto é o que o
 * índice usa como LIMITE DE FAIXA; só com o OR (`createdAt < x OR (createdAt =
 * x AND id < y)`) o Postgres não o extrai e desce o índice desde o topo —
 * medido com 500 mil linhas: 12 ms contra 0,3 ms numa página profunda.
 */
export function olderThan(c: FeedCursor): Prisma.CapturedMessageWhereInput {
  return {
    createdAt: { lte: c.createdAt },
    OR: [{ createdAt: { lt: c.createdAt } }, { id: { lt: c.id } }],
  };
}

/** Ordem estável que casa com `olderThan`. */
export const FEED_ORDER: Prisma.CapturedMessageOrderByWithRelationInput[] = [
  { createdAt: 'desc' },
  { id: 'desc' },
];

/**
 * Corta a linha extra (`take: limit + 1`) e monta o cursor da próxima página.
 * `nextCursor` só existe quando há mais.
 */
export function pageOf<T extends Pick<CapturedMessage, 'createdAt' | 'id'>>(
  rows: T[],
  limit: number,
): { items: T[]; hasMore: boolean; nextCursor?: string } {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  return hasMore
    ? { items, hasMore, nextCursor: encodeFeedCursor(items[items.length - 1]) }
    : { items, hasMore };
}
