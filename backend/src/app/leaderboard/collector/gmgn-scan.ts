import { GmgnChain, EVM_CHAINS, WalletReadings } from './gmgn-metrics';
import { GmgnClient, GmgnError } from './gmgn.client';
import { RadarWallet } from './radar-base';

/*
 * Lê cada wallet do radar na GMGN. Porte de kol-radar/scripts/scan_gmgn.py.
 *  1. profits  lote de 100, 30 dias. Para EVM descobre a rede (bsc, base, eth).
 *  2. stats e holdings por wallet ativa, 4 em paralelo.
 * Wallet sem trade em 30 dias para na etapa 1. Tudo fica em memória e já
 * enxugado aos campos que as métricas usam (a VPS tem 1 GB).
 *
 * Ritmo (30/11/2026): o Python chamava o gmgn-cli num processo novo por
 * chamada, o que segurava o ritmo sozinho. Aqui as chamadas são em processo e
 * saem rápido demais — a GMGN bloqueia a chave. Por isso há um teto GLOBAL de
 * requisições por segundo, toda pausa por limite vai para o log, e um bloqueio
 * longo (mais de 5 min) interrompe a coleta em vez de esperar em silêncio.
 */

const BATCH = 100;
const WORKERS = 4;
const ATTEMPTS = 5;
const RATE_PAUSE_MS = 20_000;
/** Espera máxima por limite; a GMGN mandando esperar mais que isso = interrompe. */
const MAX_PAUSE_MS = 5 * 60_000;
/** Requisições por segundo (todas as chamadas, somadas). ~1 wallet/s, como no Python. */
export const DEFAULT_GMGN_RPS = 2;

/** A GMGN bloqueou a chave por mais tempo do que vale esperar. */
export class GmgnBlockedError extends Error {
  constructor(readonly until: Date) {
    super(`GMGN rate-limited the key until ${until.toISOString().slice(11, 16)} UTC`);
  }
}

export interface ScanResult {
  readings: Map<string, WalletReadings>;
  /** (rede, wallet) com trade em 30 dias */
  active: number;
  read: number;
  withError: number;
  /** Wallets sem leitura (lote de profits que falhou ou detalhe com erro). */
  failures: Set<string>;
  /** Primeiras mensagens de erro, para o log. */
  errors: string[];
}

type Obj = Record<string, any>;
const obj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {});
const pick = (o: Obj, keys: string[]): Obj => {
  const out: Obj = {};
  for (const k of keys) if (k in o) out[k] = o[k];
  return out;
};
const slimProfits = (p: Obj): Obj => pick(p, ['wallet_address', 'buy', 'sell', 'realized_profit', 'total_profit']);
const slimStats = (s: Obj): Obj => ({
  native_balance: s.native_balance,
  pnl_stat: pick(obj(s.pnl_stat), ['token_num', 'winrate', 'pnl_gt_5x_num']),
  common: pick(obj(s.common), ['created_token_count', 'tags', 'created_at']),
});
const HOLDING_KEYS = [
  'end_holding_at', 'start_holding_at', 'realized_profit', 'history_sold_income',
  'history_sold_amount', 'history_transfer_in_amount', 'history_bought_amount',
];
const slimHoldings = (h: Obj): Obj => ({
  list: Array.isArray(h.list) ? h.list.map((x: unknown) => pick(obj(x), HOLDING_KEYS)) : [],
});

export class GmgnScanner {
  private pauseUntil = 0;
  private nextSlot = 0;
  private readonly gapMs: number;
  private aborted: GmgnBlockedError | null = null;

  constructor(
    private readonly client: GmgnClient,
    private readonly log: (msg: string) => void = () => undefined,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
    private readonly now: () => number = Date.now,
    rps: number = DEFAULT_GMGN_RPS,
  ) {
    this.gapMs = rps > 0 ? Math.ceil(1000 / rps) : 0;
  }

  /** Teto global: cada chamada reserva a próxima vaga de tempo (vale para os 4 em paralelo). */
  private async throttle(): Promise<void> {
    if (!this.gapMs) return;
    const now = this.now();
    const at = Math.max(now, this.nextSlot);
    this.nextSlot = at + this.gapMs;
    if (at > now) await this.sleep(at - now);
  }

  /** Chamada com pausa GLOBAL depois de limite (vale para os 4 em paralelo). */
  private async attempt<T>(fn: () => Promise<T>): Promise<[T | null, string | null]> {
    for (let i = 0; i < ATTEMPTS; i++) {
      if (this.aborted) throw this.aborted;
      const wait = this.pauseUntil - this.now();
      if (wait > 0) await this.sleep(wait);
      if (this.aborted) throw this.aborted;
      await this.throttle();
      try {
        return [await fn(), null];
      } catch (e: any) {
        if (e instanceof GmgnError && e.rateLimited) {
          const now = this.now();
          const byReset = e.resetAt ? e.resetAt * 1000 + 1000 - now : 0;
          if (byReset > MAX_PAUSE_MS) {
            this.aborted ??= new GmgnBlockedError(new Date(e.resetAt! * 1000));
            this.log(`limite da GMGN (${e.apiError ?? e.status}): ${this.aborted.message}; coleta interrompida`);
            throw this.aborted;
          }
          const pause = Math.min(MAX_PAUSE_MS, Math.max(RATE_PAUSE_MS * (i + 1), byReset));
          if (now + pause > this.pauseUntil) {
            this.pauseUntil = now + pause;
            this.log(`limite da GMGN (${e.apiError ?? e.status}): pausa de ${Math.round(pause / 1000)}s`);
          }
          continue;
        }
        if (e instanceof GmgnError && e.planRequired) return [null, 'endpoint fora do plano'];
        return [null, String(e?.message ?? e).slice(0, 300)];
      }
    }
    return [null, `limite de requisições, desisti depois de ${ATTEMPTS} tentativas`];
  }

