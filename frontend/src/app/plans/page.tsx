import type { Metadata } from "next";

import { PlansScreen } from "@/components/plans/PlansScreen";

/* Planos (node Figma 972:24788) — comparativo Free x Pro. Rota pública: o
 * proxy (`src/proxy.ts`) libera /plans sem sessão. Sem conta, "Choose this
 * plan" manda para o login e o campo de cupom não aparece (`CouponRedeem` só
 * renderiza para quem está logado no Free). */
export const metadata: Metadata = {
  title: "Plans",
  description: "Compare the Free and Pro plans of Deep Alpha.",
  // Fora dos resultados de busca.
  robots: { index: false, follow: false },
};

export default function PlansPage() {
  return <PlansScreen />;
}
