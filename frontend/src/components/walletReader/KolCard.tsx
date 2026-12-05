"use client";

import { createElement } from "react";
import Link from "next/link";
import { Lock } from "lucide-react";

import { cn } from "@/lib/cn";
import { KOL_TYPE_MAP, avatarSrc, tierFor, type TierSpec } from "@/lib/walletReader/types";
import {
  FARM_RISK,
  RISK_NAME,
  farmRiskOf,
  hasRiskBadge,
  money,
  pct,
  pnlColor,
  traitIcon,
  traitLabel,
  type FarmRisk,
} from "@/lib/walletReader/profile";

/**
 * Cantoneira decorativa: caixa de 40px com bordas só à esquerda/topo, pintada
 * pelo degradê do nível. A máscara `exclude` (border-box − padding-box) deixa
 * visível apenas a faixa de 1px da borda, preservando o raio de 8px.
 */
const CORNER_CLS =
  "pointer-events-none absolute size-10 rounded-tl-lg border-l border-t border-transparent bg-linear-to-b bg-origin-border " +
  "[mask-image:linear-gradient(#000_0_0),linear-gradient(#000_0_0)] [mask-clip:padding-box,border-box] [mask-composite:exclude]";

/** Máximo de tags de tipo no rodapé antes do "+N" (o Figma mostra 1 + "+2"). */
const MAX_VISIBLE_TYPES = 2;

/** Máximo de medalhas no canto do card (o backend já manda no máximo 3). */
const MAX_MEDALS = 3;

/** Rótulo da linha de números: menor que o "Level" para a linha ficar baixa. */
const STAT_LABEL = "whitespace-nowrap text-[11px] font-medium leading-none text-gray-11";

/** Ícone do X (Twitter) — a lucide não traz o mark novo; SVG inline do logo oficial. */
export function XIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden className={className}>
      <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231 5.45-6.231Zm-1.161 17.52h1.833L7.084 4.126H5.117l11.966 15.644Z" />
    </svg>
  );
}

/**
 * Pílula do nível: emblema + nome, com o degradê/borda do tier
 * (node Figma 886:19085). Reaproveitável fora do card (modais, listas).
 */
export function TierPill({ tier, className }: { tier: TierSpec; className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-2 rounded-[32px] border bg-linear-to-r px-2 py-1",
        tier.pill,
        className,
      )}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={tier.emblem} alt="" width={20} height={20} className="size-5 shrink-0 object-contain" />
      <span className={cn("text-sm font-medium leading-[1.3]", tier.pillText)}>{tier.label}</span>
    </span>
  );
}

/**
 * Selo de risco sobre o avatar (triângulo de alerta). Só existe em risco médio
 * e alto — nas outras faixas não desenha nada. Tamanho e posição ficam com quem
 * usa (24px no card, 28px no modal de perfil).
 */
export function FarmRiskBadge({
  risk,
  className,
  iconClassName = "size-3.5",
}: {
  risk: FarmRisk;
  className?: string;
  iconClassName?: string;
}) {
  const spec = FARM_RISK[risk];
  if (!hasRiskBadge(risk) || !spec.badge) return null;
  return (
    <span
      role="img"
      aria-label={spec.title}
      title={spec.title}
      className={cn("flex items-center justify-center border", spec.badge, className)}
    >
      <spec.Icon className={iconClassName} strokeWidth={2} aria-hidden />
    </span>
  );
}

/**
 * Ícone de um trait (buff/debuff) pelo id; id desconhecido usa o ícone neutro.
 * `createElement` em vez de JSX porque o componente sai de uma tabela estática
 * (`traitIcon`): com `const Icon = traitIcon(id); <Icon />` o lint do React
 * Compiler entende que um componente novo é criado a cada render.
 */
export function TraitIcon({ id, className }: { id: string; className?: string }) {
  return createElement(traitIcon(id), { className, strokeWidth: 2, "aria-hidden": true });
}

/**
 * KOL do PRO visto por quem não é PRO (decisão 2026-11-30). O servidor manda só
 * o nível — nome, foto, números e carteiras nem saem de lá —, então o "borrado"
 * é conteúdo genérico desfocado: não há dado real escondido no HTML.
 */
