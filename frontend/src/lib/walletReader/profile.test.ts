import { describe, expect, it } from "vitest";

import { KOL_TIERS } from "./types";
import {
  AMBER_CHIP,
  FARM_RISK,
  FARM_RISK_ORDER,
  NEUTRAL_CHIP,
  RISK_NAME,
  alertTagStyle,
  attributeLabel,
  compact,
  correctionMailto,
  farmRiskOf,
  formatAsOf,
  hasRiskBadge,
  hold,
  money,
  normalizeKolProfile,
  pct,
  pnlColor,
  readOnLabel,
  safeHttpUrl,
  traitIcon,
  traitLabel,
} from "./profile";

describe("money", () => {
  it("compacta por faixa de grandeza", () => {
    expect(money(1_250_000)).toBe("+$1.25M");
    expect(money(340_400)).toBe("+$340K");
    expect(money(12_340)).toBe("+$12.3K");
    expect(money(950)).toBe("+$950");
    expect(money(0)).toBe("+$0");
  });

  it("usa o menos tipográfico (U+2212) no prejuízo", () => {
    expect(money(-950)).toBe("−$950");
    expect(money(-2_500_000)).toBe("−$2.50M");
  });

  it("sem sinal quando o valor é saldo, não resultado", () => {
    expect(money(15_300, false)).toBe("$15.3K");
    expect(money(-15_300, false)).toBe("−$15.3K");
  });

  it("mostra travessão quando não há valor — nunca zero", () => {
    expect(money(null)).toBe("—");
    expect(money(undefined)).toBe("—");
    expect(money(Number.NaN)).toBe("—");
  });
});

describe("hold", () => {
  it("escolhe a unidade pela duração", () => {
    expect(hold(45)).toBe("45s");
    expect(hold(123)).toBe("2m 3s");
    expect(hold(120)).toBe("2m");
    expect(hold(13_380)).toBe("3h 43m");
    expect(hold(7200)).toBe("2h");
    expect(hold(220_041)).toBe("2.5d");
  });

  it("não escreve '1m 60s' nem '1h 60m' com mediana fracionada", () => {
    expect(hold(119.6)).toBe("2m");
    expect(hold(7199)).toBe("2h");
    expect(hold(88.0)).toBe("1m 28s");
  });

  it("mostra travessão quando não há valor", () => {
    expect(hold(null)).toBe("—");
    expect(hold(undefined)).toBe("—");
  });
});

describe("pct e compact", () => {
  it("pct recebe fração 0–1 e devolve percentual inteiro", () => {
    expect(pct(0.553)).toBe("55%");
    expect(pct(1)).toBe("100%");
    expect(pct(0)).toBe("0%");
    expect(pct(null)).toBe("—");
  });

  it("compact abrevia contagens grandes", () => {
    expect(compact(1_234_567)).toBe("1.2M");
    expect(compact(45_300)).toBe("45K");
    expect(compact(999)).toBe("999");
    expect(compact(null)).toBe("—");
  });

  it("pnlColor distingue sem valor, ganho e perda", () => {
    expect(pnlColor(null)).toBe("text-gray-9");
    expect(pnlColor(0)).toBe("text-green-11");
    expect(pnlColor(10)).toBe("text-green-11");
    expect(pnlColor(-10)).toBe("text-vermelho-11");
  });
});

describe("formatAsOf", () => {
  it("formata a data da foto sem depender do fuso", () => {
    expect(formatAsOf("2026-11-28")).toBe("Nov 28, 2026");
    expect(formatAsOf("2026-01-05")).toBe("Jan 5, 2026");
    // Com hora junto, vale o dia escrito — não o dia no fuso do navegador.
    expect(formatAsOf("2026-11-28T00:30:00.000Z")).toBe("Nov 28, 2026");
  });

  it("devolve o texto como veio quando não é uma data", () => {
    expect(formatAsOf("yesterday")).toBe("yesterday");
    expect(formatAsOf("2026-13-01")).toBe("2026-13-01");
    expect(formatAsOf(null)).toBe("");
  });
});

describe("readOnLabel", () => {
  it("formats the reading date without timezone drift", () => {
    expect(readOnLabel("2026-12-03")).toBe("Read on Dec 3, 2026");
    expect(readOnLabel("2026-01-31")).toBe("Read on Jan 31, 2026");
    // A time part does not move the written day.
    expect(readOnLabel("2026-12-03T00:30:00.000Z")).toBe("Read on Dec 3, 2026");
  });

  it("returns null when the date is missing or not a calendar date", () => {
    expect(readOnLabel(undefined)).toBeNull();
    expect(readOnLabel(null)).toBeNull();
    expect(readOnLabel("")).toBeNull();
    expect(readOnLabel("yesterday")).toBeNull();
    expect(readOnLabel("2026-13-01")).toBeNull();
  });
});

