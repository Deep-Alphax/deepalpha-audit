import { Topbar } from "@/components/home/Topbar";
import { CouponRedeem } from "@/components/plans/CouponRedeem";
import { KolCheckStrip } from "@/components/plans/KolCheckStrip";
import { PlanCard, type PlanFeature } from "@/components/plans/PlanCard";
import { PlanCta } from "@/components/plans/PlanCta";
import { PlansBackground } from "@/components/plans/PlansBackground";
import { TEXT_TRIM } from "@/components/plans/textTrim";
import { PRO_PRICE_USD } from "@/lib/billing/price";
import { cn } from "@/lib/cn";
import { FOUNDING_OFFER } from "@/lib/landing/offer";

/*
 * Tela de Planos (Figma 972:24788).
 *
 * Reaproveita o <Topbar /> do app; o resto é o "Card Container" do node. O fundo
 * é a camada de luz WebGL de `PlansBackground` — a mesma que a borda dos cards e
 * os badges revelam por recorte (ver `PlanCard`).
 */

/*
 * Tem que bater com `backend/src/app/billing/plan-limits.ts` — lá é o que vale;
 * aqui é só a vitrine. Mudou um limite? Mude os dois.
 *
 * A linha do índice não sai dessa tabela: o acesso é por KOL. O Free abre os
 * perfis marcados como Free no admin e vê os outros como card com cadeado. O
 * texto segue o da página pública (`components/landing`): mudou lá, mude aqui.
 *
 * Radar e alertas são do Pro: a vitrine não promete nenhum dos dois ao Free.
 * O alerta dispara a partir das capturas do Radar, então um vai com o outro.
 */
const FREE_FEATURES: PlanFeature[] = [
  { title: "Monitored groups", detail: "Pro only" },
  {
    title: "KOL index",
    detail: "A selection of KOL profiles, with level, trading style and copy risk",
  },
  { title: "Tracked wallets", detail: "Your own wallet, with PnL net of fees" },
  { title: "Alerts", detail: "Pro only" },
];

/*
 * Mesma chave do bloco "Founding Members" da página pública: ligada, o card
 * Free ganha a faixa do rodapé; desligada, o card volta a ser como era.
 */
const FREE_FOOTNOTE = FOUNDING_OFFER.enabled ? "Founding Member spots are coming" : undefined;

const PRO_FEATURES: PlanFeature[] = [
  { title: "Monitored groups", detail: "Every group we monitor" },
  { title: "KOL index", detail: "Every KOL with their wallets, sidewallets and copytraders" },
  { title: "Tracked wallets", detail: "Up to 20" },
  { title: "Alerts", detail: "Unlimited, in the app and as push notifications" },
];

const DISPLAY_28 = "text-display-28 leading-[1.1] tracking-[1px]";

export function PlansScreen() {
  return (
    <div className="flex min-h-dvh flex-col bg-gray-1">
      {/* Camada de luz: fixa atrás de tudo (z-0). É o que a borda dos cards e os
          badges revelam por recorte. */}
      <PlansBackground />

      <div className="relative z-10 flex min-h-dvh flex-col">
        <Topbar />

        <main className="flex w-full flex-1 flex-col items-center gap-10 py-11">
          <div className="flex max-w-[629px] flex-col items-center justify-center gap-4 px-6">
            <h1
              className={cn(
                "text-display-24 text-center leading-[1.1] tracking-[1px] text-gray-12",
                TEXT_TRIM,
              )}
            >
              Free shows who to follow. Pro shows what they do.
            </h1>
            <p
              className={cn(
                "w-full text-center text-base leading-[1.3] text-gray-11",
                TEXT_TRIM,
              )}
            >
              Free opens a selection of KOL profiles and audits your own wallet.
              Pro adds the Radar, every KOL with their wallets, the Tracker, Copy
              Trade, alerts and Mentorship.
            </p>
          </div>

          <div className="flex w-full flex-col items-center gap-8 px-6 lg:flex-row lg:items-start lg:justify-center">
            <PlanCard
              tone="free"
              name="Free"
              nameHidden
              price={
                <span className={cn(DISPLAY_28, TEXT_TRIM)}>Free</span>
              }
              cta={<PlanCta tone="free" />}
              features={FREE_FEATURES}
              footnote={FREE_FOOTNOTE}
            />

            <PlanCard
              tone="pro"
              name="Pro"
              price={
                <>
                  <span className={cn(DISPLAY_28, TEXT_TRIM)}>$</span>
                  <span className={cn(DISPLAY_28, TEXT_TRIM)}>
                    {PRO_PRICE_USD.toFixed(2)}
                  </span>
                  <span className={cn("text-base leading-[1.3]", TEXT_TRIM)}>
                    / Per month
                  </span>
                </>
              }
              cta={
                // O cupom mora no card PRO, logo abaixo da compra: é o PRO que
                // ele libera. Fica FORA do `PlanCta` para não misturar resgate
                // com os meios de pagamento.
                <div className="flex w-full flex-col gap-3">
                  <PlanCta tone="pro" />
                  <CouponRedeem />
                </div>
              }
              features={PRO_FEATURES}
              footnote="Costs less than one rug fee"
            />
          </div>

          <div className="flex w-full justify-center px-6">
            <KolCheckStrip />
          </div>
        </main>
      </div>
    </div>
  );
}
