import type { WalletChain } from "@/lib/walletReader/chains";
import type { KolRadarProfile, KolRadarSummary } from "@/lib/walletReader/profile";

/**
 * Wallet Reader (KOL Index) — port do app standalone p/ o Deep Alpha (React + DS).
 * Tipos e constantes de domínio. O índice vem do backend em duas camadas — o
 * PRESET global (`KolPreset`, editável só por ADMIN em /admin/kols) e o OVERRIDE
 * da conta (`KolUserOverride`) —, mescladas em `useKolIndex`. O JSON em
 * `public/wallet-reader/` ficou só como semente histórica do backend.
 */

/** Carteira on-chain de um KOL. */
export interface WalletRef {
  name: string;
  address: string;
  /** Rede (`lib/walletReader/chains.ts`); ausente em carteira antiga. */
  chain?: WalletChain;
}

/** Perfil-base (estático, gerado do wallets.txt). */
export interface KolProfile {
  id: string;
  name: string;
  wallets: WalletRef[];
  squads: string[];
  seedRelevance: number;
}

/** Edições do usuário sobre um perfil (persistidas por id no localStorage). */
export interface KolOverride {
  name?: string;
  relevance?: number;
  types?: string[];
  squads?: string[];
  twitter?: string;
  notes?: string;
  avatar?: string | null;
  walletsAdded?: WalletRef[];
  walletsRemoved?: string[];
  dismissedSidewallets?: string[];
  deleted?: boolean;
  updatedAt?: number;
}

/**
 * Estado efetivo de um KOL (base + override aplicados).
 *
 * Herda o RESUMO do radar (`farmRisk`, `pnl30d`, `winRate`, `researched`,
 * `medals`): são do preset, só o ADMIN escreve, e vêm ausentes de um backend
 * anterior à feature — por isso todos opcionais.
 */
export interface KolState extends KolRadarSummary {
  id: string;
  name: string;
  wallets: WalletRef[];
  walletCount: number;
  /**
   * Squads EFETIVOS: os do preset (globais, só o ADMIN escreve) + os da conta.
   * É esta lista que aparece sob o nome do KOL e que a rail filtra.
   */
  squads: string[];
  /** Só os da CONTA — o subconjunto de `squads` que este usuário pode tirar. */
  ownSquads: string[];
  seedRelevance: number;
  isCustom: boolean;
  relevance: number;
  types: string[];
  twitter: string;
  notes: string;
  avatar: string | null;
  dismissedSidewallets: string[];
  /** Quem vê o KOL: PRO (padrão) ou FREE (liberado por inteiro). KOL da conta = FREE. */
  access?: KolAccess;
  /**
   * `true` = KOL do PRO para quem não é PRO: o item é um card com cadeado (id
   * opaco, só o nível; nome, foto, números e carteiras não vêm do servidor).
   */
  locked?: boolean;
  /**
   * `true` quando as carteiras deste KOL estão fechadas para a conta (KOL do
   * PRO sem ser PRO). Vem por item na lista e no detalhe.
   */
  walletsLocked?: boolean;
  /**
   * Só no detalhe (`GET /kols/:id`): a foto dos dados do radar. `null`/ausente
   * = KOL sem profile, que renderiza como antes ("Not rated", "Research
   * pending"). Passe por `normalizeKolProfile` antes de ler os campos.
   */
  profile?: KolRadarProfile | null;
}

/** Acesso de um KOL do índice (o admin escolhe; padrão PRO). */
export type KolAccess = "FREE" | "PRO";

/** Trader types (etiquetas). `hue` mantém a cor original do app. */
export const KOL_TYPES = [
  { id: "trencher", label: "Trencher", hue: 340 },
  { id: "whale", label: "Whale", hue: 200 },
  { id: "alpha", label: "Alpha Caller", hue: 80 },
  { id: "sniper", label: "Sniper", hue: 20 },
  { id: "degen", label: "Degen", hue: 300 },
  { id: "copytrader", label: "Copytrader", hue: 230 },
  { id: "dev", label: "Dev", hue: 45 },
  { id: "alphadev", label: "Alpha Dev", hue: 110 },
  { id: "influencer", label: "Influencer", hue: 180 },
] as const;

export const KOL_TYPE_MAP: Record<string, { id: string; label: string; hue: number }> =
  Object.fromEntries(KOL_TYPES.map((t) => [t.id, t]));