describe("alertTagStyle", () => {
  it("paints legal and third-party classes in amber", () => {
    for (const kind of ["Legal record", "Legal proceeding", "Third-party report"]) {
      expect(alertTagStyle(kind), kind).toEqual({ tone: "amber", className: AMBER_CHIP });
    }
  });

  it("keeps public allegations neutral, with a tooltip", () => {
    expect(alertTagStyle("Public allegation")).toEqual({
      tone: "neutral",
      className: NEUTRAL_CHIP,
      title: "Not independently verified",
    });
  });

  it("keeps disclosures, notes and unknown classes neutral", () => {
    for (const kind of ["Disclosure", "Note", "Something new", ""]) {
      expect(alertTagStyle(kind), kind).toEqual({ tone: "neutral", className: NEUTRAL_CHIP });
    }
  });

  it("never uses red", () => {
    for (const kind of [
      "Legal record",
      "Legal proceeding",
      "Third-party report",
      "Public allegation",
      "Disclosure",
      "Note",
    ]) {
      expect(alertTagStyle(kind).className, kind).not.toMatch(/vermelho/);
    }
  });
});

describe("correctionMailto", () => {
  it("fills the subject with the profile name, URL-encoded", () => {
    expect(correctionMailto("Mock Whale")).toBe(
      "mailto:contact@deepalpha.fun?subject=Correction%3A%20Mock%20Whale",
    );
    expect(correctionMailto(" A&B ")).toBe(
      "mailto:contact@deepalpha.fun?subject=Correction%3A%20A%26B",
    );
  });
});

describe("safeHttpUrl", () => {
  it("aceita só http e https", () => {
    expect(safeHttpUrl("https://example.com/a")).toBe("https://example.com/a");
    expect(safeHttpUrl("http://example.com")).toBe("http://example.com");
    expect(safeHttpUrl("HTTPS://example.com")).toBe("HTTPS://example.com");
  });

  it("recusa qualquer outro esquema, inclusive disfarçado", () => {
    for (const url of [
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      " javascript:alert(1)",
      "\tjavascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "//example.com",
      "example.com",
      "",
      " https://example.com",
    ]) {
      expect(safeHttpUrl(url), JSON.stringify(url)).toBeNull();
    }
    expect(safeHttpUrl(null)).toBeNull();
    expect(safeHttpUrl(42)).toBeNull();
  });
});

describe("FARM_RISK", () => {
  it("cobre as cinco faixas, na ordem da faceta", () => {
    expect(FARM_RISK_ORDER).toEqual(["low", "medium", "high", "profile", "unrated"]);
    for (const id of FARM_RISK_ORDER) {
      const spec = FARM_RISK[id];
      expect(spec.id).toBe(id);
      for (const key of ["label", "facet", "title", "blurb", "text", "box"] as const) {
        expect(spec[key], `${id}.${key}`).toBeTruthy();
      }
      expect(spec.Icon, `${id}.Icon`).toBeTruthy();
    }
  });

  it("builds the band titles from the risk name", () => {
    expect(RISK_NAME).toBe("Copy risk");
    expect(FARM_RISK.high.title).toBe("High copy risk");
    expect(FARM_RISK.medium.title).toBe("Elevated copy risk");
    expect(FARM_RISK.low.title).toBe("Moderate copy risk");
  });

  it("só risco médio e alto têm selo no avatar", () => {
    expect(FARM_RISK_ORDER.filter(hasRiskBadge)).toEqual(["medium", "high"]);
    expect(FARM_RISK.high.badge).toBeTruthy();
    expect(FARM_RISK.medium.badge).toBeTruthy();
    expect(FARM_RISK.low.badge).toBeUndefined();
  });

  it("trata ausência e valor desconhecido como 'unrated' — nunca risco baixo", () => {
    expect(farmRiskOf("high")).toBe("high");
    expect(farmRiskOf(null)).toBe("unrated");
    expect(farmRiskOf(undefined)).toBe("unrated");
    expect(farmRiskOf("extreme")).toBe("unrated");
    expect(farmRiskOf("constructor")).toBe("unrated");
  });
});

