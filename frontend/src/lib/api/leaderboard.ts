import { api } from "@/lib/api/client";
import type { FarmRisk, KolTierId } from "@/lib/walletReader/profile";

/*
 * Leaderboard — espelha o contrato `SPEC-leaderboard.md` (rotas de leitura de
 * `backend/src/app/leaderboard`). É uma FOTO por dia, mandada pelo coletor:
 * nada aqui é calculado no navegador. `null` = sem leitura (aparece "—").
 *
 * Paginação e filtros são do servidor: o cliente nunca pede a foto inteira.
 */

export type LeaderboardChain = "solana" | "bsc" | "base" | "ethereum";

export const LEADERBOARD_CHAINS: LeaderboardChain[] = ["solana", "bsc", "base", "ethereum"];

export type LeaderboardBreakdownKey =
  | "track"
  | "motion"
  | "copy"
  | "pnl"
  | "reputation"
  | "bag"
  | "activity";

export interface LeaderboardOverview {
  snapshot: { takenAt: string; traders: number; wallets: number } | null;
  /** Contagem por `radarTier`. */
  tiers: Partial<Record<KolTierId, number>>;
  /** Quem não vê carteiras: Traders sem endereços, Wallets travada. */
  walletsLocked: boolean;
}

export interface LeaderboardTrait {
  kind: "buff" | "debuff";
  /** Nome do ícone lucide ("rocket", "spray-can"…). */
  icon: string;
  label: string;
  why: string;
}

export interface LeaderboardTrader {
  handle: string;
  name: string;
  avatarUrl: string | null;
  radarTier: KolTierId;
  /** 0–100. */
  score: number;
  pnlAll: number | null;
  pnl30: number | null;
  /** 0–1. */
  winRate: number | null;
  holdSec: number | null;
  tokens30: number | null;
  chains: LeaderboardChain[];
  risk: FarmRisk;
  smartFollowers: number | null;
  followers: number | null;
  /** Acusações com fonte na due diligence. */
  alerts: number;
  breakdown: { key: LeaderboardBreakdownKey; score: number; weight: number }[];
  traits: LeaderboardTrait[];
  reasons: string[];
  /** Posição na foto (1 = topo). */
  rank: number;
  /** Posições ganhas (>0) ou perdidas (<0) em 7 dias; `null` sem base. */
  change7d: number | null;
  /** Par no índice de KOLs (nível OFICIAL do preset). */
  kol: { id: string; name: string; tier: KolTierId } | null;
  /** Nível exibido: `kol?.tier ?? radarTier`. */
  tier: KolTierId;
  walletCount: number;
  /** Vazio quando `walletsLocked`. */
  wallets: string[];
}

export interface LeaderboardTradersPage {
  rows: LeaderboardTrader[];
  total: number;
}

export interface LeaderboardWallet {
  address: string;
  chain: LeaderboardChain;
  pnl30: number | null;
  pnlAll: number | null;
  winRate: number | null;
  holdSec: number | null;
  tokens30: number | null;
  /** A leitura on-chain marcou padrão de wash trading. */
  washFlag: boolean;
  /** Tokens criados pela wallet. */
  created: number;
  rank: number;
  change7d: number | null;
  owner: {
    handle: string;
    name: string;
    avatarUrl: string | null;
    tier: KolTierId;
    kolId: string | null;
  } | null;
}

export interface LeaderboardWalletsPage {
  /** `true` para quem não vê carteiras: `rows` vazio. */
  locked: boolean;
  rows: LeaderboardWallet[];
  total: number;
}

export type LeaderboardTraderSort = "rank" | "score" | "pnlAll" | "pnl30" | "winRate" | "smart";
export type LeaderboardWalletSort = "pnl30" | "pnlAll" | "winRate";

export interface LeaderboardTradersParams {
  tiers?: KolTierId[];
  chain?: LeaderboardChain;
  risk?: FarmRisk;
  inIndex?: boolean;
  search?: string;
  sort?: LeaderboardTraderSort;
  offset?: number;
  limit?: number;
}

