import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/*
 * Fronteira da landing pública. O teste lê os arquivos da landing direto do
 * disco e confere três coisas:
 *   1. nenhum deles importa, direto, um módulo da lista proibida;
 *   2. seguindo os imports locais até o fim, tudo o que a landing puxa está
 *      numa lista curta de módulos permitidos;
 *   3. nenhum arquivo alcançado traz endereço de carteira nem chamada de rede.
 * Ele não cobre o que o layout raiz carrega em todas as páginas.
 *
 * Os padrões são montados por partes (strings concatenadas) para que este
 * próprio arquivo, que também é varrido, não case com eles.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SRC = join(ROOT, "src");
const SCANNED_DIRS = ["src/components/landing", "src/lib/landing", "src/app/welcome"];

/** Módulos que não entram na landing (prefixo: o módulo e tudo abaixo dele). */
const FORBIDDEN_MODULES = [
  "@/lib/api",
  "@/lib/walletReader",
  "@/lib/realtime",
  "@/lib/billing",
  "@/lib/leaderboard",
  "@/lib/tracker",
  "@/lib/copyTrade",
  "@/components/walletReader",
  "@/components/leaderboard",
  "@/components/radar",
  "@/components/tracker",
  "@/components/home",
  "@/components/plans",
  "@/components/access",
  "@/components/copyTrade",
  "framer-motion",
  "chart.js",
  "react-chartjs-2",
  "@splinetool",
  "socket.io-client",
  "axios",
  "@tanstack/react-query",
  "next/image",
];

/** Pastas da própria landing: o que está nelas pode ser importado à vontade. */
const OWN_PREFIXES = ["@/components/landing/", "@/lib/landing/", "@/app/welcome/"];

/** Fora das pastas da landing, só estes módulos locais podem ser alcançados. */
const ALLOWED_LOCAL = [
  "@/components/ui/Button",
  "@/lib/cn",
  "@/lib/useIsClient",
  "@/lib/auth/sessionHint",
];

/** Pacotes que a landing e os módulos acima podem usar. */
const ALLOWED_PACKAGES = [
  "react",
  "next",
  "next/link",
  "lucide-react",
  "@radix-ui/react-slot",
  "class-variance-authority",
  "clsx",
  "tailwind-merge",
];

const CONTENT_RULES: Array<{ name: string; pattern: RegExp }> = [
  { name: "sequência base58 (32 caracteres ou mais)", pattern: /\b[1-9A-HJ-NP-Za-km-z]{32,}\b/ },
  { name: "hex com 0x (40 dígitos ou mais)", pattern: new RegExp("\\b0" + "x[0-9a-fA-F]{40,}\\b") },
  { name: "chamada de rede", pattern: new RegExp("\\bfe" + "tch\\b") },
  { name: "envio em segundo plano", pattern: new RegExp("send" + "Beacon") },
  { name: "requisição XHR", pattern: new RegExp("XMLHttp" + "Request") },
  { name: "conexão de socket", pattern: new RegExp("Web" + "Socket") },
  { name: "stream de eventos", pattern: new RegExp("Event" + "Source") },
  { name: "HTML cru", pattern: new RegExp("dangerously" + "SetInnerHTML") },
];

const CODE_FILE = /\.(tsx?|mts|cts|jsx?|mjs|cjs)$/;
const isTestFile = (file: string) => /\.test\.[cm]?[jt]sx?$/.test(file);

function walk(dir: string): string[] {
  const out: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (/\.(tsx?|mts|cts|jsx?|mjs|cjs|css|json)$/.test(name)) out.push(full);
  }
  return out;
}

const FILES = SCANNED_DIRS.flatMap((d) => walk(join(ROOT, d)));

/** Especificadores de import/require/import() de um arquivo. */
function importSpecifiers(source: string): string[] {
  const specs: string[] = [];
  const patterns = [
    /\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const re of patterns) {
    for (const m of source.matchAll(re)) specs.push(m[1]);
  }
  return specs;
}