/**
 * Níveis ("Level") do KOL — 7 faixas de relevância, do Wood ao Super alpha
 * (o Bronze foi fundido no Wood).
 * Skins conforme o componente "Card-kols" do Figma (frame Wallet Reader, node
 * 879:16472; o Wood é a variante cinza-escura, node 1259:30753). As variantes
 * do Figma se chamam "level 3..7", mas esse número NÃO é a posição no ranking
 * — o mapeamento foi feito pelo EMBLEMA de cada variante (level 6 = emblema do
 * Gold, level 3 = o do Platinum etc.). Espelha `TIERS` em
 * `backend/src/app/wallet-reader/kol-index.service.ts`: os `id` e as faixas TÊM
 * que bater, senão o filtro por tier e as contagens da rail divergem.
 *
 * Cada nível carrega o SKIN COMPLETO do card (borda + fundo, anel do avatar,
 * barra, cantoneiras, pílula) e o emblema exportado do Figma. Classes LITERAIS:
 * o Tailwind v4 só emite o que é estático.
 */
export interface TierSpec {
  id: string;
  label: string;
  min: number;
  max: number;
  /** Emblema do nível (webp 256px, exportado do Figma). */
  emblem: string;
  /** Cor do texto (pílula/nº) — usada fora do card. */
  text: string;
  /** Fundo sutil da pílula. */
  chipBg: string;
  chipBorder: string;
  /** Cor da barra de relevância. */
  meter: string;
  /**
   * Cor VIVA do nível como `text-*`: o radar de atributos pinta o polígono com
   * `currentColor`, então o SVG não precisa conhecer cor nenhuma.
   */
  accent: string;
  /** Skin do card: borda + fundo em degradê (112,5°). */
  card: string;
  /** Anel do avatar (2px). */
  ring: string;
  /** Degradê da barra de 2px sob o perfil. */
  bar: string;
  /**
   * Cantoneiras decorativas: são um DEGRADÊ vertical (o topo do "L" é a cor
   * viva do nível; descendo pelo braço esquerdo ela se apaga). Guarda o par
   * `from-*`/`to-*`; a máscara que recorta o L está no KolCard.
   */
  corner: string;
  /** Pílula "Level": borda + degradê do fundo. */
  pill: string;
  /** Texto da pílula (o topo do ranking usa degradê no próprio texto). */
  pillText: string;
}

export const KOL_TIERS: TierSpec[] = [
  {
    // Bronze foi fundido aqui (2026-09-28): o nível mais baixo cobre 0–25.
    id: "wood", label: "Wood", min: 0, max: 25,
    emblem: "/wallet-reader/tiers/wood.webp",
    // Cinza ESCURO do Figma (node 1259:30753) — um degrau abaixo do Silver:
    // fundo gray-2→1 (Silver é 4→2), barra 4→6 e cantoneira gray-7.
    text: "text-gray-11", chipBg: "bg-gray-3", chipBorder: "border-gray-6", meter: "bg-gray-7", accent: "text-gray-8",
    card: "border-gray-6 bg-[linear-gradient(112.5deg,var(--color-gray-2)_0%,var(--color-gray-1)_100%)]",
    ring: "border-gray-6", bar: "from-gray-4 to-gray-6", corner: "from-gray-7 to-gray-7",
    pill: "border-gray-9 from-gray-7 to-gray-3", pillText: "text-gray-12",
  },
  {
    id: "silver", label: "Silver", min: 26, max: 37,
    emblem: "/wallet-reader/tiers/silver.webp",
    text: "text-gray-11", chipBg: "bg-gray-4", chipBorder: "border-gray-6", meter: "bg-gray-8", accent: "text-gray-10",
    card: "border-gray-6 bg-[linear-gradient(112.5deg,var(--color-gray-4)_0%,var(--color-gray-2)_100%)]",
    ring: "border-gray-6", bar: "from-gray-6 to-gray-8", corner: "from-gray-9 to-gray-9",
    pill: "border-gray-9 from-gray-7 to-gray-3", pillText: "text-gray-12",
  },
  {
    id: "gold", label: "Gold", min: 38, max: 50,
    emblem: "/wallet-reader/tiers/gold.webp",
    text: "text-principal-11", chipBg: "bg-principal-3", chipBorder: "border-principal-8", meter: "bg-principal-9", accent: "text-principal-9",
    card: "border-principal-6 bg-[linear-gradient(112.5deg,var(--color-principal-3)_0%,var(--color-principal-1)_100%)]",
    ring: "border-principal-6", bar: "from-principal-6 to-principal-9", corner: "from-principal-9 to-principal-9",
    pill: "border-principal-9 from-principal-7 to-principal-3", pillText: "text-principal-12",
  },
  {
    id: "platinum", label: "Platinum", min: 51, max: 62,
    emblem: "/wallet-reader/tiers/platinum.webp",
    text: "text-menta-11", chipBg: "bg-menta-3", chipBorder: "border-menta-7", meter: "bg-menta-9", accent: "text-menta-9",
    card: "border-menta-6 bg-[linear-gradient(112.5deg,var(--color-menta-3)_0%,var(--color-menta-1)_100%)]",
    ring: "border-menta-6", bar: "from-menta-6 to-menta-9", corner: "from-menta-9 to-menta-9",
    pill: "border-menta-9 from-menta-7 to-menta-3", pillText: "text-menta-12",
  },
  {
    id: "diamond", label: "Diamond", min: 63, max: 75,
    emblem: "/wallet-reader/tiers/diamond.webp",
    text: "text-secundaria-11", chipBg: "bg-secundaria-3", chipBorder: "border-secundaria-7", meter: "bg-secundaria-9", accent: "text-secundaria-9",
    card: "border-secundaria-6 bg-[linear-gradient(112.5deg,var(--color-secundaria-2)_0%,var(--color-secundaria-1)_100%)]",
    ring: "border-secundaria-6", bar: "from-secundaria-6 to-secundaria-9", corner: "from-secundaria-9 to-secundaria-9",
    pill: "border-azul-9 from-azul-7 to-azul-4", pillText: "text-azul-12",
  },
  {
    id: "alpha", label: "Alpha", min: 76, max: 87,
    emblem: "/wallet-reader/tiers/alpha.webp",
    text: "text-violeta-11", chipBg: "bg-violeta-3", chipBorder: "border-violeta-7", meter: "bg-violeta-9", accent: "text-violeta-9",
    card: "border-violeta-6 bg-[linear-gradient(112.5deg,var(--color-violeta-3)_0%,var(--color-violeta-1)_100%)]",
    ring: "border-violeta-6", bar: "from-violeta-6 to-violeta-9", corner: "from-violeta-9 to-violeta-9",
    pill: "border-violeta-9 from-violeta-7 to-violeta-4", pillText: "text-violeta-12",
  },
  {
    id: "super-alpha", label: "Super alpha", min: 88, max: 100,
    emblem: "/wallet-reader/tiers/super-alpha.webp",
    text: "text-vermelho-11", chipBg: "bg-vermelho-3", chipBorder: "border-vermelho-7", meter: "bg-vermelho-9", accent: "text-vermelho-9",
    // Único degradê que CLAREIA para a direita (vermelho-2 → 3), como no Figma.
    card: "border-vermelho-6 bg-[linear-gradient(112.5deg,var(--color-vermelho-2)_0%,var(--color-vermelho-3)_100%)]",
    ring: "border-vermelho-9", bar: "from-vermelho-9 to-vermelho-12", corner: "from-vermelho-9 to-vermelho-9",
    pill: "border-vermelho-9 from-vermelho-4 to-vermelho-6",
    // Cor avulsa do Figma (#ffb17d) — não existe token com esse valor; a mais
    // próxima (laranja-11, #ff977d) destoaria do emblema.
    pillText: "text-[#ffb17d]",
  },
];

