"use client";

import { Search, X } from "lucide-react";

import type { CapturedMessage } from "@/lib/api/feed";
import { cn } from "@/lib/cn";
import { ChatMessageList } from "@/components/radar/ChatMessageList";
import { MessageSkeleton, SkeletonGroup } from "@/components/ui/Skeleton";

interface RadarFeedProps {
  messages: CapturedMessage[];
  isLoading: boolean;
  isFetchingNextPage: boolean;
  hasMore: boolean;
  loadMore: () => void;
  /** Nome do grupo selecionado (para a mensagem de vazio). `null` = todos. */
  selectedName: string | null;
  /** IDs chegados em tempo real — animam a entrada. */
  newIds: Set<string>;
  /** Seleciona o autor de uma mensagem (abre o perfil). */
  onSelectAuthor?: (authorId: string, authorName: string) => void;
  /** Termo de busca (mensagens/usuários). */
  search: string;
  onSearchChange: (value: string) => void;
  /** Alça de reordenar coluna (renderizada no header pela RadarScreen). */
  dragHandle?: React.ReactNode;
}

/** Barra de busca do feed (mensagens ou usuários). Server-side, debounced. */
function FeedSearch({
  value,
  onChange,
}: {
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <div className="relative">
      <Search
        className="pointer-events-none absolute left-3 top-1/2 size-5 -translate-y-1/2 text-gray-11"
        strokeWidth={1.75}
      />
      <input
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="Search messages..."
        aria-label="Search messages..."
        className={cn(
          "h-9 w-full rounded-lg border border-gray-6 bg-gray-1 pl-9 pr-14",
          "text-sm text-gray-12 placeholder:text-gray-11 outline-none",
          "focus-visible:border-secundaria-11/60 focus-visible:ring-2 focus-visible:ring-secundaria-11/30",
        )}
      />
      {value && (
        <button
          type="button"
          onClick={() => onChange("")}
          aria-label="Clear search"
          className="absolute right-2 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded-md text-gray-11 transition-colors hover:bg-gray-3 hover:text-gray-12"
        >
          <X className="size-4" strokeWidth={2} />
        </button>
      )}
    </div>
  );
}

/**
 * Coluna central: "Feed principal". Header + busca fixos no topo; o corpo é uma
 * lista estilo chat (novas embaixo, ver ChatMessageList) que rola sozinha.
 */
export function RadarFeed({
  messages,
  isLoading,
  isFetchingNextPage,
  hasMore,
  loadMore,
  selectedName,
  newIds,
  onSelectAuthor,
  search,
  onSearchChange,
  dragHandle,
}: RadarFeedProps) {
  const searching = search.trim().length > 0;

  return (
    <div className="flex max-h-[85dvh] min-h-0 flex-col lg:max-h-none lg:h-full">
      {/* Header: título à esquerda + busca à direita */}
      <div className="flex h-[46px] shrink-0 items-center justify-between gap-3 border-b border-gray-6 bg-gray-2 px-4">
        <div className="flex shrink-0 items-center gap-1">
          {dragHandle}
          <h2 className="text-base font-semibold text-gray-12">Main feed</h2>
        </div>
        {/* min-w-0: o feed pode ir p/ um slot lateral estreito — a busca encolhe. */}
        <div className="w-full min-w-0 max-w-[320px]">
          <FeedSearch value={search} onChange={onSearchChange} />
        </div>
      </div>

      {isLoading ? (
        <SkeletonGroup className="flex flex-col flex-1">
          {Array.from({ length: 6 }).map((_, i) => (
            <MessageSkeleton key={i} />
          ))}
        </SkeletonGroup>
      ) : messages.length === 0 ? (
        <div className="mx-4 mb-4 flex flex-col items-center gap-2 rounded-xl border border-gray-6 bg-gray-2 px-6 py-16 text-center">
          <p className="text-sm font-semibold text-gray-12">
            {searching ? "No results" : "No messages here"}
          </p>
          <p className="max-w-sm text-xs text-gray-11">
            {searching
              ? `Nothing found for "${search.trim()}".`
              : selectedName
                ? `No captures yet from "${selectedName}".`
                : "Captures from monitored groups show up here in real time."}
          </p>
        </div>
      ) : (
        <ChatMessageList
          messages={messages}
          hasOlder={hasMore}
          isLoadingOlder={isFetchingNextPage}
          loadOlder={loadMore}
          newIds={newIds}
          onSelectAuthor={onSelectAuthor}
          surface="list"
          showDayDividers
        />
      )}
    </div>
  );
}
