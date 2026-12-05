"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import toast from "react-hot-toast";
import { Lock, LockOpen, Plus, RotateCcw, Search, Trash2, X } from "lucide-react";

import { getApiErrorMessage } from "@/lib/api/client";
import {
  createKolPreset,
  deleteKolPreset,
  getKolPresetAdmin,
  getKolPresetOne,
  restoreKolPreset,
  updateKolPreset,
  type KolPresetAdminEntry,
  type KolPresetAdminPage,
  type KolPresetListItem,
  type KolPresetPatch,
} from "@/lib/api/walletReader";
import { KOL_DETAIL_KEY, KOL_INDEX_KEY } from "@/lib/walletReader/useKolIndex";
import { fileToAvatar } from "@/lib/walletReader/avatar";
import {
  KOL_TYPES,
  memeAvatarFor,
  tierFor,
  type KolAccess,
  type WalletRef,
} from "@/lib/walletReader/types";
import { KolCard } from "@/components/walletReader/KolCard";
import { Modal } from "@/components/walletReader/Modal";
import { NetworkSelect } from "@/components/walletReader/WalletNetwork";
import {
  autoChain,
  walletChainOf,
  walletFormError,
  type WalletChain,
} from "@/lib/walletReader/chains";
import { useSession } from "@/lib/auth/useSession";
import { cn } from "@/lib/cn";
import { KolCardSkeleton, Skeleton, SkeletonGroup } from "@/components/ui/Skeleton";

/** Chave da query do preset visto pelo admin (inclui os removidos). */
export const KOL_PRESET_ADMIN_KEY = ["kol-preset-admin"] as const;

/** Chave do KOL individual do preset — só o editor consome. */
export const kolPresetOneKey = (id: string) => ["kol-preset-one", id] as const;

/** Itens por página do preset. */
const PAGE = 60;

/** Rascunho do formulário — espelha os campos editáveis do preset. */
interface Draft {
  name: string;
  relevance: number;
  types: string[];
  twitter: string;
  telegramHandle: string;
  discordHandle: string;
  fomoHandle: string;
  notes: string;
  squads: string;
  avatar: string | null;
  wallets: WalletRef[];
  access: KolAccess;
}

function draftFrom(k: KolPresetAdminEntry | null): Draft {
  return {
    name: k?.name ?? "",
    relevance: k?.relevance ?? 20,
    types: k?.types ?? [],
    twitter: k?.twitter ?? "",
    telegramHandle: k?.telegramHandle ?? "",
    discordHandle: k?.discordHandle ?? "",
    fomoHandle: k?.fomoHandle ?? "",
    notes: k?.notes ?? "",
    squads: (k?.squads ?? []).join(", "),
    avatar: k?.avatar ?? null,
    wallets: k?.wallets ?? [],
    // KOL novo nasce PRO (decisão 2026-11-30): o admin libera um a um.
    access: k?.access ?? "PRO",
  };
}

function draftToPatch(d: Draft): KolPresetPatch & { name: string } {
  return {
    name: d.name.trim(),
    relevance: d.relevance,
    types: d.types,
    twitter: d.twitter.trim().replace(/^@/, ""),
    telegramHandle: d.telegramHandle.trim().replace(/^@/, ""),
    discordHandle: d.discordHandle.trim().replace(/^@/, ""),
    fomoHandle: d.fomoHandle.trim().replace(/^@/, ""),
    notes: d.notes,
    squads: d.squads
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    avatar: d.avatar,
    wallets: d.wallets,
    access: d.access,
  };
}

/** Campo rotulado do formulário. */
function Field({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="text-xs font-medium uppercase tracking-wide text-gray-11">
        {label}
      </span>
      {children}
    </label>
  );
}

const inputCls =
  "h-10 w-full rounded-lg border border-gray-6 bg-gray-1 px-3 text-sm text-gray-12 outline-none placeholder:text-gray-11 focus-visible:border-secundaria-11/60";

/** Formulário de um KOL do preset (criar ou editar). */
/** Opções de acesso do KOL (o admin escolhe; padrão PRO). */
const ACCESS_OPTIONS = [
  { id: "PRO" as const, label: "PRO only", hint: "Free users see a locked card", Icon: Lock },
  { id: "FREE" as const, label: "Free for everyone", hint: "Profile and wallets open", Icon: LockOpen },
];

/** Filtro de acesso da lista do admin. */
type AccessFilter = "ALL" | KolAccess;
const ACCESS_FILTERS: Array<{ id: AccessFilter; label: string }> = [
  { id: "ALL", label: "All" },
  { id: "FREE", label: "Free" },
  { id: "PRO", label: "PRO" },
];

