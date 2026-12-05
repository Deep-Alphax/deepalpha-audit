"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { RefreshCw, Search, ShieldAlert, Users, Wallet } from "lucide-react";

import { cn } from "@/lib/cn";
import { getApiErrorMessage, isUnauthorizedError } from "@/lib/api/client";
import {
  LEADERBOARD_CHAINS,
  type LeaderboardChain,
  type LeaderboardTrader,
  type LeaderboardTraderSort,
  type LeaderboardWallet,
  type LeaderboardWalletSort,
} from "@/lib/api/leaderboard";
import {
  useLeaderboardOverview,
  useLeaderboardTraders,
  useLeaderboardWallets,
} from "@/lib/leaderboard/useLeaderboard";
import { FARM_RISK, formatAsOf, type KolTierId } from "@/lib/walletReader/profile";
import { addressKey, type SelectedWallet } from "@/lib/walletReader/exportWallets";
import { Topbar } from "@/components/home/Topbar";
import { KolsTabs } from "@/components/walletReader/KolsTabs";
import { WalletSelectionBar } from "@/components/walletReader/WalletSelectionBar";
import { ProLock } from "@/components/plans/ProLock";
import { Skeleton } from "@/components/ui/Skeleton";
import {
  CHAIN_LABEL,
  ChainBadge,
  FilterChip,
  TIERS_DESC,
  shortAddress,
  tierSpec,
} from "@/components/leaderboard/LeaderboardParts";
import { TradersTable, type TraderSelection } from "@/components/leaderboard/TradersTable";
import { WalletsTable } from "@/components/leaderboard/WalletsTable";
import { LeaderboardKolModal } from "@/components/leaderboard/LeaderboardKolModal";

/** Mesmo degradê do título do Deep Ranking (Figma 1463:13478). */
const TITLE_GRADIENT =
  "linear-gradient(90deg, #ffffff 0%, var(--color-principal-12) 45%, var(--color-principal-9) 75%, #e5772e 100%)";

type View = "traders" | "wallets";
type RiskFilter = "all" | "low" | "medium" | "high";

const RISK_CHIPS: Exclude<RiskFilter, "all">[] = ["low", "medium", "high"];

/** "2026-11-28T06:00:00Z" → "Nov 28, 2026, 06:00 UTC". */
function snapshotLabel(takenAt: string): string {
  const d = new Date(takenAt);
  const time = Number.isNaN(d.getTime()) ? "" : `, ${d.toISOString().slice(11, 16)} UTC`;
  return formatAsOf(Number.isNaN(d.getTime()) ? takenAt : d.toISOString()) + time;
}

