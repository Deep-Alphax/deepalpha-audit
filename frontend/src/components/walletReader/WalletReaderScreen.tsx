"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  Download,
  FileSearch,
  LayoutGrid,
  Pin,
  Plus,
  QrCode,
  Search,
  SlidersHorizontal,
  SquareCheck,
  Star,
  Upload,
  Users,
  X,
} from "lucide-react";

import { Topbar } from "@/components/home/Topbar";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/Select";
import { ScrollArea } from "@/components/ui/ScrollArea";
import { KolsTabs } from "@/components/walletReader/KolsTabs";
import { KolCardSkeleton, SkeletonGroup } from "@/components/ui/Skeleton";
import { cn } from "@/lib/cn";
import { useKolIndex } from "@/lib/walletReader/useKolIndex";
import { KolProfileModal } from "@/components/walletReader/KolProfileModal";
import { SquadsManagerModal } from "@/components/walletReader/SquadsManagerModal";
import { AddKolModal } from "@/components/walletReader/AddKolModal";
import { KolCard, LockedKolCard } from "@/components/walletReader/KolCard";
import { KOL_TIERS, KOL_TYPES } from "@/lib/walletReader/types";
import { FARM_RISK, FARM_RISK_ORDER, RISK_NAME, type FarmRisk } from "@/lib/walletReader/profile";
import type { KolIndexParams } from "@/lib/api/walletReader";
import { getApiErrorMessage } from "@/lib/api/client";
import { backupFilename, KolBackupError, parseKolBackup } from "@/lib/walletReader/backup";
import {
  SELECT_ALL_CONFIRM_ABOVE,
  countDistinctWallets,
  downloadFile,
  type SelectedWallet,
} from "@/lib/walletReader/exportWallets";
import { WalletSelectionBar } from "@/components/walletReader/WalletSelectionBar";
import toast from "react-hot-toast";

type SortMode = "relevance" | "name" | "wallets" | "tier" | "pnl" | "winRate";

const SORT_OPTIONS: { value: SortMode; label: string }[] = [
  { value: "relevance", label: "Relevance ↓" },
  { value: "name", label: "Name A–Z" },
  { value: "wallets", label: "Wallet count ↓" },
  { value: "tier", label: "Level ↓" },
  // Dados do radar: maior primeiro; KOL sem leitura vai para o fim (servidor).
  { value: "pnl", label: "30D PnL ↓" },
  { value: "winRate", label: "Win rate ↓" },
];

/** Ícone do X (Twitter) — a lucide não traz o mark novo; SVG inline do logo oficial. */
function XIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden className={className}>
      <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231 5.45-6.231Zm-1.161 17.52h1.833L7.084 4.126H5.117l11.966 15.644Z" />
    </svg>
  );
}

/** Recortes rápidos da rail (exclusivos entre si). */
type ViewId = "all" | "unclassified" | "alphaUp" | "researched" | "noTwitter" | "pendingScan";

const QUICK_VIEWS: { id: ViewId; label: string; Icon: (p: { className?: string }) => React.ReactElement }[] = [
  { id: "all", label: "All", Icon: (p) => <LayoutGrid {...p} strokeWidth={1.75} /> },
  { id: "unclassified", label: "Unclassified", Icon: (p) => <Pin {...p} strokeWidth={1.75} /> },
  { id: "alphaUp", label: "Alpha & above", Icon: (p) => <Star {...p} strokeWidth={1.75} /> },
  // Só quem já tem due diligence escrita (`profile.research`).
  { id: "researched", label: "Researched", Icon: (p) => <FileSearch {...p} strokeWidth={1.75} /> },
  { id: "noTwitter", label: "No Twitter", Icon: (p) => <XIcon {...p} /> },
  { id: "pendingScan", label: "Scan pending", Icon: (p) => <QrCode {...p} strokeWidth={1.75} /> },
];