function KolEditor({
  open,
  editing,
  onClose,
  onSubmit,
  saving,
}: {
  open: boolean;
  editing: KolPresetAdminEntry | null;
  onClose: () => void;
  onSubmit: (patch: KolPresetPatch & { name: string }) => void;
  saving: boolean;
}) {
  // O rascunho nasce do preset UMA vez e não reage a refetch — por isso
  // `KolEditorLoader` só monta este form com dado recém-buscado do servidor.
  const [d, setD] = useState<Draft>(() => draftFrom(editing));
  const [wName, setWName] = useState("");
  const [wAddr, setWAddr] = useState("");
  const [wChain, setWChain] = useState<WalletChain | null>(null);

  const set = <K extends keyof Draft>(k: K, v: Draft[K]) =>
    setD((p) => ({ ...p, [k]: v }));

  // Nova carteira do preset: rede obrigatória e coerente com o endereço.
  const wAddrError = walletFormError(wAddr, wChain);
  const canAddWallet =
    !!wAddr.trim() && !wAddrError && !d.wallets.some((w) => w.address === wAddr.trim());

  const onUpload = async (file: File | undefined) => {
    if (!file) return;
    try {
      set("avatar", await fileToAvatar(file));
    } catch {
      toast.error("Could not read the image.");
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={editing ? `Edit ${editing.name}` : "Add KOL to preset"}
      className="max-w-2xl"
      footer={
        <div className="flex items-center justify-between gap-3">
          <p className="text-xs text-gray-11">
            What you save here shows up for{" "}
            <b className="text-gray-12">everyone</b>.
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-gray-6 bg-gray-3 px-3 py-2 text-sm font-medium text-gray-11 transition-colors hover:text-gray-12"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={saving || !d.name.trim()}
              onClick={() => onSubmit(draftToPatch(d))}
              className="rounded-lg bg-principal-9 px-4 py-2 text-sm font-semibold text-gray-1 transition-colors hover:bg-principal-10 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {saving ? "Saving…" : "Save preset"}
            </button>
          </div>
        </div>
      }
    >
      <div className="flex flex-col gap-4 p-4">
        {/* Identidade */}
        <div className="flex items-start gap-4">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={d.avatar || memeAvatarFor(editing?.id ?? "novo")}
            alt=""
            width={72}
            height={72}
            className="size-18 shrink-0 rounded-full border border-gray-6 object-cover"
          />
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <Field label="Name">
              <input
                className={inputCls}
                value={d.name}
                onChange={(e) => set("name", e.target.value)}
                placeholder="KOL name"
              />
            </Field>
            <div className="flex items-center gap-3 text-xs">
              <label className="cursor-pointer text-secundaria-11 underline underline-offset-2">
                change photo
                <input
                  type="file"
                  accept="image/*"
                  className="hidden"
                  onChange={(e) => {
                    onUpload(e.target.files?.[0]);
                    e.target.value = "";
                  }}
                />
              </label>
              {d.avatar && (
                <button
                  type="button"
                  onClick={() => set("avatar", null)}
                  className="text-gray-11 underline underline-offset-2 hover:text-gray-12"
                >
                  remove photo
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Acesso: quem vê este KOL */}
        <Field label="Access">
          <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Who can see this KOL">
            {ACCESS_OPTIONS.map((o) => {
              const on = d.access === o.id;
              return (
                <button
                  key={o.id}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  onClick={() => set("access", o.id)}
                  className={cn(
                    "flex flex-col items-start gap-0.5 rounded-lg border px-3 py-2 text-left transition-colors",
                    on
                      ? "border-principal-9 bg-principal-9/10 text-gray-12"
                      : "border-gray-6 bg-gray-2 text-gray-11 hover:border-gray-8",
                  )}
                >
                  <span className="flex items-center gap-1.5 text-sm font-semibold">
                    <o.Icon className="size-3.5" strokeWidth={2} aria-hidden /> {o.label}
                  </span>
                  <span className="text-xs text-gray-11">{o.hint}</span>
                </button>
              );
            })}
          </div>
        </Field>

        {/* Relevância */}
        <Field
          label={`Relevance — ${d.relevance}/100 · ${tierFor(d.relevance).label}`}
        >
          <input
            type="range"
            min={0}
            max={100}
            value={d.relevance}
            onChange={(e) => set("relevance", Number(e.target.value))}
            className="w-full accent-[var(--color-principal-9)]"
          />
        </Field>

        {/* Tipos */}
        <Field label="Trader types">
          <div className="flex flex-wrap gap-1.5">
            {KOL_TYPES.map((t) => {
              const on = d.types.includes(t.id);
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() =>
                    set(
                      "types",
                      on
                        ? d.types.filter((x) => x !== t.id)
                        : d.types.concat([t.id]),
                    )
                  }
                  className={cn(
                    "rounded-md border px-2.5 py-1 text-xs font-medium transition-colors",
                    on
                      ? "border-principal-8 bg-principal-3 text-principal-11"
                      : "border-gray-6 bg-gray-1 text-gray-11 hover:border-gray-8 hover:text-gray-12",
                  )}
                >
                  {t.label}
                </button>
              );
            })}
          </div>
        </Field>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Twitter / X">
            <input
              className={inputCls}
              value={d.twitter}
              onChange={(e) => set("twitter", e.target.value)}
              placeholder="handle without @"
            />
          </Field>
          <Field label="Squads (comma-separated)">
            <input
              className={inputCls}
              value={d.squads}
              onChange={(e) => set("squads", e.target.value)}
              placeholder="Lair, Pastel Alpha"
            />
          </Field>
        </div>

        {/* Tracker: liga a MENSAGEM do autor no grupo à CARTEIRA dele. */}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Telegram handle (call groups)">
            <input
              className={inputCls}
              value={d.telegramHandle}
              onChange={(e) => set("telegramHandle", e.target.value)}
              placeholder="handle without @"
            />
          </Field>
          <Field label="Discord handle (call groups)">
            <input
              className={inputCls}
              value={d.discordHandle}
              onChange={(e) => set("discordHandle", e.target.value)}
              placeholder="handle without @"
            />
          </Field>
          <Field label="FOMO handle (fomo.family)">
            <input
              className={inputCls}
              value={d.fomoHandle}
              onChange={(e) => set("fomoHandle", e.target.value)}
              placeholder="handle without @"
            />
          </Field>
        </div>

        <Field label="Notes">
          <textarea
            rows={3}
            className="w-full resize-y rounded-lg border border-gray-6 bg-gray-1 p-3 text-sm text-gray-12 outline-none placeholder:text-gray-11 focus-visible:border-secundaria-11/60"
            value={d.notes}
            onChange={(e) => set("notes", e.target.value)}
            placeholder="KOL context — visible to everyone."
          />
        </Field>

        {/* Carteiras */}
        <Field label={`Wallets (${d.wallets.length})`}>
          <div className="flex flex-col gap-1.5">
            {d.wallets.map((w, i) => (
              <div
                key={`${w.address}-${i}`}
                className="flex items-center gap-2 rounded-lg border border-gray-6 bg-gray-1 px-3 py-2"
              >
                <span className="shrink-0 text-sm text-gray-12">{w.name}</span>
                <span className="min-w-0 flex-1 truncate font-mono text-xs text-gray-11">
                  {w.address}
                </span>
                <NetworkSelect
                  size="sm"
                  value={walletChainOf(w)}
                  address={w.address}
                  label={`Network of ${w.address}`}
                  className={cn("w-[130px]", !walletChainOf(w) && "border-principal-8")}
                  onChange={(chain) =>
                    set(
                      "wallets",
                      d.wallets.map((x, j) => (j === i ? { ...x, chain } : x)),
                    )
                  }
                />
                <button
                  type="button"
                  aria-label={`Remove ${w.address}`}
                  onClick={() =>
                    set(
                      "wallets",
                      d.wallets.filter((_, j) => j !== i),
                    )
                  }
                  className="shrink-0 text-gray-11 transition-colors hover:text-vermelho-11"
                >
                  <X className="size-4" strokeWidth={2} />
                </button>
              </div>
            ))}
            <div className="flex flex-wrap gap-2">
              <input
                className={cn(inputCls, "h-9 w-32 shrink-0")}
                value={wName}
                onChange={(e) => setWName(e.target.value)}
                placeholder="nickname"
              />
              <input
                className={cn(inputCls, "h-9 min-w-0 flex-1 font-mono text-xs")}
                value={wAddr}
                onChange={(e) => {
                  setWAddr(e.target.value);
                  setWChain((c) => autoChain(e.target.value, c));
                }}
                placeholder="on-chain address"
              />
              <NetworkSelect size="sm" value={wChain} address={wAddr} onChange={setWChain} />
              <button
                type="button"
                disabled={!canAddWallet}
                onClick={() => {
                  const addr = wAddr.trim();
                  if (!canAddWallet || !wChain) return;
                  set(
                    "wallets",
                    d.wallets.concat([
                      { name: wName.trim() || "Wallet", address: addr, chain: wChain },
                    ]),
                  );
                  setWName("");
                  setWAddr("");
                  setWChain(null);
                }}
                className="h-9 shrink-0 rounded-lg border border-gray-6 bg-gray-3 px-3 text-sm font-semibold text-gray-12 transition-colors hover:bg-gray-4 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Add
              </button>
            </div>
            {wAddrError && (
              <p role="alert" className="text-xs text-vermelho-11">
                {wAddrError}
              </p>
            )}
          </div>
        </Field>
      </div>
    </Modal>
  );
}