export function LockedKolCard({ relevance }: { relevance: number }) {
  const tier = tierFor(relevance);
  return (
    <article
      className={cn("group relative isolate flex flex-col overflow-hidden rounded-lg border", tier.card)}
      aria-label={`${tier.label} KOL — available on PRO`}
    >
      <div aria-hidden className="flex select-none flex-col blur-[6px]">
        <div className="flex flex-col items-center gap-4 px-4 py-5">
          <div className={cn("size-16 rounded-full border-2 bg-gray-6", tier.ring)} />
          <div className="flex w-full flex-col items-center gap-3">
            <p className="text-lg font-semibold leading-[1.1] text-gray-12">Hidden trader</p>
            <p className="text-sm font-medium text-gray-11">Squad · Squad</p>
          </div>
        </div>
        <div className={cn("h-0.5 w-full bg-linear-to-r", tier.bar)} />
        <div className="grid grid-cols-3 border-b border-gray-6 px-4 py-3 text-sm font-semibold text-gray-12">
          <span>$00.0K</span>
          <span>00%</span>
          <span>Low</span>
        </div>
        <div className="flex gap-1 px-4 py-3">
          <span className="rounded-[32px] border border-gray-6 bg-gray-3 px-3 py-2 text-sm text-gray-11">Trencher</span>
        </div>
      </div>
      {/* Sobreposição: o nível (o único dado que vem) + chamada para o PRO. */}
      <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-gray-1/40 p-4 text-center">
        <TierPill tier={tier} />
        <span className="inline-flex items-center gap-1.5 rounded-[32px] border border-principal-9/40 bg-principal-9/10 px-3 py-1 text-xs font-semibold text-principal-11">
          <Lock className="size-3.5" strokeWidth={2} aria-hidden /> PRO KOL
        </span>
        <p className="text-sm text-gray-11">Unlock this trader, the numbers and the wallets.</p>
        <Link
          href="/plans"
          className="inline-flex h-9 items-center justify-center rounded-lg bg-principal-9 px-4 text-sm font-semibold text-gray-1 transition-colors hover:bg-principal-10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-principal-9"
        >
          Become PRO
        </Link>
      </div>
    </article>
  );
}

/** O que o card precisa de um KOL — serve tanto ao índice quanto ao preset. */
export interface KolCardItem {
  id: string;
  name: string;
  avatar: string | null;
  squads: string[];
  walletCount: number;
  relevance: number;
  types: string[];
  twitter: string;
  /**
   * Resumo do radar. `farmRisk` AUSENTE (`undefined`) = quem chama não conhece
   * a feature (ou o backend é anterior a ela): o card sai idêntico ao de antes,
   * sem a linha de números. `null` = KOL sem profile → "Not rated" e "—".
   */
  farmRisk?: FarmRisk | null;
  pnl30d?: number | null;
  winRate?: number | null;
  /** Ids dos buffs (até 3) — viram medalhas no canto, na cor do nível. */
  medals?: string[];
}

interface KolCardProps {
  kol: KolCardItem;
  /** Clique no card (abre o perfil/editor). Sem isto o card é estático. */
  onOpen?: () => void;
  /** Faixa extra no rodapé — ações do admin (editar/remover). */
  actions?: React.ReactNode;
  /** Esmaece o card (preset removido em soft delete). */
  dimmed?: boolean;
}

/**
 * Card de um KOL (node Figma 886:18067). O SKIN inteiro — borda, fundo em
 * degradê, anel do avatar, barra, cantoneiras e pílula — vem do nível
 * (`tierFor(relevance)`), então o card não conhece cor nenhuma: só compõe.
 *
 * O clique é um botão em `absolute inset-0` (não um `<button>` em volta de
 * tudo): assim o rodapé de ações do admin pode ter os próprios botões sem
 * aninhar botão dentro de botão.
 */
