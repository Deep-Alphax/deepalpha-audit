import { Monitor } from "lucide-react";

import { cn } from "@/lib/cn";
import { CopyLinkButton } from "@/components/landing/CopyLinkButton";
import { INNER, SHELL } from "@/components/landing/styles";

/*
 * Ponte celular → computador. Quem chega pelo celular encontra uma plataforma
 * de desktop: abaixo do `md` o bloco aparece logo depois das
 * provas, com um botão que copia o endereço. Do `md` para cima ele some; a FAQ
 * cobre a mesma pergunta.
 */
export function DesktopHandoff() {
  return (
    <section aria-labelledby="desktop-title" className={cn("md:hidden", SHELL)}>
      <div className={cn(INNER, "pt-8")}>
        <div className="flex flex-col gap-4 rounded-xl border border-secundaria-6 bg-[linear-gradient(112.5deg,var(--color-secundaria-3)_0%,var(--color-secundaria-1)_100%)] p-6">
          <div className="flex items-center gap-3">
            <span className="flex size-11 shrink-0 items-center justify-center rounded-lg border border-secundaria-7 bg-secundaria-2 text-secundaria-11">
              <Monitor className="size-5" strokeWidth={1.75} aria-hidden />
            </span>
            <h2 id="desktop-title" className="font-display text-display-20 text-gray-12">
              Built for desktop
            </h2>
          </div>
          <p className="text-base leading-[1.5] text-gray-11">
            Deep Alpha is made for a big screen. Create your account here, then open the site on
            your computer.
          </p>
          <CopyLinkButton />
        </div>
      </div>
    </section>
  );
}
