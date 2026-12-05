import Link from "next/link";

import { cn } from "@/lib/cn";
import { FOCUS, INNER, SHELL } from "@/components/landing/styles";

/*
 * Rodapé próprio da landing: só links de rotas públicas.
 */
const FOOTER_LINK = cn(
  "inline-flex min-h-11 items-center rounded-lg px-3 text-base text-gray-11 transition-colors duration-200 ease-standard hover:text-gray-12",
  FOCUS,
);

export function LandingFooter() {
  return (
    <footer className={cn("border-t border-gray-6 bg-gray-2", SHELL)}>
      <div className={cn(INNER, "flex flex-col gap-8 py-10")}>
        <div className="flex flex-col items-center gap-6 md:flex-row md:justify-between">
          <div className="flex flex-col items-center gap-1">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src="/brand/deep-alpha-logo.svg"
              alt=""
              aria-hidden
              width={63}
              height={47}
              loading="lazy"
              className="h-[46px] w-[63px]"
            />
            <span className="font-display text-sm font-semibold tracking-wide text-principal-9">
              Deep Alpha
            </span>
          </div>
          <nav aria-label="Footer" className="flex flex-wrap items-center justify-center md:-mr-3">
            <Link href="/plans" className={FOOTER_LINK}>
              Plans
            </Link>
            <Link href="/methodology" className={FOOTER_LINK}>
              Methodology
            </Link>
            <Link href="/login" className={FOOTER_LINK}>
              Sign in
            </Link>
            <Link href="/register" className={FOOTER_LINK}>
              Create free account
            </Link>
          </nav>
        </div>

        <div className="h-px w-full bg-gray-6" />

        <p className="mx-auto max-w-3xl text-center text-base leading-[1.6] text-gray-11">
          Deep Alpha is an information tool. Nothing here is financial advice or a recommendation
          to buy or sell. Past results don&apos;t guarantee future results. Crypto assets, memecoins
          above all, are highly volatile and you can lose everything you put in.
        </p>

        <p className="text-center text-sm text-gray-11">© Deep Alpha. All rights reserved.</p>
      </div>
    </footer>
  );
}