/** Remove duplicatas por chave (paginação por offset pode repetir em empate). */
function uniqueBy<T>(list: T[], key: (x: T) => string): T[] {
  const seen = new Set<string>();
  return list.filter((x) => {
    const k = key(x);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * Leaderboard: aba da área de KOLs entre KOLs e Deep Ranking. A leitura
 * on-chain do radar numa tabela ranqueada, atualizada uma vez por dia (foto do
 * coletor). Traders agrupa as wallets de cada pessoa; Wallets mostra cada
 * endereço. Filtros, ordenação e paginação são do servidor.
 *
 * O selo mostra o nível do ÍNDICE; quando o radar sugere outro, aparece uma
 * seta. Só o admin muda nível — esta tela não escreve nada.
 *
 * Rolagem de PÁGINA nativa (decisão 2026-09-22: ScrollArea só em painéis).
 */
export function LeaderboardScreen() {
  const overview = useLeaderboardOverview();
  const snapshot = overview.data?.snapshot ?? null;
  // Até a resposta chegar, ninguém seleciona: o cadeado é do servidor.
  const walletsLocked = overview.data?.walletsLocked ?? true;

  const [view, setView] = useState<View>("traders");
  const [tier, setTier] = useState<KolTierId | "all">("all");
  const [chain, setChain] = useState<LeaderboardChain | "all">("all");
  const [risk, setRisk] = useState<RiskFilter>("all");
  const [onlyIndex, setOnlyIndex] = useState(false);
  const [traderSort, setTraderSort] = useState<LeaderboardTraderSort>("rank");
  const [walletSort, setWalletSort] = useState<LeaderboardWalletSort>("pnl30");
  const [openHandle, setOpenHandle] = useState<string | null>(null);
  const [openKolId, setOpenKolId] = useState<string | null>(null);
  // Chave = endereço (`addressKey`): a mesma wallet marcada pelo trader e pela
  // aba Wallets é uma só.
  const [selected, setSelected] = useState<Map<string, SelectedWallet>>(() => new Map());

  // Busca com debounce: cada tecla seria uma consulta ao servidor.
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setSearch(searchInput.trim().replace(/^@/, "")), 300);
    return () => clearTimeout(t);
  }, [searchInput]);

  /** Trocar filtro/ordenação fecha a linha aberta (ela pode sair da lista). */
  const filterTo = <T,>(setter: (v: T) => void) => (v: T) => {
    setter(v);
    setOpenHandle(null);
  };

  const tiers = useMemo(() => (tier === "all" ? [] : [tier]), [tier]);
  const traderParams = useMemo(
    () => ({
      tiers,
      chain: chain === "all" ? undefined : chain,
      risk: risk === "all" ? undefined : risk,
      inIndex: onlyIndex || undefined,
      search: search || undefined,
      sort: traderSort,
    }),
    [tiers, chain, risk, onlyIndex, search, traderSort],
  );
  const walletParams = useMemo(
    () => ({
      tiers,
      chain: chain === "all" ? undefined : chain,
      search: search || undefined,
      sort: walletSort,
    }),
    [tiers, chain, search, walletSort],
  );

  const traders = useLeaderboardTraders(traderParams, !!snapshot && view === "traders");
  const wallets = useLeaderboardWallets(
    walletParams,
    !!snapshot && view === "wallets" && !walletsLocked,
  );

  const traderRows = useMemo(
    () => uniqueBy(traders.data?.pages.flatMap((p) => p.rows) ?? [], (r) => r.handle),
    [traders.data],
  );
  const walletRows = useMemo(
    () =>
      uniqueBy(wallets.data?.pages.flatMap((p) => p.rows) ?? [], (w) => `${w.chain}:${w.address}`),
    [wallets.data],
  );
  const walletsTabLocked = walletsLocked || wallets.data?.pages[0]?.locked === true;

  const isT = view === "traders";
  const active = isT ? traders : wallets;
  const total = active.data?.pages[0]?.total ?? 0;
  const shown = isT ? traderRows.length : walletRows.length;
  const tableLoading = active.isPending || active.isPlaceholderData;

  // Rolagem infinita: a sentinela no fim da tabela pede a próxima página antes
  // de o usuário chegar ao fim (600px de folga). Recria o observer quando a
  // página chega, para disparar de novo se a sentinela continuar à vista.
  const sentinel = useRef<HTMLDivElement | null>(null);
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = active;
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !hasNextPage || isFetchingNextPage) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) void fetchNextPage();
      },
      { rootMargin: "600px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage, view]);

  // ── Seleção ────────────────────────────────────────────────────────────────

  const traderSelection = (row: LeaderboardTrader): TraderSelection => {
    if (row.wallets.length === 0) return "none";
    const n = row.wallets.filter((a) => selected.has(addressKey(a))).length;
    return n === 0 ? "none" : n === row.wallets.length ? "all" : "some";
  };

  /** Marca (ou desmarca, se todas já estão) as wallets da pessoa. */
  const toggleTrader = (row: LeaderboardTrader) => {
    const group = tierSpec(row.tier).label;
    setSelected((prev) => {
      const next = new Map(prev);
      const all = row.wallets.every((a) => next.has(addressKey(a)));
      for (const address of row.wallets) {
        const k = addressKey(address);
        if (all) next.delete(k);
        else if (!next.has(k)) {
          next.set(k, {
            kolId: row.kol?.id ?? `lb:${row.handle}`,
            address,
            name: row.name,
            squads: [group],
          });
        }
      }
      return next;
    });
  };

  const toggleWallet = (w: LeaderboardWallet) => {
    setSelected((prev) => {
      const next = new Map(prev);
      const k = addressKey(w.address);
      if (next.has(k)) next.delete(k);
      else {
        next.set(k, {
          kolId: w.owner?.kolId ?? `lb:${w.owner?.handle ?? w.address}`,
          address: w.address,
          name: w.owner?.name ?? shortAddress(w.address),
          squads: w.owner ? [tierSpec(w.owner.tier).label] : [],
        });
      }
      return next;
    });
  };

  // O modal do KOL marca carteiras na MESMA seleção desta tela.
  const isSelectedInModal = (_kolId: string, address: string) => selected.has(addressKey(address));
  const toggleFromModal = (
    kolId: string,
    w: { name: string; address: string },
    squads: string[] = [],
  ) => {
    setSelected((prev) => {
      const next = new Map(prev);
      const k = addressKey(w.address);
      if (next.has(k)) next.delete(k);
      else next.set(k, { kolId, address: w.address, name: w.name, squads });
      return next;
    });
  };

  /** Setas do modal: percorre os traders carregados que estão no índice. */
  const kolIds = useMemo(
    () => Array.from(new Set(traderRows.flatMap((r) => (r.kol ? [r.kol.id] : [])))),
    [traderRows],
  );
  const stepProfile = (dir: 1 | -1) => {
    if (!openKolId || kolIds.length === 0) return;
    let i = kolIds.indexOf(openKolId);
    if (i === -1) i = 0;
    setOpenKolId(kolIds[(i + dir + kolIds.length) % kolIds.length]);
  };

  const empty = search
    ? `Nothing matches "${search}".`
    : "Nothing matches these filters.";

  const tiersCount = overview.data?.tiers ?? {};

  return (
    <div className="flex min-h-dvh flex-col bg-gray-1">
      <Topbar />

      <main className="mx-auto flex w-full max-w-[1400px] flex-1 flex-col">
        {/* Abas + data da foto */}
        <header className="flex flex-wrap items-center justify-between gap-x-5 gap-y-2.5 border-b border-gray-6 px-6 pt-4">
          <KolsTabs />
          <span className="mb-2 inline-flex items-center gap-1.5 rounded-[32px] border border-gray-6 bg-gray-2 px-3 py-1 text-xs text-gray-11">
            <RefreshCw className="size-3.5" strokeWidth={1.75} aria-hidden />
            {snapshot ? `Updated daily · ${snapshotLabel(snapshot.takenAt)}` : "Updated daily"}
          </span>
        </header>

        {/* Hero */}
        <section className="relative overflow-hidden border-b border-gray-6 px-6 py-8">
          <div
            aria-hidden
            className="pointer-events-none absolute -top-24 left-1/3 size-[420px] rounded-full bg-principal-9/10 blur-3xl"
          />
          <div className="relative flex flex-wrap items-end justify-between gap-6">
            <div className="flex max-w-xl flex-col gap-2">
              <h1
                className="bg-clip-text font-display text-[32px] font-semibold leading-[1.1] tracking-[1px] whitespace-nowrap text-transparent"
                style={{ backgroundImage: TITLE_GRADIENT }}
              >
                Trench Board
              </h1>
              <p className="text-sm leading-[1.5] text-gray-11">
                Ranked by on-chain tier, then score: track record, reach and how safe they are to follow.
              </p>
              <p className="inline-flex w-fit items-center gap-2 rounded-lg border border-principal-7 bg-principal-3 px-3 py-1.5 text-sm font-semibold leading-[1.4] text-principal-11">
                <ShieldAlert className="size-4 shrink-0" strokeWidth={2} aria-hidden />
                Not by last month&apos;s PnL. No trader is a guarantee.
              </p>
            </div>
            <dl className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
              {(
                [
                  ["Traders ranked", snapshot?.traders],
                  ["Wallets read", snapshot?.wallets],
                  ["Super alpha", snapshot ? (tiersCount["super-alpha"] ?? 0) : undefined],
                  ["Alpha", snapshot ? (tiersCount.alpha ?? 0) : undefined],
                ] as const
              ).map(([label, value]) => (
                <div key={label} className="flex flex-col-reverse rounded-lg border border-gray-6 bg-gray-2 px-4 py-3">
                  <dt className="text-xs text-gray-11">{label}</dt>
                  <dd className="text-lg font-semibold tabular-nums text-gray-12">
                    {overview.isLoading ? (
                      <Skeleton className="my-1 h-5 w-12" />
                    ) : value === undefined ? (
                      "—"
                    ) : (
                      value.toLocaleString("en-US")
                    )}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        </section>

        {overview.isError ? (
          <div className="m-6 flex flex-col items-center gap-3 rounded-lg border border-gray-6 bg-gray-2 px-6 py-10 text-center">
            {isUnauthorizedError(overview.error) ? (
              <>
                <p className="text-sm text-gray-11">Your session has expired.</p>
                <Link
                  href="/login"
                  className="rounded-lg bg-principal-9 px-4 py-2 text-sm font-semibold text-gray-1 hover:bg-principal-10"
                >
                  Sign in again
                </Link>
              </>
            ) : (
              <>
                <p className="text-sm text-gray-11">
                  {getApiErrorMessage(overview.error, "Could not load the Trench Board.")}
                </p>
                <button
                  type="button"
                  onClick={() => void overview.refetch()}
                  className="rounded-lg border border-gray-6 bg-gray-3 px-4 py-2 text-sm font-semibold text-gray-12 hover:border-gray-8"
                >
                  Try again
                </button>
              </>
            )}
          </div>
        ) : !overview.isLoading && !snapshot ? (
          <div className="m-6 flex flex-col items-center gap-2 rounded-lg border border-gray-6 bg-gray-2 px-6 py-16 text-center">
            <p className="text-base font-semibold text-gray-12">The first daily reading is on its way</p>
            <p className="max-w-md text-sm text-gray-11">
              The ranking shows up here as soon as the first on-chain snapshot arrives.
            </p>
          </div>
        ) : (
          <>
            {/* Controles */}
            <div className="flex flex-col gap-3 border-b border-gray-6 px-6 py-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div role="group" aria-label="View" className="inline-flex rounded-lg border border-gray-6 bg-gray-2 p-1">
                  {(
                    [
                      ["traders", "Traders", Users],
                      ["wallets", "Wallets", Wallet],
                    ] as const
                  ).map(([v, label, Icon]) => (
                    <button
                      key={v}
                      type="button"
                      aria-pressed={view === v}
                      onClick={() => filterTo(setView)(v)}
                      className={cn(
                        "flex h-8 items-center gap-1.5 rounded-md px-4 text-sm font-medium transition-colors",
                        view === v ? "bg-gray-4 text-gray-12" : "text-gray-11 hover:text-gray-12",
                      )}
                    >
                      <Icon className="size-4" strokeWidth={1.75} aria-hidden /> {label}
                    </button>
                  ))}
                </div>
                <div className="flex flex-wrap items-center gap-2.5">
                  {isT && (
                    <label className="flex cursor-pointer items-center gap-2 text-sm text-gray-11">
                      <input
                        type="checkbox"
                        checked={onlyIndex}
                        onChange={(e) => filterTo(setOnlyIndex)(e.target.checked)}
                        className="accent-[var(--color-principal-9)]"
                      />
                      Only KOL index
                    </label>
                  )}
                  <div className="relative">
                    <Search
                      className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-gray-11"
                      strokeWidth={1.75}
                      aria-hidden
                    />
                    <input
                      type="search"
                      value={searchInput}
                      onChange={(e) => setSearchInput(e.target.value)}
                      placeholder={isT ? "Search trader..." : "Search wallet or owner..."}
                      aria-label={isT ? "Search trader" : "Search wallet or owner"}
                      maxLength={60}
                      className="h-9 w-full rounded-lg border border-gray-6 bg-transparent pr-3 pl-9 text-sm text-gray-12 outline-none placeholder:text-gray-11 focus-visible:border-secundaria-11/60 sm:w-[240px]"
                    />
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <FilterChip label="All tiers" active={tier === "all"} onClick={() => filterTo(setTier)("all")} />
                {TIERS_DESC.map((t) => (
                  <FilterChip
                    key={t.id}
                    label={t.label}
                    active={tier === t.id}
                    onClick={() => filterTo(setTier)(t.id as KolTierId)}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element -- emblema do nível */}
                    <img src={t.emblem} alt="" width={16} height={16} className="size-4 object-contain" />
                  </FilterChip>
                ))}
                <span aria-hidden className="mx-1 h-5 w-px bg-gray-6" />
                <FilterChip label="All chains" active={chain === "all"} onClick={() => filterTo(setChain)("all")} />
                {LEADERBOARD_CHAINS.map((c) => (
                  <FilterChip
                    key={c}
                    label={CHAIN_LABEL[c]}
                    active={chain === c}
                    onClick={() => filterTo(setChain)(c)}
                  >
                    <ChainBadge chain={c} decorative />
                  </FilterChip>
                ))}
                {isT && (
                  <>
                    <span aria-hidden className="mx-1 h-5 w-px bg-gray-6" />
                    <FilterChip label="Any risk" active={risk === "all"} onClick={() => filterTo(setRisk)("all")} />
                    {RISK_CHIPS.map((r) => (
                      <FilterChip
                        key={r}
                        label={`${FARM_RISK[r].label} risk`}
                        active={risk === r}
                        onClick={() => filterTo(setRisk)(r)}
                      />
                    ))}
                  </>
                )}
              </div>
            </div>

            {isT ? (
              <TradersTable
                rows={traderRows}
                loading={overview.isLoading || tableLoading}
                empty={empty}
                sort={traderSort}
                onSort={filterTo(setTraderSort)}
                openHandle={openHandle}
                onToggleOpen={(h) => setOpenHandle((cur) => (cur === h ? null : h))}
                selectable={!walletsLocked}
                selectionOf={traderSelection}
                onToggleSelect={toggleTrader}
                onOpenProfile={setOpenKolId}
              />
            ) : walletsTabLocked ? (
              <div className="px-6 py-8">
                {/* O mesmo bloqueio do perfil do KOL: o servidor nem manda os endereços. */}
                <ProLock
                  title={
                    snapshot?.wallets
                      ? `See the ${snapshot.wallets.toLocaleString("en-US")} wallets on the Trench Board`
                      : "See the wallets on the Trench Board"
                  }
                  detail="Wallets, sidewallets and copytraders are part of the Pro plan."
                />
              </div>
            ) : (
              <WalletsTable
                rows={walletRows}
                loading={overview.isLoading || tableLoading}
                empty={empty}
                sort={walletSort}
                onSort={filterTo(setWalletSort)}
                isSelected={(w) => selected.has(addressKey(w.address))}
                onToggleSelect={toggleWallet}
              />
            )}

            {active.isError && !tableLoading && (
              <div className="flex items-center justify-center gap-3 px-6 py-4 text-sm text-gray-11">
                {getApiErrorMessage(active.error, "Could not load this page.")}
                <button
                  type="button"
                  onClick={() => void active.refetch()}
                  className="rounded-lg border border-gray-6 bg-gray-3 px-3 py-1.5 text-sm font-semibold text-gray-12 hover:border-gray-8"
                >
                  Try again
                </button>
              </div>
            )}

            {!(view === "wallets" && walletsTabLocked) && !tableLoading && total > 0 && (
              <>
                {/* Próxima página chegando: linhas fantasmas no formato da tabela. */}
                {isFetchingNextPage && (
                  <div className="flex flex-col gap-2 px-6 py-3" aria-hidden>
                    {Array.from({ length: 4 }).map((_, i) => (
                      <Skeleton key={i} className="h-12 w-full rounded-lg" />
                    ))}
                  </div>
                )}
                {/* Sentinela da rolagem infinita: só existe enquanto houver mais. */}
                {hasNextPage && <div ref={sentinel} data-testid="leaderboard-sentinel" className="h-px" />}
                <div className="px-6 py-4 text-xs text-gray-11">
                  Showing {shown.toLocaleString("en-US")} of {total.toLocaleString("en-US")}
                </div>
              </>
            )}
          </>
        )}
      </main>

      {/* Quem não vê carteiras não seleciona nem exporta (a seleção nem existe). */}
      {!walletsLocked && (
        <div className="sticky bottom-0 z-40">
          <WalletSelectionBar selected={selected.values()} onClear={() => setSelected(new Map())} />
        </div>
      )}

      {openKolId && (
        <LeaderboardKolModal
          key={openKolId}
          id={openKolId}
          onClose={() => setOpenKolId(null)}
          onStep={stepProfile}
          onOpenKol={setOpenKolId}
          isSelected={isSelectedInModal}
          toggleSelect={toggleFromModal}
        />
      )}
    </div>
  );
}
