"use client";

import { cn } from "@/lib/cn";
import { Skeleton, SkeletonGroup } from "@/components/ui/Skeleton";
import {
  ChainBadge,
  CopyAddress,
  LeaderboardTierPill,
  SelectBox,
  SortHeader,
  TraderAvatar,
  shortAddress,
  tierSpec,
} from "@/components/leaderboard/LeaderboardParts";
import { compact, hold, money, pct, pnlColor } from "@/lib/walletReader/profile";
import type { LeaderboardWallet, LeaderboardWalletSort } from "@/lib/api/leaderboard";

const COLS = 11;

/** Tokens criados a partir dos quais a wallet ganha a etiqueta "Deployer". */
const DEPLOYER_MIN = 20;

/** Tabela de wallets (cada endereço, inclusive os sem dono conhecido). */
export function WalletsTable({
  rows,
  loading,
  empty,
  sort,
  onSort,
  isSelected,
  onToggleSelect,
}: {
  rows: LeaderboardWallet[];
  loading: boolean;
  empty: string;
  sort: LeaderboardWalletSort;
  onSort: (s: LeaderboardWalletSort) => void;
  isSelected: (w: LeaderboardWallet) => boolean;
  onToggleSelect: (w: LeaderboardWallet) => void;
}) {
  const h = (label: string, key: LeaderboardWalletSort | null, className?: string) => (
    <SortHeader
      label={label}
      className={className}
      active={key !== null && sort === key}
      onSort={key ? () => onSort(key) : undefined}
    />
  );
  return (
    <div className="overflow-x-auto [scrollbar-width:thin]">
      <table aria-label="Wallets" aria-busy={loading || undefined} className="w-full min-w-[880px] border-collapse text-left">
        <thead className="border-b border-gray-6 bg-gray-2">
          <tr>
            {h("#", null, "pl-4")}
            <th scope="col" className="w-8 pr-2">
              <span className="sr-only">Select</span>
            </th>
            {h("Wallet", null)}
            {h("Owner", null)}
            {h("Owner tier", null)}
            {h("30D PnL", "pnl30", "text-right")}
            {h("Lifetime PnL", "pnlAll", "hidden text-right lg:table-cell")}
            {h("Win rate", "winRate", "hidden text-right lg:table-cell")}
            {h("Median hold", null, "hidden text-right xl:table-cell")}
            {h("Tokens 30D", null, "hidden text-right xl:table-cell")}
            {h("Flags", null)}
          </tr>
        </thead>
        <tbody>
          {loading ? (
            <tr>
              <td colSpan={COLS} className="p-0">
                <SkeletonGroup label="Loading wallets">
                  {Array.from({ length: 8 }).map((_, i) => (
                    <div key={i} className="flex items-center gap-4 border-b border-gray-5 px-4 py-3">
                      <Skeleton className="h-4 w-6" />
                      <Skeleton className="h-4 w-28" />
                      <Skeleton className="size-6 rounded-full" />
                      <Skeleton className="h-4 w-24" />
                      <Skeleton className="h-6 w-20 rounded-full" />
                      <Skeleton className="ml-auto h-4 w-16" />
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
            rows.map((w, i) => {
              const tier = w.owner ? tierSpec(w.owner.tier) : null;
              return (
                <tr key={`${w.chain}:${w.address}`} className="border-b border-gray-5 transition-colors hover:bg-gray-2">
                  <td className="relative w-12 py-3 pl-4 text-sm tabular-nums text-gray-11">
                    <span
                      aria-hidden
                      className={cn("absolute inset-y-0 left-0 w-[3px]", tier ? cn("bg-current", tier.accent) : "bg-gray-5")}
                    />
                    {i + 1}
                  </td>
                  <td className="w-8 pr-2">
                    <SelectBox
                      checked={isSelected(w)}
                      label={`Select wallet ${w.address}`}
                      onChange={() => onToggleSelect(w)}
                    />
                  </td>
                  <td className="py-3 pr-3">
                    <div className="flex items-center gap-2">
                      <ChainBadge chain={w.chain} />
                      <span className="font-mono text-sm text-gray-12" title={w.address}>
                        {shortAddress(w.address)}
                      </span>
                      <CopyAddress address={w.address} />
                    </div>
                  </td>
                  <td className="py-3 pr-3">
                    {w.owner ? (
                      <div className="flex items-center gap-2">
                        <TraderAvatar seed={w.owner.handle} url={w.owner.avatarUrl} className="size-6" />
                        <span className="text-sm text-gray-12">@{w.owner.handle.replace(/^@/, "")}</span>
                      </div>
                    ) : (
                      <span className="text-sm text-gray-9">Unknown owner</span>
                    )}
                  </td>
                  <td className="py-3 pr-3">
                    {w.owner ? <LeaderboardTierPill tier={w.owner.tier} small /> : <span className="text-xs text-gray-9">—</span>}
                  </td>
                  <td className={cn("py-3 pr-3 text-right text-sm font-semibold tabular-nums", pnlColor(w.pnl30))}>
                    {money(w.pnl30)}
                  </td>
                  <td className={cn("hidden py-3 pr-3 text-right text-sm tabular-nums lg:table-cell", pnlColor(w.pnlAll))}>
                    {money(w.pnlAll)}
                  </td>
                  <td className="hidden py-3 pr-3 text-right text-sm tabular-nums text-gray-12 lg:table-cell">
                    {pct(w.winRate)}
                  </td>
                  <td className="hidden py-3 pr-3 text-right text-sm tabular-nums text-gray-12 xl:table-cell">
                    {hold(w.holdSec)}
                  </td>
                  <td className="hidden py-3 pr-3 text-right text-sm tabular-nums text-gray-12 xl:table-cell">
                    {compact(w.tokens30)}
                  </td>
                  <td className="py-3 pr-4">
                    <div className="flex flex-wrap gap-1">
                      {w.washFlag && (
                        <span className="rounded-[32px] border border-principal-8 bg-principal-3 px-2 py-0.5 text-xs text-amber-11">
                          GMGN wash label
                        </span>
                      )}
                      {w.created >= DEPLOYER_MIN && (
                        <span
                          title={`${w.created} tokens created`}
                          className="rounded-[32px] border border-principal-8 bg-principal-3 px-2 py-0.5 text-xs text-amber-11"
                        >
                          Deployer
                        </span>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })
          )}
        </tbody>
      </table>
    </div>
  );
}
