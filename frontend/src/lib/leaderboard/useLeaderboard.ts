"use client";

import { keepPreviousData, useInfiniteQuery, useQuery } from "@tanstack/react-query";

import {
  LEADERBOARD_KEY,
  getLeaderboard,
  getLeaderboardTraders,
  getLeaderboardWallets,
  type LeaderboardTradersParams,
  type LeaderboardWalletsParams,
} from "@/lib/api/leaderboard";

/** A foto chega uma vez por dia: reler a cada 10 min basta. */
const STALE_MS = 5 * 60_000;
const REFRESH_MS = 10 * 60_000;

/** Linhas por página ("Load 25 more"). O servidor aceita até 100. */
export const LEADERBOARD_PAGE = 25;

type PageParams<T> = Omit<T, "offset" | "limit">;

export function useLeaderboardOverview() {
  return useQuery({
    queryKey: [...LEADERBOARD_KEY, "overview"],
    queryFn: getLeaderboard,
    staleTime: STALE_MS,
    refetchInterval: REFRESH_MS,
  });
}

/** Próximo offset, enquanto a última página veio cheia de linhas e falta chegar no total. */
function nextOffset(last: { rows: unknown[]; total: number }, lastParam: number) {
  const next = lastParam + last.rows.length;
  return last.rows.length > 0 && next < last.total ? next : undefined;
}

/** Traders paginados por offset. Os filtros são a chave: trocar um refaz a consulta. */
export function useLeaderboardTraders(
  params: PageParams<LeaderboardTradersParams>,
  enabled: boolean,
) {
  return useInfiniteQuery({
    queryKey: [...LEADERBOARD_KEY, "traders", params],
    queryFn: ({ pageParam }) =>
      getLeaderboardTraders({ ...params, offset: pageParam, limit: LEADERBOARD_PAGE }),
    initialPageParam: 0,
    getNextPageParam: (last, _pages, lastParam) => nextOffset(last, lastParam),
    enabled,
    staleTime: STALE_MS,
    placeholderData: keepPreviousData,
  });
}

/** Wallets paginadas. Quem não vê carteiras nem consulta (o servidor devolveria `locked`). */
export function useLeaderboardWallets(
  params: PageParams<LeaderboardWalletsParams>,
  enabled: boolean,
) {
  return useInfiniteQuery({
    queryKey: [...LEADERBOARD_KEY, "wallets", params],
    queryFn: ({ pageParam }) =>
      getLeaderboardWallets({ ...params, offset: pageParam, limit: LEADERBOARD_PAGE }),
    initialPageParam: 0,
    getNextPageParam: (last, _pages, lastParam) =>
      last.locked ? undefined : nextOffset(last, lastParam),
    enabled,
    staleTime: STALE_MS,
    placeholderData: keepPreviousData,
  });
}
