"use client";

import { useState } from "react";
import { ArrowUpRight, FileCheck2, FileSearch, Scale } from "lucide-react";

import { cn } from "@/lib/cn";
import { TraitIcon } from "@/components/walletReader/KolCard";
import { KOL_TIERS, type TierSpec } from "@/lib/walletReader/types";
import {
  AMBER_CHIP,
  FARM_RISK,
  alertTagStyle,
  attributeLabel,
  compact,
  correctionMailto,
  formatAsOf,
  hold,
  money,
  pct,
  pnlColor,
  readOnLabel,
  safeHttpUrl,
  type KolProfileAttribute,
  type KolProfileTrait,
  type KolRadarProfile,
  type KolWalletStat,
} from "@/lib/walletReader/profile";

/*
 * Peças de apresentação do perfil do KOL (modo DETALHES do `KolProfileModal`):
 * as abas e tudo que os dados do radar acrescentam — veredito, traits,
 * performance, ficha de atributos, histórico, alertas e os blocos da lateral.
 *
 * Nada aqui busca dado nem guarda rascunho: recebe o `profile` já normalizado
 * (`normalizeKolProfile`) e desenha. `profile === null` é um estado previsto
 * (a maioria dos KOLs ainda não tem leitura), não um erro.
 *
 * Todo texto que vem do servidor entra como TEXTO (filho de elemento); nenhum
 * `dangerouslySetInnerHTML`. Link só de `http(s)` — ver `SourceLink`.
 */

// ── Abas ─────────────────────────────────────────────────────────────────────

export type ProfileTabId = "overview" | "dd" | "wallets";

const TAB_ORDER: ProfileTabId[] = ["overview", "dd", "wallets"];

/** Ids que ligam cada aba ao seu painel (`aria-controls` / `aria-labelledby`). */
export const profileTabId = (base: string, tab: ProfileTabId) => `${base}-tab-${tab}`;
export const profilePanelId = (base: string, tab: ProfileTabId) => `${base}-panel-${tab}`;

/**
 * Abas do perfil, com o visual do `KolsTabs` (sublinhado amarelo na ativa).
 * Lá as abas são links de rota; aqui trocam um painel dentro do modal, então o
 * padrão é o de `tablist`: setas/Home/End movem a seleção e só a aba ativa
 * entra na ordem do Tab.
 */
export function ProfileTabs({
  value,
  onChange,
  walletCount,
  idBase,
}: {
  value: ProfileTabId;
  onChange: (tab: ProfileTabId) => void;
  walletCount: number;
  idBase: string;
}) {
  const labels: Record<ProfileTabId, string> = {
    overview: "Overview",
    dd: "Due diligence",
    wallets: `Wallets · ${walletCount}`,
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    const i = TAB_ORDER.indexOf(value);
    const next =
      e.key === "ArrowRight"
        ? (i + 1) % TAB_ORDER.length
        : e.key === "ArrowLeft"
          ? (i - 1 + TAB_ORDER.length) % TAB_ORDER.length
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? TAB_ORDER.length - 1
              : -1;
    if (next === -1) return;
    e.preventDefault();
    onChange(TAB_ORDER[next]);
    // O foco acompanha a seleção: sem isto ele ficaria na aba que acabou de
    // sair da ordem do Tab (`tabIndex=-1`).
    e.currentTarget.parentElement
      ?.querySelectorAll<HTMLElement>('[role="tab"]')
      [next]?.focus();
  };

  return (
    <div
      role="tablist"
      aria-label="Profile sections"
      // `overflow-x-auto`: em tela estreita as três abas não cabem na largura
      // do modal e o corpo dele corta o que vaza.
      className="flex shrink-0 items-end overflow-x-auto px-4 pt-1 [scrollbar-width:none]"
    >
      {TAB_ORDER.map((id) => {
        const active = id === value;
        return (
          <button
            key={id}
            type="button"
            role="tab"
            id={profileTabId(idBase, id)}
            aria-selected={active}
            aria-controls={profilePanelId(idBase, id)}
            tabIndex={active ? 0 : -1}
            onClick={() => onChange(id)}
            onKeyDown={onKeyDown}
            className={cn(
              "flex shrink-0 items-center justify-center whitespace-nowrap px-5 py-3 text-sm font-medium leading-[1.3] transition-colors",
              active
                ? "border-b-2 border-principal-11 text-principal-11"
                : "border-b border-gray-6 text-gray-11 hover:text-gray-12",
            )}
          >
            {labels[id]}
          </button>
        );
      })}
      {/* Completa a linha de base até a borda direita. */}
      <span aria-hidden className="flex-1 self-end border-b border-gray-6" />
    </div>
  );
}