/** Relativo vira "@/..." para cair nas mesmas regras do alias. */
function normalize(spec: string, file: string): string {
  if (!spec.startsWith(".")) return spec;
  const abs = resolve(dirname(file), spec);
  const rel = relative(SRC, abs);
  if (rel.startsWith("..")) return spec;
  return "@/" + rel.split(sep).join("/");
}

function isForbidden(spec: string): boolean {
  return FORBIDDEN_MODULES.some((bad) => spec === bad || spec.startsWith(bad + "/"));
}

/** Um especificador já normalizado pode entrar no que a landing carrega? */
function isAllowed(spec: string): boolean {
  if (spec.startsWith("@/")) {
    return OWN_PREFIXES.some((p) => spec.startsWith(p)) || ALLOWED_LOCAL.includes(spec);
  }
  return ALLOWED_PACKAGES.includes(spec);
}

/** Arquivo de um módulo local "@/..."; `null` se não existe. */
function resolveLocal(spec: string): string | null {
  const base = join(SRC, ...spec.slice(2).split("/"));
  const candidates = [
    base + ".ts",
    base + ".tsx",
    join(base, "index.ts"),
    join(base, "index.tsx"),
  ];
  return candidates.find((c) => existsSync(c)) ?? null;
}

const display = (file: string) => relative(ROOT, file).split(sep).join("/");

/**
 * Parte dos arquivos da landing (sem os testes) e segue cada import local até
 * o fim. Devolve tudo o que foi alcançado e cada import fora da lista.
 */
function closure(entries: string[]): { reached: string[]; violations: string[] } {
  const reached = new Set<string>();
  const violations: string[] = [];
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (reached.has(file)) continue;
    reached.add(file);
    if (!CODE_FILE.test(file)) continue;
    for (const raw of importSpecifiers(readFileSync(file, "utf8"))) {
      const spec = normalize(raw, file);
      if (!isAllowed(spec)) {
        violations.push(`${display(file)} → ${spec}`);
        continue;
      }
      if (!spec.startsWith("@/")) continue;
      const target = resolveLocal(spec);
      if (target) queue.push(target);
      else violations.push(`${display(file)} → ${spec} (arquivo não encontrado)`);
    }
  }
  return { reached: [...reached], violations };
}

const CLOSURE = closure(FILES.filter((f) => !isTestFile(f)));
/** Alcançados fora das pastas da landing (os da lista de permitidos). */
const REACHED_OUTSIDE = CLOSURE.reached.filter((f) => !FILES.includes(f));

