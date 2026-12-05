import { LeaderboardSnapshotData, TierId } from '../leaderboard-snapshot';
import { WalletMetrics } from './gmgn-metrics';
import { rankPeople } from './levels';
import { RadarBase } from './radar-base';
import { applyHysteresis, buildSnapshot, TIER_ID, TierHistory } from './snapshot';

/**
 * Versão da regra de nível. A histerese existe para o nível não piscar com o ruído do
 * dado de um dia; quando a REGRA muda, o nível novo vale já na primeira leitura.
 * Mudou `levels.ts` de um jeito que muda nível, sobe este número.
 */
export const MODEL_VERSION = 5;

/** O que fica gravado no banco: o histórico e a regra que o gerou. */
export interface StoredHistory {
  model: number;
  tiers: TierHistory;
}

/**
 * Histórico gravado → histórico a usar. Gravado por outra regra (ou no formato
 * antigo, sem versão) = começa do zero, e a coleta publica o nível calculado.
 */
export function historyFor(stored: unknown): TierHistory {
  const s = stored && typeof stored === 'object' ? (stored as Partial<StoredHistory>) : {};
  if (s.model !== MODEL_VERSION || !s.tiers || typeof s.tiers !== 'object') return {};
  return s.tiers;
}

export interface ModelRun {
  snapshot: LeaderboardSnapshotData;
  /** Histórico de níveis já com a leitura de hoje. Só gravar depois de publicar. */
  history: TierHistory;
  ranked: number;
  tiers: Record<TierId, number>;
  /** Traders cujo nível novo ainda não teve 3 leituras seguidas. */
  held: number;
  firstRun: boolean;
}

/**
 * Etapas 4 a 6 do coletor (níveis → histerese → foto), sem I/O.
 * `history` é copiado: o original fica intacto se a publicação falhar.
 */
export function runModel(
  base: RadarBase,
  metricsOf: (address: string) => WalletMetrics | null,
  previous: TierHistory,
  now: Date,
): ModelRun {
  const { assessments, ranked } = rankPeople(base, metricsOf);
  const computed = new Map<string, TierId>();
  for (const a of assessments) if (a.level) computed.set(a.person.handle, TIER_ID[a.level]);

  const history: TierHistory = JSON.parse(JSON.stringify(previous ?? {}));
  const firstRun = Object.keys(history).length === 0;
  const day = now.toISOString().slice(0, 10);
  const published = applyHysteresis(computed, history, day);
  // nível definido pela curadoria não espera as 3 leituras: vale no mesmo dia
  for (const a of assessments) {
    const tier = computed.get(a.person.handle);
    if (a.manualLevel && tier) {
      published.set(a.person.handle, tier);
      const key = a.person.handle.toLowerCase();
      history[key] = { ...history[key], published: tier, candidate: null, streak: 0 };
    }
  }
  let held = 0;
  for (const [h, t] of computed) if (published.get(h) !== t) held++;
  const tiers = {
    'super-alpha': 0, alpha: 0, diamond: 0, platinum: 0, gold: 0, silver: 0, wood: 0,
  } as Record<TierId, number>;
  for (const t of computed.values()) tiers[t]++;

  return {
    snapshot: buildSnapshot(base, assessments, published, metricsOf, now),
    history,
    ranked,
    tiers,
    held,
    firstRun,
  };
}

/** Memoriza as métricas por endereço (cada wallet é calculada uma vez). */
export function memoMetrics(
  compute: (address: string) => WalletMetrics | null,
): (address: string) => WalletMetrics | null {
  const memo = new Map<string, WalletMetrics | null>();
  return (address) => {
    if (!memo.has(address)) memo.set(address, compute(address));
    return memo.get(address)!;
  };
}