describe("traits e atributos", () => {
  it("conhece os doze traits do contrato", () => {
    const ids = [
      "hunter5x", "diamondHands", "positionTrader", "sharpPicker", "sevenFigure", "smartMoney",
      "washFlag", "blinkTrades", "sprayAndPray", "serialDeployer", "oneHit", "botSwarm",
    ];
    const fallback = traitIcon("nope");
    for (const id of ids) {
      expect(traitIcon(id), id).not.toBe(fallback);
      expect(traitLabel(id), id).not.toBe(id);
    }
    expect(traitLabel("diamondHands")).toBe("Diamond hands");
  });

  it("names the measured patterns", () => {
    expect(traitLabel("washFlag")).toBe("GMGN wash label");
    expect(traitLabel("sprayAndPray")).toBe("Wide token spread");
    expect(traitLabel("serialDeployer")).toBe("Token launcher");
    expect(traitLabel("oneHit")).toBe("Concentrated profit");
    expect(traitLabel("botSwarm")).toBe("Followed by bots");
  });

  it("id desconhecido cai no ícone neutro e mostra o próprio id", () => {
    expect(traitIcon("futureTrait")).toBe(traitIcon("anotherOne"));
    expect(traitLabel("futureTrait")).toBe("futureTrait");
    expect(traitIcon("toString")).toBe(traitIcon("nope"));
  });

  it("dá rótulo e rótulo curto a cada atributo", () => {
    expect(attributeLabel("copy")).toEqual({ label: "Copy confidence", short: "Copy" });
    expect(attributeLabel("pnl")).toEqual({ label: "30D PnL", short: "PnL" });
    expect(attributeLabel("reputation")).toEqual({ label: "Reputation", short: "Rep" });
    expect(attributeLabel("record")).toEqual({ label: "Track record", short: "Record" });
    expect(attributeLabel("pull")).toEqual({ label: "Volume pull", short: "Pull" });
    expect(attributeLabel("bag")).toEqual({ label: "Bag size", short: "Bag" });
    expect(attributeLabel("activity")).toEqual({ label: "Activity", short: "Activity" });
    expect(attributeLabel("reach")).toEqual({ label: "Followers", short: "Reach" });
    expect(attributeLabel("mystery")).toEqual({ label: "mystery", short: "mystery" });
  });

  it("todo nível tem a cor viva que o radar usa como currentColor", () => {
    for (const tier of KOL_TIERS) expect(tier.accent, tier.id).toMatch(/^text-[a-z]+-\d+$/);
  });
});

describe("normalizeKolProfile", () => {
  it("devolve null para o que não é um objeto", () => {
    expect(normalizeKolProfile(null)).toBeNull();
    expect(normalizeKolProfile(undefined)).toBeNull();
    expect(normalizeKolProfile("x")).toBeNull();
    expect(normalizeKolProfile([])).toBeNull();
  });

  it("preenche com vazios um profile pela metade", () => {
    expect(normalizeKolProfile({ asOf: "2026-11-28" })).toEqual({
      v: 1,
      asOf: "2026-11-28",
      sources: [],
      risk: { band: "unrated", score: null, reasons: [], caps: [], capTier: null },
      perf: null,
      traits: [],
      attributes: [],
      radarTier: null,
      reach: { followers: null, smartFollowers: null },
      research: null,
      walletStats: {},
    });
  });

  it("mantém um profile completo e descarta o que tem tipo errado", () => {
    const p = normalizeKolProfile({
      v: 1,
      asOf: "2026-11-28",
      sources: ["GMGN", 7, ""],
      risk: { band: "medium", score: "40", reasons: ["a", null], caps: ["c"], capTier: "Gold" },
      perf: { pnl30d: 10, winRate: 0.5, medianHoldS: null, tokens30d: "9" },
      traits: [
        { kind: "buff", id: "sharpPicker", label: "", why: "w" },
        { kind: "weird", id: "x", label: "X" },
        { kind: "debuff", label: "sem id" },
        "lixo",
      ],
      attributes: [{ id: "copy", score: 85, weight: 25 }, { id: "pnl" }, { score: 3 }],
      radarTier: "mythic",
      reach: { followers: 1000, smartFollowers: null },
      research: {
        confidence: "certain",
        style: "s",
        history: [{ when: "2026", text: "t", source: "src", url: 5 }],
        alerts: "nope",
        affiliations: ["Axiom"],
      },
      walletStats: { addr: { pnl30d: -5, flags: ["wash trader", 1] }, bad: null },
    })!;

    expect(p.sources).toEqual(["GMGN"]);
    expect(p.risk).toEqual({ band: "medium", score: null, reasons: ["a"], caps: ["c"], capTier: "Gold" });
    expect(p.perf).toEqual({
      pnl30d: 10, winRate: 0.5, medianHoldS: null, tokens30d: null,
      top1Pct: null, nativeUsd: null, wallets: null,
    });
    expect(p.traits).toEqual([
      // Sem rótulo: usa o nome conhecido do trait.
      { kind: "buff", id: "sharpPicker", label: "Sharp picker", why: "w" },
      { kind: "buff", id: "x", label: "X", why: "" },
    ]);
    expect(p.attributes).toEqual([{ id: "copy", score: 85, weight: 25 }]);
    expect(p.radarTier).toBeNull();
    expect(p.research).toEqual({
      confidence: "low",
      style: "s",
      styleSource: "",
      history: [{ when: "2026", text: "t", source: "src", url: "" }],
      alerts: [],
      affiliations: ["Axiom"],
    });
    expect(p.walletStats).toEqual({ addr: { pnl30d: -5, flags: ["wash trader"] } });
  });
});
