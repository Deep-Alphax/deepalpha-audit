import { cn } from "@/lib/cn";
import { ExampleKolCards } from "@/components/landing/ExampleKolCards";
import { H2, INNER, LEAD, SHELL } from "@/components/landing/styles";

/*
 * Os sete brasões, do mais baixo ao mais alto: só nome e arte. No desktop eles
 * crescem a cada degrau, como uma escada.
 */
const CRESTS = [
  { id: "wood", label: "Wood", size: "lg:size-12" },
  { id: "silver", label: "Silver", size: "lg:size-[52px]" },
  { id: "gold", label: "Gold", size: "lg:size-14" },
  { id: "platinum", label: "Platinum", size: "lg:size-[60px]" },
  { id: "diamond", label: "Diamond", size: "lg:size-16" },
  { id: "alpha", label: "Alpha", size: "lg:size-[72px]" },
  { id: "super-alpha", label: "Super alpha", size: "lg:size-20" },
] as const;

export function LevelsShowcase() {
  return (
    // `overflow-x-clip`: corta só na horizontal (o brilho é mais largo que um
    // celular) e deixa o desfoque sair por cima e por baixo, sem borda reta.
    <section aria-labelledby="levels-title" className={cn("relative isolate overflow-x-clip", SHELL)}>
      {/* Brilho único da seção, atrás dos cards. */}
      <div
        aria-hidden
        className="pointer-events-none absolute left-1/2 top-1/2 -z-10 size-[520px] -translate-x-1/2 rounded-full bg-violeta-9/10 blur-3xl"
      />
      <div className={cn(INNER, "flex flex-col items-center gap-12 py-16 md:py-24")}>
        <div className="flex max-w-2xl flex-col items-center gap-4 text-center">
          <h2 id="levels-title" className={H2}>
            Every KOL gets a level.
          </h2>
          <p className={LEAD}>
            Seven levels, from Wood to Super alpha. Behind each crest there&apos;s a profile:
            trading style, 30-day PnL, win rate and copy risk. A level reads the past. It
            doesn&apos;t promise the next trade.
          </p>
        </div>

        {/* No celular quebra em 4 + 3 centralizados; do sm em diante, uma linha. */}
        <ol
          aria-label="KOL levels, lowest to highest"
          className="flex w-full max-w-3xl flex-wrap items-end justify-center gap-y-6 sm:grid sm:grid-cols-7 sm:gap-x-2"
        >
          {CRESTS.map((c) => (
            <li key={c.id} className="flex w-1/4 flex-col items-center gap-2 px-1 text-center sm:w-auto sm:px-0">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={`/wallet-reader/tiers/${c.id}.webp`}
                alt=""
                aria-hidden
                width={80}
                height={80}
                loading="lazy"
                className={cn("size-12 object-contain", c.size)}
              />
              <span className="text-sm font-medium leading-[1.2] text-gray-11">{c.label}</span>
            </li>
          ))}
        </ol>

        <div className="flex w-full flex-col items-center gap-6 lg:gap-10">
          <ExampleKolCards />
          <p className="text-sm text-gray-11">Illustrative example. Not real data.</p>
        </div>
      </div>
    </section>
  );
}
