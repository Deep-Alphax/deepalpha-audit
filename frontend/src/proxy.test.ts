// @vitest-environment node
import { describe, it, expect } from "vitest";
import { NextRequest } from "next/server";
import {
  getRedirectUrl,
  getRewrittenUrl,
  isRewrite,
  unstable_doesMiddlewareMatch,
} from "next/experimental/testing/server";

import { config, proxy } from "./proxy";

// Ambiente node (não jsdom): o proxy roda no servidor e o NextRequest precisa
// do Request/Headers nativos.

const ORIGIN = "http://localhost:3000";

function hit(path: string, cookie?: string) {
  const headers = cookie ? { cookie } : undefined;
  return proxy(new NextRequest(`${ORIGIN}${path}`, { headers }));
}

const AUTHED = "pt_authed_client=1";

/** Passou direto (NextResponse.next): nem rewrite nem redirect. */
function expectPassThrough(res: ReturnType<typeof proxy>) {
  expect(isRewrite(res)).toBe(false);
  expect(getRedirectUrl(res)).toBeNull();
  expect(res.headers.get("x-middleware-next")).toBe("1");
}

function expectLoginRedirect(res: ReturnType<typeof proxy>, next: string) {
  expect(isRewrite(res)).toBe(false);
  const location = getRedirectUrl(res);
  expect(location).not.toBeNull();
  const url = new URL(location!);
  expect(url.pathname).toBe("/login");
  expect(url.searchParams.get("next")).toBe(next);
}

describe("proxy: '/' e a landing", () => {
  it("deslogado em '/' recebe rewrite para /welcome, com a query e a CSP", () => {
    const res = hit("/?ref=TESTREF&coupon=TEST-CODE");

    expect(isRewrite(res)).toBe(true);
    const dest = new URL(getRewrittenUrl(res)!);
    expect(dest.pathname).toBe("/welcome");
    expect(dest.searchParams.get("ref")).toBe("TESTREF");
    expect(dest.searchParams.get("coupon")).toBe("TEST-CODE");
    expect(getRedirectUrl(res)).toBeNull();
    expect(res.headers.get("Content-Security-Policy")).toContain(
      "default-src 'self'",
    );
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
  });

  it("logado em '/' segue para o app (sem rewrite nem redirect) e leva a CSP", () => {
    const res = hit("/", AUTHED);
    expectPassThrough(res);
    expect(res.headers.get("Content-Security-Policy")).toContain(
      "default-src 'self'",
    );
  });

  it("cookie-dica com valor diferente de '1' conta como deslogado", () => {
    for (const cookie of ["pt_authed_client=0", "pt_authed_client=", "pt_authed_client=true"]) {
      const res = hit("/", cookie);
      expect(isRewrite(res)).toBe(true);
      expect(new URL(getRewrittenUrl(res)!).pathname).toBe("/welcome");
    }
  });

  it("acesso direto a /welcome volta para '/' com a query, deslogado", () => {
    const res = hit("/welcome?ref=TESTREF");
    expect(isRewrite(res)).toBe(false);
    const url = new URL(getRedirectUrl(res)!);
    expect(url.pathname).toBe("/");
    expect(url.search).toBe("?ref=TESTREF");
  });

  it("acesso direto a /welcome volta para '/' com a query, logado", () => {
    const res = hit("/welcome?coupon=TEST-CODE", AUTHED);
    const url = new URL(getRedirectUrl(res)!);
    expect(url.pathname).toBe("/");
    expect(url.search).toBe("?coupon=TEST-CODE");
  });
});

describe("proxy: rotas públicas novas", () => {
  it.each(["/plans", "/plans?coupon=TEST-CODE", "/robots.txt", "/sitemap.xml", "/methodology"])(
    "deslogado em %s não é redirecionado",
    (path) => {
      const res = hit(path);
      expectPassThrough(res);
      expect(res.headers.get("Content-Security-Policy")).toBeTruthy();
    },
  );

  it("logado em /plans também passa", () => {
    expectPassThrough(hit("/plans", AUTHED));
  });
});

describe("proxy: rotas protegidas continuam protegidas", () => {
  it.each([
    ["/plans/anything", "/plans/anything"],
    ["/plansx", "/plansx"],
    ["/methodology/anything", "/methodology/anything"],
    ["/methodologyx", "/methodologyx"],
    ["/radar", "/radar"],
    ["/wallet-reader", "/wallet-reader"],
    ["/admin", "/admin"],
    ["/tracker?tab=live", "/tracker?tab=live"],
  ])("deslogado em %s vai para /login com next", (path, next) => {
    expectLoginRedirect(hit(path), next);
  });

  it("logado em rota protegida passa", () => {
    expectPassThrough(hit("/radar", AUTHED));
  });
});

describe("proxy: telas de entrada de auth", () => {
  it("logado em /login volta para '/'", () => {
    const res = hit("/login", AUTHED);
    expect(new URL(getRedirectUrl(res)!).pathname).toBe("/");
  });

  it("deslogado em /login passa", () => {
    expectPassThrough(hit("/login"));
  });
});

