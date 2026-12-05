/*
 * Funções PURAS do Wallets Discovery (sem I/O) — o service busca os dados e
 * delega aqui a montagem do padrão e do score. Isoladas para testar sem banco.
 */

/** Runner como o scoring precisa dele. */
export interface DiscoveryRunner {
  chain: string;
  mint: string;
  symbol: string | null;
}

/** Par (runner, comprador cedo). */
export interface DiscoveryBuyer {
  mint: string;
  address: string;
}

export interface DiscoveryToken {
  mint: string;
  symbol: string | null;
  chain: string;
}

export interface DiscoveryCandidate {
  address: string;
  runnersCaught: number;
  runnersTotal: number;
  /** Mesmo tamanho e ordem de `runners` (mais novo primeiro). */
  pattern: boolean[];
  /** Até `maxRecent` runners pegos, mais novo primeiro. */
  recentTokens: DiscoveryToken[];
}

export interface BuildCandidatesOptions {
  /** Mínimo de runners pegos para virar candidata. */
  minCaught: number;
  /** Corte final (top N por runners pegos). */
  topN: number;
  /** Quantos tokens recentes guardar no card. */
  maxRecent?: number;
}

/**
 * Monta as candidatas de UMA chain.
 *
 * `runners` chega MAIS NOVO PRIMEIRO e já cortado nos N considerados (ex.: 6):
 * o tamanho dele é o `runnersTotal` e o tamanho do `pattern`. Compradores de
 * mints fora de `runners` são ignorados (o service pode mandar a mais).
 *
 * Ordenação (determinística, para o corte top N não "piscar" entre execuções):
 * mais runners pegos → pegou o mais recente antes → endereço.
 *
 * Custo: O(B + C·R) — B compradores, C carteiras distintas, R ≤ 6 runners.
 */
export function buildCandidates(
  runners: DiscoveryRunner[],
  buyers: Iterable<DiscoveryBuyer>,
  opts: BuildCandidatesOptions,
): DiscoveryCandidate[] {
  const maxRecent = opts.maxRecent ?? 3;
  const total = runners.length;
  if (total === 0) return [];

  const idxByMint = new Map<string, number>();
  runners.forEach((r, i) => {
    // Mint repetido (não deveria): vale a 1ª ocorrência (a mais nova).
    if (!idxByMint.has(r.mint)) idxByMint.set(r.mint, i);
  });

  // endereço → índices dos runners pegos (Set: o mesmo comprador pode vir 2x).
  const caughtBy = new Map<string, Set<number>>();
  for (const b of buyers) {
    const i = idxByMint.get(b.mint);
    if (i === undefined || !b.address) continue;
    let set = caughtBy.get(b.address);
    if (!set) {
      set = new Set<number>();
      caughtBy.set(b.address, set);
    }
    set.add(i);
  }

  const out: Array<DiscoveryCandidate & { firstIdx: number }> = [];
  for (const [address, set] of caughtBy) {
    if (set.size < opts.minCaught) continue;
    const pattern = runners.map((_, i) => set.has(i));
    const recentTokens: DiscoveryToken[] = [];
    for (let i = 0; i < total && recentTokens.length < maxRecent; i++) {
      if (!pattern[i]) continue;
      const r = runners[i];
      recentTokens.push({ mint: r.mint, symbol: r.symbol ?? null, chain: r.chain });
    }
    out.push({
      address,
      runnersCaught: set.size,
      runnersTotal: total,
      pattern,
      recentTokens,
      firstIdx: pattern.indexOf(true),
    });
  }

  out.sort(
    (a, b) =>
      b.runnersCaught - a.runnersCaught ||
      a.firstIdx - b.firstIdx ||
      (a.address < b.address ? -1 : a.address > b.address ? 1 : 0),
  );

  return out.slice(0, Math.max(0, opts.topN)).map(({ firstIdx: _f, ...c }) => c);
}

/**
 * Score do Discovery: `runnersCaught × 10 + log10(pnl30d)` quando o PnL é
 * positivo (senão 0).
 *
 * POR QUÊ: o padrão de acerto é o sinal principal — cada runner pego vale 10
 * pontos e domina a ordem. O PnL só desempata/afina dentro do mesmo nível: em
 * log10 porque PnL é cauda longa (US$ 1M = +6, US$ 1k = +3) e uma baleia não
 * pode passar à frente de quem pegou mais runners (precisaria de PnL ≥ 1e10).
 * PnL nulo/negativo/indisponível não penaliza (o dado é best-effort).
 */
export function discoveryScore(runnersCaught: number, pnl30dUsd: number | null): number {
  const base = Math.max(0, runnersCaught) * 10;
  const bonus =
    pnl30dUsd != null && Number.isFinite(pnl30dUsd) && pnl30dUsd > 1
      ? Math.log10(pnl30dUsd)
      : 0;
  // 4 casas: estável para comparar/ordenar e sem ruído de float no JSON.
  return Math.round((base + bonus) * 1e4) / 1e4;
}
