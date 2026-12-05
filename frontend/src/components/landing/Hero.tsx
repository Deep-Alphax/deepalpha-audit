import Link from "next/link";
import { ArrowRight } from "lucide-react";

import { Button } from "@/components/ui/Button";
import { cn } from "@/lib/cn";
import { INNER, SHELL } from "@/components/landing/styles";

/*
 * Abertura da landing. A arte é a faixa da mentoria (2560×544, ~105 KB), com a
 * metade esquerda escura feita para receber texto.
 *
 * - Até `lg` a arte vem em faixa acima do texto, recortada no polvo
 *   (`object-[70%]`), e se apaga embaixo para o título subir por cima dela.
 * - Do `lg` em diante ela cobre a seção inteira e o gradiente de leitura escurece
 *   a esquerda até onde o texto vai: é ele que segura o contraste AA quando o
 *   braço da criatura passa por trás das linhas.
 *
 * `<img>` com `fetchPriority="high"` em vez de fundo CSS: é o maior elemento da
 * primeira tela e o navegador só prioriza o que encontra no HTML.
 */
export function Hero() {
  return (
    <section aria-labelledby="landing-title" className="relative isolate overflow-hidden">
      <div aria-hidden className="relative h-[240px] sm:h-[300px] lg:absolute lg:inset-0 lg:h-auto">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/mentorship/hero-banner.webp"
          alt=""
          aria-hidden
          width={2560}
          height={544}
          fetchPriority="high"
          decoding="async"
          className="size-full object-cover object-[70%_50%] lg:object-[56%_50%] xl:object-[60%_50%]"
        />
        {/* Faixa (até lg): apaga a base da arte no fundo da página. */}
        <div className="absolute inset-0 bg-linear-to-t from-gray-1 via-gray-1/25 to-transparent lg:hidden" />
        {/* Fundo (lg+): gradiente de leitura da esquerda + fusão com a seção seguinte. */}
        <div className="absolute inset-0 hidden bg-[linear-gradient(to_right,var(--color-gray-1)_0%,rgb(17_18_23/0.94)_38%,rgb(17_18_23/0.6)_56%,rgb(17_18_23/0)_76%)] lg:block" />
        <div className="absolute inset-x-0 bottom-0 hidden h-40 bg-linear-to-t from-gray-1 to-transparent lg:block" />
      </div>

      <div className={cn("relative", SHELL)}>
        <div className={cn(INNER, "-mt-14 pb-14 sm:-mt-20 lg:mt-0 lg:pb-36 lg:pt-24")}>
          <div className="flex max-w-xl flex-col items-start gap-6">
            {/* Selo no formato da pílula de nível Gold do índice. */}
            <p className="inline-flex items-center gap-2 rounded-[32px] border border-principal-9 bg-linear-to-r from-principal-7 to-principal-3 px-2 py-1 text-sm font-medium leading-[1.3] text-principal-12">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src="/wallet-reader/tiers/gold.webp"
                alt=""
                aria-hidden
                width={20}
                height={20}
                className="size-5 shrink-0 object-contain"
              />
              The scoreboard of the trenches
            </p>

            <h1
              id="landing-title"
              className="text-balance font-display text-display-32 text-gray-12 sm:text-display-48 lg:text-display-56"
            >
              Know who you&apos;re following.
            </h1>

            <p className="max-w-[30rem] text-base leading-[1.55] text-gray-11 sm:text-lg">
              Deep Alpha gives every KOL a level, tracks which calls actually hit and audits your
              own wallet. Your PnL comes from on-chain data, net of fees, gas, tip and slippage.
            </p>

            <div className="flex w-full flex-col gap-3 pt-2 sm:w-auto sm:flex-row">
              <Button asChild className="sm:w-auto">
                <Link href="/register">
                  Create free account
                  <ArrowRight className="size-4" strokeWidth={2} aria-hidden />
                </Link>
              </Button>
              <Button asChild variant="secondary" className="h-11 px-6 py-0 sm:w-auto">
                <Link href="/plans">See plans</Link>
              </Button>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
