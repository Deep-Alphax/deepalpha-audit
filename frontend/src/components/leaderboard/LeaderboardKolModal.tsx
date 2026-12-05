"use client";

import type { ComponentProps } from "react";

import { KolProfileModal } from "@/components/walletReader/KolProfileModal";
import { useKolIndex } from "@/lib/walletReader/useKolIndex";

const NO_FILTERS = {};

/**
 * O perfil do KOL (o MESMO modal do índice) aberto a partir do Leaderboard.
 * O modal precisa do hook do índice (salvar, remover, squads conhecidos); ele
 * só é montado com o modal aberto, então a página do índice só é pedida quando
 * alguém abre um perfil.
 */
export function LeaderboardKolModal(props: Omit<ComponentProps<typeof KolProfileModal>, "index">) {
  const index = useKolIndex(NO_FILTERS);
  return <KolProfileModal {...props} index={index} />;
}
