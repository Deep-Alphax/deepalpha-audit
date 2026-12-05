import {
  Award,
  Bot,
  CircleHelp,
  Crosshair,
  Dice5,
  Factory,
  Gem,
  Hourglass,
  Repeat,
  Rocket,
  ShieldCheck,
  SprayCan,
  TriangleAlert,
  Trophy,
  UserRound,
  Users,
  Zap,
  type LucideIcon,
} from "lucide-react";

/**
 * Dados do radar no índice de KOLs — o `profile` que o backend devolve em
 * `GET /kols/:id` e o resumo derivado dele em cada item de `GET /kols`.
 *
 * É uma FOTO datada (`asOf`): nada aqui é calculado no navegador nem consultado
 * ao vivo. Tudo é opcional — KOL sem `profile` segue aparecendo como antes, com
 * "—" e "Not rated". Só o ADMIN escreve; o usuário comum só lê.
 *
 * O nome é `KolRadarProfile` (e não `KolProfile`, como no contrato) porque
 * `types.ts` já exporta um `KolProfile` — o perfil-base estático do índice.
 */

/** `hasOwnProperty` seguro: "constructor"/"toString" não podem casar com um id. */
const hasOwn = (obj: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(obj, key);

/** Faixa de risco de farm. KOL sem profile conta como `unrated`. */
export type FarmRisk = "low" | "medium" | "high" | "profile" | "unrated";

/** Ids dos níveis — os mesmos de `KOL_TIERS` (`types.ts`). */
export type KolTierId =
  | "wood"
  | "silver"
  | "gold"
  | "platinum"
  | "diamond"
  | "alpha"
  | "super-alpha";

export interface KolProfileRisk {
  band: FarmRisk;
  /** 0–100. */
  score: number | null;
  reasons: string[];
  /** Por que o radar limita o nível. */
  caps: string[];
  /** Rótulo do teto, ex. "Diamond". */
  capTier: string | null;
}

export interface KolProfilePerf {
  /** USD realizado em 30 dias. */
  pnl30d: number | null;
  /** 0–1. */
  winRate: number | null;
  /** Segundos. */
  medianHoldS: number | null;
  tokens30d: number | null;
  /** % do lucro vindo do maior token. */
  top1Pct: number | null;
  /** Saldo em moeda nativa, em USD. */
  nativeUsd: number | null;
  /** Quantas wallets entraram na leitura. */
  wallets: number | null;
}

export interface KolProfileTrait {
  kind: "buff" | "debuff";
  id: string;
  label: string;
  why: string;
}

export interface KolProfileAttribute {
  id: string;
  /** 0–100. */
  score: number;
  /** Peso do fator na nota, em %. */
  weight: number;
}

export interface KolProfileHistoryEntry {
  when: string;
  text: string;
  source: string;
  url: string;
}

export interface KolProfileAlert {
  /** Class of the item, e.g. "Legal record" or "Note". Styled by `alertTagStyle`. */
  kind: string;
  text: string;
  source: string;
  url: string;
}

export interface KolProfileResearch {
  confidence: "high" | "medium" | "low";
  style: string;
  styleSource: string;
  history: KolProfileHistoryEntry[];
  alerts: KolProfileAlert[];
  affiliations: string[];
}

export interface KolWalletStat {
  pnl30d: number | null;
  flags: string[];
}

export interface KolRadarProfile {
  v: 1;
  /** Data da foto, "2026-11-28". */
  asOf: string;
  /** De onde vieram os números, ex. ["GMGN", "X", "Kolscan"]. */
  sources: string[];
  risk: KolProfileRisk;
  perf: KolProfilePerf | null;
  traits: KolProfileTrait[];
  attributes: KolProfileAttribute[];
  radarTier: KolTierId | null;
  reach: { followers: number | null; smartFollowers: number | null };
  /** `null` = ninguém escreveu a due diligence ainda ("Research pending"). */
  research: KolProfileResearch | null;
  /** Chave = endereço da wallet. O plano FREE não recebe. */
  walletStats: Record<string, KolWalletStat>;
}

/**
 * Resumo do radar em cada item da listagem (o backend deriva do `profile` ao
 * gravar). Ausente (`undefined`) = backend anterior a esta feature.
 */
export interface KolRadarSummary {
  /** `null` = sem profile. */
  farmRisk?: FarmRisk | null;
  pnl30d?: number | null;
  winRate?: number | null;
  researched?: boolean;
  /** Ids dos buffs, no máximo 3. */
  medals?: string[];
}

// ── Risco de farm ────────────────────────────────────────────────────────────

/** Display name of the risk reading, used everywhere the name is printed. */
export const RISK_NAME = "Copy risk";

/**
 * Como cada faixa de risco aparece. É o único conceito visual novo da feature;
 * as cores são do próprio DS. Classes LITERAIS: o Tailwind v4 só emite o que é
 * estático — nada de montar nome de classe por interpolação.
 */
export interface FarmRiskSpec {
  id: FarmRisk;
  /** Rótulo curto (célula do card). */
  label: string;
  /** Rótulo na faceta da rail. */
  facet: string;
  /** Título do veredito e `title` do selo. */
  title: string;
  /** Uma frase explicando o que a faixa significa para quem copia. */
  blurb: string;
  /** Cor do texto/ícone. */
  text: string;
  /** Caixa do veredito: borda + fundo. */
  box: string;
  /** Selo sobre o avatar — só existe em risco médio e alto. */
  badge?: string;
  Icon: LucideIcon;
}

export const FARM_RISK: Record<FarmRisk, FarmRiskSpec> = {
  high: {
    id: "high",
    label: "High",
    facet: "High",
    title: `High ${RISK_NAME.toLowerCase()}`,
    blurb:
      "Several measured patterns make this wallet hard to copy with the same result. Read the reasons. This is a risk reading, not a judgment of the trader.",
    text: "text-vermelho-11",
    box: "border-vermelho-7 bg-vermelho-2",
    badge: "border-vermelho-7 bg-vermelho-3 text-vermelho-11",
    Icon: TriangleAlert,
  },
  medium: {
    id: "medium",
    label: "Elevated",
    facet: "Elevated",
    title: `Elevated ${RISK_NAME.toLowerCase()}`,
    blurb: "Some measured patterns can hurt people who copy. Read the reasons.",
    text: "text-amber-11",
    box: "border-principal-7 bg-principal-2",
    badge: "border-principal-8 bg-principal-3 text-amber-11",
    Icon: TriangleAlert,
  },
  // Faixa mais baixa aparece como "Moderate", não "Low": em memecoin quase não existe
  // risco baixo, e "Low" incentiva quem não conhece a copiar (Bernardo, 03/12/2026).
  // Os ids low/medium/high seguem os mesmos no backend e nos dados.
  low: {
    id: "low",
    label: "Moderate",
    facet: "Moderate",
    title: `Moderate ${RISK_NAME.toLowerCase()}`,
    blurb:
      "None of the patterns we measure showed up in the data we read. This is not a promise of profit.",
    text: "text-green-11",
    box: "border-green-7 bg-green-2",
    Icon: ShieldCheck,
  },
  profile: {
    id: "profile",
    label: "Profile",
    facet: "Profile only",
    title: "A profile to follow, not a wallet to copy",
    blurb:
      "Relevant for attention and narrative. The wallet on file does not reflect a trading record.",
    text: "text-secundaria-11",
    box: "border-secundaria-6 bg-secundaria-2",
    Icon: UserRound,
  },
  unrated: {
    id: "unrated",
    label: "Not rated",
    facet: "Not rated",
    title: "Not rated yet",
    blurb: "We have not read on-chain data for this trader yet, so there is no risk reading.",
    text: "text-gray-11",
    box: "border-gray-6 bg-gray-1",
    Icon: CircleHelp,
  },
};

/** Ordem da faceta "Copy risk" na rail. */
export const FARM_RISK_ORDER: FarmRisk[] = ["low", "medium", "high", "profile", "unrated"];

/**
 * Faixa efetiva a partir do que veio do servidor. `null`, ausente ou um valor
 * que este cliente não conhece viram `unrated` — nunca "risco baixo": a falta
 * de leitura não é atestado de que o trader é limpo.
 */
export function farmRiskOf(value: unknown): FarmRisk {
  return typeof value === "string" && hasOwn(FARM_RISK, value)
    ? (value as FarmRisk)
    : "unrated";
}

/** Só risco médio e alto ganham selo no avatar. */
export function hasRiskBadge(risk: FarmRisk): boolean {
  return risk === "high" || risk === "medium";
}

// ── Traits (buffs e debuffs) ─────────────────────────────────────────────────

/**
 * Ícone e nome de cada trait conhecido. O nome serve ao card, que só recebe os
 * ids em `medals` (no detalhe o rótulo vem pronto do `profile`, às vezes com
 * contagem: "5x hunter ×3").
 */
const TRAITS: Record<string, { Icon: LucideIcon; label: string }> = {
  hunter5x: { Icon: Rocket, label: "5x hunter" },
  diamondHands: { Icon: Gem, label: "Diamond hands" },
  positionTrader: { Icon: Hourglass, label: "Position trader" },
  sharpPicker: { Icon: Crosshair, label: "Sharp picker" },
  sevenFigure: { Icon: Trophy, label: "7-figure lifetime" },
  smartMoney: { Icon: Users, label: "Smart money follows" },
  washFlag: { Icon: Repeat, label: "GMGN wash label" },
  blinkTrades: { Icon: Zap, label: "Blink trades" },
  sprayAndPray: { Icon: SprayCan, label: "Wide token spread" },
  serialDeployer: { Icon: Factory, label: "Token launcher" },
  oneHit: { Icon: Dice5, label: "Concentrated profit" },
  botSwarm: { Icon: Bot, label: "Followed by bots" },
};

/**
 * Amber chip for measured patterns and on-record items (same tokens as the
 * medium risk badge and the "Deployer" chip). Literal class string so that
 * Tailwind emits it.
 */
export const AMBER_CHIP = "border-principal-8 bg-principal-3 text-amber-11";

/** Neutral chip for context that is not adverse. */
export const NEUTRAL_CHIP = "border-gray-6 text-gray-11";

// ── On-record items (`research.alerts[].kind`) ───────────────────────────────

/** Classes shown in amber. Any other class, known or not, is neutral gray. */
const AMBER_ALERT_KINDS = new Set(["legal record", "legal proceeding", "third-party report"]);

/**
 * How the class label of an on-record item is painted. No class is red.
 * "Public allegation" is neutral and carries a tooltip; an unknown class
 * falls back to neutral.
 */
export function alertTagStyle(kind: string): {
  tone: "amber" | "neutral";
  className: string;
  title?: string;
} {
  const key = kind.trim().toLowerCase();
  if (AMBER_ALERT_KINDS.has(key)) return { tone: "amber", className: AMBER_CHIP };
  if (key === "public allegation") {
    return { tone: "neutral", className: NEUTRAL_CHIP, title: "Not independently verified" };
  }
  return { tone: "neutral", className: NEUTRAL_CHIP };
}

/** Ícone do trait; id que este cliente não conhece cai num ícone neutro. */
export function traitIcon(id: string): LucideIcon {
  return hasOwn(TRAITS, id) ? TRAITS[id].Icon : Award;
}

/**
 * Ícone de um trait pelo NOME lucide ("rocket", "spray-can"…), que é como o
 * Leaderboard recebe os traits. São os mesmos ícones da tabela acima; nome
 * desconhecido cai no ícone neutro (nada de carregar a lucide inteira).
 */
const TRAIT_ICON_BY_NAME: Record<string, LucideIcon> = {
  rocket: Rocket,
  gem: Gem,
  hourglass: Hourglass,
  crosshair: Crosshair,
  trophy: Trophy,
  users: Users,
  repeat: Repeat,
  zap: Zap,
  "spray-can": SprayCan,
  factory: Factory,
  "dice-5": Dice5,
  bot: Bot,
};

export function traitIconByName(name: string): LucideIcon {
  return hasOwn(TRAIT_ICON_BY_NAME, name) ? TRAIT_ICON_BY_NAME[name] : Award;
}

/** Nome do trait; id desconhecido aparece como veio (melhor que esconder). */
export function traitLabel(id: string): string {
  return hasOwn(TRAITS, id) ? TRAITS[id].label : id;
}

// ── Atributos (ficha do radar) ───────────────────────────────────────────────

const ATTRIBUTES: Record<string, { label: string; short: string }> = {
  copy: { label: "Copy confidence", short: "Copy" },
  pnl: { label: "30D PnL", short: "PnL" },
  reputation: { label: "Reputation", short: "Rep" },
  record: { label: "Track record", short: "Record" },
  pull: { label: "Volume pull", short: "Pull" },
  bag: { label: "Bag size", short: "Bag" },
  activity: { label: "Activity", short: "Activity" },
  reach: { label: "Followers", short: "Reach" },
  // Componentes da nota do Leaderboard (`breakdown[].key`).
  track: { label: "Track record", short: "Record" },
  motion: { label: "Motion & reach", short: "Motion" },
};

/** Rótulo (barras) e rótulo curto (pontas do radar) de um atributo. */
export function attributeLabel(id: string): { label: string; short: string } {
  return hasOwn(ATTRIBUTES, id) ? ATTRIBUTES[id] : { label: id, short: id };
}

// ── Formatação ───────────────────────────────────────────────────────────────

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * Valor em USD compacto: "+$1.25M", "+$340K", "+$12.3K", "−$950". O sinal de
 * menos é o tipográfico (U+2212), da mesma largura do "+" em `tabular-nums`.
 * `sign = false` tira o "+" (saldo não é resultado).
 */
export function money(v: number | null | undefined, sign = true): string {
  if (!isNum(v)) return "—";
  const a = Math.abs(v);
  const s =
    a >= 1e6
      ? (a / 1e6).toFixed(2) + "M"
      : a >= 1e5
        ? Math.round(a / 1e3) + "K"
        : a >= 1e3
          ? (a / 1e3).toFixed(1) + "K"
          : String(Math.round(a));
  return (v < 0 ? "−" : sign ? "+" : "") + "$" + s;
}

/** Duração a partir de segundos: "45s", "2m 3s", "3h 43m", "2.5d". */
export function hold(s: number | null | undefined): string {
  if (!isNum(s)) return "—";
  if (s < 60) return Math.round(s) + "s";
  if (s < 3600) {
    let m = Math.floor(s / 60);
    let r = Math.round(s % 60);
    // A mediana pode vir fracionada: 119,6s arredondaria para "1m 60s".
    if (r === 60) {
      m += 1;
      r = 0;
    }
    return m + "m" + (r ? " " + r + "s" : "");
  }
  if (s < 86400) {
    let h = Math.floor(s / 3600);
    let m = Math.round((s % 3600) / 60);
    if (m === 60) {
      h += 1;
      m = 0;
    }
    return h + "h" + (m ? " " + m + "m" : "");
  }
  return (s / 86400).toFixed(1) + "d";
}

/** Fração 0–1 como percentual inteiro: 0.553 → "55%". */
export function pct(v: number | null | undefined): string {
  return isNum(v) ? Math.round(v * 100) + "%" : "—";
}

/** Contagem compacta (seguidores): 1_234_567 → "1.2M", 45_300 → "45K". */
export function compact(n: number | null | undefined): string {
  if (!isNum(n)) return "—";
  return n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? Math.round(n / 1e3) + "K" : String(n);
}

/** Cor de um resultado: sem valor fica apagado, positivo verde, negativo vermelho. */
export function pnlColor(v: number | null | undefined): string {
  return !isNum(v) ? "text-gray-9" : v >= 0 ? "text-green-11" : "text-vermelho-11";
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Data da foto: "2026-11-28" → "Nov 28, 2026". Lê os números direto da string
 * em vez de passar por `Date`: uma data sem hora é interpretada em UTC e, num
 * fuso negativo (o Brasil), apareceria como o dia anterior.
 */
export function formatAsOf(asOf: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(asOf ?? "");
  if (!m) return asOf ?? "";
  const month = MONTHS[Number(m[2]) - 1];
  if (!month) return asOf ?? "";
  return `${month} ${Number(m[3])}, ${m[1]}`;
}

/**
 * "Read on Dec 3, 2026" for the date of the reading, or `null` when the date
 * is missing or not a calendar date. Same timezone-safe parsing as `formatAsOf`.
 */
export function readOnLabel(asOf: string | null | undefined): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(asOf ?? "");
  if (!m || !MONTHS[Number(m[2]) - 1]) return null;
  return `Read on ${formatAsOf(asOf)}`;
}

/** Address that receives corrections and replies about a profile. */
export const CORRECTIONS_EMAIL = "contact@deepalpha.fun";

/** `mailto:` link for a correction about one profile, with the subject filled in. */
export function correctionMailto(name: string): string {
  return `mailto:${CORRECTIONS_EMAIL}?subject=${encodeURIComponent(`Correction: ${name.trim()}`)}`;
}

/**
 * Devolve a URL só se ela começa com `http://` ou `https://`; senão `null`.
 * O backend já descarta o resto, mas é o cliente que monta o `href` — um
 * `javascript:` aqui rodaria na sessão do usuário. Sem `trim`: o navegador
 * ignora espaço/controle no começo do `href`, então " javascript:…" tem que
 * falhar no teste em vez de ser "limpo" e aceito.
 */
export function safeHttpUrl(url: unknown): string | null {
  return typeof url === "string" && /^https?:\/\//i.test(url) ? url : null;
}

// ── Leitura defensiva do `profile` ───────────────────────────────────────────

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number | null => (isNum(v) ? v : null);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const strList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "") : [];
const objList = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : []);