export function KolCard({ kol, onOpen, actions, dimmed = false }: KolCardProps) {
  const tier = tierFor(kol.relevance);
  const shown = kol.types.slice(0, MAX_VISIBLE_TYPES);
  const extra = kol.types.length - shown.length;
  // Todos os squads do KOL, na ordem em que vieram: "Squad1, Squad2, Squad3".
  // A linha tem `truncate`, então o `title` é quem mostra a lista inteira
  // quando ela não cabe.
  const squad = kol.squads.length > 0 ? kol.squads.join(", ") : "No squad";

  // Dados do radar: tudo opcional. A linha de números só entra quando o resumo
  // veio (`farmRisk !== undefined`), para o card de quem não o passa não mudar.
  const hasRadar = kol.farmRisk !== undefined;
  const risk = farmRiskOf(kol.farmRisk);
  const riskSpec = FARM_RISK[risk];
  const showBadge = hasRadar && hasRiskBadge(risk);
  const medals = (kol.medals ?? []).slice(0, MAX_MEDALS);
  // Com a linha de números, o espaço interno aperta um pouco (py-4/py-3 em vez
  // de py-5/p-4) para o card crescer só ~18px. Sem ela, nada muda.
  const rowPad = hasRadar ? "px-4 py-3" : "p-4";
  const avatar = (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={avatarSrc(kol)}
      alt=""
      width={64}
      height={64}
      className={cn("size-16 shrink-0 rounded-full border-2 object-cover", tier.ring)}
    />
  );

  return (
    <article
      className={cn(
        // Sem `overflow-hidden`: as cantoneiras ficam em -1px, fora da caixa —
        // clipar comia o detalhe. Quem clipa é cada filho que precisa.
        "group relative isolate flex flex-col rounded-lg border transition-colors",
        tier.card,
        dimmed && "opacity-60",
      )}
    >
      {/* Emblema do nível ao fundo do topo: girado 18,79° e esmaecido por uma
          máscara vertical (o mesmo degradê do Figma, sem precisar do SVG). */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-0 h-[153px] overflow-hidden rounded-t-lg [mask-image:linear-gradient(to_bottom,#000_0%,rgba(0,0,0,0.8)_24%,transparent_100%)]"
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={tier.emblem}
          alt=""
          width={126}
          height={126}
          className="absolute -left-6 -top-4 size-[126px] rotate-[18.79deg] object-contain opacity-50"
        />
      </div>

      {/* Medalhas (conquistas do trader), na cor do nível. Ficam ACIMA do alvo
          de clique (z-20) para o `title` aparecer no hover. */}
      {medals.length > 0 && (
        <div className="absolute right-3 top-3 z-20 flex flex-col gap-1.5">
          {medals.map((mid, i) => {
            const label = traitLabel(mid);
            return (
              <span
                key={`${mid}-${i}`}
                role="img"
                aria-label={label}
                title={label}
                className={cn(
                  "flex size-6 items-center justify-center rounded-full border",
                  tier.chipBorder,
                  tier.chipBg,
                  tier.text,
                )}
              >
                <TraitIcon id={mid} className="size-3.5" />
              </span>
            );
          })}
        </div>
      )}

      {/* Perfil: avatar + nome + squad */}
      <div
        className={cn(
          "relative flex flex-col items-center px-4",
          hasRadar ? "gap-3 py-4" : "gap-4 py-5",
        )}
      >
        {/* O invólucro só existe quando há selo: sem ele o avatar é filho
            direto, como sempre foi. */}
        {showBadge ? (
          <div className="relative shrink-0">
            {avatar}
            <FarmRiskBadge
              risk={risk}
              className="absolute -bottom-0.5 -right-0.5 size-6 rounded-full"
            />
          </div>
        ) : (
          avatar
        )}
        <div className="flex w-full min-w-0 flex-col items-center gap-3 text-center">
          <p className="w-full truncate text-lg font-semibold leading-[1.1] text-gray-12">{kol.name}</p>
          <p
            className="w-full truncate text-sm font-medium leading-[1.3] text-gray-11"
            title={squad}
          >
            {squad}
          </p>
        </div>
      </div>

      {/* Barra de 2px do nível — sempre cheia, no degradê do tier (node 886:18075). */}
      <div className={cn("h-0.5 w-full shrink-0 rounded-[32px] bg-linear-to-r", tier.bar)} />

      {/* Nível + nº de carteiras */}
      <div className={cn("flex items-center border-b border-gray-6", rowPad)}>
        <div className="flex min-w-0 flex-1 flex-col items-start gap-2">
          <p className="text-xs font-medium text-gray-11">Level</p>
          <TierPill tier={tier} />
        </div>
        <span className="h-10 w-px shrink-0 bg-gray-6" aria-hidden />
        <div className="flex shrink-0 flex-col items-start gap-2 pl-3">
          <p className="text-xs font-medium text-gray-11">Wallets</p>
          <p className="text-xl font-semibold leading-[1.1] tabular-nums text-gray-12">
            {kol.walletCount}
          </p>
        </div>
      </div>

      {/* Números do radar: PnL de 30 dias, taxa de acerto e risco de farm.
          Sem valor aparece "—" (apagado), nunca zero: zero seria um resultado. */}
      {hasRadar && (
        // Colunas desiguais: o win rate nunca passa de "100%", e o risco precisa de espaço
        // para "Moderate" e "Elevated" num card de 260 px. Com 3 colunas iguais eles cortavam.
        // Medido em Work Sans 600/14 px: cabem "−$9.99M", o título "Win rate" e "● Moderate".
        <div className="grid grid-cols-[1fr_0.8fr_1.2fr] border-b border-gray-6">
          <div className="flex min-w-0 flex-col gap-1 py-2 pl-4 pr-2">
            <p className={STAT_LABEL}>30D PnL</p>
            <p
              className={cn(
                "whitespace-nowrap text-sm font-semibold leading-none tabular-nums",
                pnlColor(kol.pnl30d),
              )}
            >
              {money(kol.pnl30d)}
            </p>
          </div>
          <div className="flex min-w-0 flex-col gap-1 border-l border-gray-6 py-2 pl-3 pr-2">
            <p className={STAT_LABEL}>Win rate</p>
            <p
              className={cn(
                "whitespace-nowrap text-sm font-semibold leading-none tabular-nums",
                kol.winRate == null ? "text-gray-9" : "text-gray-12",
              )}
            >
              {pct(kol.winRate)}
            </p>
          </div>
          <div className="flex min-w-0 flex-col gap-1 border-l border-gray-6 py-2 pl-3 pr-2">
            <p className={STAT_LABEL}>{RISK_NAME}</p>
            <p
              className={cn(
                "flex items-center gap-1 whitespace-nowrap text-sm font-semibold leading-none",
                riskSpec.text,
              )}
            >
              {risk !== "unrated" && (
                <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-current" />
              )}
              {riskSpec.label}
            </p>
          </div>
        </div>
      )}

      {/* Trader types + X */}
      <div className={cn("flex items-center justify-between gap-2", rowPad)}>
        <div className="flex min-w-0 items-center gap-1">
          {shown.length > 0 ? (
            <>
              {shown.map((tid) => (
                <span
                  key={tid}
                  className="max-w-full truncate rounded-[32px] border border-gray-6 bg-gray-3 px-3 py-2 text-sm font-medium leading-[1.3] text-gray-11"
                >
                  {KOL_TYPE_MAP[tid]?.label ?? tid}
                </span>
              ))}
              {extra > 0 && (
                <span className="shrink-0 rounded-[32px] border border-gray-6 bg-gray-3 px-3 py-2 text-sm font-medium leading-[1.3] text-gray-11">
                  +{extra}
                </span>
              )}
            </>
          ) : (
            <span className="rounded-[32px] border border-dashed border-gray-6 px-3 py-2 text-sm text-gray-9">
              No type set
            </span>
          )}
        </div>
        {kol.twitter && <XIcon className="size-4 shrink-0 text-gray-11" />}
      </div>

      {/* Cantoneiras (detalhe-1/2, nodes 886:18093-18094): "L" de 1px sobre a
          borda do card, em degradê vertical. O L sai do degradê recortando só a
          área da borda (máscara border-box menos padding-box) — é o que mantém o
          canto arredondado, que um `border-image` perderia. */}
      <span aria-hidden className={cn(CORNER_CLS, "-left-px -top-px", tier.corner)} />
      <span
        aria-hidden
        className={cn(CORNER_CLS, "-bottom-px -right-px rotate-180", tier.corner)}
      />

      {/* Alvo do clique: cobre o card inteiro, ABAIXO do rodapé de ações. */}
      {onOpen && (
        <button
          type="button"
          onClick={onOpen}
          aria-label={`Open ${kol.name}`}
          className="absolute inset-0 z-10 cursor-pointer rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-principal-9"
        />
      )}

      {/* Ações (admin) — acima do alvo de clique para receberem o próprio evento. */}
      {actions && (
        <div className="relative z-20 flex items-center gap-2 rounded-b-lg border-t border-gray-6 bg-gray-1/40 px-4 py-3">
          {actions}
        </div>
      )}
    </article>
  );
}
