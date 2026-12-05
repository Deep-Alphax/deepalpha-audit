import { isAxiosError } from "axios";

import { api } from "@/lib/api/client";
import type { KolAccess, KolState, ScanResult, ScanSummary, WalletRef } from "@/lib/walletReader/types";
import type { FarmRisk, KolRadarSummary } from "@/lib/walletReader/profile";
import type { KolImportPayload } from "@/lib/walletReader/backup";

/*
 * KOL Index — espelha os DTOs de `backend/src/app/wallet-reader/*`.
 *
 * Duas camadas: o PRESET global (todo usuário vê, só ADMIN escreve) e o
 * OVERRIDE da conta (só o dono vê e escreve). O merge é feito no cliente
 * (`useKolIndex`), para a UI conseguir distinguir "herdado do preset" de
 * "editado por mim".
 */

/** Um KOL do preset global. */
export interface KolPresetEntry {
  id: string;
  name: string;
  wallets: WalletRef[];
  squads: string[];
  relevance: number;
  types: string[];
  twitter: string;
  /** Handles nos grupos de call (Tracker): sem "@", minúsculos. */
  telegramHandle: string;
  discordHandle: string;
  fomoHandle: string;
  notes: string;
  avatar: string | null;
  /** Quem vê: PRO (padrão) ou FREE (liberado por inteiro). Ausente num backend antigo. */
  access?: KolAccess;
}

/** O preset como o admin vê (inclui os removidos). */
export interface KolPresetAdminEntry extends KolPresetEntry {
  deletedAt: number | null;
}

/**
 * Linha da lista de admin — sem os endereços, só a contagem. Carrega o mesmo
 * resumo do radar da listagem do usuário (o card do admin herda a linha de
 * números); ausente num backend anterior à feature.
 */
export type KolPresetListItem = Omit<KolPresetAdminEntry, "wallets"> &
  KolRadarSummary & {
    walletCount: number;
  };

/** O que o usuário mudou num KOL. `null` = herda o campo do preset. */
export interface KolOverrideEntry {
  kolId: string;
  name: string | null;
  relevance: number | null;
  types: string[] | null;
  /** Squads da CONTA (nomes). `null` = herda só os do preset. */
  squads: string[] | null;
  twitter: string | null;
  notes: string | null;
  /** `null` = herda; `""` = o usuário limpou o avatar do preset. */
  avatar: string | null;
  walletsAdded: WalletRef[] | null;
  walletsRemoved: string[] | null;
  dismissedSidewallets: string[] | null;
  isCustom: boolean;
  deleted: boolean;
  updatedAt: number;
}

/**
 * Item da lista — o estado efetivo SEM as carteiras (o card só usa a contagem)
 * e sem o `profile` (só o detalhe traz; a lista leva o resumo derivado dele).
 */
export type KolListItem = Omit<KolState, "wallets" | "profile">;

/** Parâmetros da consulta ao índice — filtro e paginação são do servidor. */
export interface KolIndexParams {
  search?: string;
  view?: "all" | "unclassified" | "alphaUp" | "researched" | "noTwitter" | "pendingScan";
  tiers?: string[];
  /** Faixas de risco de farm. KOL sem profile conta como `unrated`. */
  risks?: FarmRisk[];
  types?: string[];
  squads?: string[];
  /** `pnl` e `winRate`: maior primeiro; KOL sem valor vai para o fim. */
  sort?: "relevance" | "name" | "wallets" | "tier" | "pnl" | "winRate";
  limit?: number;
  offset?: number;
}

/** Uma página do índice + tudo que a rail precisa. */
export interface KolIndexPage {
  items: KolListItem[];
  total: number;
  counts: {
    byTier: Record<string, number>;
    byType: Record<string, number>;
    bySquad: Record<string, number>;
    /** Por faixa de risco. Ausente num backend anterior à feature. */
    byRisk?: Record<string, number>;
  };
  viewCounts: Record<string, number>;
  /** Todo squad visível ao usuário — do preset e da conta —, ordenado. */
  squads: string[];
  /**
   * `true` para quem não é PRO: KOLs do PRO vêm com cadeado (o que está aberto
   * vem por item, em `locked`/`walletsLocked`).
   */
  walletsLocked?: boolean;
}