/**
 * Preset GLOBAL de KOLs. O que o admin salva aqui é o que todo usuário vê ao
 * abrir /wallet-reader; as edições que cada usuário faz por cima ficam na conta
 * dele e continuam vencendo o preset campo a campo.
 *
 * Gated por role no componente (cosmético) — quem autoriza de fato é o
 * `AdminGuard` do backend em `/wallet-reader/admin/*`.
 */
export function KolsAdmin() {
  const { profile, isAuthenticated, isLoading } = useSession();
  const qc = useQueryClient();

  const [searchInput, setSearchInput] = useState("");
  const [editing, setEditing] = useState<KolPresetListItem | null>(null);
  const [creating, setCreating] = useState(false);
  const [accessFilter, setAccessFilter] = useState<AccessFilter>("ALL");

  // Busca com debounce — agora cada tecla seria uma consulta ao banco.
  const [search, setSearch] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setSearch(searchInput.trim()), 300);
    return () => clearTimeout(t);
  }, [searchInput]);

  const { data, isPending, hasNextPage, isFetchingNextPage, fetchNextPage } =
    useInfiniteQuery({
      queryKey: [...KOL_PRESET_ADMIN_KEY, search, accessFilter],
      queryFn: ({ pageParam }) =>
        getKolPresetAdmin({
          search,
          access: accessFilter === "ALL" ? undefined : accessFilter,
          offset: pageParam,
          limit: PAGE,
        }),
      initialPageParam: 0,
      getNextPageParam: (
        last: KolPresetAdminPage,
        all: KolPresetAdminPage[],
      ) => {
        const loaded = all.reduce((n, p) => n + p.items.length, 0);
        return loaded < last.total ? loaded : undefined;
      },
      enabled: profile?.role === "ADMIN",
    });

  const filtered = useMemo(
    () => (data?.pages ?? []).flatMap((p) => p.items),
    [data],
  );
  const total = data?.pages[0]?.total ?? 0;

  /**
   * Mudou o preset → tudo que os usuários leem por cima dele está velho: o
   * índice paginado E o detalhe de cada KOL (o mesmo cache alimenta o modal de
   * /wallet-reader nesta aba). O editor não precisa entrar aqui: ele já abre
   * sempre do servidor (`gcTime: 0` em `KolEditorLoader`).
   */
  const afterWrite = () => {
    qc.invalidateQueries({ queryKey: KOL_PRESET_ADMIN_KEY });
    qc.invalidateQueries({ queryKey: KOL_INDEX_KEY });
    qc.invalidateQueries({ queryKey: KOL_DETAIL_KEY });
  };

  const createMut = useMutation({
    mutationFn: createKolPreset,
    onSuccess: () => {
      setCreating(false);
      afterWrite();
      toast.success("KOL added to the preset.");
    },
    onError: (e) =>
      toast.error(getApiErrorMessage(e, "Could not create the KOL.")),
  });

  const updateMut = useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: KolPresetPatch }) =>
      updateKolPreset(id, patch),
    onSuccess: () => {
      setEditing(null);
      afterWrite();
      toast.success("Preset updated for everyone.");
    },
    onError: (e) => toast.error(getApiErrorMessage(e, "Could not save.")),
  });

  const removeMut = useMutation({
    mutationFn: deleteKolPreset,
    onSuccess: afterWrite,
    onError: (e) => toast.error(getApiErrorMessage(e, "Could not remove.")),
  });

  const restoreMut = useMutation({
    mutationFn: restoreKolPreset,
    onSuccess: afterWrite,
    onError: (e) => toast.error(getApiErrorMessage(e, "Could not restore.")),
  });

  // Troca rápida FREE ⇄ PRO direto no card, sem abrir o editor.
  const accessMut = useMutation({
    mutationFn: ({ id, access }: { id: string; access: KolAccess; name: string }) =>
      updateKolPreset(id, { access }),
    onSuccess: (_r, v) => {
      afterWrite();
      toast.success(v.access === "FREE" ? `${v.name} is now free for everyone.` : `${v.name} is now PRO only.`);
    },
    onError: (e) => toast.error(getApiErrorMessage(e, "Could not change the access.")),
  });

  // Próxima página por sentinela no fim da grade (mesmo padrão do /wallet-reader).
  // A grade não é virtualizada: o card do Figma tem altura variável e a página
  // do backend (60) já limita o que entra no DOM de uma vez.
  const sentinel = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !hasNextPage) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && !isFetchingNextPage)
          void fetchNextPage();
      },
      { rootMargin: "600px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);

  if (isLoading) {
    return (
      <div className="h-40 animate-pulse rounded-lg bg-gray-2" aria-hidden />
    );
  }
  if (!isAuthenticated) {
    return <p className="text-gray-11">Sign in to continue.</p>;
  }
  if (profile?.role !== "ADMIN") {
    return (
      <div className="rounded-lg border border-gray-6 bg-gray-2 p-6">
        <h1 className="text-lg font-semibold text-gray-12">
          Restricted access
        </h1>
        <p className="text-sm text-gray-11">This area is admins only.</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold text-gray-12">KOL preset</h1>
        <p className="text-sm text-gray-11">
          This is the list <b className="text-gray-12">every</b> user sees. Each
          user can edit a KOL on their own account — that edit beats the preset
          for them only. KOLs are <b className="text-gray-12">PRO only</b> by
          default: free users see a locked card until you set a KOL as{" "}
          <b className="text-gray-12">Free</b>.
        </p>
      </header>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 size-5 -translate-y-1/2 text-gray-11"
            strokeWidth={1.75}
          />
          <input
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Search by name, squad or address…"
            aria-label="Search KOL in preset"
            className={cn(inputCls, "pl-10")}
          />
        </div>
        <button
          type="button"
          onClick={() => setCreating(true)}
          className="flex h-10 shrink-0 items-center gap-2 rounded-lg bg-principal-9 px-4 text-sm font-semibold text-gray-1 transition-colors hover:bg-principal-10"
        >
          <Plus className="size-4" strokeWidth={2} /> Add KOL
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <div className="flex gap-1" role="radiogroup" aria-label="Filter by access">
          {ACCESS_FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              role="radio"
              aria-checked={accessFilter === f.id}
              onClick={() => setAccessFilter(f.id)}
              className={cn(
                "rounded-[32px] border px-3 py-1 text-xs font-medium transition-colors",
                accessFilter === f.id
                  ? "border-principal-9 bg-principal-9/10 text-gray-12"
                  : "border-gray-6 text-gray-11 hover:border-gray-8",
              )}
            >
              {f.label}
            </button>
          ))}
        </div>
        <p className="text-xs text-gray-11 tabular-nums">
          {total.toLocaleString("en-US")} KOLs in preset
          {filtered.length < total && ` · ${filtered.length} loaded`}
        </p>
      </div>

      {isPending ? (
        <SkeletonGroup className="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-4">
          {Array.from({ length: 8 }).map((_, i) => (
            <KolCardSkeleton key={i} />
          ))}
        </SkeletonGroup>
      ) : (
        <>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-4">
            {filtered.map((k) => {
              const removed = Boolean(k.deletedAt);
              return (
                <KolCard
                  key={k.id}
                  kol={k}
                  dimmed={removed}
                  onOpen={() => setEditing(k)}
                  actions={
                    <>
                      <button
                        type="button"
                        onClick={() => setEditing(k)}
                        className="rounded-lg border border-gray-6 bg-gray-3 px-3 py-1.5 text-xs font-medium text-gray-12 transition-colors hover:bg-gray-4"
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          accessMut.mutate({
                            id: k.id,
                            name: k.name,
                            access: (k.access ?? "PRO") === "PRO" ? "FREE" : "PRO",
                          })
                        }
                        disabled={accessMut.isPending}
                        title={
                          (k.access ?? "PRO") === "PRO"
                            ? "PRO only — click to make it free for everyone"
                            : "Free for everyone — click to make it PRO only"
                        }
                        aria-label={`${k.name}: ${(k.access ?? "PRO") === "PRO" ? "PRO only" : "free"}. Toggle access`}
                        className={cn(
                          "flex items-center gap-1 rounded-[32px] border px-2 py-1 text-xs font-semibold transition-colors disabled:opacity-50",
                          (k.access ?? "PRO") === "PRO"
                            ? "border-principal-9/40 bg-principal-9/10 text-principal-11 hover:bg-principal-9/20"
                            : "border-green-9/40 bg-green-9/10 text-green-11 hover:bg-green-9/20",
                        )}
                      >
                        {(k.access ?? "PRO") === "PRO" ? (
                          <Lock className="size-3" strokeWidth={2} aria-hidden />
                        ) : (
                          <LockOpen className="size-3" strokeWidth={2} aria-hidden />
                        )}
                        {(k.access ?? "PRO") === "PRO" ? "PRO" : "Free"}
                      </button>
                      <span className="text-xs tabular-nums text-gray-11">
                        {k.relevance}/100
                      </span>
                      {removed && (
                        <span className="text-xs font-medium text-vermelho-11">
                          removed
                        </span>
                      )}
                      <div className="flex-1" />
                      {removed ? (
                        <button
                          type="button"
                          aria-label={`Restore ${k.name}`}
                          onClick={() => restoreMut.mutate(k.id)}
                          className="shrink-0 text-gray-11 transition-colors hover:text-green-11"
                        >
                          <RotateCcw className="size-4" strokeWidth={1.75} />
                        </button>
                      ) : (
                        <button
                          type="button"
                          aria-label={`Remove ${k.name} from preset`}
                          onClick={() => {
                            if (
                              window.confirm(
                                `Remove "${k.name}" from the preset? It disappears for ALL users (per-account edits are preserved).`,
                              )
                            )
                              removeMut.mutate(k.id);
                          }}
                          className="shrink-0 text-gray-11 transition-colors hover:text-vermelho-11"
                        >
                          <Trash2 className="size-4" strokeWidth={1.75} />
                        </button>
                      )}
                    </>
                  }
                />
              );
            })}
          </div>

          {/* Gatilho da próxima página do preset (mesmo padrão do /wallet-reader). */}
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

      {creating && (
        <KolEditor
          open
          editing={null}
          saving={createMut.isPending}
          onClose={() => setCreating(false)}
          onSubmit={(patch) => createMut.mutate(patch)}
        />
      )}
      {editing && (
        <KolEditorLoader
          key={editing.id}
          id={editing.id}
          saving={updateMut.isPending}
          onClose={() => setEditing(null)}
          onSubmit={(patch) => updateMut.mutate({ id: editing.id, patch })}
        />
      )}
    </div>
  );
}

