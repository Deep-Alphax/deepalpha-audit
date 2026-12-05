"use client";

import { Fragment } from "react";
import { BadgeCheck, ChevronDown, ChevronUp, Crown, FileText, IdCard } from "lucide-react";

import { cn } from "@/lib/cn";
import { XIcon } from "@/components/walletReader/KolCard";
import { PositionChange } from "@/components/ranking/Podium";
import { Skeleton, SkeletonGroup } from "@/components/ui/Skeleton";
import {
  ChainBadge,
  LeaderboardTierPill,
  RiskBadge,
  ScoreBar,
  SelectBox,
  SortHeader,
  SuggestionArrow,
  TraderAvatar,
  TraitIconByName,
  tierSpec,
} from "@/components/leaderboard/LeaderboardParts";
import {
  AMBER_CHIP,
  FARM_RISK,
  RISK_NAME,
  attributeLabel,
  compact,
  farmRiskOf,
  hold,
  money,
  pct,
  pnlColor,
} from "@/lib/walletReader/profile";
import type { LeaderboardTrader, LeaderboardTraderSort } from "@/lib/api/leaderboard";

/** Colunas da tabela (o detalhe expandido ocupa todas). */
const COLS = 14;

export type TraderSelection = "none" | "some" | "all";

interface TradersTableProps {
  rows: LeaderboardTrader[];
  loading: boolean;
  empty: string;
  sort: LeaderboardTraderSort;
  onSort: (s: LeaderboardTraderSort) => void;
  openHandle: string | null;
  onToggleOpen: (handle: string) => void;
  /** Sem carteiras visíveis (FREE): sem coluna de seleção. */
  selectable: boolean;
  selectionOf: (row: LeaderboardTrader) => TraderSelection;
  onToggleSelect: (row: LeaderboardTrader) => void;
  onOpenProfile: (kolId: string) => void;
}

/** "Rank change over 7 days": vazio até existirem 7 fotos para comparar. */
function Change7d({ change }: { change: number | null }) {
  if (!change) {
    return (
      <span
        className="text-xs text-gray-9"
        title="Rank change over 7 days: shows after 7 daily snapshots"
      >
        —
      </span>
    );
  }
  return <PositionChange change={change} size="sm" />;
}

function TraderDetail({
  row,
  onOpenProfile,
}: {
  row: LeaderboardTrader;
  onOpenProfile: (kolId: string) => void;
}) {
  const risk = FARM_RISK[farmRiskOf(row.risk)];
  const handle = row.handle.replace(/^@/, "");
  return (
    <div className="grid gap-6 rounded-lg border border-gray-6 bg-gray-1 p-5 lg:grid-cols-3">
      <div className="flex flex-col gap-2.5">
        <p className="text-xs font-medium tracking-wide text-gray-11 uppercase">Why this score</p>
        {row.breakdown.length === 0 && <p className="text-xs text-gray-9">No breakdown yet</p>}
        {row.breakdown.map((b) => (
          <div key={b.key} className="flex items-center gap-3">
            <span className="w-32 shrink-0 text-xs text-gray-11">{attributeLabel(b.key).label}</span>
            <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-gray-4" aria-hidden>
              <span
                className={cn(
                  "block h-full rounded-full",
                  b.score >= 60 ? "bg-green-9" : b.score >= 40 ? "bg-principal-9" : "bg-vermelho-9",
                )}
                style={{ width: `${Math.max(0, Math.min(100, b.score))}%` }}
              />
            </span>
            <span className="w-14 text-right text-xs tabular-nums text-gray-12">
              {Math.round(b.score)} <span className="text-gray-9">×{b.weight}</span>
            </span>
          </div>
        ))}
      </div>

      <div className="flex flex-col gap-2.5">
        <p className="text-xs font-medium tracking-wide text-gray-11 uppercase">Traits</p>
        <div className="flex flex-wrap gap-1.5">
          {row.traits.length === 0 ? (
            <span className="text-xs text-gray-9">None yet</span>
          ) : (
            row.traits.map((t, i) => (
              <span
                key={`${t.label}-${i}`}
                title={t.why}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-[32px] border px-2.5 py-1 text-xs font-medium",
                  t.kind === "debuff" ? AMBER_CHIP : "border-green-7 bg-green-3 text-green-11",
                )}
              >
                <TraitIconByName name={t.icon} className="size-3.5" />
                {t.label}
              </span>
            ))
          )}
        </div>
        <p className="mt-2 text-xs font-medium tracking-wide text-gray-11 uppercase">{RISK_NAME}</p>
        <ul className="flex list-disc flex-col gap-1 pl-4 text-xs leading-[1.45] text-gray-12">
          {row.reasons.length > 0 ? (
            row.reasons.map((r, i) => <li key={i}>{r}</li>)
          ) : (
            <li>{risk.blurb}</li>
          )}
        </ul>
      </div>

      <div className="flex flex-col gap-3">
        <p className="text-xs font-medium tracking-wide text-gray-11 uppercase">Profile</p>
        <dl className="grid grid-cols-2 gap-y-1.5 text-xs">
          <dt className="text-gray-11">Followers</dt>
          <dd className="text-right tabular-nums text-gray-12">{compact(row.followers)}</dd>
          <dt className="text-gray-11">Wallets read</dt>
          <dd className="text-right tabular-nums text-gray-12">{row.walletCount}</dd>
          <dt className="text-gray-11">On-record items</dt>
          <dd className="text-right tabular-nums text-gray-12">{row.alerts}</dd>
        </dl>
        <div className="mt-auto flex flex-wrap gap-2">
          {row.kol ? (
            <button
              type="button"
              onClick={() => onOpenProfile(row.kol!.id)}
              className="flex h-9 items-center gap-1.5 rounded-lg bg-principal-9 px-4 text-sm font-semibold text-gray-1 transition-colors hover:bg-principal-10"
            >
              <IdCard className="size-4" strokeWidth={2} aria-hidden /> Open profile
            </button>
          ) : (
            handle && (
              <a
                href={`https://x.com/${encodeURIComponent(handle)}`}
                target="_blank"
                rel="noopener noreferrer"
                className="flex h-9 items-center gap-1.5 rounded-lg border border-gray-6 bg-gray-2 px-4 text-sm font-medium text-gray-12 transition-colors hover:border-gray-8"
              >
                <XIcon className="size-4" /> Open X profile
              </a>
            )
          )}
        </div>
      </div>
    </div>
  );
}