/**
 * Patch do override. Chave AUSENTE = não mexe; `null` = volta a herdar do
 * preset. É a mesma convenção do backend — não "normalize" null para undefined.
 */
export type KolOverridePatch = Partial<
  Pick<
    KolOverrideEntry,
    | "name"
    | "relevance"
    | "types"
    | "squads"
    | "twitter"
    | "notes"
    | "avatar"
    | "walletsAdded"
    | "walletsRemoved"
    | "dismissedSidewallets"
  > & {
    deleted: boolean;
    /** Lista EFETIVA desejada — o servidor deriva added/removed contra o preset. */
    wallets: WalletRef[];
  }
>;

/** Campos do preset que o admin edita. */
export type KolPresetPatch = Partial<
  Pick<
    KolPresetEntry,
    | "name"
    | "wallets"
    | "squads"
    | "relevance"
    | "types"
    | "twitter"
    | "telegramHandle"
    | "discordHandle"
    | "fomoHandle"
    | "notes"
    | "avatar"
    | "access"
  >
>;

// ── Usuário logado ───────────────────────────────────────────────────────────

/** Listas viajam como "a,b,c"; vazio some da query. */
function listParam(v?: string[]): string | undefined {
  return v && v.length ? v.join(",") : undefined;
}

/** GET /api/v1/wallet-reader/kols — UMA página, já mesclada e filtrada. */
export async function getKolIndex(params: KolIndexParams = {}): Promise<KolIndexPage> {
  const { data } = await api.get<KolIndexPage>("/api/v1/wallet-reader/kols", {
    params: {
      search: params.search || undefined,
      view: params.view && params.view !== "all" ? params.view : undefined,
      tiers: listParam(params.tiers),
      risks: listParam(params.risks),
      types: listParam(params.types),
      squads: listParam(params.squads),
      sort: params.sort,
      limit: params.limit,
      offset: params.offset,
    },
  });
  return data;
}

/** GET /api/v1/wallet-reader/kols/:kolId — estado efetivo COM as carteiras. */
export async function getKol(kolId: string): Promise<KolState> {
  const { data } = await api.get<KolState>(
    `/api/v1/wallet-reader/kols/${encodeURIComponent(kolId)}`,
  );
  return data;
}

/** PATCH /api/v1/wallet-reader/kols/:kolId — salva as edições da conta. */
export async function patchKolOverride(
  kolId: string,
  patch: KolOverridePatch,
): Promise<KolOverrideEntry> {
  const { data } = await api.patch<KolOverrideEntry>(
    `/api/v1/wallet-reader/kols/${encodeURIComponent(kolId)}`,
    patch,
  );
  return data;
}

/** DELETE /api/v1/wallet-reader/kols/:kolId — descarta as edições da conta. */
export async function deleteKolOverride(kolId: string): Promise<void> {
  await api.delete(`/api/v1/wallet-reader/kols/${encodeURIComponent(kolId)}`);
}

/** POST /api/v1/wallet-reader/kols — cria um KOL só na conta do usuário. */
export async function createCustomKol(input: {
  name: string;
  wallet?: WalletRef;
}): Promise<KolOverrideEntry> {
  const { data } = await api.post<KolOverrideEntry>("/api/v1/wallet-reader/kols", input);
  return data;
}

/** KOL como sai no export (estado efetivo, sem avatar). */
export interface KolExportEntry {
  id: string;
  name: string;
  relevance: number;
  tier: string;
  types: string[];
  squads: string[];
  twitter: string;
  notes: string;
  wallets: WalletRef[];
  walletCount: number;
  isCustom: boolean;
}

/**
 * GET /api/v1/wallet-reader/kols/backup — export do RECORTE da tela (mesmos
 * filtros da listagem): `kols` = estado dos KOLs filtrados; `overrides` =
 * as edições da conta desses KOLs (é o que o "Import backup" restaura).
 */
