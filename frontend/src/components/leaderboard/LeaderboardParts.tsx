"use client";

import { createElement, useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowDownRight, ArrowUpRight, Check, Copy } from "lucide-react";

import { cn } from "@/lib/cn";
import { TierPill } from "@/components/walletReader/KolCard";
import { NetworkBadge } from "@/components/walletReader/WalletNetwork";
import { KOL_TIERS, memeAvatarFor, type TierSpec } from "@/lib/walletReader/types";
import type { WalletChain } from "@/lib/walletReader/chains";
import {
  FARM_RISK,
  farmRiskOf,
  safeHttpUrl,
  traitIconByName,
  type KolTierId,
} from "@/lib/walletReader/profile";
import type { LeaderboardChain } from "@/lib/api/leaderboard";

/*
 * Peças da tabela do Leaderboard. Cor, emblema e rótulo de nível vêm de
 * `KOL_TIERS`; selo de rede de `WalletNetwork`; risco de `FARM_RISK`. Nada de
 * paleta própria aqui.
 */

/** Nível pelo id; id que este cliente não conhece cai no mais baixo. */
export function tierSpec(id: string | null | undefined): TierSpec {
  return KOL_TIERS.find((t) => t.id === id) ?? KOL_TIERS[0];
}

/** Níveis do topo para baixo (chips de filtro). */
export const TIERS_DESC: TierSpec[] = KOL_TIERS.slice().reverse();

const CHAIN: Record<LeaderboardChain, WalletChain> = {
  solana: "SOLANA",
  bsc: "BSC",
  base: "BASE",
  ethereum: "ETHEREUM",
};

export const CHAIN_LABEL: Record<LeaderboardChain, string> = {
  solana: "Solana",
  bsc: "BSC",
  base: "Base",
  ethereum: "Ethereum",
};

/** Selo da rede (16px), o mesmo das carteiras do perfil do KOL. */
export function ChainBadge({ chain, decorative }: { chain: LeaderboardChain; decorative?: boolean }) {
  const c = CHAIN[chain];
  if (!c) return null;
  return <NetworkBadge chain={c} size={16} decorative={decorative} />;
}

/**
 * Foto do trader. A `avatarUrl` é remota (foto do perfil do X): se não vier, não for
 * http(s) ou falhar ao carregar, cai no mesmo avatar de meme por hash dos
 * cards de KOL.
 */
export function TraderAvatar({
  seed,
  url,
  className,
}: {
  seed: string;
  url: string | null | undefined;
  className?: string;
}) {
  const [broken, setBroken] = useState(false);
  const remote = broken ? null : safeHttpUrl(url);
  return (
    // eslint-disable-next-line @next/next/no-img-element -- avatar remoto, tamanho fixo pequeno
    <img
      src={remote ?? memeAvatarFor(seed)}
      alt=""
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setBroken(true)}
      className={cn("shrink-0 rounded-full border border-gray-6 object-cover", className)}
    />
  );
}

/** Pílula do nível exibido (a mesma do card de KOL). */
export function LeaderboardTierPill({ tier, small }: { tier: KolTierId; small?: boolean }) {
  return <TierPill tier={tierSpec(tier)} className={small ? "gap-1.5 px-1.5 py-0.5" : undefined} />;
}

/**
 * Seta de sugestão: o radar leu outro nível, mas o do índice fica até um admin
 * mudar (nada muda sozinho no preset).
 */
export function SuggestionArrow({ shown, radar }: { shown: KolTierId; radar: KolTierId }) {
  if (shown === radar) return null;
  const from = KOL_TIERS.findIndex((t) => t.id === shown);
  const to = KOL_TIERS.findIndex((t) => t.id === radar);
  if (from < 0 || to < 0) return null;
  const up = to > from;
  const text = `On-chain reading suggests ${tierSpec(radar).label}. The index level stays until an admin changes it.`;
  const Icon = up ? ArrowUpRight : ArrowDownRight;
  return (
    <span role="img" aria-label={text} title={text} className="text-gray-10">
      <Icon className="size-4" strokeWidth={2} aria-hidden />
    </span>
  );
}