export function tierFor(score: number): TierSpec {
  return KOL_TIERS.find((t) => score >= t.min && score <= t.max) ?? KOL_TIERS[0];
}

/** Hash estável (mesmo do app) → índice determinístico. */
export function hashStr(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}

const MEME_AVATARS = [
  "confused-guy", "crying-baby", "doge", "doubt-face", "fire-dog-outline",
  "npc-wojak", "nyan-cat-pixel", "phone-guy", "roll-safe", "screaming-cat",
  "sipping-tea", "skeptical-face-pink", "this-is-fine-dog", "this-is-fine-dog-pink",
  "this-is-fine-dog-purple", "wise-guru", "woman-flower",
] as const;

/** Avatar determinístico por id (meme pack em public/wallet-reader/memes). */
export function memeAvatarFor(id: string): string {
  return `/wallet-reader/memes/${MEME_AVATARS[hashStr(id) % MEME_AVATARS.length]}.png`;
}

/** Src do avatar: custom (data URL) OU meme por hash. */
export function avatarSrc(state: Pick<KolState, "avatar" | "id">): string {
  return state.avatar || memeAvatarFor(state.id);
}

/** Cor (hsl) determinística de um squad, pelo nome. */
export function squadHue(name: string): number {
  return hashStr(name.trim().toLowerCase()) % 360;
}

/** Uma carteira sinalizada por um scan de sidewallets/copytraders. */
export interface ScanFlagged {
  address: string;
  name: string | null;
  ownerKolId: string | null;
  ownerKolName: string | null;
  role: "sidewallet" | "copytrader";
  confidence: "high" | "medium" | "info";
  recognizedElsewhere: boolean;
  recognizedAs: string | null;
  signals: string[];
  reason: string;
}

/** Scan sem as evidências — o que a listagem carrega. */
export type ScanSummary = Omit<ScanResult, "flagged">;

/** Resultado de um scan de um KOL (cacheado ou ao vivo). */
export interface ScanResult {
  kolId: string;
  kolName: string;
  scannedAt: number;
  /** `queued`/`running`: a varredura roda em fila no backend e avisa por socket. */
  status: "queued" | "running" | "complete" | "error";
  publicWallet: string;
  tokensAnalyzed: number;
  apiCalls: number;
  flagged: ScanFlagged[];
  summary: string;
}
