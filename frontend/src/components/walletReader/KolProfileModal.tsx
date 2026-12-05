"use client";

import { useId, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import toast from "react-hot-toast";
import { Camera, Check, ChevronLeft, ChevronRight, Copy, Pencil, Trash2 } from "lucide-react";

import { cn } from "@/lib/cn";
import { Modal } from "@/components/walletReader/Modal";
import { ScrollArea } from "@/components/ui/ScrollArea";
import { SidewalletBlock } from "@/components/walletReader/SidewalletBlock";
import { FarmRiskBadge, TierPill, XIcon } from "@/components/walletReader/KolCard";
import {
  ProfileDueDiligence,
  ProfileFootNotice,
  ProfileOverview,
  ProfileReach,
  ProfileSidebarBlocks,
  ProfileSnapshotLine,
  ProfileTabs,
  WalletStatChips,
  profilePanelId,
  profileTabId,
  type ProfileTabId,
} from "@/components/walletReader/KolProfileSections";
import { normalizeKolProfile, type KolWalletStat } from "@/lib/walletReader/profile";
import { kolDetailKey, type useKolIndex } from "@/lib/walletReader/useKolIndex";
import { getKol, type KolOverridePatch } from "@/lib/api/walletReader";
import { useKolScans, useScans } from "@/lib/walletReader/useScans";
import { ProLock } from "@/components/plans/ProLock";
import { planErrorCode } from "@/lib/billing/planErrors";
import { dedupSquads, squadKey } from "@/lib/walletReader/squads";
import { fileToAvatar } from "@/lib/walletReader/avatar";
import {
  KOL_TIERS,
  KOL_TYPES,
  KOL_TYPE_MAP,
  memeAvatarFor,
  tierFor,
  type KolState,
  type WalletRef,
} from "@/lib/walletReader/types";
import { Skeleton, SkeletonGroup } from "@/components/ui/Skeleton";
import { NetworkBadge, NetworkFilter, NetworkSelect } from "@/components/walletReader/WalletNetwork";
import {
  autoChain,
  filterWallets,
  walletChainOf,
  walletFormError,
  type WalletChain,
  type WalletChainFilter,
} from "@/lib/walletReader/chains";

/**
 * Rascunho do modal: tudo que o botão "Salvar alterações" manda de uma vez.
 *
 * As edições ficam locais até o Salvar — antes cada tecla/clique virava um
 * PATCH. Um KOL editado por inteiro agora custa UMA requisição em vez de uma
 * por campo, e o usuário controla quando aquilo passa a valer.
 */
interface Draft {
  name: string;
  twitter: string;
  notes: string;
  relevance: number;
  types: string[];
  /**
   * Squads DA CONTA. Os do preset são globais (só o ADMIN escreve) e por isso
   * não entram no rascunho — aparecem no cabeçalho, mas não são editáveis aqui.
   * `effectiveSquads` recompõe a lista das duas fontes para exibição.
   */
  ownSquads: string[];
  /** Avatar EFETIVO exibido; `null` = sem foto própria (cai no avatar por hash). */
  avatar: string | null;
  wallets: WalletRef[];
  dismissed: string[];
}

function draftFrom(state: KolState): Draft {
  return {
    name: state.name,
    twitter: state.twitter.replace(/^@/, ""),
    notes: state.notes,
    relevance: state.relevance,
    types: state.types,
    ownSquads: state.ownSquads,
    avatar: state.avatar,
    wallets: state.wallets,
    dismissed: state.dismissedSidewallets,
  };
}

/** Assinatura estável (listas ordenadas) p/ comparar rascunho × original. */
function fingerprint(d: Draft): string {
  return JSON.stringify({
    name: d.name.trim(),
    twitter: d.twitter.trim().replace(/^@/, ""),
    notes: d.notes,
    relevance: d.relevance,
    avatar: d.avatar,
    types: [...d.types].sort(),
    ownSquads: [...d.ownSquads].sort(),
    dismissed: [...d.dismissed].sort(),
    wallets: d.wallets.map(walletKey).sort(),
  });
}

/**
 * Teto de caracteres das notas mostrado no contador (node 901:20221). É só da
 * UI — o backend aceita 4000, então uma nota herdada mais longa não é cortada:
 * o contador fica vermelho e o `maxLength` só barra texto NOVO.
 */
const NOTES_MAX = 200;

/** Identidade da carteira no rascunho: trocar só a rede também conta como mudança. */
const walletKey = (w: WalletRef) => `${w.name}|${w.address}|${w.chain ?? ""}`;

const sameList = (a: string[], b: string[]) =>
  a.length === b.length && [...a].sort().join("\u0000") === [...b].sort().join("\u0000");

type Index = ReturnType<typeof useKolIndex>;

/**
 * Linha de carteira ("Wallet-row", Figma 1488:47860): selo da rede (24px) +
 * apelido (128px) + endereço (trunca no fim) + copiar. O saldo do desenho
 * ainda não tem fonte.
 *
 * Em DETALHES ela também marca/desmarca a carteira na seleção da tela (a barra
 * de ações em massa vive lá fora) — o desenho não tem checkbox, então o estado
 * aparece na borda. Em EDIÇÃO ganha o botão de remover, que o desenho não mostra
 * mas é o único lugar de tirar uma carteira do KOL.
 *
 * `stat` (só em DETALHES) é o que o radar leu DESTA carteira: sinalizações e o
 * PnL de 30 dias, antes do botão de copiar.
 */
function WalletRow({
  name,
  address,
  chain,
  selected,
  stat,
  onToggle,
  onRemove,
  onChainChange,
}: {
  name: string;
  address: string;
  /** Rede efetiva (`walletChainOf`); null = EVM antiga sem rede. */
  chain: WalletChain | null;
  selected?: boolean;
  /** Leitura do radar desta carteira (`profile.walletStats[address]`). */
  stat?: KolWalletStat;
  onToggle?: () => void;
  onRemove?: () => void;
  /** Só na EDIÇÃO: troca a rede (é como se corrige carteira antiga sem rede). */
  onChainChange?: (chain: WalletChain) => void;
}) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    navigator.clipboard?.writeText(address).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1100);
      },
      () => {},
    );
  };
  return (
    <div
      role={onToggle ? "button" : undefined}
      tabIndex={onToggle ? 0 : undefined}
      aria-pressed={onToggle ? selected : undefined}
      onClick={(e) => {
        if (!onToggle || (e.target as HTMLElement).closest("button")) return;
        onToggle();
      }}
      onKeyDown={(e) => {
        if (!onToggle) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onToggle();
        }
      }}
      className={cn(
        "flex items-center justify-between gap-3 rounded-lg border p-3 transition-colors",
        onToggle && "cursor-pointer",
        selected ? "border-principal-8 bg-principal-3/40" : "border-[#292b35] hover:border-gray-8",
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-3 text-sm">
        <NetworkBadge chain={chain} />
        <span className="w-32 shrink-0 truncate font-semibold leading-[1.3] text-gray-12" title={name}>
          {name}
        </span>
        <span className="min-w-0 flex-1 truncate leading-[1.3] text-gray-11" title={address}>
          {address}
        </span>
      </div>
      <div className={cn("flex shrink-0 items-center", stat ? "gap-2" : "gap-1")}>
        {stat && <WalletStatChips stat={stat} />}
        {onChainChange && (
          <NetworkSelect
            size="sm"
            value={chain}
            address={address}
            onChange={onChainChange}
            label={`Network of wallet ${name}`}
            className={cn("w-[130px]", !chain && "border-principal-8")}
          />
        )}
        <button
          type="button"
          onClick={copy}
          aria-label="Copy address"
          className="flex size-8 items-center justify-center rounded text-gray-11 transition-colors hover:bg-gray-3 hover:text-gray-12"
        >
          {copied ? (
            <Check className="size-5 text-green-11" strokeWidth={2} />
          ) : (
            <Copy className="size-5" strokeWidth={1.75} />
          )}
        </button>
        {onRemove && (
          <button
            type="button"
            onClick={onRemove}
            aria-label={`Remove wallet ${name}`}
            className="flex size-8 items-center justify-center rounded text-gray-11 transition-colors hover:bg-vermelho-3 hover:text-vermelho-11"
          >
            <Trash2 className="size-5" strokeWidth={1.75} />
          </button>
        )}
      </div>
    </div>
  );
}