const TIER_IDS: readonly string[] = [
  "wood",
  "silver",
  "gold",
  "platinum",
  "diamond",
  "alpha",
  "super-alpha",
];

/**
 * Normaliza o `profile` que veio do servidor para a forma do contrato.
 *
 * O backend saneia ao gravar, mas o modal lê campos aninhados (`risk.reasons`,
 * `research.history`…) e um objeto pela metade — de uma versão antiga do
 * pacote de dados, por exemplo — derrubaria a tela inteira com um TypeError.
 * Aqui cada campo ausente ou de tipo errado vira o vazio correspondente, e o
 * que não é objeto vira `null` (o KOL aparece como "sem profile").
 */
export function normalizeKolProfile(raw: unknown): KolRadarProfile | null {
  if (!isObj(raw)) return null;

  const risk = isObj(raw.risk) ? raw.risk : {};
  const reach = isObj(raw.reach) ? raw.reach : {};
  const perf = isObj(raw.perf) ? raw.perf : null;
  const research = isObj(raw.research) ? raw.research : null;
  const confidence = research ? str(research.confidence) : "";

  const walletStats: Record<string, KolWalletStat> = {};
  if (isObj(raw.walletStats)) {
    for (const [address, stat] of Object.entries(raw.walletStats)) {
      if (isObj(stat)) walletStats[address] = { pnl30d: num(stat.pnl30d), flags: strList(stat.flags) };
    }
  }

  const radarTier = str(raw.radarTier);

  return {
    v: 1,
    asOf: str(raw.asOf),
    sources: strList(raw.sources),
    risk: {
      band: farmRiskOf(risk.band),
      score: num(risk.score),
      reasons: strList(risk.reasons),
      caps: strList(risk.caps),
      capTier: str(risk.capTier) || null,
    },
    perf: perf && {
      pnl30d: num(perf.pnl30d),
      winRate: num(perf.winRate),
      medianHoldS: num(perf.medianHoldS),
      tokens30d: num(perf.tokens30d),
      top1Pct: num(perf.top1Pct),
      nativeUsd: num(perf.nativeUsd),
      wallets: num(perf.wallets),
    },
    traits: objList(raw.traits)
      .filter((t) => str(t.id) !== "")
      .map((t) => ({
        kind: t.kind === "debuff" ? "debuff" : "buff",
        id: str(t.id),
        label: str(t.label) || traitLabel(str(t.id)),
        why: str(t.why),
      })),
    attributes: objList(raw.attributes)
      .filter((a) => str(a.id) !== "" && isNum(a.score))
      .map((a) => ({ id: str(a.id), score: a.score as number, weight: num(a.weight) ?? 0 })),
    radarTier: TIER_IDS.includes(radarTier) ? (radarTier as KolTierId) : null,
    reach: { followers: num(reach.followers), smartFollowers: num(reach.smartFollowers) },
    research: research && {
      confidence: confidence === "high" || confidence === "medium" ? confidence : "low",
      style: str(research.style),
      styleSource: str(research.styleSource),
      history: objList(research.history).map((h) => ({
        when: str(h.when),
        text: str(h.text),
        source: str(h.source),
        url: str(h.url),
      })),
      alerts: objList(research.alerts).map((a) => ({
        kind: str(a.kind),
        text: str(a.text),
        source: str(a.source),
        url: str(a.url),
      })),
      affiliations: strList(research.affiliations),
    },
    walletStats,
  };
}
