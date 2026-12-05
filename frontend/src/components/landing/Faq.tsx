import Link from "next/link";
import { ChevronDown } from "lucide-react";

import { cn } from "@/lib/cn";
import { FOCUS, H2, INNER, SHELL, TEXT_LINK } from "@/components/landing/styles";

/*
 * Perguntas frequentes com <details>: abre e fecha sem JavaScript, funciona no
 * teclado e o conteúdo fica no HTML para busca. A resposta do Free segue a
 * vitrine de /plans: Radar e alertas são do Pro.
 */
interface Item {
  q: string;
  a: React.ReactNode;
}

const ITEMS: Item[] = [
  {
    q: "Is this financial advice?",
    a: (
      <p>
        No. Deep Alpha shows on-chain data and our own ratings. What you buy or sell is your call.
        Memecoins are high risk, and you can lose everything you put in.
      </p>
    ),
  },
  {
    q: "Does it work on my phone?",
    a: (
      <p>
        Deep Alpha is built for desktop. You can create your account on your phone, then open the
        site on your computer to use it.
      </p>
    ),
  },
  {
    q: "What do I get for free?",
    a: (
      <p>
        A selection of KOL profiles and 1 tracked wallet, with your PnL net of fees. Pro adds the
        Radar with every group we monitor, every KOL profile with their wallets, sidewallets and
        copytraders, up to 20 tracked wallets, alerts, the Tracker and Mentorship.{" "}
        <Link href="/plans" className={TEXT_LINK}>
          Compare plans
        </Link>
      </p>
    ),
  },
  {
    q: "Where do the numbers come from?",
    a: (
      <p>
        Your PnL comes from your on-chain transactions, net of fees, gas, tip and slippage. A call
        counts as a hit when the token reaches 2x within 24 hours of the call. KOL PnL and win
        rate are dated snapshots of their public wallets. Levels and copy risk are our own ratings.{" "}
        <Link href="/methodology" className={TEXT_LINK}>
          Read the methodology
        </Link>
      </p>
    ),
  },
];

export function Faq() {
  return (
    <section aria-labelledby="faq-title" className={SHELL}>
      <div className={cn(INNER, "grid gap-10 py-16 md:py-24 lg:grid-cols-[1fr_2fr] lg:gap-16")}>
        <h2 id="faq-title" className={H2}>
          Questions
        </h2>
        <div className="flex flex-col border-t border-gray-6">
          {ITEMS.map((item) => (
            <details key={item.q} className="group border-b border-gray-6">
              <summary
                className={cn(
                  "flex min-h-14 cursor-pointer list-none items-center justify-between gap-4 rounded-lg py-4 text-left text-lg font-semibold text-gray-12 transition-colors duration-200 ease-standard hover:text-principal-11 [&::-webkit-details-marker]:hidden",
                  FOCUS,
                )}
              >
                {item.q}
                <ChevronDown
                  className="size-5 shrink-0 text-gray-11 motion-safe:transition-transform motion-safe:duration-200 motion-safe:ease-standard group-open:rotate-180"
                  strokeWidth={2}
                  aria-hidden
                />
              </summary>
              <div className="max-w-2xl pb-6 text-base leading-[1.6] text-gray-11">{item.a}</div>
            </details>
          ))}
        </div>
      </div>
    </section>
  );
}