/**
 * Busca o KOL COM as carteiras e só então monta o editor.
 *
 * A lista não traz mais os endereços — carregá-los para 60 KOLs só para exibir
 * uma contagem era a maior parte do payload da página.
 */
function KolEditorLoader({
  id,
  saving,
  onClose,
  onSubmit,
}: {
  id: string;
  saving: boolean;
  onClose: () => void;
  onSubmit: (patch: KolPresetPatch & { name: string }) => void;
}) {
  const { data } = useQuery({
    queryKey: kolPresetOneKey(id),
    queryFn: () => getKolPresetOne(id),
    // O rascunho do formulário nasce deste dado UMA vez (`useState` em
    // `KolEditor`), então servir cache aqui é perigoso, não só desatualizado:
    // reabrir o KOL dentro da janela de cache montava o editor com o estado
    // ANTERIOR ao último salvamento e o "Save preset" — que manda todos os
    // campos — regravava aquele valor velho por cima do novo. Descartar ao
    // fechar (`gcTime: 0`) garante que todo editor abre sobre a verdade do
    // servidor. Custo: um GET de uma linha por abertura.
    gcTime: 0,
    staleTime: 0,
  });

  if (!data) {
    return (
      <Modal open onClose={onClose} title="KOL" className="max-w-2xl">
        <SkeletonGroup className="flex flex-col gap-4 p-5">
          <div className="flex items-center gap-4">
            <Skeleton className="size-16 rounded-full" />
            <div className="flex flex-1 flex-col gap-2">
              <Skeleton className="h-5 w-40" />
              <Skeleton className="h-3.5 w-24" />
            </div>
          </div>
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-10 w-full rounded-lg" />
          ))}
        </SkeletonGroup>
      </Modal>
    );
  }
  return (
    <KolEditor
      open
      editing={data}
      saving={saving}
      onClose={onClose}
      onSubmit={onSubmit}
    />
  );
}
