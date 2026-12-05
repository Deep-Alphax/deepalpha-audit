import type { MetadataRoute } from "next";

// Mesma variável do `metadataBase` do layout.
const SITE_URL = process.env.NEXT_PUBLIC_APP_URL;

/**
 * robots.txt gerado pelo Next. Deixa de fora só o /login com query (as cópias
 * `?next=...` da mesma tela); o resto fica liberado, que é o padrão. Sem a URL
 * do site no build, não publica a linha do sitemap: melhor faltar do que
 * apontar para localhost.
 */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: "*", disallow: "/login?" },
    ...(SITE_URL ? { sitemap: new URL("/sitemap.xml", SITE_URL).toString() } : {}),
  };
}
