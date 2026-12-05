/*
 * Regras PURAS do Deep Ranking (decisão 2026-10-09) — sem Prisma, testáveis
 * com objetos na mão (`ranking.rules.spec.ts`). O texto do "How it works" no
 * front (`lib/ranking/rules.ts`) espelha estes números: mudou aqui, muda lá.
 */

/**
 * Pontos por call, pelo MÚLTIPLO do pico de MC em 24h sobre o MC da call
 * (o mesmo `multiple` do `TrackerCallOutcome`). Do maior degrau ao menor; a
 * 1ª faixa que o múltiplo alcança vence.
 */
export const POINTS_TABLE: ReadonlyArray<{ min: number; points: number }> = [
  { min: 10, points: 600 },
  { min: 5, points: 300 },
  { min: 3, points: 180 },
  { min: 2, points: 100 },
  { min: 1.5, points: 30 },
];

/** Call que não chegou a 1,5x em 24h (ou sem MC para medir) perde pontos. */
export const MISS_POINTS = -20;

/** Desfecho como o cron lê do banco (Decimal já convertido para número). */
export interface CallOutcomeRow {
  platform: string;
  authorKey: string;
  chain: string;
  mint: string;
  calledAt: Date;
  /** null = sem MC para medir. */
  multiple: number | null;
  /** null = janela de 24h ainda aberta (call não avaliada). */
  hit: boolean | null;
}

export interface Standing {
  kolId: string;
  position: number;
  points: number;
  calls: number;
  hits: number;
}

export function pointsFor(multiple: number | null): number {
  if (multiple == null || !Number.isFinite(multiple)) return MISS_POINTS;
  return POINTS_TABLE.find((t) => multiple >= t.min)?.points ?? MISS_POINTS;
}

/**
 * Classificação de uma temporada a partir dos desfechos das calls.
 *
 * - Autor → KOL pelo handle (`kolOf`); autor que não é KOL do índice não entra.
 * - Só a 1ª call de cada (KOL, chain, token) conta: repetir a mesma call em
 *   dez grupos não multiplica pontos. Se essa 1ª ainda está com a janela
 *   aberta, o token fica pendente (não é trocado por uma call posterior).
 * - Ordem: pontos ↓, acertos ↓, calls ↑ (mesmos pontos com menos calls = mais
 *   preciso) e, por fim, kolId — determinística, sem empate de posição.
 */
export function buildStandings(
  rows: CallOutcomeRow[],
  kolOf: (platform: string, authorKey: string) => string | null,
): Standing[] {
  const first = new Map<string, { kolId: string; row: CallOutcomeRow }>();
  for (const row of rows) {
    const kolId = kolOf(row.platform, row.authorKey);
    if (!kolId) continue;
    const key = `${kolId}|${row.chain}|${row.mint}`;
    const prev = first.get(key);
    if (!prev || row.calledAt < prev.row.calledAt) first.set(key, { kolId, row });
  }

  const byKol = new Map<string, { points: number; calls: number; hits: number }>();
  for (const { kolId, row } of first.values()) {
    if (row.hit == null) continue; // pendente
    const acc = byKol.get(kolId) ?? { points: 0, calls: 0, hits: 0 };
    acc.points += pointsFor(row.multiple);
    acc.calls += 1;
    if (row.hit) acc.hits += 1;
    byKol.set(kolId, acc);
  }

  return [...byKol.entries()]
    .map(([kolId, a]) => ({ kolId, ...a }))
    .sort(
      (a, b) =>
        b.points - a.points ||
        b.hits - a.hits ||
        a.calls - b.calls ||
        (a.kolId < b.kolId ? -1 : a.kolId > b.kolId ? 1 : 0),
    )
    .map((s, i) => ({ ...s, position: i + 1 }));
}

/** Acerto em % inteiro (0–100). Sem calls avaliadas = 0. */
export function accuracyPct(hits: number, calls: number): number {
  return calls > 0 ? Math.round((hits / calls) * 100) : 0;
}

/** Variação desde o fechamento diário: >0 subiu, <0 caiu, null = sem base. */
export function positionChange(position: number, refPosition: number | null): number | null {
  return refPosition == null ? null : refPosition - position;
}

/** Prêmio da posição (USD); null = posição sem prêmio. */
export function prizeFor(prizes: readonly number[], position: number): number | null {
  const v = prizes[position - 1];
  return typeof v === 'number' && v > 0 ? v : null;
}

export type SeasonStatus = 'active' | 'upcoming' | 'ended';

export function seasonStatus(s: { startsAt: Date; endsAt: Date }, now: Date): SeasonStatus {
  if (now < s.startsAt) return 'upcoming';
  return now < s.endsAt ? 'active' : 'ended';
}

/** Por quanto tempo a tela segue mostrando o pódio de uma temporada encerrada. */
export const ENDED_VISIBLE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Temporada exibida: a ativa; senão a que acabou há menos de 7 dias (o pódio
 * final continua visível); senão a próxima; senão a última encerrada.
 */
export function pickSeason<T extends { startsAt: Date; endsAt: Date }>(
  seasons: T[],
  now: Date,
): T | null {
  const active = seasons.find((s) => seasonStatus(s, now) === 'active');
  if (active) return active;
  const ended = seasons
    .filter((s) => seasonStatus(s, now) === 'ended')
    .sort((a, b) => b.endsAt.getTime() - a.endsAt.getTime());
  if (ended[0] && now.getTime() - ended[0].endsAt.getTime() < ENDED_VISIBLE_MS) return ended[0];
  const upcoming = seasons
    .filter((s) => seasonStatus(s, now) === 'upcoming')
    .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  return upcoming[0] ?? ended[0] ?? null;
}

/** Duas temporadas se sobrepõem? (intervalos meio-abertos [início, fim)). */
export function overlaps(
  a: { startsAt: Date; endsAt: Date },
  b: { startsAt: Date; endsAt: Date },
): boolean {
  return a.startsAt < b.endsAt && b.startsAt < a.endsAt;
}

/** Handle do X que pode virar link (`x.com/<handle>`); senão null. */
export function xHandle(raw: string | null | undefined): string | null {
  const h = (raw ?? '').trim().replace(/^@/, '');
  return /^[A-Za-z0-9_]{1,15}$/.test(h) ? h : null;
}

/** Termo da busca "@usuário" como padrão ILIKE seguro (sem curingas do usuário). */
export function searchPattern(q: string | undefined): string | null {
  const t = (q ?? '').trim().replace(/^@/, '').slice(0, 40);
  if (!t) return null;
  return `%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}
