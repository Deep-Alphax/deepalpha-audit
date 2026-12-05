/*
 * Regras PURAS do Copy Trade (decisão 2026-10-20) — sem Prisma, testáveis com
 * objetos na mão (`copy-trade.rules.spec.ts`). Medem o histórico de 30 dias
 * de um KOL do índice a partir dos swaps que o Tracker já captura
 * (`TrackerTrade`), só na Solana com perna em SOL — a tela fala em SOL.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** Janela das métricas ("Acerto 30d", "Resultado 30d"). */
export const STATS_WINDOW_DAYS = 30;
/**
 * Quanto antes da janela os trades são lidos: a venda de hoje precisa do
 * custo da compra de dias atrás. Venda sem compra conhecida não entra.
 */
export const COST_LOOKBACK_DAYS = 15;
/** "Maior acerto": só quem tem amostra (Figma: "mínimo de 40 trades"). */
export const TOP_HIT_MIN_RESOLVED = 40;
/** Posição com até 1% do que foi comprado conta como encerrada (sobra de poeira). */
export const CLOSED_DUST_FRACTION = 0.01;

/** Trade como o serviço lê do banco (Decimal já convertido para número). */
export interface StatTrade {
  mint: string;
  side: 'BUY' | 'SELL';
  tokenAmount: number;
  /** Perna em SOL. */
  quoteAmount: number;
  at: Date;
  /** Só compras: acerto (MC ≥2x em 24h); null = janela aberta. */
  hit: boolean | null;
  /** MC no momento do swap (aba Tokens: "Entrou a $410k"). */
  mcUsd?: number | null;
}

/** Resumo de 30d de um KOL — o que os cards mostram. */
export interface KolStats {
  /** % das compras avaliadas que acertaram (0–100); null = nenhuma avaliada. */
  hitRate: number | null;
  /** Compras com desfecho conhecido (base do `hitRate`). */
  resolved: number;
  /** Resultado REALIZADO em SOL (vendas − custo proporcional). */
  pnlSol: number;
  /** Mesmo cálculo, só das vendas das últimas 24h ("Em alta hoje"). */
  pnl24hSol: number;
  /** Média das compras em SOL; null = sem compras. */
  avgBetSol: number | null;
  /** Tempo médio entre abrir e encerrar uma posição; null = nenhuma encerrada. */
  avgHoldMs: number | null;
  buys: number;
  sells: number;
  /** Tokens distintos comprados na janela. */
  tokens: number;
}

/** Resultado por token (aba "Tokens" do detalhe). */
export interface TokenResult {
  mint: string;
  boughtSol: number;
  soldSol: number;
  pnlSol: number;
  lastAt: Date;
  /** 1ª compra do token na janela e o MC dela. */
  firstBuyAt: Date | null;
  entryMcUsd: number | null;
  /** Ainda segura (sobra acima da poeira) ao fim do período. */
  open: boolean;
  /** Venda que encerrou a posição (null = aberta ou sem venda). */
  closedAt: Date | null;
}

export interface KolStatsDetail extends KolStats {
  /** Resultado acumulado no FIM de cada dia, do mais antigo a hoje (30 pontos). */
  series: number[];
  tokenResults: TokenResult[];
}

interface Position {
  tokens: number;
  cost: number;
  bought: number;
  openedAt: Date | null;
}

/** Arredonda para exibir sem ruído de ponto flutuante (milésimos de SOL). */
const round3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * Métricas de 30d de UM KOL. Custo médio por token: cada venda realiza
 * `entrada da venda − custo médio × tokens vendidos`. Venda de token sem
 * compra conhecida (comprado antes do Tracker ou da janela de custo) é
 * ignorada — sem custo não há resultado honesto. Venda maior que o saldo
 * conhecido só realiza a parte coberta.
 */
