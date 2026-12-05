"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, Play } from "lucide-react";
import toast from "react-hot-toast";

import { Skeleton } from "@/components/ui/Skeleton";
import { getAdminErrorMessage } from "@/lib/api/client";
import {
  getCollectorStatus,
  LEADERBOARD_COLLECTOR_KEY,
  LEADERBOARD_KEY,
  runCollector,
  type CollectorRunStatus,
} from "@/lib/api/leaderboard";
import { useSession } from "@/lib/auth/useSession";
import { cn } from "@/lib/cn";

/*
 * Coletor diário do Trench Board (roda dentro da API, 06:00 UTC). Mostra a
 * última execução e deixa o admin rodar agora — a leitura da GMGN leva ~25 min,
 * então o cartão consulta o estado a cada 30 s enquanto está rodando.
 */

const STATUS_LABEL: Record<CollectorRunStatus, string> = {
  ok: "Published",
  gmgn_failed: "GMGN read failed — nothing published",
  config: "Missing configuration",
  base_invalid: "Radar base missing or invalid",
  too_large: "Snapshot too large — nothing published",
  error: "Failed",
};

function formatWhen(iso: string | null): string {
  if (!iso) return "Never";
  return new Date(iso).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  });
}

function formatDuration(ms: number | null): string {
  if (ms === null) return "";
  const min = Math.round(ms / 60_000);
  return min >= 1 ? ` · ${min} min` : ` · ${Math.round(ms / 1000)} s`;
}

export function LeaderboardCollectorCard() {
  const { profile } = useSession();
  const isAdmin = profile?.role === "ADMIN";
  const qc = useQueryClient();

  const status = useQuery({
    queryKey: LEADERBOARD_COLLECTOR_KEY,
    queryFn: getCollectorStatus,
    enabled: isAdmin,
    refetchInterval: (q) => (q.state.data?.running ? 30_000 : false),
  });

  const run = useMutation({
    mutationFn: runCollector,
    onSuccess: ({ started }) => {
      toast.success(started ? "Collector started. It takes about 25 minutes." : "The collector is already running.");
      void qc.invalidateQueries({ queryKey: LEADERBOARD_COLLECTOR_KEY });
      void qc.invalidateQueries({ queryKey: LEADERBOARD_KEY });
    },
    onError: (e) => toast.error(getAdminErrorMessage(e, "Could not start the collector.")),
  });

  if (!isAdmin) return null;
  const s = status.data;

  return (
    <section
      aria-labelledby="collector-title"
      className="mb-8 rounded-xl border border-gray-6 bg-gray-2 p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 id="collector-title" className="text-base font-semibold text-gray-12">
            Trench Board collector
          </h2>
          <p className="mt-1 text-sm text-gray-11">
            Re-reads every radar wallet on GMGN once a day (06:00 UTC) and publishes the snapshot.
          </p>
        </div>
        <button
          type="button"
          onClick={() => run.mutate()}
          disabled={!s || !s.configured || s.running || run.isPending}
          className="inline-flex h-9 shrink-0 items-center gap-2 rounded-lg border border-gray-6 bg-gray-3 px-4 text-sm font-semibold text-gray-12 transition-colors hover:bg-gray-4 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {s?.running || run.isPending ? (
            <Loader2 className="size-4 animate-spin" aria-hidden />
          ) : (
            <Play className="size-4" aria-hidden />
          )}
          {s?.running ? "Running…" : "Run now"}
        </button>
      </div>

      {status.isLoading ? (
        <div className="mt-4 space-y-2" aria-hidden>
          <Skeleton className="h-4 w-64" />
          <Skeleton className="h-4 w-40" />
        </div>
      ) : status.isError ? (
        <p className="mt-4 text-sm text-danger-11">{getAdminErrorMessage(status.error, "Could not load the collector status.")}</p>
      ) : s ? (
        <dl className="mt-4 grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[auto_1fr]">
          <dt className="text-gray-11">Last run</dt>
          <dd className="text-gray-12">
            {formatWhen(s.lastRunAt)}
            {formatDuration(s.lastDurationMs)}
          </dd>
          <dt className="text-gray-11">Result</dt>
          <dd
            className={cn(
              s.lastStatus === "ok" ? "text-gray-12" : s.lastStatus ? "text-danger-11" : "text-gray-11",
            )}
          >
            {s.lastStatus ? STATUS_LABEL[s.lastStatus] : "—"}
            {s.lastMessage ? <span className="block text-gray-11">{s.lastMessage}</span> : null}
          </dd>
          <dt className="text-gray-11">Schedule</dt>
          <dd className="text-gray-12">
            {!s.configured
              ? "Off — GMGN keys are not set on the server"
              : s.enabled
                ? "Daily at 06:00 UTC"
                : "Off — manual runs only (LEADERBOARD_COLLECTOR_ENABLED)"}
          </dd>
        </dl>
      ) : null}
    </section>
  );
}
