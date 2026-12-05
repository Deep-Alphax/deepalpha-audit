import {
  BreakdownKey,
  Chain,
  LeaderboardRisk,
  LeaderboardSnapshotData,
  LeaderboardTrader,
  LeaderboardWallet,
  TierId,
} from '../leaderboard-snapshot';
import { WalletMetrics } from './gmgn-metrics';
import { Assessment, Component, componentScore, Level, WEIGHTS } from './levels';
import { pyRound, sliceCodePoints } from './py';
import { RadarBase } from './radar-base';

/*
 * Monta a foto do dia (contrato SPEC-leaderboard.md) a partir das avaliações.
 * Porte de kol-radar/scripts/coletor_diario.py (histerese e foto),
 * montar_mock_ui.py (`tracos`, `rede`) e montar_mock_leaderboard.py (`faixa`).
 */

export const TIER_ID: Record<Level, TierId> = {
  'Super alpha': 'super-alpha', Alpha: 'alpha', Diamond: 'diamond', Platinum: 'platinum',
  Gold: 'gold', Silver: 'silver', Wood: 'wood',
};
const TIER_ORDER: TierId[] = ['super-alpha', 'alpha', 'diamond', 'platinum', 'gold', 'silver', 'wood'];
const BREAKDOWN: Array<[Component, BreakdownKey]> = [
  ['historico', 'track'], ['motion', 'motion'], ['confianca', 'copy'], ['pnl', 'pnl'],
  ['reputacao', 'reputation'], ['bag', 'bag'], ['atividade', 'activity'],
];
const CHAIN_ORDER: Chain[] = ['solana', 'bsc', 'base', 'ethereum'];
const ADDRESS = /^(0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44})$/;
const MAX_TRADERS = 5000;
const MAX_WALLETS = 20000;

// ── Histerese ───────────────────────────────────────────────────────────────

/** O nível publicado só muda depois de 3 leituras seguidas pedindo o mesmo nível novo. */
export const READINGS_TO_CHANGE = 3;

export interface TierState {
  published: TierId;
  candidate: TierId | null;
  streak: number;
}
export interface TierRecord extends TierState {
  /** Dia UTC (AAAA-MM-DD) da última leitura aplicada. */
  day: string;
  /** Estado antes da leitura desse dia (rodar de novo no mesmo dia refaz a partir dele). */
  before: TierState | null;
}
export type TierHistory = Record<string, TierRecord>;

export function hysteresisStep(before: TierState | null, computed: TierId): TierState {
  if (!before?.published) return { published: computed, candidate: null, streak: 0 };
  const pub = before.published;
  if (computed === pub) return { published: pub, candidate: null, streak: 0 };
  const streak = computed === before.candidate ? (before.streak || 0) + 1 : 1;
  if (streak >= READINGS_TO_CHANGE) return { published: computed, candidate: null, streak: 0 };
  return { published: pub, candidate: computed, streak };
}

/**
 * Aplica um dia de leitura. `computed`: handle → nível calculado. Atualiza
 * `history` (chave = handle minúsculo) e devolve handle → nível publicado.
 * Rodar de novo no mesmo dia não conta duas leituras.
 */
export function applyHysteresis(
  computed: Map<string, TierId>,
  history: TierHistory,
  day: string,
): Map<string, TierId> {
  const published = new Map<string, TierId>();
  for (const [handle, tier] of computed) {
    const key = handle.toLowerCase();
    const rec = history[key];
    const before: TierState | null = rec
      ? rec.day === day
        ? rec.before
        : { published: rec.published, candidate: rec.candidate, streak: rec.streak }
      : null;
    const next = hysteresisStep(before, tier);
    history[key] = { ...next, day, before };
    published.set(handle, next.published);
  }
  return published;
}

// ── Foto ────────────────────────────────────────────────────────────────────

/** Só https. Foto do X em tamanho maior: troca _normal por _400x400. */
export function avatarUrl(url: string | null): string | null {
  const u = (url || '').trim();
  if (!u.toLowerCase().startsWith('https://')) return null;
  return u.replace(/_normal(\.[A-Za-z0-9]+)?$/, '_400x400$1');
}

const displayName = (name: string, handle: string): string => {
  const n = name.trim();
  return /[A-Za-z0-9]/.test(n) ? n : handle;
};

const intOrNull = (v: number | null | undefined): number | null =>
  v === null || v === undefined || !Number.isFinite(v) ? null : pyRound(v);
const numOrNull = (v: number | null | undefined): number | null =>
  v === null || v === undefined || !Number.isFinite(v) ? null : v;

function walletChain(net: string, m: WalletMetrics | null): Chain | null {
  if (net === 'SOLANA') return 'solana';
  const map: Record<string, Chain> = { bsc: 'bsc', eth: 'ethereum', base: 'base' };
  return (m && map[m.chain]) || null;
}

function riskOf(a: Assessment): LeaderboardRisk {
  if (a.personality) return 'profile';
  if (!a.g && !a.person.dd) return 'unrated';
  return a.riskBand;
}