export async function exportKolBackup(params: KolIndexParams = {}): Promise<{
  version: 1;
  exportedAt: string;
  kols: KolExportEntry[];
  overrides: Record<string, KolOverridePatch>;
  customIds: string[];
}> {
  const { data } = await api.get("/api/v1/wallet-reader/kols/backup", {
    params: sliceQuery(params),
  });
  return data;
}

/**
 * Recorte da tela, sem paginação: o export e a seleção usam o mesmo DTO de
 * consulta da listagem no backend (sem isto o filtro de risco aplicado na
 * tela ficaria de fora).
 */
function sliceQuery(params: KolIndexParams) {
  return {
    search: params.search || undefined,
    view: params.view && params.view !== "all" ? params.view : undefined,
    tiers: listParam(params.tiers),
    risks: listParam(params.risks),
    types: listParam(params.types),
    squads: listParam(params.squads),
    sort: params.sort,
  };
}

/** Carteiras de um KOL na seleção em massa. */
export interface KolSelectionEntry {
  id: string;
  name: string;
  squads: string[];
  wallets: WalletRef[];
}

export interface KolSelection {
  kols: KolSelectionEntry[];
  /** Endereços distintos do recorte. */
  walletCount: number;
}

/**
 * GET /api/v1/wallet-reader/kols/wallets — as carteiras do recorte da tela,
 * para o "Select all in this filter". Recorte grande demais volta 422 com a
 * mensagem para a tela.
 *
 * Servidor ainda sem a rota (404): usa o export.
 */
export async function getKolSelection(params: KolIndexParams = {}): Promise<KolSelection> {
  try {
    const { data } = await api.get<KolSelection>("/api/v1/wallet-reader/kols/wallets", {
      params: sliceQuery(params),
    });
    return data;
  } catch (e) {
    if (!isAxiosError(e) || e.response?.status !== 404) throw e;
    const backup = await exportKolBackup(params);
    const kols = (backup.kols ?? []).map((k) => ({
      id: k.id,
      name: k.name,
      squads: k.squads ?? [],
      wallets: k.wallets ?? [],
    }));
    const walletCount = new Set(kols.flatMap((k) => k.wallets.map((w) => w.address))).size;
    return { kols, walletCount };
  }
}

/** DELETE /api/v1/wallet-reader/kols — apaga TODAS as edições da conta. */
export async function resetKolAccount(): Promise<void> {
  await api.delete("/api/v1/wallet-reader/kols");
}

/**
 * POST /api/v1/wallet-reader/kols/import — restaura um backup (1 chamada).
 *
 * `groups` só existe em arquivos ANTERIORES à unificação squad/grupo; o backend
 * usa a tabela para traduzir os ids de `fnfGroups` em nomes de squad. Arquivos
 * novos não trazem nem um nem outro.
 */
export async function importKolBackup(
  input: KolImportPayload,
): Promise<{ imported: number; skipped?: number }> {
  const { data } = await api.post<{ imported: number; skipped?: number }>(
    "/api/v1/wallet-reader/kols/import",
    input,
  );
  return data;
}

// ── Squads da conta ──────────────────────────────────────────────────────────
//
// Squad não é entidade: é um nome na lista do override. Marcar um KOL num squad
// é um PATCH nele — não há rota de criação. Aqui ficam só as duas operações que
// varrem a conta inteira e que o cliente não faria numa requisição só.

/** PATCH /api/v1/wallet-reader/squads — renomeia em todos os KOLs da conta. */
export async function renameKolSquad(from: string, to: string): Promise<{ updated: number }> {
  const { data } = await api.patch<{ updated: number }>("/api/v1/wallet-reader/squads", {
    from,
    to,
  });
  return data;
}

/** DELETE /api/v1/wallet-reader/squads/:name — tira de todos os KOLs da conta. */
export async function deleteKolSquad(name: string): Promise<{ updated: number }> {
  const { data } = await api.delete<{ updated: number }>(
    `/api/v1/wallet-reader/squads/${encodeURIComponent(name)}`,
  );
  return data;
}

// ── Preset global (ADMIN) ────────────────────────────────────────────────────