/** Nota 0–100: número + barra. */
export function ScoreBar({ value }: { value: number | null | undefined }) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return <span className="text-sm text-gray-9">—</span>;
  }
  return (
    <div className="flex items-center gap-2">
      <span className="w-8 text-right text-sm font-semibold tabular-nums text-gray-12">
        {Math.round(value)}
      </span>
      <span className="h-1.5 w-16 overflow-hidden rounded-full bg-gray-4" aria-hidden>
        <span
          className="block h-full rounded-full bg-principal-9"
          style={{ width: `${Math.max(0, Math.min(100, value))}%` }}
        />
      </span>
    </div>
  );
}

/** Selo do risco de farm, com o rótulo e a cor de `FARM_RISK`. */
export function RiskBadge({ risk }: { risk: string }) {
  const spec = FARM_RISK[farmRiskOf(risk)];
  return (
    <span
      title={spec.title}
      className={cn(
        "inline-flex items-center gap-1 whitespace-nowrap rounded-[32px] border px-2 py-0.5 text-xs font-medium",
        spec.box,
        spec.text,
      )}
    >
      <spec.Icon className="size-3.5" strokeWidth={2} aria-hidden />
      {spec.label}
    </span>
  );
}

/** Ícone de trait pelo nome lucide (`createElement`: o componente sai de tabela). */
export function TraitIconByName({ name, className }: { name: string; className?: string }) {
  return createElement(traitIconByName(name), { className, strokeWidth: 2, "aria-hidden": true });
}

/** Chip de filtro (rótulo + adorno opcional). */
export function FilterChip({
  label,
  active,
  onClick,
  children,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
  children?: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "flex h-8 items-center gap-1.5 whitespace-nowrap rounded-[32px] border px-3 text-[13px] font-medium transition-colors",
        active
          ? "border-principal-9 bg-principal-3 text-principal-11"
          : "border-gray-6 bg-gray-2 text-gray-11 hover:text-gray-12",
      )}
    >
      {children}
      {label}
    </button>
  );
}

/** Cabeçalho de coluna; com `onSort`, vira botão e marca a ordenação ativa. */
export function SortHeader({
  label,
  className,
  active,
  onSort,
}: {
  label: string;
  className?: string;
  active?: boolean;
  onSort?: () => void;
}) {
  return (
    <th
      scope="col"
      aria-sort={onSort ? (active ? "descending" : "none") : undefined}
      className={cn("py-2.5 pr-3 text-xs font-medium whitespace-nowrap text-gray-11", className)}
    >
      {onSort ? (
        <button
          type="button"
          onClick={onSort}
          className={cn(
            "inline-flex items-center gap-1 transition-colors",
            active ? "text-principal-11" : "hover:text-gray-12",
          )}
        >
          {label}
          {active && <ArrowDown className="size-3" strokeWidth={2} aria-hidden />}
        </button>
      ) : (
        label
      )}
    </th>
  );
}

/** Caixa de seleção com estado "parcial" (algumas wallets do trader marcadas). */
export function SelectBox({
  checked,
  indeterminate = false,
  disabled,
  label,
  onChange,
}: {
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  label: string;
  onChange: () => void;
}) {
  const ref = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate && !checked;
  }, [indeterminate, checked]);
  return (
    <input
      ref={ref}
      type="checkbox"
      checked={checked}
      disabled={disabled}
      aria-label={label}
      onChange={onChange}
      onClick={(e) => e.stopPropagation()}
      className="size-4 cursor-pointer accent-[var(--color-principal-9)] disabled:cursor-not-allowed disabled:opacity-40"
    />
  );
}

/** Copiar endereço, com o mesmo retorno visual da linha de carteira do perfil. */
export function CopyAddress({ address }: { address: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      aria-label="Copy address"
      onClick={(e) => {
        e.stopPropagation();
        navigator.clipboard?.writeText(address).then(
          () => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1100);
          },
          () => {},
        );
      }}
      className="flex size-6 items-center justify-center rounded text-gray-9 transition-colors hover:bg-gray-3 hover:text-gray-12"
    >
      {copied ? (
        <Check className="size-3.5 text-green-11" strokeWidth={2} />
      ) : (
        <Copy className="size-3.5" strokeWidth={1.75} />
      )}
    </button>
  );
}

/** Endereço encurtado: "7xKX…9fQ2". */
export const shortAddress = (a: string) => (a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a);
