import type { Metadata } from "next";
import { KolsAdmin } from "@/components/admin/KolsAdmin";
import { LeaderboardCollectorCard } from "@/components/admin/LeaderboardCollectorCard";

export const metadata: Metadata = {
  title: "Admin · KOL preset",
  robots: { index: false, follow: false },
};

/** Rota de admin: edita o preset GLOBAL de KOLs (o que todo usuário vê) e
 * acompanha o coletor diário do Trench Board. */
export default function AdminKolsPage() {
  return (
    <main className="mx-auto w-full max-w-5xl px-6 py-10">
      <LeaderboardCollectorCard />
      <KolsAdmin />
    </main>
  );
}
