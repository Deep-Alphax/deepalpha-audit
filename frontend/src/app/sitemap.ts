import type { MetadataRoute } from "next";

// Mesma variável do `metadataBase` do layout.
const SITE_URL = process.env.NEXT_PUBLIC_APP_URL;

/**
 * Sitemap com as páginas públicas que podem ser indexadas: a Home (a landing
 * pública) e a metodologia. /plans é noindex e não entra.
 * Sem a URL do site no build, sai vazio em vez de apontar para localhost.
 */
const PUBLIC_PAGES = ["/", "/methodology"];

export default function sitemap(): MetadataRoute.Sitemap {
  if (!SITE_URL) return [];
  return PUBLIC_PAGES.map((path) => ({ url: new URL(path, SITE_URL).toString() }));
}