/** Seção do corpo do modal: rótulo à esquerda + contagem opcional à direita. */
function EditSection({
  label,
  count,
  last = false,
  children,
}: {
  label: string;
  count?: string;
  /** Última seção da coluna — sem divisória embaixo. */
  last?: boolean;
  children: React.ReactNode;
}) {
  return (
    <section className={cn("flex flex-col gap-4 px-4 py-5", !last && "border-b border-gray-6")}>
      <div className="flex items-center justify-between text-sm leading-[1.3] text-gray-11">
        <p>{label}</p>
        {count && <p className="tabular-nums">{count}</p>}
      </div>
      {children}
    </section>
  );
}

/** Chip de escolha (tipo de trader, squad) — node 901:20227/20228. */
function ChoiceChip({
  label,
  selected,
  onClick,
}: {
  label: string;
  selected: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={selected}
      className={cn(
        "rounded-[32px] border p-2 text-xs font-medium leading-[1.3] transition-colors",
        selected
          ? "border-secundaria-6 bg-secundaria-2 text-secundaria-11"
          : "border-gray-6 bg-gray-3 text-gray-11 hover:text-gray-12",
      )}
    >
      {label}
    </button>
  );
}

interface KolProfileModalProps {
  id: string;
  index: Index;
  onClose: () => void;
  onStep: (dir: 1 | -1) => void;
  onOpenKol: (id: string) => void;
  isSelected: (kolId: string, address: string) => boolean;
  toggleSelect: (
    kolId: string,
    w: { name: string; address: string },
    squads?: string[],
  ) => void;
}

