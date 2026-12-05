/*
 * Classes compartilhadas pelas seções da landing. Literais de propósito: o
 * Tailwind v4 só gera CSS para classe que aparece inteira no código.
 */

/** Respiro lateral da página (mesmos degraus do Topbar do app, com 16px no celular). */
export const SHELL = "px-4 sm:px-6 md:px-12 lg:px-20";

/** Coluna central, alinhada ao `max-w-7xl` do app. */
export const INNER = "mx-auto w-full max-w-7xl";

/**
 * Foco visível de links e controles sem o anel do `Button` (o mesmo dos cards
 * do app). Sem `outline-none` junto: no Tailwind v4 ele zera o estilo da
 * outline e o `outline-2` do foco passaria a não desenhar nada.
 */
export const FOCUS =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-principal-9";

/** Link de texto dentro de parágrafo (azul do app, sublinhado). */
export const TEXT_LINK = `rounded-sm text-secundaria-11 underline underline-offset-2 transition-colors duration-200 ease-standard hover:text-secundaria-12 ${FOCUS}`;

/** Título de seção (h2). */
export const H2 = "font-display text-display-24 text-gray-12 md:text-display-32";

/** Texto de abertura de seção. */
export const LEAD = "text-base leading-[1.5] text-gray-11 md:text-lg";

/** Selo "Pro": mesma pílula do "PRO KOL" do app. */
export const PRO_CHIP =
  "inline-flex shrink-0 items-center gap-1 rounded-[32px] border border-principal-9/40 bg-principal-9/10 px-2.5 py-0.5 text-xs font-semibold text-principal-11";
