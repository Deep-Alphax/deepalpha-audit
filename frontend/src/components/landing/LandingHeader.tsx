import Link from "next/link";

import { Button } from "@/components/ui/Button";
import { cn } from "@/lib/cn";
import { FOCUS, INNER, SHELL } from "@/components/landing/styles";

/*
 * Cabeçalho da landing: o mesmo visual do Topbar do app, sem nada que dependa
 * de sessão (o Topbar puxa socket, carteira e notificações). Cabe em 360px sem
 * menu: abaixo de `sm` some o nome ao lado da marca e os links apertam o
 * respiro; abaixo de 360px sai o "Plans", que o hero repete.
 */
const NAV_LINK = cn(
  "inline-flex h-11 items-center rounded-lg px-1.5 text-sm font-medium text-gray-11 transition-colors duration-200 ease-standard hover:text-gray-12 sm:px-3",
  FOCUS,
);

export function LandingHeader() {
  return (
    <header className={cn("border-b border-gray-6 bg-gray-2", SHELL)}>
      <div className={cn(INNER, "flex h-[60px] items-center justify-between gap-3")}>
        <Link
          href="/"
          prefetch={false}
          aria-label="Deep Alpha home"
          className={cn("flex h-11 shrink-0 items-center gap-2 rounded-lg", FOCUS)}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src="/brand/deep-alpha-logomark.svg"
            alt=""
            aria-hidden
            width={38}
            height={28}
            className="h-7 w-[38px]"
          />
          <span className="hidden font-display text-[13.5px] font-semibold text-gray-12 sm:inline">
            Deep Alpha
          </span>
        </Link>

        <nav aria-label="Main" className="flex items-center gap-0.5 sm:gap-2">
          <Link href="/plans" className={cn(NAV_LINK, "max-[359px]:hidden")}>
            Plans
          </Link>
          <Link href="/login" className={NAV_LINK}>
            Sign in
          </Link>
          <Button asChild className="ml-1 w-auto px-3 text-sm sm:px-4">
            <Link href="/register">Create free account</Link>
          </Button>
        </nav>
      </div>
    </header>
  );
}
