import { describe, expect, it } from "vitest";

import { FOUNDING_OFFER, formatOfferDay, offerDetailLine } from "@/lib/landing/offer";

/* Valores de exemplo. */
describe("FOUNDING_OFFER", () => {
  it("nasce sem números: vagas e data vazias por padrão", () => {
    expect(FOUNDING_OFFER.spots).toBeNull();
    expect(FOUNDING_OFFER.opensOn).toBeNull();
  });
});

describe("formatOfferDay", () => {
  it.each([
    ["2031-03-09", "Mar 9"],
    ["2031-12-31", "Dec 31"],
    ["2032-01-01", "Jan 1"],
  ])("%s → %s (en-US, sem deslocar o dia pelo fuso)", (iso, expected) => {
    expect(formatOfferDay(iso)).toBe(expected);
  });

  it.each(["", "09/03/2031", "2031-3-9", "2031-02-30", "2031-13-01", "tomorrow"])(
    "rejeita %j",
    (iso) => {
      expect(formatOfferDay(iso)).toBeNull();
    },
  );
});

describe("offerDetailLine", () => {
  const base = { enabled: true, spots: 7, opensOn: "2031-03-09" };

  it("vagas + data → linha completa", () => {
    expect(offerDetailLine(base)).toBe("7 spots · opens Mar 9");
  });

  it("uma vaga no singular", () => {
    expect(offerDetailLine({ ...base, spots: 1 })).toBe("1 spot · opens Mar 9");
  });

  it.each([
    ["sem vagas", { ...base, spots: null }],
    ["sem data", { ...base, opensOn: null }],
    ["vagas zero", { ...base, spots: 0 }],
    ["vagas negativas", { ...base, spots: -3 }],
    ["vagas fracionadas", { ...base, spots: 2.5 }],
    ["data inválida", { ...base, opensOn: "2031-02-30" }],
  ])("%s → null", (_label, offer) => {
    expect(offerDetailLine(offer)).toBeNull();
  });
});
