import Link from "next/link";
import { Lock } from "lucide-react";

import { cn } from "@/lib/cn";
import { FOCUS } from "@/components/landing/styles";

/*
 * Cards de KOL de EXEMPLO para a landing pública. Copiam o visual do card do
 * índice (degradê, anel, barra, cantoneiras e pílula do nível) com classes
 * literais, sem importar o card do app, para o pacote da landing ficar
 * pequeno. Nome, números e squad são inventados, e a seção mostra a legenda de
 * exemplo logo abaixo.
 */

/** Skin de um nível: só o que o card de exemplo desenha. */
interface Skin {
  label: string;
  emblem: string;
  card: string;
  ring: string;
  bar: string;
  corner: string;
  pill: string;
  pillText: string;
}

/* Valores iguais aos do índice do app para Gold, Alpha e Super alpha. */
const GOLD: Skin = {
  label: "Gold",
  emblem: "/wallet-reader/tiers/gold.webp",
  card: "border-principal-6 bg-[linear-gradient(112.5deg,var(--color-principal-3)_0%,var(--color-principal-1)_100%)]",
  ring: "border-principal-6",
  bar: "from-principal-6 to-principal-9",
  corner: "from-principal-9 to-principal-9",
  pill: "border-principal-9 from-principal-7 to-principal-3",
  pillText: "text-principal-12",
};

const ALPHA: Skin = {
  label: "Alpha",
  emblem: "/wallet-reader/tiers/alpha.webp",
  card: "border-violeta-6 bg-[linear-gradient(112.5deg,var(--color-violeta-3)_0%,var(--color-violeta-1)_100%)]",
  ring: "border-violeta-6",
  bar: "from-violeta-6 to-violeta-9",
  corner: "from-violeta-9 to-violeta-9",
  pill: "border-violeta-9 from-violeta-7 to-violeta-4",
  pillText: "text-violeta-12",
};

const SUPER_ALPHA: Skin = {
  label: "Super alpha",
  emblem: "/wallet-reader/tiers/super-alpha.webp",
  card: "border-vermelho-6 bg-[linear-gradient(112.5deg,var(--color-vermelho-2)_0%,var(--color-vermelho-3)_100%)]",
  ring: "border-vermelho-9",
  bar: "from-vermelho-9 to-vermelho-12",
  corner: "from-vermelho-9 to-vermelho-9",
  pill: "border-vermelho-9 from-vermelho-4 to-vermelho-6",
  pillText: "text-[#ffb17d]",
};

/** Cantoneira em "L" de 1px pintada pelo degradê do nível (mesma máscara do app). */
const CORNER_CLS =
  "pointer-events-none absolute size-10 rounded-tl-lg border-l border-t border-transparent bg-linear-to-b bg-origin-border " +
  "[mask-image:linear-gradient(#000_0_0),linear-gradient(#000_0_0)] [mask-clip:padding-box,border-box] [mask-composite:exclude]";

const STAT_LABEL = "whitespace-nowrap text-[11px] font-medium leading-none text-gray-11";
const STAT_VALUE = "whitespace-nowrap text-sm font-semibold leading-none tabular-nums";
const TYPE_CHIP =
  "max-w-full truncate rounded-[32px] border border-gray-6 bg-gray-3 px-3 py-2 text-sm font-medium leading-[1.3] text-gray-11";

function LevelPill({ skin }: { skin: Skin }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-2 rounded-[32px] border bg-linear-to-r px-2 py-1",
        skin.pill,
      )}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={skin.emblem}
        alt=""
        aria-hidden
        width={20}
        height={20}
        loading="lazy"
        className="size-5 shrink-0 object-contain"
      />
      <span className={cn("text-sm font-medium leading-[1.3]", skin.pillText)}>{skin.label}</span>
    </span>
  );
}

function Corners({ skin }: { skin: Skin }) {
  return (
    <>
      <span aria-hidden className={cn(CORNER_CLS, "-left-px -top-px", skin.corner)} />
      <span aria-hidden className={cn(CORNER_CLS, "-bottom-px -right-px rotate-180", skin.corner)} />
    </>
  );
}