/** Item de recorte rápido da rail (ícone em caixa + rótulo + contagem). */
function QuickView({
  label,
  count,
  active,
  onClick,
  children,
}: {
  label: string;
  count: number;
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "flex w-full items-center gap-3 rounded-lg border py-1 pl-1 pr-2 transition-colors",
        active
          ? "border-principal-8 bg-principal-3"
          : "border-transparent hover:bg-gray-2",
      )}
    >
      <span
        className={cn(
          "flex size-6 shrink-0 items-center justify-center rounded border",
          active
            ? "border-principal-8 bg-principal-5 text-principal-12"
            : "border-gray-6 bg-gray-3 text-gray-11",
        )}
      >
        {children}
      </span>
      <span
        className={cn(
          "min-w-0 flex-1 truncate text-left text-xs",
          active ? "text-gray-12" : "text-gray-11",
        )}
      >
        {label}
      </span>
      <span className="shrink-0 text-xs tabular-nums text-principal-11">{count}</span>
    </button>
  );
}

/** Seção recolhível de filtros da rail. */
function FilterSection({
  title,
  defaultOpen = true,
  children,
}: {
  title: string;
  defaultOpen?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="border-b border-gray-6">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center justify-between px-3 py-2 text-sm text-gray-11 transition-colors hover:text-gray-12"
      >
        {title}
        <ChevronDown
          className={cn("size-5 shrink-0 transition-transform", open ? "rotate-0" : "-rotate-90")}
          strokeWidth={1.75}
        />
      </button>
      {open && <div className="pb-2">{children}</div>}
    </div>
  );
}

/** Linha de checkbox da rail (rótulo + contagem). */
function FilterCheck({
  label,
  count,
  checked,
  onChange,
}: {
  label: string;
  count: number;
  checked: boolean;
  onChange: () => void;
}) {
  return (
    <label className="flex cursor-pointer items-center justify-between gap-2 px-3 py-2">
      <span className="flex min-w-0 items-center gap-2">
        <input type="checkbox" checked={checked} onChange={onChange} className="peer sr-only" />
        <span
          className={cn(
            "flex size-5 shrink-0 items-center justify-center rounded border transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-secundaria-11/40",
            checked ? "border-principal-9 bg-principal-9 text-gray-1" : "border-gray-6",
          )}
        >
          {checked && <Check className="size-3.5" strokeWidth={3} />}
        </span>
        <span className={cn("min-w-0 truncate text-sm", checked ? "text-gray-12" : "text-gray-11")}>
          {label}
        </span>
      </span>
      <span className="shrink-0 text-xs tabular-nums text-principal-11">{count}</span>
    </label>
  );
}

/**
 * KOLs (ex-Wallet Reader) — node Figma 833:16987: app-shell de altura total com
 * Topbar + rail de filtros (203px) + área principal (cabeçalho com contagem,
 * busca e CTA + grade de cards). Índice, filtros e contagens vêm paginados do
 * servidor (`useKolIndex`); a rail só desenha as facetas que ele devolveu.
 */