/**
 * Busca o KOL COMPLETO (com as carteiras) e só então monta o formulário.
 *
 * A listagem não traz mais as carteiras — carregar os endereços de 60 KOLs para
 * exibir uma contagem era metade do payload da página.
 */
export function KolProfileModal(props: KolProfileModalProps) {
  const { data: state, error } = useQuery({
    // `kolDetailKey` para o `invalidate` das mutações alcançar esta query —
    // sem isso o modal reabre com o estado anterior ao último PATCH.
    queryKey: kolDetailKey(props.id),
    queryFn: () => getKol(props.id),
    retry: (n, e) => planErrorCode(e) !== "PLAN_REQUIRED" && n < 2,
  });

  // KOL do PRO aberto por quem não é PRO (ex.: link do Trench Board).
  if (!state && error) {
    return (
      <Modal open onClose={props.onClose} title="KOL">
        <div className="p-4">
          {planErrorCode(error) === "PLAN_REQUIRED" ? (
            <ProLock
              title="This KOL is part of the PRO plan"
              detail="Unlock the trader, the numbers, the research and the wallets."
            />
          ) : (
            <p className="rounded-lg border border-gray-6 bg-gray-2 px-4 py-6 text-center text-sm text-gray-11">
              Could not load this KOL. Try again in a moment.
            </p>
          )}
        </div>
      </Modal>
    );
  }

  if (!state) {
    return (
      <Modal open onClose={props.onClose} title="KOL">
        <SkeletonGroup className="flex flex-col items-center gap-4 px-4 py-6">
          <Skeleton className="size-24 rounded-full" />
          <Skeleton className="h-5 w-40" />
          <Skeleton className="h-3.5 w-24" />
          <Skeleton className="h-0.5 w-full rounded-none" />
          {Array.from({ length: 3 }).map((_, i) => (
            <Skeleton key={i} className="h-10 w-full rounded-lg" />
          ))}
        </SkeletonGroup>
      </Modal>
    );
  }
  // `key` reinicia o rascunho ao trocar de KOL.
  return <KolProfileForm key={props.id} {...props} state={state} />;
}

