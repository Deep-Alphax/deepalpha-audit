import Link from "next/link";
import { ArrowRight } from "lucide-react";

import { Button } from "@/components/ui/Button";
import { cn } from "@/lib/cn";
import { H2, INNER, SHELL } from "@/components/landing/styles";

/*
 * Três passos, na ordem em que o app pede: cadastro (nome, e-mail e senha),
 * carteira por endereço público e o índice de KOLs.
 */
const STEPS = [
  {
    title: "Create a free account",
    body: "A name, an email and a password. No card.",
  },
  {
    title: "Paste your wallet",
    body: "Add your public address in My profile. We read your trades on-chain and show your PnL net of fees, and what you left on the table between the peak and your exit.",
  },
  {
    title: "Check before you follow",
    body: "Look up a KOL's level, trading style and copy risk before you act on their next call. Free opens a selection of KOLs, Pro opens all of them.",
  },
] as const;

export function HowItWorks() {
  return (
    <section aria-labelledby="how-title" className={cn("border-y border-gray-6 bg-gray-2", SHELL)}>
      <div className={cn(INNER, "flex flex-col gap-10 py-16 md:py-24")}>
        <h2 id="how-title" className={H2}>
          How it works
        </h2>

        <ol className="grid gap-8 md:grid-cols-3 md:gap-6">
          {STEPS.map((s, i) => (
            <li key={s.title} className="flex flex-col gap-4 md:border-l md:border-gray-6 md:pl-6 md:first:border-l-0 md:first:pl-0">
              <span
                aria-hidden
                className="flex size-11 items-center justify-center rounded-full border border-principal-8 bg-principal-3 font-display text-display-16 text-principal-11"
              >
                {i + 1}
              </span>
              <h3 className="text-xl font-semibold leading-[1.2] text-gray-12">{s.title}</h3>
              <p className="text-base leading-[1.5] text-gray-11">{s.body}</p>
            </li>
          ))}
        </ol>

        <Button asChild className="sm:w-auto sm:self-start">
          <Link href="/register">
            Create free account
            <ArrowRight className="size-4" strokeWidth={2} aria-hidden />
          </Link>
        </Button>
      </div>
    </section>
  );
}