export function WalletReaderScreen() {
  const [openId, setOpenId] = useState<string | null>(null);
  const [squadsOpen, setSquadsOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  // Chave kolId|address. `squads` viaja junto porque a tela não carrega mais o
  // KOL inteiro — só a página que está mostrando.
  const [selected, setSelected] = useState<Map<string, SelectedWallet>>(() => new Map());
  const importRef = useRef<HTMLInputElement | null>(null);

  // Busca com debounce: cada tecla agora seria uma consulta ao servidor.
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setSearch(searchInput.trim()), 300);
    return () => clearTimeout(t);
  }, [searchInput]);

  const [view, setView] = useState<ViewId>("all");
  const [sort, setSort] = useState<SortMode>("relevance");
  const [tiers, setTiers] = useState<Set<string>>(() => new Set());
  const [risks, setRisks] = useState<Set<string>>(() => new Set());
  const [types, setTypes] = useState<Set<string>>(() => new Set());
  const [squadsF, setSquadsF] = useState<Set<string>>(() => new Set());

  // Os filtros viram a CHAVE da query — trocar um refaz a consulta no servidor.
  const params = useMemo<KolIndexParams>(
    () => ({
      search,
      view,
      sort,
      tiers: Array.from(tiers).sort(),
      // O Set só recebe ids de `FARM_RISK_ORDER` (os checkboxes da faceta).
      risks: (Array.from(risks) as FarmRisk[]).sort(),
      types: Array.from(types).sort(),
      squads: Array.from(squadsF).sort(),
    }),
    [search, view, sort, tiers, risks, types, squadsF],
  );

  const index = useKolIndex(params);
  const {
    loaded,
    refreshing,
    items,
    total,
    counts,
    viewCounts,
    squads,
    hasNextPage,
    isFetchingNextPage,
    fetchNextPage,
    addKol,
    exportBackup,
    selectionWallets,
    importBackup,
    importing,
    reset,
    walletsLocked,
  } = index;

  const toggle = (set: Set<string>, setter: (s: Set<string>) => void, key: string) => {
    const next = new Set(set);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setter(next);
  };

  // Rolagem infinita: o servidor pagina, a tela pede a próxima ao chegar no fim.
  const sentinel = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !hasNextPage) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && !isFetchingNextPage) void fetchNextPage();
      },
      { rootMargin: "600px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);

  const isSelected = (kolId: string, address: string) => selected.has(kolId + "|" + address);
  const toggleSelect = (
    kolId: string,
    w: { name: string; address: string },
    squadsOf: string[] = [],
  ) => {
    setSelected((prev) => {
      const next = new Map(prev);
      const key = kolId + "|" + w.address;
      if (next.has(key)) next.delete(key);
      else next.set(key, { kolId, address: w.address, name: w.name, squads: squadsOf });
      return next;
    });
  };

  const stepProfile = (dir: 1 | -1) => {
    // card com cadeado não abre: as setas do perfil pulam por cima dele
    const ids = items.filter((s) => !s.locked).map((s) => s.id);
    if (!openId || ids.length === 0) return;
    let i = ids.indexOf(openId);
    if (i === -1) i = 0;
    setOpenId(ids[(i + dir + ids.length) % ids.length]);
  };

  /**
   * Marca TODAS as carteiras do recorte atual, pela rota de seleção (com os
   * filtros da tela): a grade só tem a página que está mostrando, e os
   * endereços nem vêm na listagem.
   */
  const [selectingAll, setSelectingAll] = useState(false);
  const onSelectAllInFilter = async () => {
    setSelectingAll(true);
    try {
      const selection = await selectionWallets(params);
      const picked: SelectedWallet[] = [];
      for (const k of selection.kols ?? []) {
        for (const w of k.wallets ?? []) {
          picked.push({ kolId: k.id, address: w.address, name: w.name, squads: k.squads ?? [] });
        }
      }
      const n = countDistinctWallets(picked);
      if (n === 0) {
        toast.error("No wallets in the current filters.");
        return;
      }
      if (
        n > SELECT_ALL_CONFIRM_ABOVE &&
        !window.confirm(`Select ${n.toLocaleString("en-US")} wallets from the current filters?`)
      )
        return;
      setSelected((prev) => {
        const next = new Map(prev);
        for (const p of picked) next.set(p.kolId + "|" + p.address, p);
        return next;
      });
      toast.success(`Selected ${n.toLocaleString("en-US")} wallet${n !== 1 ? "s" : ""}.`);
    } catch (e) {
      toast.error(getApiErrorMessage(e, "Could not load the wallets of these filters."));
    } finally {
      setSelectingAll(false);
    }
  };

  const [exporting, setExporting] = useState(false);
  const onExport = async () => {
    setExporting(true);
    try {
      // Exporta as edições da conta no recorte da tela: os KOLs que ela
      // criou e o que mudou nos outros. É o que o "Import backup" restaura.
      const backup = await exportBackup(params);
      const ids = new Set([
        ...(backup.kols ?? []).map((k) => k.id),
        ...Object.keys(backup.overrides ?? {}),
      ]);
      const n = ids.size;
      if (n === 0) {
        toast.error("Nothing to export: no edits in the current filters.");
        return;
      }
      downloadFile(backupFilename(), JSON.stringify(backup, null, 2), "application/json");
      toast.success(`Exported ${n} KOL${n !== 1 ? "s" : ""}.`);
    } catch (e) {
      toast.error(getApiErrorMessage(e, "Could not export the backup."));
    } finally {
      setExporting(false);
    }
  };

  const onImportFile = async (file: File | undefined) => {
    if (!file) return;
    let payload: ReturnType<typeof parseKolBackup>;
    try {
      payload = parseKolBackup(await file.text());
    } catch (e) {
      toast.error(e instanceof KolBackupError ? e.message : "Could not read this file.");
      return;
    }
    if (payload.overrides.length === 0) {
      toast.error("This file has no KOLs to import.");
      return;
    }
    const { imported, skipped, failed } = await importBackup(payload);
    if (failed) return; // o hook já avisou o motivo
    const invalid = payload.skipped ? ` ${payload.skipped} invalid entries skipped.` : "";
    if (imported === 0) {
      // Reimportar o próprio export: todos os KOLs já estão no índice.
      toast.success(`All ${skipped} KOLs in this file are already in your index — nothing to change.${invalid}`);
      return;
    }
    const already = skipped ? ` ${skipped} already in your index.` : "";
    toast.success(`Imported ${imported} KOL${imported !== 1 ? "s" : ""}.${already}${invalid}`);
  };

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-gray-1">
      <Topbar />

      <div className="relative flex min-h-0 flex-1">
        {filtersOpen && (
          <button
            type="button"
            aria-label="Close filters"
            onClick={() => setFiltersOpen(false)}
            className="fixed inset-0 z-30 bg-gray-1/70 lg:hidden"
          />
        )}

        {/* O WRAPPER é quem fica fixo/desliza no mobile. O ScrollArea não pode
            ter posição própria: o Radix grava `position: relative` inline na
            raiz e isso vence qualquer classe (ver armadilha 5 no ScrollArea). */}
        <div
          className={cn(
            "z-40 flex w-[203px] shrink-0 flex-col border-r border-gray-6 bg-gray-1 transition-transform max-lg:fixed max-lg:inset-y-0 max-lg:left-0",
            filtersOpen ? "max-lg:translate-x-0" : "max-lg:-translate-x-full",
          )}
        >
        <ScrollArea className="flex min-h-0 flex-1 flex-col" viewportClassName="min-h-0 flex-1">
        <aside className="flex flex-col">
          <div className="flex items-center justify-between border-b border-gray-6 px-3 py-2 lg:hidden">
            <span className="text-sm text-gray-11">Filters</span>
            <button
              type="button"
              onClick={() => setFiltersOpen(false)}
              aria-label="Close filters"
              className="text-gray-11 transition-colors hover:text-gray-12"
            >
              <X className="size-5" strokeWidth={1.75} />
            </button>
          </div>

          <div className="flex flex-col gap-1 border-b border-gray-6 p-3">
            {QUICK_VIEWS.map(({ id, label, Icon }) => (
              <QuickView
                key={id}
                label={label}
                count={viewCounts[id] ?? 0}
                active={view === id}
                onClick={() => setView(id)}
              >
                <Icon className="size-3.5" />
              </QuickView>
            ))}
          </div>

          <FilterSection title="Relevance">
            {KOL_TIERS.slice().reverse().map((t) => (
              <FilterCheck
                key={t.id}
                label={t.label}
                count={counts.byTier[t.id] ?? 0}
                checked={tiers.has(t.id)}
                onChange={() => toggle(tiers, setTiers, t.id)}
              />
            ))}
          </FilterSection>

          {/* Risco de farm (radar). KOL sem leitura conta como "Not rated" —
              nunca como risco baixo. */}
          <FilterSection title={RISK_NAME}>
            {FARM_RISK_ORDER.map((r) => (
              <FilterCheck
                key={r}
                label={FARM_RISK[r].facet}
                count={counts.byRisk[r] ?? 0}
                checked={risks.has(r)}
                onChange={() => toggle(risks, setRisks, r)}
              />
            ))}
          </FilterSection>

          <FilterSection title="Trader type">
            {KOL_TYPES.map((t) => (
              <FilterCheck
                key={t.id}
                label={t.label}
                count={counts.byType[t.id] ?? 0}
                checked={types.has(t.id)}
                onChange={() => toggle(types, setTypes, t.id)}
              />
            ))}
          </FilterSection>

          {/* Uma faceta só: o servidor já devolve em `squads` tanto os do preset
              quanto os que o usuário criou na conta dele. */}
          {squads.length > 0 && (
            <FilterSection title="Squads" defaultOpen={false}>
              {squads.map((s) => (
                <FilterCheck
                  key={s}
                  label={s}
                  count={counts.bySquad[s] ?? 0}
                  checked={squadsF.has(s)}
                  onChange={() => toggle(squadsF, setSquadsF, s)}
                />
              ))}
            </FilterSection>
          )}

          <div className="mt-auto flex flex-col gap-2 border-t border-gray-6 p-3">
            <div className="flex flex-col gap-1 text-xs text-gray-11">
              <span id="kols-sort-label">Sort by</span>
              <Select value={sort} onValueChange={(v) => setSort(v as SortMode)}>
                <SelectTrigger size="sm" aria-labelledby="kols-sort-label">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {SORT_OPTIONS.map((o) => (
                    <SelectItem key={o.value} value={o.value}>
                      {o.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <button
              type="button"
              onClick={() => setSquadsOpen(true)}
              className="flex items-center gap-1.5 rounded-lg border border-gray-6 bg-gray-2 px-3 py-1.5 text-xs font-medium text-gray-12 transition-colors hover:border-gray-8"
            >
              <Users className="size-4" strokeWidth={1.75} /> Squads
            </button>
            <button
              type="button"
              onClick={() => void onExport()}
              disabled={exporting}
              className="flex items-center gap-1.5 rounded-lg border border-gray-6 bg-gray-2 px-3 py-1.5 text-xs font-medium text-gray-11 transition-colors hover:border-gray-8 hover:text-gray-12 disabled:opacity-50"
            >
              <Download className="size-4" strokeWidth={1.75} />{" "}
              {exporting ? "Exporting..." : "Export backup"}
            </button>
            <button
              type="button"
              onClick={() => importRef.current?.click()}
              disabled={importing}
              className="flex items-center gap-1.5 rounded-lg border border-gray-6 bg-gray-2 px-3 py-1.5 text-xs font-medium text-gray-11 transition-colors hover:border-gray-8 hover:text-gray-12 disabled:opacity-50"
            >
              <Upload className="size-4" strokeWidth={1.75} />{" "}
              {importing ? "Importing..." : "Import backup"}
            </button>
            <input
              ref={importRef}
              type="file"
              accept=".json,application/json"
              aria-label="Import backup file"
              className="hidden"
              onChange={(e) => {
                void onImportFile(e.target.files?.[0]);
                e.target.value = "";
              }}
            />
            <button
              type="button"
              onClick={() => {
                if (
                  window.confirm(
                    "This erases ALL edits and groups from YOUR account (the global preset is untouched). Export a backup first. Continue?",
                  )
                )
                  reset();
              }}
              className="rounded-lg border border-gray-6 bg-gray-2 px-3 py-1.5 text-xs font-medium text-gray-11 transition-colors hover:border-vermelho-7 hover:text-vermelho-11"
            >
              Clear edits
            </button>
          </div>
        </aside>
        </ScrollArea>
        </div>

        <main className="flex min-w-0 flex-1 flex-col">
          {/* Figma 1474:58725: abas à esquerda; contagem, busca e CTA à direita. */}
          <header className="flex flex-wrap items-center justify-between gap-x-5 gap-y-2.5 border-b border-gray-6 px-6 py-4">
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => setFiltersOpen(true)}
                aria-label="Open filters"
                className="flex items-center gap-1.5 rounded-lg border border-gray-6 bg-gray-2 px-3 py-1.5 text-sm text-gray-11 transition-colors hover:text-gray-12 lg:hidden"
              >
                <SlidersHorizontal className="size-4" strokeWidth={1.75} /> Filters
              </button>
              <KolsTabs />
            </div>

            <div className="flex flex-wrap items-center gap-x-5 gap-y-2.5">
              <h1 className="text-base text-gray-11 tabular-nums">
                {total.toLocaleString("en-US")} KOLs
              </h1>
              {/* PRO seleciona tudo; quem não é PRO seleciona as carteiras dos
                  KOLs liberados (o servidor só devolve as abertas). */}
              {total > 0 && (!walletsLocked || items.some((s) => !s.locked)) && (
                <button
                  type="button"
                  onClick={() => void onSelectAllInFilter()}
                  disabled={selectingAll}
                  className="flex h-10 items-center gap-1.5 rounded-lg border border-gray-6 bg-gray-2 px-3 text-sm font-medium text-gray-11 transition-colors hover:border-gray-8 hover:text-gray-12 disabled:opacity-50"
                >
                  <SquareCheck className="size-4" strokeWidth={1.75} />
                  {selectingAll ? "Selecting..." : "Select all in this filter"}
                </button>
              )}
              <div className="flex items-center gap-2.5">
                <div className="relative">
                  <Search
                    className="pointer-events-none absolute left-3 top-1/2 size-5 -translate-y-1/2 text-gray-11"
                    strokeWidth={1.75}
                  />
                  <input
                    type="text"
                    value={searchInput}
                    onChange={(e) => setSearchInput(e.target.value)}
                    placeholder="Search here..."
                    aria-label="Search KOL"
                    className="h-10 w-full max-w-[345px] rounded-lg border border-gray-6 bg-transparent pl-10 pr-3 text-sm text-gray-12 outline-none placeholder:text-gray-11 focus-visible:border-secundaria-11/60 sm:w-[345px]"
                  />
                </div>
                <button
                  type="button"
                  onClick={() => setAddOpen(true)}
                  className="flex h-10 shrink-0 items-center justify-center gap-2 rounded-lg bg-principal-9 px-5 text-base font-semibold text-gray-1 transition-colors hover:bg-principal-10"
                >
                  <Plus className="size-5" strokeWidth={2} />
                  <span className="max-sm:sr-only">Add KOL</span>
                </button>
              </div>
            </div>
          </header>

          <ScrollArea className="flex min-h-0 flex-1 flex-col" viewportClassName="min-h-0 flex-1">
          <div className="p-6">
            {/* Carga inicial E troca de filtro: skeleton no formato do card.
                Na troca, as contagens da rail continuam as anteriores
                (`keepPreviousData`) — só a grade vira skeleton. */}
            {!loaded || refreshing ? (
              <SkeletonGroup className="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-4">
                {Array.from({ length: 8 }).map((_, i) => (
                  <KolCardSkeleton key={i} />
                ))}
              </SkeletonGroup>
            ) : items.length === 0 ? (
              <div className="flex flex-col items-center gap-2 rounded-lg border border-gray-6 bg-gray-2 px-6 py-16 text-center">
                <p className="text-sm font-semibold text-gray-12">No KOL found</p>
                <p className="max-w-sm text-xs text-gray-11">Adjust the search or the filters.</p>
              </div>
            ) : (
              <>
                <div className="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-4">
                  {items.map((s) =>
                    s.locked ? (
                      <LockedKolCard key={s.id} relevance={s.relevance} />
                    ) : (
                      <KolCard key={s.id} kol={s} onOpen={() => setOpenId(s.id)} />
                    ),
                  )}
                </div>
                {/* Gatilho da próxima página — só existe enquanto houver mais. */}
                {/* Gatilho da próxima página — só existe enquanto houver mais. */}
                {hasNextPage && (
                  <div ref={sentinel} className="flex justify-center pt-4">
                    {isFetchingNextPage ? (
                      <SkeletonGroup className="grid w-full grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-4">
                        {Array.from({ length: 4 }).map((_, i) => (
                          <KolCardSkeleton key={i} />
                        ))}
                      </SkeletonGroup>
                    ) : (
                      <span className="h-px" />
                    )}
                  </div>
                )}
              </>
            )}
          </div>
          </ScrollArea>
        </main>
      </div>

      <WalletSelectionBar selected={selected.values()} onClear={() => setSelected(new Map())} />

      {openId && (
        <KolProfileModal
          key={openId}
          id={openId}
          index={index}
          onClose={() => setOpenId(null)}
          onStep={stepProfile}
          onOpenKol={(id) => setOpenId(id)}
          isSelected={isSelected}
          toggleSelect={toggleSelect}
        />
      )}
      <SquadsManagerModal
        open={squadsOpen}
        onClose={() => setSquadsOpen(false)}
        index={index}
        onOpenProfile={(id) => {
          setSquadsOpen(false);
          setOpenId(id);
        }}
      />
      <AddKolModal
        open={addOpen}
        onClose={() => setAddOpen(false)}
        onCreate={async (name, wallet) => {
          const id = await addKol(name, wallet);
          setAddOpen(false);
          if (id) setOpenId(id);
        }}
      />
    </div>
  );
}