describe("fronteira da landing pública", () => {
  it("encontra os arquivos que vai varrer (inclusive este)", () => {
    const names = FILES.map(display);
    expect(names).toContain("src/components/landing/boundaries.test.ts");
    expect(names).toContain("src/app/welcome/page.tsx");
    expect(names).toContain("src/lib/landing/offer.ts");
  });

  it.each(FILES.map((f) => [display(f), f]))("%s não importa módulo proibido", (_name, file) => {
    const source = readFileSync(file, "utf8");
    const bad = importSpecifiers(source)
      .map((s) => normalize(s, file))
      .filter(isForbidden);
    expect(bad).toEqual([]);
  });

  it("seguindo os imports até o fim, a landing só alcança módulos permitidos", () => {
    expect(CLOSURE.violations).toEqual([]);
    // O fecho andou de verdade: chegou nos módulos de fora, por dentro deles.
    expect(REACHED_OUTSIDE.map(display).sort()).toEqual([
      "src/components/ui/Button.tsx",
      "src/lib/auth/sessionHint.ts",
      "src/lib/cn.ts",
      "src/lib/useIsClient.ts",
    ]);
  });

  // O fecho só vale se todo import estiver numa forma que o extrator lê. Um
  // import montado em pedaços, com comentário no meio ou por outro mecanismo
  // passaria despercebido; aqui ele falha.
  it.each(CLOSURE.reached.filter((f) => CODE_FILE.test(f)).map((f) => [display(f), f]))(
    "%s só usa formas de import que este teste sabe ler",
    (_name, file) => {
      const source = readFileSync(file, "utf8");
      const count = (re: RegExp) => (source.match(re) ?? []).length;
      expect(count(/\bimport\s*\(/g)).toBe(count(/\bimport\s*\(\s*["'][^"'`]+["']\s*\)/g));
      expect(count(/\brequire\b/g)).toBe(count(/\brequire\s*\(\s*["'][^"'`]+["']\s*\)/g));
      expect(source).not.toMatch(/\b(?:from|import)[ \t]*\/[/*]/);
      expect(source).not.toMatch(/@jsxImportSource|import\.meta\b/);
    },
  );

  it.each([...FILES, ...REACHED_OUTSIDE].map((f) => [display(f), f]))(
    "%s não carrega dado proibido",
    (_name, file) => {
      const source = readFileSync(file, "utf8");
      const hits = CONTENT_RULES.filter((r) => r.pattern.test(source)).map((r) => r.name);
      expect(hits).toEqual([]);
    },
  );

  it("as regras pegam o que deveriam (sanidade dos próprios padrões)", () => {
    const sample = (s: string) => CONTENT_RULES.filter((r) => r.pattern.test(s)).map((r) => r.name);
    // Endereços e chamadas montados na hora, nunca escritos inteiros no arquivo.
    expect(sample("addr " + "1".repeat(16) + "A".repeat(16) + " end")).toContain(
      "sequência base58 (32 caracteres ou mais)",
    );
    expect(sample("key " + "2".repeat(88) + " end")).toContain(
      "sequência base58 (32 caracteres ou mais)",
    );
    expect(sample("0" + "x" + "ab".repeat(20))).toContain("hex com 0x (40 dígitos ou mais)");
    expect(sample("0" + "x" + "ab".repeat(32))).toContain("hex com 0x (40 dígitos ou mais)");
    expect(sample("fe" + "tch('/x')")).toContain("chamada de rede");
    expect(sample("navigator.send" + "Beacon('/x')")).toContain("envio em segundo plano");
    expect(sample("new XMLHttp" + "Request()")).toContain("requisição XHR");
    expect(sample("new Web" + "Socket(url)")).toContain("conexão de socket");
    expect(sample("new Event" + "Source(url)")).toContain("stream de eventos");
    expect(sample("<p dangerously" + "SetInnerHTML={x} />")).toContain("HTML cru");
    expect(sample("window.fe" + "tch?.(url)")).toContain("chamada de rede");
    // Limites: 31 caracteres não é endereço; prefetch não é chamada de rede.
    expect(sample("addr " + "1".repeat(31) + " end")).toEqual([]);
    expect(sample("router.prefe" + "tch('/x')")).toEqual([]);

    // O extrator lê cada forma de import que o fecho segue.
    expect(importSpecifiers('import a from "m1"; export * from "m2"; import "m3";')).toEqual([
      "m1",
      "m2",
      "m3",
    ]);
    expect(importSpecifiers('await import("m4"); require("m5");')).toEqual(["m4", "m5"]);
    expect(isTestFile("x.test.tsx")).toBe(true);
    expect(isTestFile("x.tsx")).toBe(false);

    expect(isForbidden("@/lib/api/client")).toBe(true);
    expect(isForbidden("@/components/plans/PlanCard")).toBe(true);
    expect(isForbidden("@/components/ui/Button")).toBe(false);
    expect(normalize("../../lib/api/client", join(SRC, "components", "landing", "x.tsx"))).toBe(
      "@/lib/api/client",
    );

    expect(isAllowed("@/components/landing/Hero")).toBe(true);
    expect(isAllowed("@/components/ui/Button")).toBe(true);
    expect(isAllowed("@/components/ui/Dialog")).toBe(false);
    expect(isAllowed("@/lib/api/client")).toBe(false);
    expect(isAllowed("@/lib/auth/session")).toBe(false);
    expect(isAllowed("react")).toBe(true);
    expect(isAllowed("react-dom")).toBe(false);
    expect(isAllowed("next/navigation")).toBe(false);
  });
});