/** Selos de ponto forte (buff) e fraco (debuff), tirados dos números. */
function traits(a: Assessment): LeaderboardTrader['traits'] {
  const g = a.g;
  const t: LeaderboardTrader['traits'] = [];
  if (!g) return t;
  const hold = g.holdMedianS;
  const win = g.winrate;
  if ((g.x5 || 0) >= 1) t.push({ kind: 'buff', icon: 'rocket', label: `5x hunter ×${g.x5}`, why: 'Tokens that did 5x or more in 30 days' });
  if (hold !== null && hold >= 86400) t.push({ kind: 'buff', icon: 'gem', label: 'Diamond hands', why: 'Median hold above one day' });
  else if (hold !== null && hold >= 3600) t.push({ kind: 'buff', icon: 'hourglass', label: 'Position trader', why: 'Median hold above one hour' });
  if (win !== null && win >= 0.55) t.push({ kind: 'buff', icon: 'crosshair', label: 'Sharp picker', why: 'Wins 55% or more of trades' });
  if ((g.pnlAll || 0) >= 1_000_000) t.push({ kind: 'buff', icon: 'trophy', label: '7-figure lifetime', why: 'Over US$1M realized in total, per GMGN' });
  if ((a.person.smartFollowers || 0) >= 1000) t.push({ kind: 'buff', icon: 'users', label: 'Smart money follows', why: '1,000+ smart followers on X' });
  if (g.wash) t.push({ kind: 'debuff', icon: 'repeat', label: 'GMGN wash label', why: "GMGN's automated wash-trading label is on a tracked wallet" });
  if (hold !== null && hold < 120) t.push({ kind: 'debuff', icon: 'zap', label: 'Blink trades', why: 'Median hold under two minutes' });
  if ((g.tokens || 0) >= 1500) t.push({ kind: 'debuff', icon: 'spray-can', label: 'Wide token spread', why: '1,500+ tokens traded in 30 days' });
  if ((g.created || 0) >= 20) t.push({ kind: 'debuff', icon: 'factory', label: 'Token launcher', why: 'The tracked wallets created 20+ tokens' });
  if ((g.top1Pct || 0) >= 70 && (g.pnl30 || 0) > 0) t.push({ kind: 'debuff', icon: 'dice-5', label: 'Concentrated profit', why: '70%+ of recent profit came from one token' });
  return t;
}

function buildTrader(a: Assessment, tier: TierId): LeaderboardTrader {
  const p = a.person;
  const g = a.g;
  const chains = new Set<Chain>();
  p.wallets.forEach((w, i) => {
    const c = walletChain(w.net, a.walletMetrics[i]);
    if (c) chains.add(c);
  });
  const reasons = [...a.farmReasons, ...a.paceReasons].map((r) => sliceCodePoints(r, 300)).slice(0, 6);
  return {
    handle: sliceCodePoints(p.handle.replace(/^@+/, ''), 50),
    name: sliceCodePoints(displayName(p.name, p.handle), 80),
    avatarUrl: avatarUrl(p.photoUrl),
    radarTier: tier,
    score: pyRound(a.score, 1),
    pnlAll: intOrNull(g?.pnlAll),
    pnl30: intOrNull(g?.pnl30),
    winRate: numOrNull(g?.winrate),
    holdSec: intOrNull(g?.holdMedianS),
    tokens30: intOrNull(g?.tokens),
    chains: CHAIN_ORDER.filter((c) => chains.has(c)),
    risk: riskOf(a),
    smartFollowers: intOrNull(p.smartFollowers),
    followers: intOrNull(p.followers),
    alerts: p.dd?.alerts.length || 0,
    breakdown: BREAKDOWN.filter(([c]) => a.components[c] !== undefined).map(([c, key]) => ({
      key,
      score: componentScore(a.components[c]!),
      weight: WEIGHTS[c],
    })),
    traits: traits(a).slice(0, 8),
    reasons,
    wallets: p.wallets.map((w) => w.address).filter((x) => ADDRESS.test(x)).slice(0, 30),
  };
}

/**
 * Foto do contrato. `assessments` na ordem do modelo; `published`: handle →
 * nível publicado (só entra quem tem nível); `metricsOf` dá as métricas de
 * cada wallet da tabela do radar.
 */
export function buildSnapshot(
  base: RadarBase,
  assessments: Assessment[],
  published: Map<string, TierId>,
  metricsOf: (address: string) => WalletMetrics | null,
  now: Date,
): LeaderboardSnapshotData {
  const inPhoto = assessments.filter((a) => published.has(a.person.handle));
  const orderKey = (a: Assessment) => a.order || a.score || 0;
  inPhoto.sort(
    (x, y) =>
      TIER_ORDER.indexOf(published.get(x.person.handle)!) -
        TIER_ORDER.indexOf(published.get(y.person.handle)!) || orderKey(y) - orderKey(x),
  );
  const traders = inPhoto
    .map((a) => buildTrader(a, published.get(a.person.handle)!))
    .slice(0, MAX_TRADERS);

  const owner = new Map<string, string>();
  traders.forEach((t, i) => {
    for (const w of inPhoto[i].person.wallets) {
      const k = w.address.toLowerCase();
      if (!owner.has(k)) owner.set(k, t.handle);
    }
  });
  const wallets: LeaderboardWallet[] = [];
  for (const w of base.wallets) {
    const m = metricsOf(w.address);
    const chain = walletChain(w.net, m);
    if (!m || !chain || !ADDRESS.test(w.address)) continue;
    wallets.push({
      address: w.address,
      chain,
      ownerHandle: owner.get(w.address.toLowerCase()) ?? null,
      pnl30: intOrNull(m.pnl30),
      pnlAll: intOrNull(m.pnlAll),
      winRate: numOrNull(m.winrate),
      holdSec: intOrNull(m.holdMedianS),
      tokens30: intOrNull(m.tokens),
      washFlag: m.tags.includes('wash_trader'),
      created: intOrNull(m.created) || 0,
    });
  }
  wallets.sort((x, y) => (y.pnl30 || 0) - (x.pnl30 || 0));
  return {
    version: 1,
    takenAt: now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    traders,
    wallets: wallets.slice(0, MAX_WALLETS),
  };
}
