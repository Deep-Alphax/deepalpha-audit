import { BadRequestException } from '@nestjs/common';

/*
 * Foto diária do Leaderboard: o coletor diário (servidor do Murilo) relê as
 * wallets do radar em dados on-chain, recalcula nota, nível e risco e manda o
 * objeto pronto. Nada aqui é calculado em produção.
 *
 * O corpo chega de fora, então é SANEADO campo a campo antes de ir para o
 * banco (mesma linha do `kol-profile.ts`): campo fora do formato é descartado
 * ou volta ao padrão; só `version`, `takenAt` e as listas recusam a foto (400).
 * Item sem identidade (trader sem handle ou nível, wallet sem endereço ou rede)
 * sai da lista — não dá para exibir uma linha sem saber de quem é.
 */

/** Níveis em ordem crescente — os mesmos `id` do `TIERS` de `kol-index.service.ts`. */
export const LEADERBOARD_TIERS = [
  'wood',
  'silver',
  'gold',
  'platinum',
  'diamond',
  'alpha',
  'super-alpha',
] as const;
export type TierId = (typeof LEADERBOARD_TIERS)[number];

export const LEADERBOARD_CHAINS = [
  'solana',
  'bsc',
  'base',
  'ethereum',
] as const;
export type Chain = (typeof LEADERBOARD_CHAINS)[number];

export const LEADERBOARD_RISKS = [
  'low',
  'medium',
  'high',
  'profile',
  'unrated',
] as const;
export type LeaderboardRisk = (typeof LEADERBOARD_RISKS)[number];

export const BREAKDOWN_KEYS = [
  'track',
  'motion',
  'copy',
  'pnl',
  'reputation',
  'bag',
  'activity',
] as const;
export type BreakdownKey = (typeof BREAKDOWN_KEYS)[number];

/** Tetos do contrato (SPEC-leaderboard.md). */
export const MAX_TRADERS = 5_000;
export const MAX_WALLETS = 20_000;
const MAX_TRADER_WALLETS = 30;
const MAX_TRAITS = 8;
const MAX_REASONS = 6;

export interface LeaderboardTrader {
  handle: string;
  name: string;
  avatarUrl: string | null;
  radarTier: TierId;
  score: number;
  pnlAll: number | null;
  pnl30: number | null;
  winRate: number | null;
  holdSec: number | null;
  tokens30: number | null;
  chains: Chain[];
  risk: LeaderboardRisk;
  smartFollowers: number | null;
  followers: number | null;
  alerts: number;
  breakdown: Array<{ key: BreakdownKey; score: number; weight: number }>;
  traits: Array<{
    kind: 'buff' | 'debuff';
    icon: string;
    label: string;
    why: string;
  }>;
  reasons: string[];
  wallets: string[];
}

export interface LeaderboardWallet {
  address: string;
  chain: Chain;
  ownerHandle: string | null;
  pnl30: number | null;
  pnlAll: number | null;
  winRate: number | null;
  holdSec: number | null;
  tokens30: number | null;
  washFlag: boolean;
  created: number;
}