export interface LeaderboardWalletsParams {
  tiers?: KolTierId[];
  chain?: LeaderboardChain;
  search?: string;
  sort?: LeaderboardWalletSort;
  offset?: number;
  limit?: number;
}

export interface LeaderboardSuggestion {
  kolId: string;
  name: string;
  handle: string;
  indexTier: KolTierId;
  radarTier: KolTierId;
  score: number;
}

export const LEADERBOARD_KEY = ["leaderboard"] as const;

/** Listas viajam como "a,b"; vazio some da query. */
const listParam = (v?: string[]) => (v && v.length ? v.join(",") : undefined);
/** Busca por handle sem o "@" (o servidor também tira, mas a chave fica estável). */
const searchParam = (v?: string) => v?.trim().replace(/^@/, "") || undefined;

/** GET /api/v1/leaderboard — foto do dia, contagem por nível e o cadeado. */
export async function getLeaderboard(): Promise<LeaderboardOverview> {
  const { data } = await api.get<LeaderboardOverview>("/api/v1/leaderboard");
  return data;
}

/** GET /api/v1/leaderboard/traders — UMA página, já filtrada e ordenada. */
export async function getLeaderboardTraders(
  p: LeaderboardTradersParams = {},
): Promise<LeaderboardTradersPage> {
  const { data } = await api.get<LeaderboardTradersPage>("/api/v1/leaderboard/traders", {
    params: {
      tier: listParam(p.tiers),
      chain: p.chain,
      risk: p.risk,
      inIndex: p.inIndex ? "true" : undefined,
      search: searchParam(p.search),
      sort: p.sort && p.sort !== "rank" ? p.sort : undefined,
      offset: p.offset,
      limit: p.limit,
    },
  });
  return data;
}

/** GET /api/v1/leaderboard/wallets — UMA página (`locked` para quem não vê). */
export async function getLeaderboardWallets(
  p: LeaderboardWalletsParams = {},
): Promise<LeaderboardWalletsPage> {
  const { data } = await api.get<LeaderboardWalletsPage>("/api/v1/leaderboard/wallets", {
    params: {
      tier: listParam(p.tiers),
      chain: p.chain,
      search: searchParam(p.search),
      sort: p.sort && p.sort !== "pnl30" ? p.sort : undefined,
      offset: p.offset,
      limit: p.limit,
    },
  });
  return data;
}

/** GET /api/v1/leaderboard/admin/suggestions — só ADMIN; não muda nada sozinho. */
export async function getLeaderboardSuggestions(): Promise<{ rows: LeaderboardSuggestion[] }> {
  const { data } = await api.get<{ rows: LeaderboardSuggestion[] }>(
    "/api/v1/leaderboard/admin/suggestions",
  );
  return data;
}

// ── Coletor diário (admin) ──────────────────────────────────────────────────

export type CollectorRunStatus = "ok" | "gmgn_failed" | "config" | "base_invalid" | "too_large" | "error";

/** GET /api/v1/leaderboard/admin/collector — estado do coletor que roda na API. */
export interface CollectorStatus {
  /** Cron diário ligado (LEADERBOARD_COLLECTOR_ENABLED=true). */
  enabled: boolean;
  /** Chaves da GMGN presentes no servidor. */
  configured: boolean;
  running: boolean;
  lastRunAt: string | null;
  lastStatus: CollectorRunStatus | null;
  lastMessage: string | null;
  lastDurationMs: number | null;
}

export const LEADERBOARD_COLLECTOR_KEY = ["leaderboard", "collector"] as const;

export async function getCollectorStatus(): Promise<CollectorStatus> {
  const { data } = await api.get<CollectorStatus>("/api/v1/leaderboard/admin/collector");
  return data;
}

/** POST /api/v1/leaderboard/admin/collector/run — dispara em segundo plano. */
export async function runCollector(): Promise<{ started: boolean }> {
  const { data } = await api.post<{ started: boolean }>("/api/v1/leaderboard/admin/collector/run");
  return data;
}
