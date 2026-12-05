import Link from "next/link";
import { ArrowRight } from "lucide-react";

import { Button } from "@/components/ui/Button";
import { cn } from "@/lib/cn";
import { FOUNDING_OFFER, offerDetailLine, type FoundingOffer } from "@/lib/landing/offer";
import { H2, INNER, SHELL, TEXT_LINK } from "@/components/landing/styles";

/** Cantoneira em "L" do card Gold do índice, reaproveitada no bloco. */
const CORNER_CLS =
  "pointer-events-none absolute size-10 rounded-tl-xl border-l border-t border-transparent bg-linear-to-b from-principal-9 to-principal-9 bg-origin-border " +
  "[mask-image:linear-gradient(#000_0_0),linear-gradient(#000_0_0)] [mask-clip:padding-box,border-box] [mask-composite:exclude]";

/**
 * Bloco de Membros Fundadores. O convite é criar a conta gratuita: o texto não
 * promete fila, ordem nem aviso por e-mail. A oferta chega por prop (padrão: a
 * constante) para o teste trocar os valores sem mexer no módulo.
 */
export function FoundingMembers({ offer = FOUNDING_OFFER }: { offer?: FoundingOffer }) {
  if (!offer.enabled) return null;
  const detail = offerDetailLine(offer);

  return (
    <section aria-labelledby="founding-title" className={SHELL}>
      <div className={cn(INNER, "py-16 md:py-24")}>
        {/* Visual do card Gold do índice: borda, degradê e cantoneiras. */}
        <div className="relative isolate overflow-hidden rounded-xl border border-principal-6 bg-[linear-gradient(112.5deg,var(--color-principal-3)_0%,var(--color-principal-1)_100%)]">
          <div
            aria-hidden
            className="pointer-events-none absolute -right-24 -top-24 -z-10 size-[420px] rounded-full bg-principal-9/10 blur-3xl"
          />
          {/* Mascote só do lg para cima, à direita da coluna de texto (que estreita
              para os dois não se encostarem). `lazy`: escondida, a arte nem baixa. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src="/plans/octopus-pro.png"
            alt=""
            aria-hidden
            width={566}
            height={436}
            loading="lazy"
            decoding="async"
            className="pointer-events-none absolute -bottom-4 right-4 -z-10 hidden w-auto lg:block lg:h-[260px] xl:right-12 xl:h-[380px]"
          />

          <div className="flex max-w-xl flex-col items-start gap-6 p-6 sm:p-10 lg:max-w-md lg:p-14 xl:max-w-xl">
            <p className="inline-flex items-center rounded-[32px] border border-principal-9/40 bg-principal-9/10 px-3 py-1 text-sm font-semibold text-principal-11">
              Founding Members
            </p>
            <h2 id="founding-title" className={H2}>
              Founding Member spots are coming.
            </h2>
            <div className="flex flex-col gap-2 text-base leading-[1.5] text-gray-11 md:text-lg">
              <p>A limited number of spots will open.</p>
              <p>Create a free account now, so you&apos;re set up when they do.</p>
            </div>
            {detail && (
              <p className="text-base font-semibold tabular-nums text-principal-12">{detail}</p>
            )}
            <div className="flex w-full flex-col gap-2 sm:w-auto">
              <Button asChild className="sm:w-auto">
                <Link href="/register">
                  Create free account
                  <ArrowRight className="size-4" strokeWidth={2} aria-hidden />
                </Link>
              </Button>
              <p className="text-base text-gray-11">
                Already have an account?{" "}
                <Link href="/login" className={cn(TEXT_LINK, "inline-flex min-h-11 items-center px-0.5")}>
                  Sign in
                </Link>
              </p>
            </div>
          </div>

          <span aria-hidden className={cn(CORNER_CLS, "left-0 top-0")} />
          <span aria-hidden className={cn(CORNER_CLS, "bottom-0 right-0 rotate-180")} />
        </div>
      </div>
    </section>
  );
}