/** A foto já saneada — é exatamente o que vai para `LeaderboardSnapshot.data`. */
export interface LeaderboardSnapshotData {
  version: 1;
  takenAt: string;
  traders: LeaderboardTrader[];
  wallets: LeaderboardWallet[];
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const str = (v: unknown, max: number): string =>
  typeof v === 'string' ? v.trim().slice(0, max) : '';

const num = (v: unknown, min = -1e15, max = 1e15): number | null =>
  typeof v === 'number' && Number.isFinite(v)
    ? Math.min(max, Math.max(min, v))
    : null;

const int = (v: unknown, min = 0, max = 1e9): number | null => {
  const n = num(v, min, max);
  return n === null ? null : Math.round(n);
};

function list<T>(v: unknown, max: number, map: (x: unknown) => T | null): T[] {
  if (!Array.isArray(v)) return [];
  const out: T[] = [];
  for (const x of v) {
    if (out.length >= max) break;
    const y = map(x);
    if (y !== null) out.push(y);
  }
  return out;
}

const oneOf = <T extends string>(values: readonly T[], v: unknown): T | null =>
  values.includes(v as T) ? (v as T) : null;

const SOLANA_ADDR = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const EVM_ADDR = /^0x[0-9a-fA-F]{40}$/;

/**
 * Chave de comparação de endereço: EVM não diferencia maiúscula (checksum),
 * Solana (base58) diferencia — então só o 0x vai para minúsculo.
 */
export const addressKey = (address: string): string => {
  const a = address.trim();
  return /^0x/i.test(a) ? a.toLowerCase() : a;
};

/** Endereço Solana ou EVM, ou `null`. EVM é guardado em minúsculo. */
const address = (v: unknown): string | null => {
  const a = str(v, 64);
  if (EVM_ADDR.test(a)) return a.toLowerCase();
  return SOLANA_ADDR.test(a) ? a : null;
};

/**
 * Handle do X para COMPARAR: minúsculo, sem "@", sem URL (`https://x.com/fulano`
 * vira `fulano`). Serve tanto ao `handle` da foto quanto ao `KolPreset.twitter`,
 * que o admin às vezes preenche com o link do perfil.
 */
export const normalizeXHandle = (v: string | null | undefined): string => {
  let h = (v ?? '').trim();
  const url = h.match(
    /^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:x|twitter)\.com\/([^/?#\s]+)/i,
  );
  if (url) h = url[1];
  return h.replace(/^@+/, '').trim().toLowerCase();
};

/** Handle exibido: sem "@" e sem URL, com a caixa original. Só [A-Za-z0-9_.]. */
const displayHandle = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  let h = v.trim();
  const url = h.match(
    /^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:x|twitter)\.com\/([^/?#\s]+)/i,
  );
  if (url) h = url[1];
  h = h.replace(/^@+/, '');
  return /^[A-Za-z0-9_.]{1,50}$/.test(h) ? h : null;
};

/** Avatar: só `https:` (um `javascript:`/`http:` viraria `src` na tela de todo mundo). */
const httpsUrl = (v: unknown): string | null => {
  const s = str(v, 500);
  if (!/^https:\/\/[^\s"'<>]+$/i.test(s)) return null;
  try {
    return new URL(s).protocol === 'https:' ? s : null;
  } catch {
    return null;
  }
};

/** Nome de ícone do lucide (`shield-alert`, `trending-up`). */
const lucideIcon = (v: unknown): string => {
  const s = str(v, 40);
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s) ? s : '';
};

function sanitizeTrader(x: unknown): LeaderboardTrader | null {
  if (!isObj(x)) return null;
  const handle = displayHandle(x.handle);
  const radarTier = oneOf(LEADERBOARD_TIERS, x.radarTier);
  if (!handle || !radarTier) return null;

  const seenKeys = new Set<string>();
  const breakdown = list(x.breakdown, BREAKDOWN_KEYS.length, (b) => {
    if (!isObj(b)) return null;
    const key = oneOf(BREAKDOWN_KEYS, b.key);
    const score = num(b.score, 0, 100);
    if (!key || score === null || seenKeys.has(key)) return null;
    seenKeys.add(key);
    return { key, score, weight: num(b.weight, 0, 100) ?? 0 };
  });

  const seenWallets = new Set<string>();
  const wallets = list(x.wallets, MAX_TRADER_WALLETS, (w) => {
    const a = address(w);
    if (!a || seenWallets.has(a)) return null;
    seenWallets.add(a);
    return a;
  });

  const chains = list(x.chains, LEADERBOARD_CHAINS.length, (c) =>
    oneOf(LEADERBOARD_CHAINS, c),
  );

  return {
    handle,
    name: str(x.name, 80) || handle,
    avatarUrl: httpsUrl(x.avatarUrl),
    radarTier,
    score: num(x.score, 0, 100) ?? 0,
    pnlAll: num(x.pnlAll),
    pnl30: num(x.pnl30),
    winRate: num(x.winRate, 0, 1),
    holdSec: num(x.holdSec, 0),
    tokens30: int(x.tokens30),
    chains: [...new Set(chains)],
    risk: oneOf(LEADERBOARD_RISKS, x.risk) ?? 'unrated',
    smartFollowers: int(x.smartFollowers),
    followers: int(x.followers),
    alerts: int(x.alerts, 0, 1000) ?? 0,
    breakdown,
    traits: list(x.traits, MAX_TRAITS, (t) => {
      if (!isObj(t)) return null;
      const label = str(t.label, 60);
      if (!label) return null;
      return {
        kind: t.kind === 'debuff' ? ('debuff' as const) : ('buff' as const),
        icon: lucideIcon(t.icon),
        label,
        why: str(t.why, 300),
      };
    }),
    reasons: list(x.reasons, MAX_REASONS, (r) => str(r, 300) || null),
    wallets,
  };
}

function sanitizeWallet(x: unknown): LeaderboardWallet | null {
  if (!isObj(x)) return null;
  const a = address(x.address);
  const chain = oneOf(LEADERBOARD_CHAINS, x.chain);
  if (!a || !chain) return null;
  // Rede tem que bater com o formato: um 0x marcado como Solana seria filtro mentiroso.
  if ((chain === 'solana') !== !a.startsWith('0x')) return null;
  const owner = x.ownerHandle == null ? null : displayHandle(x.ownerHandle);
  return {
    address: a,
    chain,
    ownerHandle: owner,
    pnl30: num(x.pnl30),
    pnlAll: num(x.pnlAll),
    winRate: num(x.winRate, 0, 1),
    holdSec: num(x.holdSec, 0),
    tokens30: int(x.tokens30),
    washFlag: x.washFlag === true,
    created: int(x.created) ?? 0,
  };
}

/** Folga para relógio adiantado do coletor; mais que isso é data errada. */
const MAX_FUTURE_MS = 6 * 60 * 60 * 1000;

/**
 * Saneia a foto recebida do coletor. Recusa (400) só o que impede de gravar:
 * versão desconhecida, data inválida ou listas ausentes/acima do teto (lista
 * cortada calada esconderia um bug do coletor). O resto é descartado item a
 * item. Handle e endereço repetidos ficam com a primeira ocorrência (a melhor
 * posição, já que os traders chegam em ordem).
 */
export function sanitizeLeaderboardSnapshot(
  input: unknown,
  now: Date = new Date(),
): LeaderboardSnapshotData {
  if (!isObj(input) || input.version !== 1) {
    throw new BadRequestException('snapshot must be an object with version: 1');
  }
  const takenAtMs =
    typeof input.takenAt === 'string' ? Date.parse(input.takenAt) : NaN;
  if (
    !Number.isFinite(takenAtMs) ||
    takenAtMs > now.getTime() + MAX_FUTURE_MS
  ) {
    throw new BadRequestException(
      'takenAt must be an ISO date, not in the future',
    );
  }
  if (!Array.isArray(input.traders) || !Array.isArray(input.wallets)) {
    throw new BadRequestException('traders and wallets must be arrays');
  }
  if (
    input.traders.length > MAX_TRADERS ||
    input.wallets.length > MAX_WALLETS
  ) {
    throw new BadRequestException(
      `too many rows (max ${MAX_TRADERS} traders, ${MAX_WALLETS} wallets)`,
    );
  }

  const seenHandles = new Set<string>();
  const traders: LeaderboardTrader[] = [];
  for (const raw of input.traders) {
    const t = sanitizeTrader(raw);
    if (!t) continue;
    const key = normalizeXHandle(t.handle);
    if (seenHandles.has(key)) continue;
    seenHandles.add(key);
    traders.push(t);
  }

  const seenAddresses = new Set<string>();
  const wallets: LeaderboardWallet[] = [];
  for (const raw of input.wallets) {
    const w = sanitizeWallet(raw);
    if (!w || seenAddresses.has(w.address)) continue;
    seenAddresses.add(w.address);
    wallets.push(w);
  }

  return {
    version: 1,
    takenAt: new Date(takenAtMs).toISOString(),
    traders,
    wallets,
  };
}

/** Dia UTC da foto (00:00Z): a chave de "uma foto por dia". */
export const snapshotDay = (takenAt: string): Date => {
  const d = new Date(takenAt);
  return new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()),
  );
};
