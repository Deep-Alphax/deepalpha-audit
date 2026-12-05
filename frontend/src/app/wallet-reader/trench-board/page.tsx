import type { Metadata } from "next";
import { LeaderboardScreen } from "@/components/leaderboard/LeaderboardScreen";

/*
 * Trench Board — aba da área de KOLs, entre KOLs e Deep Ranking: a leitura
 * on-chain diária do radar (uma foto por dia, mandada pelo coletor). Protegida
 * pelo middleware (`src/proxy.ts`), como o resto de /wallet-reader.
 */
export const metadata: Metadata = {
  title: "Trench Board",
};

export default function LeaderboardPage() {
  return <LeaderboardScreen />;
}
