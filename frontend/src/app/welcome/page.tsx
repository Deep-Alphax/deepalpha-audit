import type { Metadata } from "next";

import { Landing } from "@/components/landing/Landing";

/*
 * Landing pública. O visitante deslogado chega por "/" (o proxy reescreve para
 * cá), então a canônica e o og:url apontam para "/". Página estática: nada de
 * cookies(), headers() ou searchParams, que a tornariam dinâmica.
 */
const TITLE = "Deep Alpha · Know who you're following";
const DESCRIPTION =
  "Deep Alpha gives KOLs a level, shows which call groups actually hit and audits your own wallet with on-chain PnL, net of fees.";

/*
 * Ao definir `openGraph`/`twitter`, a página troca o objeto inteiro do layout e
 * perde a imagem gerada por `app/opengraph-image.tsx` (o merge do Next é raso).
 * Por isso a imagem volta aqui, apontando para a mesma rota (1200×630).
 */
const SHARE_IMAGE = { url: "/opengraph-image", width: 1200, height: 630, alt: "Deep Alpha" };

export const metadata: Metadata = {
  title: { absolute: TITLE },
  description: DESCRIPTION,
  // Sem a URL do site no build, a canônica apontaria para localhost: fica de fora.
  ...(process.env.NEXT_PUBLIC_APP_URL ? { alternates: { canonical: "/" } } : {}),
  openGraph: {
    type: "website",
    locale: "en_US",
    siteName: "Deep Alpha",
    url: "/",
    title: TITLE,
    description: DESCRIPTION,
    images: [SHARE_IMAGE],
  },
  twitter: {
    card: "summary_large_image",
    title: TITLE,
    description: DESCRIPTION,
    images: [SHARE_IMAGE],
  },
};

export default function WelcomePage() {
  return <Landing />;
}