function TraderRow({
  row,
  position,
  open,
  props,
}: {
  row: LeaderboardTrader;
  position: number;
  open: boolean;
  props: TradersTableProps;
}) {
  const tier = tierSpec(row.tier);
  const sel = props.selectable ? props.selectionOf(row) : "none";
  const toggle = () => props.onToggleSelect(row);
  return (
    <Fragment>
      <tr
        onClick={() => props.onToggleOpen(row.handle)}
        className={cn(
          "cursor-pointer border-b border-gray-5 transition-colors hover:bg-gray-2",
          open && "bg-gray-2",
        )}
      >
        <td className="relative w-12 py-3 pl-4">
          {/* Borda esquerda na cor viva do nível exibido. */}
          <span aria-hidden className={cn("absolute inset-y-0 left-0 w-[3px] bg-current", tier.accent)} />
          {position <= 3 ? (
            <span
              role="img"
              aria-label={`#${position}`}
              className="flex size-6 items-center justify-center rounded-full bg-principal-3 text-principal-11"
            >
              <Crown className="size-3.5" strokeWidth={2} aria-hidden />
            </span>
          ) : (
            <span className="text-sm tabular-nums text-gray-11">{position}</span>
          )}
        </td>
        {props.selectable && (
          <td className="w-8 pr-2">
            <SelectBox
              checked={sel === "all"}
              indeterminate={sel === "some"}
              disabled={row.wallets.length === 0}
              label={`Select the wallets of ${row.name}`}
              onChange={toggle}
            />
          </td>
        )}
        <td className="hidden w-12 md:table-cell">
          <Change7d change={row.change7d} />
        </td>
        <td className="py-3 pr-3">
          <div className="flex min-w-0 items-center gap-3">
            <TraderAvatar seed={row.handle} url={row.avatarUrl} className="size-9" />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-sm font-semibold text-gray-12">{row.name}</span>
                {row.kol ? (
                  <span role="img" aria-label="In the KOL index" title="In the KOL index" className="text-principal-11">
                    <BadgeCheck className="size-3.5" strokeWidth={2} aria-hidden />
                  </span>
                ) : (
                  <span
                    title="Not in the KOL index yet"
                    className="rounded-[32px] border border-secundaria-7 bg-secundaria-3 px-1.5 text-[10px] font-semibold tracking-wide text-secundaria-11 uppercase"
                  >
                    New
                  </span>
                )}
                {row.alerts > 0 && (
                  <span
                    role="img"
                    aria-label={`${row.alerts} on-record item${row.alerts !== 1 ? "s" : ""}`}
                    title={`${row.alerts} on-record item${row.alerts !== 1 ? "s" : ""}`}
                    className="text-gray-11"
                  >
                    <FileText className="size-3.5" strokeWidth={2} aria-hidden />
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1.5 text-xs text-gray-11">
                @{row.handle.replace(/^@/, "")}
                {row.chains.map((c) => (
                  <ChainBadge key={c} chain={c} />
                ))}
              </div>
            </div>
          </div>
        </td>
        <td className="py-3 pr-3">
          <div className="flex items-center gap-1">
            <LeaderboardTierPill tier={row.tier} />
            <SuggestionArrow shown={row.tier} radar={row.radarTier} />
          </div>
        </td>
        <td className="py-3 pr-3">
          <ScoreBar value={row.score} />
        </td>
        <td className={cn("py-3 pr-3 text-right text-sm font-semibold tabular-nums", pnlColor(row.pnlAll))}>
          {money(row.pnlAll)}
        </td>
        <td className={cn("hidden py-3 pr-3 text-right text-sm tabular-nums lg:table-cell", pnlColor(row.pnl30))}>
          {money(row.pnl30)}
        </td>
        <td className="hidden py-3 pr-3 text-right text-sm tabular-nums text-gray-12 lg:table-cell">
          {pct(row.winRate)}
        </td>
        <td className="hidden py-3 pr-3 text-right text-sm tabular-nums text-gray-12 xl:table-cell">
          {hold(row.holdSec)}
        </td>
        <td className="hidden py-3 pr-3 text-right text-sm tabular-nums text-gray-12 xl:table-cell">
          {compact(row.tokens30)}
        </td>
        <td className="py-3 pr-3">
          <RiskBadge risk={row.risk} />
        </td>
        <td className="hidden py-3 pr-3 text-right text-sm tabular-nums text-gray-12 md:table-cell">
          {compact(row.smartFollowers)}
        </td>
        <td className="w-10 pr-3">
          <button
            type="button"
            aria-expanded={open}
            aria-label={`${open ? "Hide" : "Show"} details for ${row.name}`}
            onClick={(e) => {
              e.stopPropagation();
              props.onToggleOpen(row.handle);
            }}
            className="flex size-6 items-center justify-center rounded text-gray-10 transition-colors hover:text-gray-12"
          >
            {open ? <ChevronUp className="size-4" aria-hidden /> : <ChevronDown className="size-4" aria-hidden />}
          </button>
        </td>
      </tr>
      {open && (
        <tr className="border-b border-gray-5 bg-gray-2">
          <td colSpan={COLS} className="px-4 pt-1 pb-5">
            <TraderDetail row={row} onOpenProfile={props.onOpenProfile} />
          </td>
        </tr>
      )}
    </Fragment>
  );
}

/** Tabela ranqueada de traders (pessoas, com as wallets agrupadas). */
export function TradersTable(props: TradersTableProps) {
  const { rows, loading, empty, sort, onSort, selectable } = props;
  const h = (label: string, key: LeaderboardTraderSort | null, className?: string) => (
    <SortHeader
      label={label}
      className={className}
      active={key !== null && sort === key}
      onSort={key ? () => onSort(key) : undefined}
    />
  );
  return (
    <div className="overflow-x-auto [scrollbar-width:thin]">
      <table aria-label="Traders" aria-busy={loading || undefined} className="w-full min-w-[880px] border-collapse text-left">
        <thead className="border-b border-gray-6 bg-gray-2">
          <tr>
            {h("#", "rank", "pl-4")}
            {selectable && (
              <th scope="col" className="w-8 pr-2">
                <span className="sr-only">Select</span>
              </th>
            )}
            {h("7D", null, "hidden md:table-cell")}
            {h("Trader", null)}
            {h("Tier", null)}
            {h("Score", "score")}
            {h("Lifetime PnL", "pnlAll", "text-right")}
            {h("30D PnL", "pnl30", "hidden text-right lg:table-cell")}
            {h("Win rate", "winRate", "hidden text-right lg:table-cell")}
            {h("Median hold", null, "hidden text-right xl:table-cell")}
            {h("Tokens 30D", null, "hidden text-right xl:table-cell")}
            {h(RISK_NAME, null)}
            {h("Smart foll.", "smart", "hidden text-right md:table-cell")}
            <th scope="col">
              <span className="sr-only">Details</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {loading ? (
            <tr>
              <td colSpan={COLS} className="p-0">
                <SkeletonGroup label="Loading traders">
                  {Array.from({ length: 8 }).map((_, i) => (
                    <div key={i} className="flex items-center gap-4 border-b border-gray-5 px-4 py-3">
                      <Skeleton className="h-4 w-6" />
                      <Skeleton className="size-9 rounded-full" />
                      <Skeleton className="h-4 w-40" />
                      <Skeleton className="h-7 w-24 rounded-full" />
                      <Skeleton className="h-4 w-24" />
                      <Skeleton className="ml-auto h-4 w-16" />
                      <Skeleton className="h-5 w-16 rounded-full" />
                    </div>
                  ))}
                </SkeletonGroup>
              </td>
            </tr>
          ) : rows.length === 0 ? (
            <tr>
              <td colSpan={COLS} className="px-6 py-16 text-center text-sm text-gray-11">
                {empty}
              </td>
            </tr>
          ) : (
            rows.map((r, i) => (
              <TraderRow
                key={r.handle}
                row={r}
                position={i + 1}
                open={props.openHandle === r.handle}
                props={props}
              />
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}