describe("proxy: entradas hostis nunca chegam a uma página protegida sem sessão", () => {
  // O Next já normaliza "/plans/" (redirect 308 interno de trailing slash) e
  // "//plans" (308 de barras repetidas) ANTES do proxy. Aqui o proxy recebe a
  // URL crua, então o teste afirma o que ELE faz: não casa com a regra exata
  // de /plans e manda para o login. Mais restritivo, nunca mais aberto.
  it.each([
    ["/plans/", "/plans/"],
    ["/PLANS", "/PLANS"],
    ["//plans", "//plans"],
  ])("%s sem cookie vai para o login", (path, next) => {
    expectLoginRedirect(hit(path), next);
  });

  it("/welcome/..%2Fadmin não vira a landing nem abre o admin", () => {
    // `%2F` não é separador: o segmento não é "..", então o caminho não
    // colapsa e não é igual a /welcome. Cai na regra de rota protegida.
    expectLoginRedirect(hit("/welcome/..%2Fadmin"), "/welcome/..%2Fadmin");
  });

  it.each(["/welcome/../admin", "/welcome/%2e%2e/admin"])(
    "%s colapsa para /admin no parser de URL e vai para o login",
    (path) => {
      expectLoginRedirect(hit(path), "/admin");
    },
  );
});

describe("proxy: as igualdades exatas não vazam para vizinhos", () => {
  it.each([
    ["/plans.txt", "/plans.txt"],
    ["/plans%2F", "/plans%2F"],
    ["/plans%2e", "/plans%2e"],
    ["/plans;x", "/plans;x"],
    ["/plans/checkout", "/plans/checkout"],
    ["/robots.txt/x", "/robots.txt/x"],
    ["/ROBOTS.TXT", "/ROBOTS.TXT"],
    ["/sitemap.xml/x", "/sitemap.xml/x"],
    ["/sitemap/0.xml", "/sitemap/0.xml"],
    ["/welcome/", "/welcome/"],
    ["/WELCOME", "/WELCOME"],
    ["/welcome/x", "/welcome/x"],
  ])("%s sem cookie vai para o login", (path, next) => {
    expectLoginRedirect(hit(path), next);
  });
});

describe("proxy: redirects ficam na origem do pedido", () => {
  // Cabeçalhos de host forjados não mudam o destino: o proxy monta os
  // redirects a partir da URL do pedido.
  const FORGED = {
    host: "other.example",
    "x-forwarded-host": "other.example",
    "x-forwarded-proto": "https",
  };

  it.each([
    ["/welcome?ref=TESTREF", undefined, "/"],
    ["/welcome?next=//other.example", undefined, "/"],
    ["/admin", undefined, "/login"],
    ["/login", AUTHED, "/"],
  ])("%s com Host forjado não sai do site", (path, cookie, pathname) => {
    const headers = { ...FORGED, ...(cookie ? { cookie } : {}) };
    const res = proxy(new NextRequest(`${ORIGIN}${path}`, { headers }));
    const url = new URL(getRedirectUrl(res)!);
    expect(url.origin).toBe(ORIGIN);
    expect(url.pathname).toBe(pathname);
  });
});

describe("proxy: nenhuma cadeia de redirects entra em loop", () => {
  /** Segue os redirects do proxy com o mesmo cookie e devolve onde parou. */
  function settle(start: string, cookie?: string) {
    let path = start;
    for (let hops = 0; hops < 5; hops++) {
      const res = hit(path, cookie);
      const location = getRedirectUrl(res);
      if (!location) {
        const rewritten = isRewrite(res) ? new URL(getRewrittenUrl(res)!).pathname : null;
        return { path, hops, rewritten };
      }
      const url = new URL(location);
      path = url.pathname + url.search;
    }
    throw new Error(`loop de redirects a partir de ${start}`);
  }

  it.each([
    ["/", undefined, "/", "/welcome"],
    ["/welcome", undefined, "/", "/welcome"],
    ["/login", undefined, "/login", null],
    ["/admin", undefined, "/login?next=%2Fadmin", null],
    ["/", AUTHED, "/", null],
    ["/welcome", AUTHED, "/", null],
    ["/login", AUTHED, "/", null],
    ["/register", AUTHED, "/", null],
    ["/admin", AUTHED, "/admin", null],
  ])("%s (cookie: %s) para em %s", (start, cookie, end, rewritten) => {
    const result = settle(start, cookie);
    expect(result.path).toBe(end);
    expect(result.rewritten).toBe(rewritten);
    expect(result.hops).toBeLessThanOrEqual(1);
  });
});

describe("proxy: fluxos de auth que já existiam continuam iguais", () => {
  it.each(["/register", "/register/success", "/auth/callback?code=x"])(
    "deslogado em %s passa",
    (path) => {
      expectPassThrough(hit(path));
    },
  );

  it("logado em /register volta para '/'", () => {
    const res = hit("/register", AUTHED);
    expect(new URL(getRedirectUrl(res)!).pathname).toBe("/");
  });

  it("logado em /register/success passa (o CTA dela recarrega '/')", () => {
    expectPassThrough(hit("/register/success", AUTHED));
  });
});

describe("proxy: matcher", () => {
  it.each([
    ["/", true],
    ["/plans", true],
    ["/methodology", true],
    ["/robots.txt", true],
    ["/sitemap.xml", true],
    ["/welcome", true],
    ["/opengraph-image", false],
    ["/icon.svg", false],
    ["/sw.js", false],
    ["/_next/static/x.js", false],
    ["/_next/image", false],
    ["/twitter-image", false],
    ["/favicon.ico", false],
    ["/plans/octopus-pro.png", false],
    ["/admin.rsc", true],
    ["/plans/checkout", true],
    ["/login", true],
  ])("%s → proxy roda: %s", (url, expected) => {
    expect(unstable_doesMiddlewareMatch({ config, url })).toBe(expected);
  });
});