  private slot(readings: Map<string, WalletReadings>, w: string, chain: GmgnChain) {
    const r = readings.get(w) ?? {};
    readings.set(w, r);
    return (r[chain] ??= { profits: null, stats: null, holdings: null });
  }

  /** Etapa 1: devolve as wallets com algum trade em 30 dias; as do lote que falhou ficam sem leitura. */
  private async profits(
    chain: GmgnChain,
    wallets: string[],
    readings: Map<string, WalletReadings>,
    readOk: Set<string>,
  ): Promise<string[]> {
    for (let i = 0; i < wallets.length; i += BATCH) {
      const batch = wallets.slice(i, i + BATCH);
      const [d, err] = await this.attempt(() => this.client.walletProfits(chain, batch));
      if (err) {
        this.log(`profits ${chain} lote ${i / BATCH + 1}: ${err}`);
        continue;
      }
      const items: unknown[] = Array.isArray(d) ? d : obj(d).list || obj(d).data || [];
      const byWallet = new Map<string, Obj>();
      for (const x of items) {
        const o = obj(x);
        if (Object.keys(o).length) byWallet.set(String(o.wallet_address ?? '').toLowerCase(), o);
      }
      for (const w of batch) {
        this.slot(readings, w, chain).profits = slimProfits(byWallet.get(w.toLowerCase()) ?? {});
        readOk.add(`${chain}_${w}`);
      }
    }
    return wallets.filter((w) => {
      const p = obj(readings.get(w)?.[chain]?.profits);
      return (Number(p.buy) || 0) + (Number(p.sell) || 0) > 0;
    });
  }

  async scan(wallets: RadarWallet[]): Promise<ScanResult> {
    const readings = new Map<string, WalletReadings>();
    const readOk = new Set<string>();
    const sol = wallets.filter((w) => w.net === 'SOLANA').map((w) => w.address);
    const evm = wallets.filter((w) => w.net === 'EVM').map((w) => w.address);
    const bscRank = new Set(wallets.filter((w) => w.bscRanked).map((w) => w.address));
    this.log(`${sol.length} wallets Solana | ${evm.length} EVM`);

    const targets: Array<[GmgnChain, string]> = (await this.profits('sol', sol, readings, readOk)).map(
      (w) => ['sol', w],
    );
    const failures = new Set(sol.filter((w) => !readOk.has(`sol_${w}`)));
    let rest = [...evm];
    for (const chain of EVM_CHAINS) {
      // wallet do ranking de BSC já se sabe onde opera; as outras testam rede por rede
      const candidates = rest.filter((w) => chain === 'bsc' || !bscRank.has(w));
      const active = await this.profits(chain, candidates, readings, readOk);
      for (const w of candidates) if (!readOk.has(`${chain}_${w}`)) failures.add(w);
      targets.push(...active.map((w): [GmgnChain, string] => [chain, w]));
      const act = new Set(active);
      rest = rest.filter((w) => !act.has(w));
      this.log(`profits ${chain}: ${active.length} ativas`);
    }

    this.log(`${targets.length} wallets ativas a ler em detalhe`);
    let done = 0;
    let withError = 0;
    const errors: string[] = [];
    let next = 0;
    const worker = async () => {
      while (!this.aborted && next < targets.length) {
        const [chain, w] = targets[next++];
        const errs: string[] = [];
        const [s, se] = await this.attempt(() => this.client.walletStats(chain, w));
        if (se) errs.push(`stats: ${se}`);
        else {
          // com uma wallet a GMGN devolve o objeto; se vier lista, pega a da wallet
          const stat = Array.isArray(s)
            ? s.map(obj).find((x) => String(x.wallet_address ?? '').toLowerCase() === w.toLowerCase()) ?? {}
            : obj(s);
          this.slot(readings, w, chain).stats = slimStats(stat);
        }
        const [h, he] = await this.attempt(() => this.client.walletHoldings(chain, w));
        if (he) errs.push(`holdings: ${he}`);
        else this.slot(readings, w, chain).holdings = slimHoldings(obj(h));
        done++;
        if (errs.length) {
          withError++;
          failures.add(w);
          if (errors.length < 5) {
            errors.push(errs.join('; ').slice(0, 200));
            this.log(`erro: ${errors[errors.length - 1]}`);
          }
        }
        if (done % 50 === 0) this.log(`${done} de ${targets.length} | com erro ${withError}`);
      }
    };
    await Promise.all(Array.from({ length: Math.min(WORKERS, targets.length) }, worker));
    return { readings, active: targets.length, read: done, withError, failures, errors };
  }
}
