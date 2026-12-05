import { cn } from "@/lib/cn";
import { FOUNDING_OFFER, type FoundingOffer } from "@/lib/landing/offer";
import { DesktopHandoff } from "@/components/landing/DesktopHandoff";
import { Faq } from "@/components/landing/Faq";
import { FoundingMembers } from "@/components/landing/FoundingMembers";
import { Hero } from "@/components/landing/Hero";
import { HowItWorks } from "@/components/landing/HowItWorks";
import { LandingFooter } from "@/components/landing/LandingFooter";
import { LandingHeader } from "@/components/landing/LandingHeader";
import { LevelsShowcase } from "@/components/landing/LevelsShowcase";
import { ProofStrip } from "@/components/landing/ProofStrip";
import { SessionRedirect } from "@/components/landing/SessionRedirect";
import { FOCUS } from "@/components/landing/styles";
import { ToolsGrid } from "@/components/landing/ToolsGrid";

/*
 * Landing pública: o que um visitante deslogado vê em "/" (o proxy reescreve a
 * rota para cá). Tudo é server component e estático; as únicas ilhas de cliente
 * são o redirecionamento de quem já tem sessão e o botão de copiar o link.
 *
 * Nada aqui chama a API nem lê dado real da plataforma. Os cards de KOL são
 * exemplos inventados.
 */
export function Landing({ offer = FOUNDING_OFFER }: { offer?: FoundingOffer }) {
  return (
    // `overflow-x-clip`: rede contra rolagem lateral no celular (brilhos são
    // mais largos que a tela). Não cria contexto de rolagem como o `hidden`.
    <div className="flex min-h-dvh flex-col overflow-x-clip bg-gray-1 text-gray-12">
      <SessionRedirect />
      <a
        href="#main"
        className={cn(
          "sr-only rounded-lg bg-principal-9 px-4 py-3 font-semibold text-gray-1 focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50",
          FOCUS,
        )}
      >
        Skip to content
      </a>
      <LandingHeader />
      <main id="main" className="flex-1">
        <Hero />
        <ProofStrip />
        <DesktopHandoff />
        <LevelsShowcase />
        <ToolsGrid />
        <HowItWorks />
        <FoundingMembers offer={offer} />
        <Faq />
      </main>
      <LandingFooter />
    </div>
  );
}
