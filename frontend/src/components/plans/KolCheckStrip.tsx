import { Button } from "@/components/ui/Button";

/*
 * Faixa "For teams" da tela de planos: o relatório para quem contrata KOL.
 * Não é um plano (não tem preço nem checkout aqui): o pedido chega por e-mail.
 */
const CONTACT = "mailto:contact@deepalpha.fun?subject=KOL%20Check";

export function KolCheckStrip() {
  return (
    <section
      aria-labelledby="kol-check-title"
      className="flex w-full max-w-[440px] flex-col gap-5 rounded-2xl border border-gray-6 bg-gray-2 p-5 lg:max-w-[912px] lg:flex-row lg:items-center lg:justify-between lg:gap-10"
    >
      <div className="flex min-w-0 flex-col gap-3">
        <p className="text-sm leading-[1.1] font-semibold text-principal-9">For teams</p>
        <h2 id="kol-check-title" className="text-[18px] leading-[1.2] font-semibold text-gray-12">
          Hiring KOLs for a campaign? Run a KOL Check first.
        </h2>
        <p className="max-w-[600px] text-sm leading-[1.5] text-gray-11">
          One report per KOL: what their wallets held before each promo post, what they sold in
          the next 24 and 72 hours, and which wallets are really theirs. Every line has a source.
          The KOL never pays us and can&apos;t change the report.
        </p>
      </div>
      <Button asChild variant="secondary" className="h-11 shrink-0 px-6 lg:w-auto">
        <a href={CONTACT}>Ask for a sample</a>
      </Button>
    </section>
  );
}