interface ExampleKol {
  skin: Skin;
  name: string;
  squad: string;
  avatar: string;
  wallets: number;
  pnl: string;
  /** Sinal do PnL: pinta verde ou vermelho, como no app. */
  pnlUp: boolean;
  winRate: string;
  risk: { label: string; tone: string };
  types: string[];
}

/*
 * Um exemplo com resultado positivo e outro negativo num nível alto: a vitrine
 * não pode ler como promessa de que nível alto é lucro garantido.
 */
const EXAMPLES: ExampleKol[] = [
  {
    skin: GOLD,
    name: "Example trader",
    squad: "Example squad",
    avatar: "/wallet-reader/memes/wise-guru.png",
    wallets: 3,
    pnl: "+$12K",
    pnlUp: true,
    winRate: "54%",
    risk: { label: "Moderate", tone: "text-green-11" },
    types: ["Trencher", "Sniper"],
  },
  {
    skin: ALPHA,
    name: "Sample caller",
    squad: "No squad",
    avatar: "/wallet-reader/memes/sipping-tea.png",
    wallets: 5,
    pnl: "−$4K",
    pnlUp: false,
    winRate: "38%",
    risk: { label: "Elevated", tone: "text-amber-11" },
    types: ["Whale"],
  },
];

function ExampleKolCard({ kol }: { kol: ExampleKol }) {
  const { skin } = kol;
  return (
    <article
      aria-label={`Example ${skin.label} KOL card`}
      className={cn("relative isolate flex h-full flex-col rounded-lg border", skin.card)}
    >
      {/* Emblema do nível ao fundo do topo, girado e apagado por máscara. */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-0 h-[153px] overflow-hidden rounded-t-lg [mask-image:linear-gradient(to_bottom,#000_0%,rgba(0,0,0,0.8)_24%,transparent_100%)]"
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={skin.emblem}
          alt=""
          width={126}
          height={126}
          loading="lazy"
          className="absolute -left-6 -top-4 size-[126px] rotate-[18.79deg] object-contain opacity-50"
        />
      </div>

      <div className="relative flex flex-col items-center gap-3 px-4 py-4">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={kol.avatar}
          alt=""
          aria-hidden
          width={64}
          height={64}
          loading="lazy"
          className={cn("size-16 shrink-0 rounded-full border-2 object-cover", skin.ring)}
        />
        <div className="flex w-full min-w-0 flex-col items-center gap-3 text-center">
          <p className="w-full truncate text-lg font-semibold leading-[1.1] text-gray-12">{kol.name}</p>
          <p className="w-full truncate text-sm font-medium leading-[1.3] text-gray-11">{kol.squad}</p>
        </div>
      </div>

      <div aria-hidden className={cn("h-0.5 w-full shrink-0 rounded-[32px] bg-linear-to-r", skin.bar)} />

      <div className="flex items-center border-b border-gray-6 px-4 py-3">
        <div className="flex min-w-0 flex-1 flex-col items-start gap-2">
          <p className="text-xs font-medium text-gray-11">Level</p>
          <LevelPill skin={skin} />
        </div>
        <span className="h-10 w-px shrink-0 bg-gray-6" aria-hidden />
        <div className="flex shrink-0 flex-col items-start gap-2 pl-3">
          <p className="text-xs font-medium text-gray-11">Wallets</p>
          <p className="text-xl font-semibold leading-[1.1] tabular-nums text-gray-12">{kol.wallets}</p>
        </div>
      </div>

      {/* Colunas desiguais como no app: o risco precisa de espaço para "Elevated". */}
      <div className="grid grid-cols-[1fr_0.8fr_1.2fr] border-b border-gray-6">
        <div className="flex min-w-0 flex-col gap-1 py-2 pl-4 pr-2">
          <p className={STAT_LABEL}>30D PnL</p>
          <p className={cn(STAT_VALUE, kol.pnlUp ? "text-green-11" : "text-vermelho-11")}>{kol.pnl}</p>
        </div>
        <div className="flex min-w-0 flex-col gap-1 border-l border-gray-6 py-2 pl-3 pr-2">
          <p className={STAT_LABEL}>Win rate</p>
          <p className={cn(STAT_VALUE, "text-gray-12")}>{kol.winRate}</p>
        </div>
        <div className="flex min-w-0 flex-col gap-1 border-l border-gray-6 py-2 pl-3 pr-2">
          <p className={STAT_LABEL}>Copy risk</p>
          <p className={cn(STAT_VALUE, "flex items-center gap-1", kol.risk.tone)}>
            <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-current" />
            {kol.risk.label}
          </p>
        </div>
      </div>

      <div className="mt-auto flex items-center gap-1 px-4 py-3">
        {kol.types.map((t) => (
          <span key={t} className={TYPE_CHIP}>
            {t}
          </span>
        ))}
      </div>

      <Corners skin={skin} />
    </article>
  );
}

/**
 * KOL do Pro visto de fora, como no índice: o conteúdo de trás é genérico e
 * desfocado, e só o nível aparece por cima.
 */
function LockedExampleCard() {
  const skin = SUPER_ALPHA;
  return (
    <article
      aria-label={`Example ${skin.label} KOL card, locked to Pro`}
      className={cn("relative isolate flex h-full flex-col overflow-hidden rounded-lg border", skin.card)}
    >
      <div aria-hidden className="flex select-none flex-col blur-[6px]">
        <div className="flex flex-col items-center gap-3 px-4 py-4">
          <div className={cn("size-16 rounded-full border-2 bg-gray-6", skin.ring)} />
          <div className="flex w-full flex-col items-center gap-3">
            <p className="text-lg font-semibold leading-[1.1] text-gray-12">Hidden trader</p>
            <p className="text-sm font-medium text-gray-11">Squad</p>
          </div>
        </div>
        <div className={cn("h-0.5 w-full bg-linear-to-r", skin.bar)} />
        <div className="grid grid-cols-2 border-b border-gray-6 px-4 py-5 text-xl font-semibold text-gray-12">
          <span>Level</span>
          <span>00</span>
        </div>
        <div className="grid grid-cols-3 border-b border-gray-6 px-4 py-3 text-sm font-semibold text-gray-12">
          <span>$00K</span>
          <span>00%</span>
          <span>Risk</span>
        </div>
        <div className="flex gap-1 px-4 py-3">
          <span className={TYPE_CHIP}>Type</span>
        </div>
      </div>

      <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-gray-1/40 p-4 text-center">
        <LevelPill skin={skin} />
        <span className="inline-flex items-center gap-1.5 rounded-[32px] border border-principal-9/40 bg-principal-9/10 px-3 py-1 text-xs font-semibold text-principal-11">
          <Lock className="size-3.5" strokeWidth={2} aria-hidden /> PRO KOL
        </span>
        <p className="text-sm text-gray-11">Unlock this trader, the numbers and the wallets.</p>
        <Link
          href="/plans"
          className={cn(
            "inline-flex h-11 items-center justify-center rounded-lg bg-principal-9 px-4 text-sm font-semibold text-gray-1 transition-colors duration-200 ease-standard hover:bg-principal-10",
            FOCUS,
          )}
        >
          See Pro
        </Link>
      </div>
    </article>
  );
}

/**
 * As três peças lado a lado, com a do meio um degrau acima. Sem rotação: girar
 * o card desalinha a máscara das cantoneiras e aparece uma costura no canto.
 */
export function ExampleKolCards() {
  return (
    <ul className="grid w-full max-w-[1000px] grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3 lg:gap-6">
      <li className="lg:translate-y-6">
        <ExampleKolCard kol={EXAMPLES[0]} />
      </li>
      <li>
        <ExampleKolCard kol={EXAMPLES[1]} />
      </li>
      <li className="sm:col-span-2 sm:mx-auto sm:w-[calc(50%-10px)] lg:col-span-1 lg:mx-0 lg:w-auto lg:translate-y-6">
        <LockedExampleCard />
      </li>
    </ul>
  );
}
