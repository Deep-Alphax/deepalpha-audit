// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * robots.txt e sitemap.xml leem a URL do site quando o módulo carrega. Cada
 * caso define a variável e importa os dois de novo.
 */
const SITE = "https://site.example";

async function load(siteUrl: string | undefined) {
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_APP_URL", siteUrl);
  const [robots, sitemap] = await Promise.all([import("@/app/robots"), import("@/app/sitemap")]);
  return { robots: robots.default(), sitemap: sitemap.default() };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("robots.txt e sitemap.xml", () => {
  it("com a URL do site, o robots aponta o sitemap e o sitemap lista as páginas públicas", async () => {
    const { robots, sitemap } = await load(SITE);
    expect(robots).toEqual({
      rules: { userAgent: "*", disallow: "/login?" },
      sitemap: `${SITE}/sitemap.xml`,
    });
    expect(sitemap).toEqual([{ url: `${SITE}/` }, { url: `${SITE}/methodology` }]);
  });

  it("sem a URL do site, nada aponta para localhost", async () => {
    const { robots, sitemap } = await load(undefined);
    expect(robots).toEqual({ rules: { userAgent: "*", disallow: "/login?" } });
    expect(sitemap).toEqual([]);
    expect(JSON.stringify({ robots, sitemap })).not.toContain("localhost");
  });
});