// ── Blocos básicos ───────────────────────────────────────────────────────────

/** Seção do corpo: rótulo à esquerda + contagem opcional à direita. */
function ProfileSection({
  label,
  count,
  aside,
  last = false,
  children,
}: {
  label: string;
  count?: string;
  /** Optional element on the right of the label (e.g. a link). */
  aside?: React.ReactNode;
  /** Última seção da aba — sem divisória embaixo. */
  last?: boolean;
  children: React.ReactNode;
}) {
  return (
    <section className={cn("flex flex-col gap-4 px-4 py-5", !last && "border-b border-gray-6")}>
      <div className="flex items-center justify-between gap-3 text-sm leading-[1.3] text-gray-11">
        <p>{label}</p>
        {count && <p className="tabular-nums">{count}</p>}
        {aside}
      </div>
      {children}
    </section>
  );
}

/**
 * Fonte de uma informação. Vira link SÓ se a URL for `http(s)`; qualquer outra
 * coisa (`javascript:`, `data:`, vazio) aparece como o nome da fonte em texto
 * puro — o usuário ainda vê de onde veio, sem um `href` perigoso na página.
 */
function SourceLink({
  name,
  url,
  className,
}: {
  name: string;
  url: string;
  className?: string;
}) {
  const href = safeHttpUrl(url);
  const label = name.trim() || "Source";
  if (!href) {
    return <span className={cn("shrink-0 text-xs text-gray-11", className)}>{label}</span>;
  }
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={cn(
        "inline-flex shrink-0 items-center gap-1 text-xs text-secundaria-11 underline underline-offset-2 hover:text-secundaria-12",
        className,
      )}
    >
      {label} <ArrowUpRight className="size-3" strokeWidth={1.75} aria-hidden />
    </a>
  );
}

/** Link to the public methodology page, opened in a new tab. */
function MethodologyLink() {
  return (
    <a
      href="/methodology"
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex shrink-0 items-center gap-1 text-xs text-secundaria-11 underline underline-offset-2 hover:text-secundaria-12"
    >
      How we read this <ArrowUpRight className="size-3" strokeWidth={1.75} aria-hidden />
    </a>
  );
}

function Tile({
  label,
  value,
  valueClassName = "text-gray-12",
}: {
  label: string;
  value: string;
  valueClassName?: string;
}) {
  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-[#292b35] p-3">
      <p className="text-xs font-medium text-gray-11">{label}</p>
      <p className={cn("text-lg font-semibold leading-[1.1] tabular-nums", valueClassName)}>
        {value}
      </p>
    </div>
  );
}

// ── Overview ─────────────────────────────────────────────────────────────────

/** Quantos motivos aparecem antes do "Show all N reasons". */
const REASONS_LIMIT = 4;

/**
 * "Should you copy this wallet?" — a faixa de risco, o que ela significa, os
 * motivos e por que o radar limita o nível. Sem profile mostra "Not rated yet":
 * falta de leitura não é risco baixo.
 */
