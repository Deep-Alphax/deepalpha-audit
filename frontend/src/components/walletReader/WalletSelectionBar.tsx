"use client";

import { Copy, Download } from "lucide-react";

import {
  buildSelectionPayload,
  countDistinctWallets,
  downloadFile,
  type SelectedWallet,
} from "@/lib/walletReader/exportWallets";

/**
 * Barra de ações da seleção de carteiras: contagem, Clear, Copy e Export
 * (`selected-wallets.txt`). A mesma no índice de KOLs e no Leaderboard. Não
 * desenha nada com a seleção vazia.
 */
export function WalletSelectionBar({
  selected,
  onClear,
}: {
  selected: Iterable<SelectedWallet>;
  onClear: () => void;
}) {
  const list = Array.from(selected);
  // Endereço repetido (a mesma wallet em dois KOLs) sai uma vez no arquivo.
  const count = countDistinctWallets(list);
  if (count === 0) return null;
  return (
    <div className="z-40 flex flex-wrap items-center gap-3 border-t border-gray-6 bg-gray-2/95 px-6 py-3 backdrop-blur">
      <span className="text-sm font-medium text-gray-12">
        {count} wallet{count !== 1 ? "s" : ""} selected
      </span>
      <div className="flex-1" />
      <button
        type="button"
        onClick={onClear}
        className="rounded-lg border border-gray-6 bg-gray-3 px-3 py-1.5 text-sm font-medium text-gray-11 transition-colors hover:text-gray-12"
      >
        Clear
      </button>
      <button
        type="button"
        onClick={() => navigator.clipboard?.writeText(buildSelectionPayload(list))}
        className="flex items-center gap-1.5 rounded-lg border border-gray-6 bg-gray-3 px-3 py-1.5 text-sm font-semibold text-gray-12 transition-colors hover:bg-gray-4"
      >
        <Copy className="size-4" strokeWidth={1.75} /> Copy
      </button>
      <button
        type="button"
        onClick={() => downloadFile("selected-wallets.txt", buildSelectionPayload(list), "text/plain")}
        className="flex items-center gap-1.5 rounded-lg bg-principal-9 px-3 py-1.5 text-sm font-semibold text-gray-1 transition-colors hover:bg-principal-10"
      >
        <Download className="size-4" strokeWidth={2} /> Export
      </button>
    </div>
  );
}
