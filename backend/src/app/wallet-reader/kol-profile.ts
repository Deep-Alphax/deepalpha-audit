import { BadRequestException } from '@nestjs/common';

/*
 * Perfil de dados de um KOL (`KolPreset.profile`): a FOTO DATADA do que foi
 * levantado fora da plataforma — leitura on-chain, risco de farm e due
 * diligence. Nada aqui é calculado em produção nem atualizado sozinho: o admin
 * envia o objeto pronto e a tela só exibe, com a data (`asOf`).
 *
 * O objeto chega de um importador, então é SANEADO campo a campo antes de ir
 * para o banco: o ValidationPipe não desce em JSON livre, e um texto ou link
 * malformado aqui apareceria para todo usuário.
 */

export const FARM_RISKS = ['low', 'medium', 'high', 'profile', 'unrated'] as const;
export type FarmRisk = (typeof FARM_RISKS)[number];

const TIER_IDS = ['wood', 'silver', 'gold', 'platinum', 'diamond', 'alpha', 'super-alpha'];
const CONFIDENCES = ['high', 'medium', 'low'] as const;

export interface KolProfileSource {
  text: string;
  source: string;
  /** Sempre http(s) — qualquer outro esquema vira string vazia. */
  url: string;
}

export interface KolProfile {
  v: 1;
  /** Data da foto (AAAA-MM-DD). */
  asOf: string;
  sources: string[];
  risk: {
    band: FarmRisk;
    score: number | null;
    reasons: string[];
    caps: string[];
    capTier: string | null;
  };
  perf: {
    pnl30d: number | null;
    winRate: number | null;
    medianHoldS: number | null;
    tokens30d: number | null;
    top1Pct: number | null;
    nativeUsd: number | null;
    wallets: number | null;
  } | null;
  traits: Array<{ kind: 'buff' | 'debuff'; id: string; label: string; why: string }>;
  attributes: Array<{ id: string; score: number; weight: number }>;
  radarTier: string | null;
  reach: { followers: number | null; smartFollowers: number | null };
  research: {
    confidence: (typeof CONFIDENCES)[number];
    style: string;
    styleSource: string;
    history: Array<KolProfileSource & { when: string }>;
    alerts: Array<KolProfileSource & { kind: string }>;
    affiliations: string[];
  } | null;
  /** Por endereço de carteira — some para o FREE, como as próprias carteiras. */
  walletStats: Record<string, { pnl30d: number | null; flags: string[] }>;
}

/** O que o CARD mostra — colunas próprias, para a listagem não ler o JSON. */
export interface KolProfileSummary {
  farmRisk: FarmRisk | null;
  pnl30d: number | null;
  winRate: number | null;
  researched: boolean;
  medals: string[];
}

/** Teto do JSON gravado: uma ficha completa fica em ~8 KB. */
const MAX_PROFILE_BYTES = 60_000;
const MAX_MEDALS = 3;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const str = (v: unknown, max: number): string =>
  typeof v === 'string' ? v.trim().slice(0, max) : '';

const num = (v: unknown, min = -1e15, max = 1e15): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : null;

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

const text = (max: number) => (x: unknown) => str(x, max) || null;

/**
 * Link de fonte: só http/https. Um `javascript:` aqui viraria `href` na tela de
 * todo usuário — o front também confere, mas a trava começa no banco.
 */
const httpUrl = (v: unknown): string => {
  const s = str(v, 500);
  return /^https?:\/\/[^\s]+$/i.test(s) ? s : '';
};

const sourced = (x: unknown): KolProfileSource | null => {
  if (!isObj(x)) return null;
  const t = str(x.text, 700);
  return t ? { text: t, source: str(x.source, 80), url: httpUrl(x.url) } : null;
};

/**
 * Saneia o `profile` recebido do admin. `null` apaga o perfil; qualquer coisa
 * que não seja um objeto da versão 1 é recusada (400) — melhor o importador
 * parar do que gravar um perfil vazio por engano.
 */