function Verdict({ profile }: { profile: KolRadarProfile | null }) {
  const [showAll, setShowAll] = useState(false);
  const band = profile?.risk.band ?? "unrated";
  const spec = FARM_RISK[band];
  const reasons = profile?.risk.reasons ?? [];
  const caps = profile?.risk.caps ?? [];
  const capTier = profile?.risk.capTier ?? null;
  const score = profile?.risk.score ?? null;
  const all = showAll || reasons.length <= REASONS_LIMIT;
  const shown = all ? reasons : reasons.slice(0, REASONS_LIMIT);
  // A nota só faz sentido nas faixas que SÃO uma leitura de risco.
  const showScore = score !== null && (band === "high" || band === "medium" || band === "low");

  return (
    <div className={cn("flex flex-col gap-3 rounded-lg border p-4", spec.box)}>
      <div className="flex items-start gap-3">
        <span className={cn("mt-0.5 shrink-0", spec.text)}>
          <spec.Icon className="size-5" strokeWidth={2} aria-hidden />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <p className={cn("text-base font-semibold leading-[1.3]", spec.text)}>{spec.title}</p>
          <p className="text-sm leading-[1.4] text-gray-11">{spec.blurb}</p>
        </div>
        {showScore && (
          <p className="shrink-0 text-right text-xs leading-[1.3] text-gray-11">
            <span className={cn("block text-lg font-semibold tabular-nums", spec.text)}>
              {Math.round(score)}
            </span>{" "}
            of 100
          </p>
        )}
      </div>

      {shown.length > 0 && (
        <ul className="flex flex-col gap-2">
          {shown.map((reason, i) => (
            <li key={i} className="flex gap-2 text-sm leading-[1.4] text-gray-12">
              <span
                aria-hidden
                className={cn("mt-[7px] size-1.5 shrink-0 rounded-full bg-current", spec.text)}
              />
              <span>{reason}</span>
            </li>
          ))}
        </ul>
      )}

      {reasons.length > REASONS_LIMIT && (
        <button
          type="button"
          onClick={() => setShowAll((v) => !v)}
          aria-expanded={all}
          className="self-start text-xs text-gray-11 underline underline-offset-2 transition-colors hover:text-gray-12"
        >
          {all ? "Show fewer" : `Show all ${reasons.length} reasons`}
        </button>
      )}

      {caps.length > 0 && capTier && (
        <div className="flex flex-col gap-2 border-t border-gray-6/70 pt-3">
          <p className="text-xs font-medium text-gray-11">
            The radar caps this trader at {capTier} because
          </p>
          <div className="flex flex-wrap gap-1.5">
            {caps.map((cap, i) => (
              <span
                key={i}
                className="rounded-[32px] border border-gray-6 bg-gray-3 px-2 py-1 text-xs font-medium leading-[1.3] text-gray-11"
              >
                {cap}
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/** Trait chip: buffs in the tier colour, debuffs (measured patterns) in amber. */
function TraitChip({ trait, tier }: { trait: KolProfileTrait; tier: TierSpec }) {
  return (
    <span
      title={trait.why || undefined}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-[32px] border px-2.5 py-1.5 text-xs font-medium leading-[1.3]",
        trait.kind === "buff" ? [tier.chipBorder, tier.chipBg, tier.text] : AMBER_CHIP,
      )}
    >
      <TraitIcon id={trait.id} className="size-3.5" />
      {trait.label}
    </span>
  );
}

function TraitRow({
  title,
  traits,
  tier,
}: {
  title: string;
  traits: KolProfileTrait[];
  tier: TierSpec;
}) {
  if (traits.length === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      <p className="text-xs font-medium text-gray-11">{title}</p>
      <div className="flex flex-wrap gap-1.5">
        {traits.map((t, i) => (
          <TraitChip key={`${t.id}-${i}`} trait={t} tier={tier} />
        ))}
      </div>
    </div>
  );
}

/**
 * Aba Overview, do veredito para baixo. O bloco "About this trader" (as notas
 * que já existiam) fica no modal, acima disto, porque sai do rascunho.
 */
export function ProfileOverview({
  profile,
  tier,
  walletCount,
}: {
  profile: KolRadarProfile | null;
  /** Nível EXIBIDO (o do índice) — dá a cor dos buffs. */
  tier: TierSpec;
  /** Nº de carteiras do KOL — usado quando a leitura não diz quantas entraram. */
  walletCount: number;
}) {
  const perf = profile?.perf ?? null;
  const research = profile?.research ?? null;
  const traits = profile?.traits ?? [];
  const snapshot = profile?.asOf ? `Snapshot · ${formatAsOf(profile.asOf)}` : undefined;
  const readWallets = perf?.wallets ?? walletCount;

  return (
    <>
      <ProfileSection label="Should you copy this wallet?" aside={<MethodologyLink />}>
        <Verdict profile={profile} />
      </ProfileSection>

      {traits.length > 0 && (
        <ProfileSection label="Traits" count={`${traits.length} earned`}>
          <TraitRow title="Strengths" traits={traits.filter((t) => t.kind === "buff")} tier={tier} />
          <TraitRow
            title="Watch out"
            traits={traits.filter((t) => t.kind === "debuff")}
            tier={tier}
          />
        </ProfileSection>
      )}

      <ProfileSection label="Performance" count={snapshot} last={!research}>
        {perf ? (
          <>
            <div className="grid grid-cols-2 gap-2 md:grid-cols-3">
              <Tile
                label="Realized PnL · 30D"
                value={money(perf.pnl30d)}
                valueClassName={pnlColor(perf.pnl30d)}
              />
              <Tile label="Win rate" value={pct(perf.winRate)} />
              <Tile label="Median hold" value={hold(perf.medianHoldS)} />
              <Tile
                label="Tokens traded · 30D"
                value={perf.tokens30d === null ? "—" : perf.tokens30d.toLocaleString("en-US")}
              />
              <Tile
                label="Profit from top token"
                value={perf.top1Pct === null ? "—" : `${Math.round(perf.top1Pct)}%`}
              />
              <Tile label="Native balance" value={money(perf.nativeUsd, false)} />
            </div>
            <p className="text-xs leading-[1.4] text-gray-11">
              Read from GMGN across {readWallets} wallet{readWallets === 1 ? "" : "s"}. Realized
              results only, not audited.
            </p>
          </>
        ) : (
          <div className="rounded-lg border border-dashed border-gray-6 p-4 text-sm leading-[1.4] text-gray-11">
            No on-chain reading for this trader yet.
          </div>
        )}
      </ProfileSection>

      {research && (
        <ProfileSection label="Trading style" count={research.styleSource || undefined} last>
          <p className="text-base leading-[1.3] text-gray-12">{research.style}</p>
        </ProfileSection>
      )}
    </>
  );
}

// ── Due diligence ────────────────────────────────────────────────────────────

/** Geometria do radar (viewBox 280×232, raio 80, centro um pouco acima do meio). */
const RADAR = { cx: 140, cy: 116, r: 80 };

/** Nota 0–100 → fração do raio. O piso de 6% evita o polígono sumir no centro. */
const radarFraction = (score: number) => Math.max(0.06, Math.min(1, score / 100));

/**
 * Ficha de atributos: polígono na cor do nível, como numa ficha de personagem.
 * A cor entra por `currentColor` (classe `text-*` do tier) e a grade por
 * classes `stroke-*`/`fill-*` — assim o SVG não carrega cor escrita à mão.
 */
function AttributeRadar({
  attributes,
  tier,
}: {
  attributes: KolProfileAttribute[];
  tier: TierSpec;
}) {
  const n = attributes.length;
  const angle = (i: number) => -Math.PI / 2 + (i * 2 * Math.PI) / n;
  const point = (i: number, v: number): [number, number] => [
    RADAR.cx + Math.cos(angle(i)) * RADAR.r * v,
    RADAR.cy + Math.sin(angle(i)) * RADAR.r * v,
  ];
  const fmt = ([x, y]: [number, number]) => `${x.toFixed(1)},${y.toFixed(1)}`;
  const ring = (v: number) => attributes.map((_, i) => fmt(point(i, v))).join(" ");
  const shape = attributes.map((a, i) => fmt(point(i, radarFraction(a.score)))).join(" ");

  return (
    <svg
      viewBox="0 0 280 232"
      role="img"
      aria-label="Attribute chart"
      className={cn("w-[280px] max-w-full shrink-0", tier.accent)}
    >
      {[1, 0.66, 0.33].map((v) => (
        <polygon key={v} points={ring(v)} fill="none" strokeWidth={1} className="stroke-gray-6" />
      ))}
      {attributes.map((a, i) => {
        const [x, y] = point(i, 1);
        return (
          <line
            key={a.id}
            x1={RADAR.cx}
            y1={RADAR.cy}
            x2={x.toFixed(1)}
            y2={y.toFixed(1)}
            strokeWidth={1}
            className="stroke-gray-6"
          />
        );
      })}
      <polygon
        points={shape}
        fill="currentColor"
        fillOpacity={0.22}
        stroke="currentColor"
        strokeWidth={2}
        strokeLinejoin="round"
      />
      {attributes.map((a, i) => {
        const [x, y] = point(i, radarFraction(a.score));
        return <circle key={a.id} cx={x.toFixed(1)} cy={y.toFixed(1)} r={2.5} fill="currentColor" />;
      })}
      {attributes.map((a, i) => {
        const [x, y] = point(i, 1.2);
        const c = Math.cos(angle(i));
        return (
          <text
            key={a.id}
            x={x.toFixed(1)}
            y={(y + 3.5).toFixed(1)}
            textAnchor={Math.abs(c) < 0.2 ? "middle" : c > 0 ? "start" : "end"}
            fontSize={10}
            fontWeight={500}
            className="fill-gray-11"
          >
            {attributeLabel(a.id).short}
          </text>
        );
      })}
    </svg>
  );
}

function Attributes({
  profile,
  tier,
}: {
  profile: KolRadarProfile;
  tier: TierSpec;
}) {
  const radarTier = KOL_TIERS.find((t) => t.id === profile.radarTier) ?? null;
  // Ids repetidos quebrariam as `key` (e não fazem sentido numa ficha).
  const attributes = profile.attributes.filter(
    (a, i, list) => list.findIndex((b) => b.id === a.id) === i,
  );

  return (
    <ProfileSection
      label="Attributes"
      count={radarTier ? `Radar reading · ${radarTier.label}` : undefined}
    >
      <div className="flex flex-col items-center gap-5 md:flex-row">
        {/* Com menos de 3 eixos não existe polígono — ficam só as barras. */}
        {attributes.length >= 3 && <AttributeRadar attributes={attributes} tier={tier} />}
        <div className="flex w-full min-w-0 flex-1 flex-col gap-2.5">
          {attributes.map((a) => (
            <div key={a.id} className="flex items-center gap-3 text-sm">
              <span className="w-[112px] shrink-0 whitespace-nowrap text-gray-11">
                {attributeLabel(a.id).label}
              </span>
              <span className="relative h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-gray-4">
                <span
                  className={cn("absolute inset-y-0 left-0 rounded-full", tier.meter)}
                  style={{ width: `${Math.max(2, Math.min(100, a.score))}%` }}
                />
              </span>
              <span className="w-8 shrink-0 text-right font-semibold tabular-nums text-gray-12">
                {Math.round(a.score)}
              </span>
              <span className="w-9 shrink-0 text-right text-xs tabular-nums text-gray-9">
                {a.weight}%
              </span>
            </div>
          ))}
        </div>
      </div>
      <p className="text-xs leading-[1.4] text-gray-11">
        Score from 0 to 100 on each factor, with its weight on the right. The level answers “can a
        beginner follow this trader?”, not “who made the most”.
      </p>
      {/* O radar só SUGERE: quem decide o nível do índice é a equipe. Quando os
          dois divergem, a tela diz isso em vez de esconder a diferença. */}
      {radarTier && radarTier.id !== tier.id && (
        <p className="flex items-center gap-2 rounded-lg border border-gray-6 bg-gray-1 p-3 text-xs leading-[1.4] text-gray-11">
          <Scale className="size-4 shrink-0" strokeWidth={1.75} aria-hidden />
          <span>
            The radar reads this trader as{" "}
            <b className="font-semibold text-gray-12">{radarTier.label}</b>. The index keeps{" "}
            <b className="font-semibold text-gray-12">{tier.label}</b>, set by the team.
          </span>
        </p>
      )}
    </ProfileSection>
  );
}

/** Class label of an on-record item, coloured by `alertTagStyle`. */
function AlertTag({ kind }: { kind: string }) {
  const style = alertTagStyle(kind);
  return (
    <span
      title={style.title}
      className={cn("rounded-full border px-2 py-0.5 text-xs", style.className)}
    >
      {kind || "Note"}
    </span>
  );
}

/** Aba Due diligence: ficha de atributos + histórico + alertas com fonte. */
export function ProfileDueDiligence({
  profile,
  tier,
}: {
  profile: KolRadarProfile | null;
  /** Nível EXIBIDO (o do índice) — cor da ficha e base da comparação com o radar. */
  tier: TierSpec;
}) {
  const research = profile?.research ?? null;
  const attributes =
    profile && profile.attributes.length > 0 ? <Attributes profile={profile} tier={tier} /> : null;

  if (!research) {
    return (
      <>
        {attributes}
        <section className="flex flex-col items-center gap-3 px-6 py-14 text-center">
          <span className="flex size-10 items-center justify-center rounded-lg border border-gray-6 bg-gray-3 text-gray-11">
            <FileSearch className="size-5" strokeWidth={1.75} aria-hidden />
          </span>
          <p className="text-base font-semibold text-gray-12">Research pending</p>
          <p className="max-w-sm text-sm leading-[1.45] text-gray-11">
            Nobody has written the due diligence for this trader yet. The numbers in Overview still
            apply. An empty list here is not proof of a clean record.
          </p>
        </section>
      </>
    );
  }

  const { history, alerts } = research;
  return (
    <>
      {attributes}

      <ProfileSection
        label="Track record"
        count={`${history.length} entr${history.length === 1 ? "y" : "ies"}`}
      >
        <ol className="flex flex-col">
          {history.map((entry, i) => (
            <li key={i} className="flex gap-3">
              <div className="flex w-3 shrink-0 flex-col items-center">
                <span className="mt-1.5 size-2 shrink-0 rounded-full border border-gray-8 bg-gray-3" />
                {i < history.length - 1 && <span className="w-px flex-1 bg-gray-6" />}
              </div>
              <div className="flex min-w-0 flex-1 flex-col gap-1 pb-4">
                <p className="text-xs font-medium text-gray-11">{entry.when}</p>
                <p className="text-sm leading-[1.45] text-gray-12">{entry.text}</p>
                {/* `self-start`: numa coluna flex o link esticaria até a borda e
                    o espaço vazio à direita também seria clicável. */}
                <SourceLink name={entry.source} url={entry.url} className="self-start" />
              </div>
            </li>
          ))}
        </ol>
      </ProfileSection>

      <ProfileSection label="Alerts" count={`${alerts.length} total`} last>
        {alerts.length > 0 ? (
          <div className="flex flex-col gap-2">
            {alerts.map((alert, i) => (
              <div
                key={i}
                className="flex flex-col gap-2 rounded-lg border border-gray-6 bg-gray-1 p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <AlertTag kind={alert.kind} />
                  <SourceLink name={alert.source} url={alert.url} />
                </div>
                <p className="text-sm leading-[1.45] text-gray-12">{alert.text}</p>
              </div>
            ))}
          </div>
        ) : (
          <div className="rounded-lg border border-dashed border-gray-6 p-4 text-sm leading-[1.4] text-gray-11">
            No sourced alerts found in research. This is not proof of a clean record.
          </div>
        )}
      </ProfileSection>
    </>
  );
}

// ── Wallets ──────────────────────────────────────────────────────────────────

/**
 * O que o radar sabe de UMA carteira: sinalizações (wash trader, sandwich bot)
 * e o PnL realizado de 30 dias. Entra na linha da carteira, antes do "copiar".
 */
export function WalletStatChips({ stat }: { stat: KolWalletStat }) {
  return (
    <>
      {stat.flags.map((flag, i) => (
        <span
          key={`${flag}-${i}`}
          className={cn("rounded-full border px-2 py-0.5 text-xs", AMBER_CHIP)}
        >
          {flag}
        </span>
      ))}
      {stat.pnl30d !== null && (
        <span
          title="Realized PnL, 30 days"
          className={cn(
            "w-16 text-right text-xs font-semibold tabular-nums",
            pnlColor(stat.pnl30d),
          )}
        >
          {money(stat.pnl30d)}
        </span>
      )}
    </>
  );
}

// ── Lateral e rodapé ─────────────────────────────────────────────────────────

/** Alcance no X, sob o link do Twitter. Sem contagem de seguidores não aparece. */
export function ProfileReach({ profile }: { profile: KolRadarProfile | null }) {
  const followers = profile?.reach.followers ?? null;
  const smart = profile?.reach.smartFollowers ?? null;
  if (followers === null) return null;
  return (
    <p className="text-sm leading-[1.3] text-gray-11">
      <span className="font-semibold tabular-nums text-gray-12">{compact(followers)}</span>{" "}
      followers
      {smart !== null && smart > 0 && (
        <>
          {" · "}
          <span className="font-semibold tabular-nums text-gray-12">
            {smart.toLocaleString("en-US")}
          </span>{" "}
          smart followers
        </>
      )}
    </p>
  );
}

const CONFIDENCE_LABEL = { high: "High", medium: "Medium", low: "Low" } as const;

/**
 * Blocos "Affiliations" e "Research" da lateral (só no modo DETALHES).
 *
 * `max-md:hidden`: abaixo de `md` a lateral vira uma faixa NO TOPO do modal,
 * que não encolhe — cada bloco a mais ali tira altura das abas. Com os dois
 * blocos, num celular o conteúdo das abas ficava sem espaço nenhum. No celular
 * o estado da pesquisa continua visível na aba Due diligence.
 */
export function ProfileSidebarBlocks({ profile }: { profile: KolRadarProfile | null }) {
  const research = profile?.research ?? null;
  const affiliations = research?.affiliations ?? [];
  return (
    <>
      {affiliations.length > 0 && (
        <div className="flex flex-col gap-2 border-t border-gray-6 p-4 max-md:hidden">
          <p className="text-base leading-[1.3] text-gray-12">Affiliations</p>
          <div className="flex flex-wrap gap-1.5">
            {affiliations.map((a, i) => (
              <span
                key={`${a}-${i}`}
                className="rounded-[32px] border border-gray-6 bg-gray-3 p-2 text-xs font-medium leading-[1.3] text-gray-11"
              >
                {a}
              </span>
            ))}
          </div>
        </div>
      )}
      <div className="flex flex-col gap-2 border-t border-gray-6 p-4 max-md:hidden">
        <p className="text-base leading-[1.3] text-gray-12">Research</p>
        <p className="flex items-center gap-2 text-sm leading-[1.3] text-gray-11">
          {research ? (
            <>
              <FileCheck2 className="size-4 shrink-0" strokeWidth={1.75} aria-hidden />
              {CONFIDENCE_LABEL[research.confidence]} confidence
            </>
          ) : (
            <>
              <FileSearch className="size-4 shrink-0" strokeWidth={1.75} aria-hidden />
              Pending
            </>
          )}
        </p>
        {profile?.asOf && (
          <p className="text-xs leading-[1.3] text-gray-9">Snapshot · {formatAsOf(profile.asOf)}</p>
        )}
      </div>
    </>
  );
}

/**
 * Linha do rodapé: de quando é a foto e de onde vieram os números. Só existe
 * com profile — sem ele não há foto nenhuma para datar.
 */
export function ProfileSnapshotLine({
  profile,
  className,
}: {
  profile: KolRadarProfile | null;
  className?: string;
}) {
  const readOn = readOnLabel(profile?.asOf);
  if (!profile || !readOn) return null;
  return (
    <span className={cn("min-w-0 text-xs leading-[1.3] text-gray-11", className)}>
      {readOn}
      {profile.sources.length > 0 && ` · ${profile.sources.join(", ")}`}
    </span>
  );
}

/**
 * Fixed notice at the foot of the profile, with the link to send a correction
 * or a reply about this profile.
 */
export function ProfileFootNotice({ name }: { name: string }) {
  return (
    <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs leading-[1.3] text-gray-11">
      <span>
        Risk reading for copiers, built from public data. Not investment advice and not a judgment
        of the trader.
      </span>
      <a
        href={correctionMailto(name)}
        className="text-secundaria-11 underline underline-offset-2 hover:text-secundaria-12"
      >
        Report an error or send your side
      </a>
    </p>
  );
}