/** Uma página do preset como o admin vê. */
export interface KolPresetAdminPage {
  items: KolPresetListItem[];
  total: number;
}

/**
 * GET /api/v1/wallet-reader/admin/kols — UMA página do preset (com os removidos).
 * A busca roda no banco; por nome ela usa o índice trgm de `KolPreset.name`.
 */
export async function getKolPresetAdmin(params: {
  search?: string;
  /** Só os liberados (FREE) ou só os do PRO; ausente = todos. */
  access?: KolAccess;
  limit?: number;
  offset?: number;
} = {}): Promise<KolPresetAdminPage> {
  const { data } = await api.get<KolPresetAdminPage>("/api/v1/wallet-reader/admin/kols", {
    params: {
      search: params.search || undefined,
      access: params.access,
      limit: params.limit,
      offset: params.offset,
    },
  });
  return data;
}

/** GET /api/v1/wallet-reader/admin/kols/:id — o KOL COM as carteiras (editor). */
export async function getKolPresetOne(id: string): Promise<KolPresetAdminEntry> {
  const { data } = await api.get<KolPresetAdminEntry>(
    `/api/v1/wallet-reader/admin/kols/${encodeURIComponent(id)}`,
  );
  return data;
}

/** POST /api/v1/wallet-reader/admin/kols — adiciona ao preset (todos veem). */
export async function createKolPreset(
  input: KolPresetPatch & { name: string },
): Promise<KolPresetEntry> {
  const { data } = await api.post<KolPresetEntry>("/api/v1/wallet-reader/admin/kols", input);
  return data;
}

/** PATCH /api/v1/wallet-reader/admin/kols/:id */
export async function updateKolPreset(
  id: string,
  patch: KolPresetPatch,
): Promise<KolPresetEntry> {
  const { data } = await api.patch<KolPresetEntry>(
    `/api/v1/wallet-reader/admin/kols/${encodeURIComponent(id)}`,
    patch,
  );
  return data;
}

/** DELETE /api/v1/wallet-reader/admin/kols/:id — soft delete no preset. */
export async function deleteKolPreset(id: string): Promise<void> {
  await api.delete(`/api/v1/wallet-reader/admin/kols/${encodeURIComponent(id)}`);
}

/** POST /api/v1/wallet-reader/admin/kols/:id/restore */
export async function restoreKolPreset(id: string): Promise<void> {
  await api.post(`/api/v1/wallet-reader/admin/kols/${encodeURIComponent(id)}/restore`);
}

// ── Varredura de sidewallets ─────────────────────────────────────────────────

/** GET /api/v1/wallet-reader/scans — RESUMO de todos (sem as evidências). */
export async function getScans(): Promise<Record<string, ScanSummary>> {
  const { data } = await api.get<{ scans?: Record<string, ScanSummary> }>(
    "/api/v1/wallet-reader/scans",
  );
  return data.scans ?? {};
}

/**
 * GET /api/v1/wallet-reader/scans/:kolId — as varreduras do KOL, uma por
 * carteira já varrida, com as evidências. Sob demanda (o modal abriu).
 */
export async function getScansOf(kolId: string): Promise<ScanResult[]> {
  const { data } = await api.get<ScanResult[]>(
    `/api/v1/wallet-reader/scans/${encodeURIComponent(kolId)}`,
  );
  return data;
}

/**
 * POST /api/v1/wallet-reader/scan/:kolId — varre UMA carteira do KOL.
 *
 * `wallet` é o endereço escolhido (sem ele, a primeira do KOL). Responde NA
 * HORA: devolve o scan em cache se ainda vale, senão volta como `queued` e o
 * resultado chega depois pelo socket (`scan:update`).
 */
export async function requestScan(
  kolId: string,
  wallet?: string,
  force = false,
): Promise<ScanResult> {
  const { data } = await api.post<ScanResult>(
    `/api/v1/wallet-reader/scan/${encodeURIComponent(kolId)}`,
    undefined,
    { params: { wallet: wallet || undefined, force: force ? 1 : undefined } },
  );
  return data;
}