export function kolStats(trades: StatTrade[], now: Date): KolStatsDetail {
  const windowStart = now.getTime() - STATS_WINDOW_DAYS * DAY_MS;
  const dayStart = now.getTime() - DAY_MS;
  const sorted = [...trades].sort((a, b) => a.at.getTime() - b.at.getTime());

  const positions = new Map<string, Position>();
  const perToken = new Map<string, TokenResult>();
  const daily = new Array<number>(STATS_WINDOW_DAYS).fill(0);
  const holds: number[] = [];
  const boughtMints = new Set<string>();
  let pnl = 0;
  let pnl24h = 0;
  let betSum = 0;
  let buys = 0;
  let sells = 0;
  let hits = 0;
  let resolved = 0;

  for (const t of sorted) {
    if (!(t.tokenAmount > 0) || !(t.quoteAmount >= 0)) continue;
    const ts = t.at.getTime();
    const inWindow = ts >= windowStart && ts <= now.getTime();
    const pos = positions.get(t.mint) ?? { tokens: 0, cost: 0, bought: 0, openedAt: null };
    positions.set(t.mint, pos);

    if (t.side === 'BUY') {
      if (pos.tokens <= pos.bought * CLOSED_DUST_FRACTION) {
        // Posição nova (ou recompra depois de sair): zera a base.
        pos.tokens = 0;
        pos.cost = 0;
        pos.bought = 0;
        pos.openedAt = t.at;
      }
      pos.tokens += t.tokenAmount;
      pos.cost += t.quoteAmount;
      pos.bought += t.tokenAmount;
      if (!inWindow) continue;
      buys++;
      betSum += t.quoteAmount;
      boughtMints.add(t.mint);
      if (t.hit != null) {
        resolved++;
        if (t.hit) hits++;
      }
      const tr = tokenRow(perToken, t);
      tr.boughtSol += t.quoteAmount;
      if (!tr.firstBuyAt) {
        tr.firstBuyAt = t.at;
        tr.entryMcUsd = t.mcUsd ?? null;
      }
      tr.open = true;
      tr.closedAt = null;
      continue;
    }

    // SELL
    if (pos.tokens <= 0) continue;
    const sold = Math.min(t.tokenAmount, pos.tokens);
    const proceeds = t.quoteAmount * (sold / t.tokenAmount);
    const costPart = pos.cost * (sold / pos.tokens);
    pos.tokens -= sold;
    pos.cost -= costPart;
    if (!inWindow) continue;

    const realized = proceeds - costPart;
    sells++;
    pnl += realized;
    if (ts >= dayStart) pnl24h += realized;
    const day = Math.min(STATS_WINDOW_DAYS - 1, Math.floor((ts - windowStart) / DAY_MS));
    daily[day] += realized;
    const tr = tokenRow(perToken, t);
    tr.soldSol += proceeds;
    tr.pnlSol += realized;
    if (pos.tokens <= pos.bought * CLOSED_DUST_FRACTION && pos.openedAt) {
      holds.push(ts - pos.openedAt.getTime());
      tr.open = false;
      tr.closedAt = t.at;
    }
  }

  let acc = 0;
  const series = daily.map((d) => round3((acc += d)));

  return {
    hitRate: resolved ? Math.round((hits / resolved) * 100) : null,
    resolved,
    pnlSol: round3(pnl),
    pnl24hSol: round3(pnl24h),
    avgBetSol: buys ? round3(betSum / buys) : null,
    avgHoldMs: holds.length ? Math.round(holds.reduce((s, h) => s + h, 0) / holds.length) : null,
    buys,
    sells,
    tokens: boughtMints.size,
    series,
    tokenResults: [...perToken.values()]
      .map((r) => ({ ...r, boughtSol: round3(r.boughtSol), soldSol: round3(r.soldSol), pnlSol: round3(r.pnlSol) }))
      .sort((a, b) => b.lastAt.getTime() - a.lastAt.getTime()),
  };
}

function tokenRow(map: Map<string, TokenResult>, t: StatTrade): TokenResult {
  let r = map.get(t.mint);
  if (!r) {
    r = {
      mint: t.mint,
      boughtSol: 0,
      soldSol: 0,
      pnlSol: 0,
      lastAt: t.at,
      firstBuyAt: null,
      entryMcUsd: null,
      open: false,
      closedAt: null,
    };
    map.set(t.mint, r);
  }
  if (t.at > r.lastAt) r.lastAt = t.at;
  return r;
}

/** Só o resumo (sem série nem tokens) — é o que vai para o snapshot. */
export function summary(d: KolStatsDetail): KolStats {
  const { series: _s, tokenResults: _t, ...rest } = d;
  return rest;
}

/** KOL com atividade na janela — os demais não entram nas seções. */
export function isActive(s: KolStats): boolean {
  return s.buys > 0 || s.sells > 0;
}

export type CopyTradeSort = 'pnl' | 'hit' | 'today';

/**
 * Ordem das listas. Empate decide por id: paginação estável entre páginas.
 * `hit` exige amostra mínima — 3 de 3 não é "maior acerto".
 */
export function rankKols<T extends { id: string; stats: KolStats | null }>(
  items: T[],
  sort: CopyTradeSort,
): T[] {
  const key = (s: KolStats | null): number => {
    if (!s || !isActive(s)) return Number.NEGATIVE_INFINITY;
    if (sort === 'today') return s.pnl24hSol;
    if (sort === 'hit') {
      return s.hitRate != null && s.resolved >= TOP_HIT_MIN_RESOLVED ? s.hitRate : Number.NEGATIVE_INFINITY;
    }
    return s.pnlSol;
  };
  return [...items].sort((a, b) => {
    const d = key(b.stats) - key(a.stats);
    if (d !== 0 && !Number.isNaN(d)) return d;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}