export function sanitizeKolProfile(input: unknown): KolProfile | null {
  if (input === null) return null;
  if (!isObj(input) || input.v !== 1) {
    throw new BadRequestException('profile must be an object with v: 1, or null');
  }
  const asOf = str(input.asOf, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
    throw new BadRequestException('profile.asOf must be a date (YYYY-MM-DD)');
  }

  const risk = isObj(input.risk) ? input.risk : {};
  const band = FARM_RISKS.includes(risk.band as FarmRisk) ? (risk.band as FarmRisk) : 'unrated';

  const perf = isObj(input.perf)
    ? {
        pnl30d: num(input.perf.pnl30d),
        winRate: num(input.perf.winRate, 0, 1),
        medianHoldS: num(input.perf.medianHoldS, 0),
        tokens30d: num(input.perf.tokens30d, 0),
        top1Pct: num(input.perf.top1Pct, 0, 100),
        nativeUsd: num(input.perf.nativeUsd, 0),
        wallets: num(input.perf.wallets, 0, 1000),
      }
    : null;

  const research = isObj(input.research)
    ? {
        confidence: CONFIDENCES.includes(input.research.confidence as never)
          ? (input.research.confidence as (typeof CONFIDENCES)[number])
          : ('low' as const),
        style: str(input.research.style, 1500),
        styleSource: str(input.research.styleSource, 80),
        history: list(input.research.history, 12, (x) => {
          const s = sourced(x);
          return s ? { when: str((x as Record<string, unknown>).when, 40), ...s } : null;
        }),
        alerts: list(input.research.alerts, 12, (x) => {
          const s = sourced(x);
          return s ? { kind: str((x as Record<string, unknown>).kind, 40) || 'Note', ...s } : null;
        }),
        affiliations: list(input.research.affiliations, 10, text(80)),
      }
    : null;

  const walletStats: KolProfile['walletStats'] = {};
  if (isObj(input.walletStats)) {
    for (const [address, raw] of Object.entries(input.walletStats).slice(0, 200)) {
      if (!isObj(raw) || address.length > 120) continue;
      walletStats[address] = { pnl30d: num(raw.pnl30d), flags: list(raw.flags, 6, text(40)) };
    }
  }

  const reach = isObj(input.reach) ? input.reach : {};
  const radarTier = str(input.radarTier, 20);

  const profile: KolProfile = {
    v: 1,
    asOf,
    sources: list(input.sources, 8, text(40)),
    risk: {
      band,
      score: num(risk.score, 0, 100),
      reasons: list(risk.reasons, 20, text(300)),
      caps: list(risk.caps, 10, text(200)),
      capTier: str(risk.capTier, 20) || null,
    },
    perf,
    traits: list(input.traits, 12, (x) => {
      if (!isObj(x)) return null;
      const id = str(x.id, 40);
      const label = str(x.label, 60);
      if (!id || !label) return null;
      return {
        kind: x.kind === 'debuff' ? ('debuff' as const) : ('buff' as const),
        id,
        label,
        why: str(x.why, 200),
      };
    }),
    attributes: list(input.attributes, 12, (x) => {
      if (!isObj(x)) return null;
      const id = str(x.id, 40);
      const score = num(x.score, 0, 100);
      if (!id || score === null) return null;
      return { id, score, weight: num(x.weight, 0, 100) ?? 0 };
    }),
    radarTier: TIER_IDS.includes(radarTier) ? radarTier : null,
    reach: { followers: num(reach.followers, 0), smartFollowers: num(reach.smartFollowers, 0) },
    research,
    walletStats,
  };

  if (Buffer.byteLength(JSON.stringify(profile), 'utf8') > MAX_PROFILE_BYTES) {
    throw new BadRequestException('profile is too large');
  }
  return profile;
}

/** Resumo do card, derivado do perfil — nunca enviado à parte pelo cliente. */
export function profileSummary(profile: KolProfile | null): KolProfileSummary {
  if (!profile) {
    return { farmRisk: null, pnl30d: null, winRate: null, researched: false, medals: [] };
  }
  return {
    farmRisk: profile.risk.band,
    pnl30d: profile.perf?.pnl30d ?? null,
    winRate: profile.perf?.winRate ?? null,
    researched: profile.research !== null,
    medals: profile.traits
      .filter((t) => t.kind === 'buff')
      .slice(0, MAX_MEDALS)
      .map((t) => t.id),
  };
}

/** FREE: as estatísticas por carteira têm o endereço como chave — saem junto. */
export function withoutWalletStats(profile: KolProfile | null): KolProfile | null {
  return profile ? { ...profile, walletStats: {} } : null;
}