function KolProfileForm({
  id,
  index,
  state,
  onClose,
  onStep,
  onOpenKol,
  isSelected,
  toggleSelect,
}: KolProfileModalProps & { state: KolState }) {
  const { patchOverride, removeKol, squads: knownSquads } = index;
  // FREE: o servidor manda o KOL sem carteiras (`walletsLocked`) e barra os
  // scans com 403 — nem consultamos, para não gerar erro à toa.
  const walletsLocked = state.walletsLocked === true;
  const { runScan } = useScans(!walletsLocked);
  const scans = useKolScans(walletsLocked ? null : id);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const [wName, setWName] = useState("");
  const [wAddr, setWAddr] = useState("");
  const [wChain, setWChain] = useState<WalletChain | null>(null);
  const [netFilter, setNetFilter] = useState<WalletChainFilter>("all");
  const [newSquad, setNewSquad] = useState("");
  const [saving, setSaving] = useState(false);
  // O modal abre em DETALHES (node 901:18345); "Edit" leva ao formulário.
  const [editing, setEditing] = useState(false);
  // Aba do modo DETALHES. O modal remonta a cada KOL, então abre sempre em
  // Overview — navegar com as setas não herda a aba do KOL anterior.
  const [tab, setTab] = useState<ProfileTabId>("overview");
  const tabsId = useId();

  // Foto dos dados do radar (preset, só leitura aqui). Normalizada uma vez:
  // um objeto pela metade vindo do servidor não pode derrubar o modal.
  // `null` = KOL sem profile → "Not rated yet" / "Research pending".
  const profile = useMemo(() => normalizeKolProfile(state.profile), [state.profile]);
  const riskBand = profile?.risk.band ?? "unrated";

  // O modal remonta a cada KOL (`key={openId}` na tela), então o rascunho nasce
  // do estado efetivo uma única vez — edição em curso não é atropelada por
  // atualização de cache vinda do servidor.
  const [initial, setInitial] = useState<Draft>(() => draftFrom(state));
  const [draft, setDraft] = useState<Draft>(initial);

  const set = <K extends keyof Draft>(k: K, v: Draft[K]) =>
    setDraft((p) => ({ ...p, [k]: v }));

  const dirty = useMemo(
    () => fingerprint(draft) !== fingerprint(initial),
    [draft, initial],
  );

  const tier = tierFor(draft.relevance);
  const twHandle = draft.twitter.trim().replace(/^@/, "");

  // Nova carteira: rede obrigatória e coerente com o formato do endereço.
  const wAddrError = walletFormError(wAddr, wChain);
  const duplicateWallet = draft.wallets.some((w) => w.address === wAddr.trim());
  const canAddWallet = !!wAddr.trim() && !wAddrError && !duplicateWallet;

  // Filtro por rede dos DETALHES. Se a rede filtrada sumir (carteira removida
  // ou rede trocada na edição), volta para "All" em vez de lista vazia.
  const viewWallets = useMemo(() => {
    const list = filterWallets(draft.wallets, netFilter);
    return list.length || netFilter === "all" ? list : draft.wallets;
  }, [draft.wallets, netFilter]);
  const allViewSelected =
    viewWallets.length > 0 && viewWallets.every((w) => isSelected(id, w.address));

  /**
   * Squads do PRESET: o que o servidor mandou como efetivo menos o que é da
   * conta. São globais, então saem de `state` (não do rascunho) e o usuário não
   * os edita aqui.
   */
  const presetSquads = useMemo(() => {
    const own = new Set(state.ownSquads.map(squadKey));
    return state.squads.filter((s) => !own.has(squadKey(s)));
  }, [state.squads, state.ownSquads]);

  /** O que aparece sob o nome: preset + conta, na ordem, sem repetir. */
  const effectiveSquads = useMemo(
    () => dedupSquads([...presetSquads, ...draft.ownSquads]),
    [presetSquads, draft.ownSquads],
  );

  /** Squads que o usuário já usa em outros KOLs e que este ainda não tem. */
  const suggestedSquads = useMemo(() => {
    const has = new Set(effectiveSquads.map(squadKey));
    return knownSquads.filter((s) => !has.has(squadKey(s)));
  }, [knownSquads, effectiveSquads]);

  /** Marca o KOL num squad da conta. Ignora vazio e repetido (sem caixa). */
  const addSquad = (raw: string) => {
    const name = raw.trim();
    if (!name) return;
    if (effectiveSquads.some((s) => squadKey(s) === squadKey(name))) {
      setNewSquad("");
      return;
    }
    set("ownSquads", draft.ownSquads.concat([name]));
    setNewSquad("");
  };

  const onUpload = async (file: File | undefined) => {
    if (!file) return;
    try {
      set("avatar", await fileToAvatar(file));
    } catch {
      toast.error("Could not read the image.");
    }
  };

  /** Só os campos que mudaram — o backend trata chave ausente como "não mexe". */
  const buildPatch = (): KolOverridePatch => {
    const patch: KolOverridePatch = {};
    const name = draft.name.trim();
    if (name && name !== initial.name) patch.name = name;
    if (twHandle !== initial.twitter) patch.twitter = twHandle;
    if (draft.notes !== initial.notes) patch.notes = draft.notes;
    if (draft.relevance !== initial.relevance) patch.relevance = draft.relevance;
    if (!sameList(draft.types, initial.types)) patch.types = draft.types;
    if (!sameList(draft.ownSquads, initial.ownSquads)) patch.squads = draft.ownSquads;
    if (!sameList(draft.dismissed, initial.dismissed)) {
      patch.dismissedSidewallets = draft.dismissed;
    }
    // `""` diz ao backend "limpei a foto"; `null` ali significaria herdar o preset.
    if (draft.avatar !== initial.avatar) patch.avatar = draft.avatar ?? "";

    if (!sameList(draft.wallets.map(walletKey), initial.wallets.map(walletKey))) {
      // Manda a lista EFETIVA: o servidor deriva added/removed contra o preset,
      // então o cliente não precisa carregar a camada base só para isso.
      patch.wallets = draft.wallets;
    }
    return patch;
  };

  const save = async () => {
    const patch = buildPatch();
    if (!Object.keys(patch).length) return;
    setSaving(true);
    const ok = await patchOverride(id, patch);
    setSaving(false);
    // Só considera limpo se o servidor aceitou — o erro já virou toast + rollback.
    if (ok) {
      setInitial(draft);
      toast.success("Changes saved to your account.");
    }
  };

  /** Fechar/navegar com rascunho sujo perderia a edição — pergunta antes. */
  const canLeave = () =>
    !dirty || window.confirm("You have unsaved changes on this KOL. Discard?");
  const guardedClose = () => {
    if (canLeave()) onClose();
  };

  /**
   * Sidebar da identidade — igual nos dois modos (nodes 901:18354 / 901:20166).
   * Em EDIÇÃO ganha o selo da câmera no avatar, o seletor de nível e o campo do
   * Twitter no lugar do link.
   */
  const sidebar = (
    <ScrollArea
      className="flex w-full shrink-0 flex-col border-b border-gray-6 md:w-[280px] md:self-stretch md:border-b-0 md:border-r"
      viewportClassName="min-h-0 flex-1"
    >
    <aside className="flex flex-col">
      {/* Fundo do nível: mesmo degradê do card (a cor vem toda do tier). */}
      <div className={cn("relative flex flex-col items-center gap-6 px-4 py-6", tier.card)}>
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-0 h-[321px] overflow-hidden [mask-image:linear-gradient(to_bottom,#000_0%,rgba(0,0,0,0.8)_24%,transparent_100%)]"
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={tier.emblem}
            alt=""
            width={172}
            height={172}
            className="absolute -left-8 -top-12 size-[172px] rotate-[18.79deg] object-contain opacity-50"
          />
        </div>

        <div className="relative shrink-0">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={draft.avatar || memeAvatarFor(id)}
            alt=""
            width={96}
            height={96}
            className={cn("size-24 rounded-full border-2 object-cover", tier.ring)}
          />
          {/* Selo de risco (médio/alto). Só em DETALHES: na edição o mesmo
              canto é do botão da câmera. */}
          {!editing && (
            <FarmRiskBadge
              risk={riskBand}
              className="absolute -bottom-0.5 -right-0.5 size-7 rounded-[14px]"
              iconClassName="size-4"
            />
          )}
          {editing && (
            <>
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                aria-label="Change photo"
                className="absolute -bottom-0.5 -right-0.5 flex size-7 items-center justify-center rounded-[14px] border border-violeta-8 bg-gray-3 text-gray-11 transition-colors hover:text-gray-12"
              >
                <Camera className="size-4" strokeWidth={1.75} />
              </button>
              <input
                ref={fileRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => {
                  onUpload(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
            </>
          )}
        </div>

        <div className="relative flex flex-col items-center gap-2 text-center">
          <p className="text-lg font-semibold leading-[1.1] text-gray-12">{draft.name}</p>
          {/* Todos os squads, do preset e da conta: "Squad1, Squad2, Squad3".
              Sai do rascunho para acompanhar o que o usuário marca na hora. */}
          <p className="text-sm font-medium leading-[1.3] text-gray-11">
            {effectiveSquads.length > 0 ? effectiveSquads.join(", ") : "No squad"}
          </p>
        </div>

        <div className="relative flex w-full flex-col items-center gap-4">
          <TierPill tier={tier} />
          {draft.types.length > 0 && (
            <div className="flex flex-wrap items-start justify-center gap-1.5">
              {draft.types.map((tid) => (
                <span
                  key={tid}
                  className="rounded-[32px] border border-gray-6 bg-gray-3 p-2 text-xs font-medium leading-[1.3] text-gray-11"
                >
                  {KOL_TYPE_MAP[tid]?.label ?? tid}
                </span>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Barra de 2px do nível — sempre cheia, no degradê do tier (node 901:18376). */}
      <div className={cn("h-0.5 w-full shrink-0 rounded-[32px] bg-linear-to-r", tier.bar)} />

      {editing && (
        <div className="flex flex-col gap-4 border-b border-gray-6 px-4 py-5">
          <p className="text-sm leading-[1.3] text-gray-11">This user’s tier</p>
          <div className="flex flex-wrap gap-2">
            {KOL_TIERS.slice().reverse().map((t) => {
              const on = t.id === tier.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  aria-pressed={on}
                  aria-label={`Tier ${t.label}`}
                  // Escolher o nível grava a relevância no MEIO da faixa; se já
                  // está dentro dela, o valor fino do usuário é preservado.
                  onClick={() =>
                    set(
                      "relevance",
                      draft.relevance >= t.min && draft.relevance <= t.max
                        ? draft.relevance
                        : Math.round((t.min + t.max) / 2),
                    )
                  }
                  className={cn(
                    "rounded-[32px] transition-opacity",
                    on ? "opacity-100" : "opacity-45 hover:opacity-80",
                  )}
                >
                  <TierPill tier={t} />
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="flex flex-col gap-2 p-4">
        <p className="text-base leading-[1.3] text-gray-12">Twitter</p>
        {editing ? (
          <div className="flex h-11 items-center gap-2 rounded-lg border border-gray-6 bg-gray-2 px-3">
            <XIcon className="size-4 shrink-0 text-gray-11" />
            <input
              value={draft.twitter}
              onChange={(e) => set("twitter", e.target.value)}
              placeholder="@handle"
              aria-label="KOL Twitter / X"
              className="min-w-0 flex-1 bg-transparent text-sm leading-[1.3] text-gray-12 outline-none placeholder:text-gray-11"
            />
          </div>
        ) : twHandle ? (
          <a
            href={`https://x.com/${encodeURIComponent(twHandle)}`}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-2 text-sm leading-[1.3] text-gray-11 transition-colors hover:text-gray-12"
          >
            <XIcon className="size-4 shrink-0" />
            <span className="min-w-0 truncate">@{twHandle}</span>
          </a>
        ) : (
          <p className="text-sm leading-[1.3] text-gray-11">No Twitter on file.</p>
        )}
        {!editing && <ProfileReach profile={profile} />}
      </div>

      {/* Afiliações e estado da pesquisa — dados do radar, só leitura. Ficam
          fora da EDIÇÃO: lá a lateral é só o que o usuário pode mudar. */}
      {!editing && <ProfileSidebarBlocks profile={profile} />}
    </aside>
    </ScrollArea>
  );

  /** No FREE, carteiras e varredura viram um único convite ao Pro. */
  const walletsLock = (
    <EditSection label="Wallets" count={`${state.walletCount} total`} last>
      <ProLock
        title={
          state.walletCount === 1
            ? "See the wallet of this KOL"
            : `See the ${state.walletCount} wallets of this KOL`
        }
        detail="Wallets, sidewallets and copytraders are part of the Pro plan."
      />
    </EditSection>
  );

  /** Bloco da varredura — igual nos dois modos (node 901:18413 / 901:20251). */
  const sidewallets = (
    <div className="rounded-xl border border-gray-6 bg-gray-1/60 p-4">
      <SidewalletBlock
        // A varredura lê a Solana (Helius/Birdeye): carteira EVM não entra.
        wallets={draft.wallets.filter((w) => walletChainOf(w) === "SOLANA")}
        scans={scans}
        dismissed={draft.dismissed}
        onDismiss={(address) => set("dismissed", draft.dismissed.concat([address]))}
        onRun={async (address) => {
          await runScan(id, address);
        }}
        onOpenKol={onOpenKol}
      />
    </div>
  );

  /**
   * Coluna central do modo DETALHES (node 901:18393), agora em três abas:
   * Overview (notas + leitura do radar), Due diligence e Wallets. As abas ficam
   * FORA da rolagem — só o painel rola.
   */
  const mainView = (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <ProfileTabs
        value={tab}
        onChange={setTab}
        // No FREE as carteiras não vêm, mas a contagem sim.
        walletCount={walletsLocked ? state.walletCount : draft.wallets.length}
        idBase={tabsId}
      />
      {/* `key={tab}`: trocar de aba remonta a rolagem, que volta ao topo. */}
      <ScrollArea
        key={tab}
        className="flex min-h-0 flex-1 flex-col"
        viewportClassName="min-h-0 flex-1"
      >
      <div
        role="tabpanel"
        id={profilePanelId(tabsId, tab)}
        aria-labelledby={profileTabId(tabsId, tab)}
        className="flex flex-col"
      >
        {tab === "overview" && (
          <>
            <div className="flex flex-col gap-3 border-b border-gray-6 px-4 py-5">
              <p className="text-sm leading-[1.3] text-gray-11">About this trader</p>
              <p className="whitespace-pre-wrap text-base leading-[1.3] text-gray-12">
                {draft.notes.trim() || "No notes yet — use Edit to write."}
              </p>
            </div>
            <ProfileOverview
              profile={profile}
              tier={tier}
              walletCount={walletsLocked ? state.walletCount : draft.wallets.length}
            />
          </>
        )}

        {tab === "dd" && <ProfileDueDiligence profile={profile} tier={tier} />}

        {tab === "wallets" &&
          (walletsLocked ? (
            walletsLock
          ) : (
            <>
              <EditSection
                label="Wallets"
                count={`${viewWallets.length} of ${draft.wallets.length}`}
              >
                {draft.wallets.length === 0 ? (
                  <p className="text-sm text-gray-11">No wallets on file.</p>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <NetworkFilter
                        wallets={draft.wallets}
                        value={netFilter}
                        onChange={setNetFilter}
                      />
                      {/* Marca de uma vez as carteiras à vista (respeita o filtro
                          de rede); com todas marcadas, vira "Deselect all". */}
                      <button
                        type="button"
                        onClick={() => {
                          for (const w of viewWallets) {
                            if (allViewSelected || !isSelected(id, w.address)) {
                              toggleSelect(id, w, state.squads);
                            }
                          }
                        }}
                        className="flex h-8 items-center justify-center rounded border border-gray-6 bg-gray-3 px-3 text-sm leading-[1.3] whitespace-nowrap text-gray-11 transition-colors hover:border-gray-8 hover:bg-gray-4 hover:text-gray-12"
                      >
                        {allViewSelected ? "Deselect all" : "Select all wallets"}
                      </button>
                    </div>
                    <div className="flex flex-col gap-2">
                      {viewWallets.map((w) => (
                        <WalletRow
                          key={w.address}
                          name={w.name}
                          address={w.address}
                          chain={walletChainOf(w)}
                          selected={isSelected(id, w.address)}
                          // `hasOwnProperty`: a chave é um endereço vindo de
                          // dado — "constructor" não pode achar o protótipo.
                          stat={
                            profile &&
                            Object.prototype.hasOwnProperty.call(profile.walletStats, w.address)
                              ? profile.walletStats[w.address]
                              : undefined
                          }
                          onToggle={() => toggleSelect(id, w, state.squads)}
                        />
                      ))}
                    </div>
                  </>
                )}
              </EditSection>

              <EditSection label="Sidewallets / Copytraders" last>
                {sidewallets}
              </EditSection>
            </>
          ))}
      </div>
      </ScrollArea>
    </div>
  );

  /** Coluna central do modo EDIÇÃO (node 901:20216). */
  const mainEdit = (
    <ScrollArea
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      viewportClassName="min-h-0 flex-1"
    >
    <div className="flex flex-col">
      <section className="flex flex-col gap-2 border-b border-gray-6 px-4 py-5">
        <p className="text-base leading-[1.3] text-gray-12">Notes</p>
        <textarea
          value={draft.notes}
          onChange={(e) => set("notes", e.target.value)}
          maxLength={NOTES_MAX}
          rows={5}
          placeholder="e.g. Usually buys early on low-mcap runners…"
          aria-label="KOL notes"
          className="w-full resize-y rounded-lg border border-gray-6 bg-gray-2 px-3 py-4 text-sm leading-[1.3] text-gray-12 outline-none placeholder:text-gray-11 focus:border-secundaria-11/60"
        />
        <p
          className={cn(
            "text-right text-sm leading-[1.3] tabular-nums",
            draft.notes.length > NOTES_MAX ? "text-vermelho-11" : "text-gray-11",
          )}
        >
          {draft.notes.length}/{NOTES_MAX} characters
        </p>
      </section>

      <EditSection label="Trader type" count={`${draft.types.length} total`}>
        <div className="flex flex-wrap gap-2">
          {KOL_TYPES.map((t) => (
            <ChoiceChip
              key={t.id}
              label={t.label}
              selected={draft.types.includes(t.id)}
              onClick={() => {
                const next = new Set(draft.types);
                if (next.has(t.id)) next.delete(t.id);
                else next.add(t.id);
                set("types", Array.from(next));
              }}
            />
          ))}
        </div>
      </EditSection>

      {/*
       * Squads não aparecem no node, mas ESTE é o único lugar que põe um KOL num
       * squad (o gerenciador só renomeia/apaga) — tirar a seção quebraria o
       * filtro de squad da rail. Segue a linguagem dos chips acima.
       *
       * Os do PRESET são globais (só o ADMIN escreve): aparecem como etiqueta
       * fixa, sem clique, porque tirá-los daqui daria a impressão de que sumiram
       * para todo mundo.
       */}
      <EditSection label="Squads" count={`${effectiveSquads.length} total`}>
        <div className="flex flex-wrap gap-2">
          {presetSquads.map((s) => (
            <span
              key={s}
              title="Preset squad — applies to all users"
              className="rounded-[32px] border border-gray-6 bg-gray-2 p-2 text-xs font-medium leading-[1.3] text-gray-11"
            >
              {s}
            </span>
          ))}
          {draft.ownSquads.map((s) => (
            <ChoiceChip
              key={s}
              label={s}
              selected
              onClick={() =>
                set(
                  "ownSquads",
                  draft.ownSquads.filter((x) => x !== s),
                )
              }
            />
          ))}
        </div>

        {/* Squads que o usuário já usa em OUTROS KOLs — um clique para reusar
            em vez de redigitar (e sem criar variação de grafia). */}
        {suggestedSquads.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {suggestedSquads.map((s) => (
              <ChoiceChip key={s} label={s} selected={false} onClick={() => addSquad(s)} />
            ))}
          </div>
        )}

        <div className="flex items-center gap-3">
          <input
            value={newSquad}
            onChange={(e) => setNewSquad(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter") return;
              e.preventDefault();
              addSquad(newSquad);
            }}
            placeholder="New squad"
            aria-label="New squad"
            className="h-10 min-w-0 flex-1 rounded-lg border border-gray-6 bg-gray-2 px-3 text-sm leading-[1.3] text-gray-12 outline-none placeholder:text-gray-11 focus:border-secundaria-11/60"
          />
          <button
            type="button"
            onClick={() => addSquad(newSquad)}
            // A seção de carteiras logo abaixo tem outro "Adicionar": sem o
            // rótulo acessível os dois botões ficam indistinguíveis por nome.
            aria-label="Add squad"
            className="flex h-10 shrink-0 items-center justify-center rounded-lg border border-gray-6 bg-gray-3 px-4 text-sm font-semibold text-gray-12 transition-colors hover:bg-gray-4"
          >
            Add
          </button>
        </div>
      </EditSection>

      {walletsLocked ? (
        walletsLock
      ) : (
      <>
      <EditSection label="Wallets" count={`${draft.wallets.length} total`}>
        {draft.wallets.length > 0 && (
          <div className="flex flex-col gap-2">
            {draft.wallets.map((w) => (
              <WalletRow
                key={w.address}
                name={w.name}
                address={w.address}
                chain={walletChainOf(w)}
                onChainChange={(chain) =>
                  set(
                    "wallets",
                    draft.wallets.map((x) => (x.address === w.address ? { ...x, chain } : x)),
                  )
                }
                onRemove={() =>
                  set("wallets", draft.wallets.filter((x) => x.address !== w.address))
                }
              />
            ))}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <input
            value={wName}
            onChange={(e) => setWName(e.target.value)}
            placeholder="Nickname"
            aria-label="Wallet nickname"
            className="h-10 w-[165px] shrink-0 rounded-lg border border-gray-6 bg-gray-2 px-3 text-sm leading-[1.3] text-gray-12 outline-none placeholder:text-gray-11 focus:border-secundaria-11/60"
          />
          <input
            value={wAddr}
            onChange={(e) => {
              setWAddr(e.target.value);
              setWChain((c) => autoChain(e.target.value, c));
            }}
            placeholder="Wallet address"
            aria-label="Wallet address"
            className="h-10 min-w-[180px] flex-1 rounded-lg border border-gray-6 bg-gray-2 px-3 text-sm leading-[1.3] text-gray-12 outline-none placeholder:text-gray-11 focus:border-secundaria-11/60"
          />
          <NetworkSelect value={wChain} address={wAddr} onChange={setWChain} />
          <button
            type="button"
            disabled={!canAddWallet}
            onClick={() => {
              const addr = wAddr.trim();
              if (!canAddWallet || !wChain) return;
              set(
                "wallets",
                draft.wallets.concat([{ name: wName.trim() || "Wallet", address: addr, chain: wChain }]),
              );
              setWName("");
              setWAddr("");
              setWChain(null);
            }}
            className="flex h-10 shrink-0 items-center justify-center rounded-lg bg-principal-9 px-6 text-sm font-semibold text-gray-1 transition-colors hover:bg-principal-10 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Add
          </button>
        </div>
        {wAddrError && (
          <p role="alert" className="text-xs text-vermelho-11">
            {wAddrError}
          </p>
        )}
      </EditSection>

      <EditSection label="Sidewallets / Copytraders">{sidewallets}</EditSection>
      </>
      )}

      <section className="px-4 py-5">
        <div className="flex items-center justify-between gap-4 rounded-lg border border-vermelho-5 bg-vermelho-5/10 p-4">
          <div className="flex min-w-0 flex-col gap-2">
            <p className="text-base font-semibold leading-[1.1] text-gray-12">Remove</p>
            <p className="text-[13px] text-gray-11">
              You lose the notes, the rating and the wallets linked to this KOL
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              if (!window.confirm("Remove this KOL from your collection?")) return;
              removeKol(id, state.isCustom);
              onClose();
            }}
            className="flex h-10 shrink-0 items-center justify-center rounded-lg bg-vermelho-9 px-5 text-sm font-semibold text-gray-12 transition-colors hover:bg-vermelho-10"
          >
            Remove KOL
          </button>
        </div>
      </section>
    </div>
    </ScrollArea>
  );

  return (
    <Modal
      open
      onClose={guardedClose}
      className="max-w-5xl rounded-2xl"
      bodyScroll={false}
      bodyClassName="flex overflow-hidden"
      footer={
        editing ? (
          <div className="flex items-center justify-end gap-3">
            <button
              type="button"
              onClick={() => canLeave() && setEditing(false)}
              className="mr-auto text-sm text-gray-11 underline underline-offset-2 transition-colors hover:text-gray-12"
            >
              Back to details
            </button>
            <button
              type="button"
              disabled={!dirty || saving}
              onClick={() => setDraft(initial)}
              className="flex h-12 items-center justify-center rounded-lg border border-gray-6 bg-gray-3 px-5 text-base font-semibold text-gray-12 transition-colors hover:bg-gray-4 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Discard
            </button>
            <button
              type="button"
              disabled={!dirty || saving}
              onClick={save}
              className="flex h-12 items-center justify-center rounded-lg bg-principal-9 px-5 text-base font-semibold text-gray-1 transition-colors hover:bg-principal-10 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {saving ? "Saving…" : "Save change"}
            </button>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <ProfileFootNotice name={state.name} />
            <div className="flex items-center justify-end gap-2">
              {dirty && <span className="mr-auto text-xs text-gray-11">Unsaved changes.</span>}
              {/* Date of the data snapshot, only with a profile. Sits on the left;
                  when the unsaved notice already took that end, it sits next to it. */}
              <ProfileSnapshotLine profile={profile} className={dirty ? undefined : "mr-auto"} />
              <button
                type="button"
                onClick={guardedClose}
                className="flex h-12 items-center justify-center rounded-lg border border-gray-6 bg-gray-3 px-5 text-base font-semibold text-gray-12 transition-colors hover:bg-gray-4"
              >
                Close
              </button>
              <button
                type="button"
                onClick={() => setEditing(true)}
                className="flex h-12 items-center justify-center gap-2 rounded-lg bg-principal-9 px-5 text-base font-semibold text-gray-1 transition-colors hover:bg-principal-10"
              >
                <Pencil className="size-5" strokeWidth={2} />
                Edit
              </button>
            </div>
          </div>
        )
      }
      title={
        editing ? (
          <span className="truncate text-lg font-semibold leading-[1.1] text-gray-12">
            Editing profile
          </span>
        ) : (
          <div className="flex items-center gap-2">
            <div className="flex items-center">
              <button
                type="button"
                onClick={() => canLeave() && onStep(-1)}
                aria-label="Previous"
                className="flex size-8 items-center justify-center rounded text-gray-11 transition-colors hover:bg-gray-3 hover:text-gray-12"
              >
                <ChevronLeft className="size-6" strokeWidth={2} />
              </button>
              <button
                type="button"
                onClick={() => canLeave() && onStep(1)}
                aria-label="Next"
                className="flex size-8 items-center justify-center rounded text-gray-11 transition-colors hover:bg-gray-3 hover:text-gray-12"
              >
                <ChevronRight className="size-6" strokeWidth={2} />
              </button>
            </div>
            <span className="truncate text-lg font-semibold leading-[1.1] text-gray-12">
              Profile details
            </span>
          </div>
        )
      }
    >
      <div className="flex min-h-0 w-full flex-1 flex-col md:flex-row">
        {sidebar}
        {editing ? mainEdit : mainView}
      </div>
    </Modal>
  );
}
