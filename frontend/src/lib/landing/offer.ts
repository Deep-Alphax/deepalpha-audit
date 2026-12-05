/*
 * Oferta de Membro Fundador mostrada na landing pública.
 *
 * Vagas e data de abertura são opcionais. Com `null`, o bloco aparece sem
 * nenhum número.
 */
export type FoundingOffer = {
  /** Desligado, o bloco some da landing inteiro. */
  enabled: boolean;
  /** Quantas vagas. `null` = não mostrar. */
  spots: number | null;
  /** Dia em que as vagas abrem, "AAAA-MM-DD". `null` = não mostrar. */
  opensOn: string | null;
};

export const FOUNDING_OFFER: FoundingOffer = {
  enabled: true,
  spots: null,
  opensOn: null,
};

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/*
 * Formata em UTC: a página é estática (renderizada no build), então o fuso de
 * quem builda não pode empurrar a data um dia para trás ou para frente.
 */
const DAY_FORMAT = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

/** "AAAA-MM-DD" → "Mon D" (en-US). Data inválida → `null`, nunca "Invalid Date". */
export function formatOfferDay(iso: string): string | null {
  const m = ISO_DAY.exec(iso.trim());
  if (!m) return null;
  const [, y, mo, d] = m;
  const date = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
  // Date.UTC "corrige" 2031-02-30 para março; a volta pela data pega o erro.
  if (date.getUTCMonth() !== Number(mo) - 1 || date.getUTCDate() !== Number(d)) return null;
  return DAY_FORMAT.format(date);
}

/**
 * Linha "N spots · opens Mon D". Só existe com as DUAS informações preenchidas
 * e válidas: metade do número (vagas sem data, ou o contrário) não é publicada.
 */
export function offerDetailLine(offer: FoundingOffer): string | null {
  const { spots, opensOn } = offer;
  if (spots === null || opensOn === null) return null;
  if (!Number.isInteger(spots) || spots <= 0) return null;
  const day = formatOfferDay(opensOn);
  if (!day) return null;
  return `${spots} ${spots === 1 ? "spot" : "spots"} · opens ${day}`;
}
