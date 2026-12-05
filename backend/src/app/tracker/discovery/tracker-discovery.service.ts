import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { Cron } from '@nestjs/schedule';
import { firstValueFrom } from 'rxjs';
import { Chain, ChainType, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { CacheRedisService } from '../../../common/services/cache-redis.service';
import { CronTimeout } from '../../../common/decorators/cron-timeout.decorator';
import { chainTypeOf } from '../../wallets/wallet-address.util';
import { COPY_WALLET_PREFIX, DISCOVERY_MIN_CAUGHT, DISCOVERY_RUNNERS } from '../tracker.constants';
import { buildCandidates, discoveryScore, DiscoveryRunner } from './discovery-score';

/** Chains cobertas pelo Discovery. */
const DISCOVERY_CHAINS: Chain[] = [Chain.SOLANA, Chain.ETHEREUM, Chain.BASE, Chain.BSC];

/** Chain → `x-chain` do Birdeye. */
const BIRDEYE_CHAIN: Partial<Record<Chain, string>> = {
  [Chain.SOLANA]: 'solana',
  [Chain.BSC]: 'bsc',
};
/** Chain → `chain` (hex) da Moralis EVM. */
const MORALIS_CHAIN: Partial<Record<Chain, string>> = {
  [Chain.ETHEREUM]: '0x1',
  [Chain.BASE]: '0x2105',
  [Chain.BSC]: '0x38',
};
/**
 * Chains onde a Moralis tem `/wallets/{a}/profitability/summary` (doc: ETH,
 * Base, Polygon). BSC cai no PnL do Birdeye, que cobre bsc no plano Standard.
 */
const MORALIS_PNL_CHAINS = new Set<Chain>([Chain.ETHEREUM, Chain.BASE]);

/**
 * Endereços que aparecem como "comprador" mas não são carteira de gente:
 * programas/autoridades de AMM/launchpad (Solana) e routers/zero (EVM). Lista
 * curta e conservadora — o filtro principal é estrutural (signer no Solana,
 * par/exchange no EVM), isto só pega o que escapa dele.
 */
const NON_WALLETS = new Set<string>([
  // Solana
  '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1', // Raydium AMM v4 authority
  'GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL', // Raydium CPMM authority
  '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', // pump.fun program
  'Ce6TQqeHC9p8KetsN6JsjHK7UTZk7nasjjnr7XxXp9F1', // pump.fun bonding authority
  'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4', // Jupiter v6
  'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA', // PumpSwap AMM
  // EVM
  '0x0000000000000000000000000000000000000000',
  '0x000000000000000000000000000000000000dead',
  '0x3fc91a3afd70395cd496c647d5a6cc9d4b2b7fad', // Uniswap Universal Router
  '0x66a9893cc07d91d95644aedd05d03f95e1dba8af', // Uniswap Universal Router v4
  '0x7a250d5630b4cf539739df2c5dacb4c659f2488d', // Uniswap V2 Router
  '0x10ed43c718714eb63d5aa57b78b54704e256024e', // PancakeSwap V2 Router
  '0x1111111254eeb25477b68fb85ed929f73a960582', // 1inch v5
  '0xdef1c0ded9bec7f1a1670819833240f027b25eff', // 0x Exchange Proxy
]);

/** Janela de runners considerados (runnerAt). */
const RUNNER_LOOKBACK_MS = 14 * 24 * 60 * 60 * 1000;
/**
 * Janela "cedo" ao redor do 1º MC visto: compras entre −24h e +1h do
 * `firstSeenAt`. Runner = 5x do 1º MC visto, então quem comprou nesse trecho
 * pagou ≈ o MC-âncora — "pegou o runner cedo" por definição.
 */
const EARLY_BEFORE_MS = 24 * 60 * 60 * 1000;
const EARLY_AFTER_MS = 60 * 60 * 1000;
/** Compras por runner (1 página das APIs). */
const BUYERS_PER_RUNNER = 100;
/** Runners buscados por execução (teto de chamadas de compradores). */
const MAX_RUNNERS_PER_RUN = 20;
/** Tentativas antes de desistir de um runner que só dá erro. */
const MAX_FETCH_TRIES = 3;
/** Carteiras mantidas por chain. */
const TOP_PER_CHAIN = 30;
/** Teto de chamadas de PnL por execução (cache hits não contam). */
const MAX_PNL_PER_RUN = 30;
const PNL_TTL_S = 6 * 60 * 60;
/** Linhas de comprador mais velhas que isto não servem mais a nenhum runner. */
const BUYER_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** Prazo da execução: para de chamar APIs depois disto (o resto fica p/ a próxima). */
const RUN_BUDGET_MS = 4 * 60 * 1000;
const HTTP_TIMEOUT_MS = 15_000;
/** Birdeye: ~1 req/s (mesmo espaçamento do BirdeyeSolanaProvider). */
const BIRDEYE_MIN_INTERVAL_MS = 1100;

const LOCK_KEY = 'tracker:discovery';
const LOCK_TTL_S = 10 * 60;
const STATE_KEY = 'tracker:discovery:fetched';

/** Estado de busca por runner: `${chain}:${mint}` → resultado. */
type FetchedState = Record<string, { at: number; ok: boolean; tries: number }>;

interface RunnerRow {
  chain: Chain;
  mint: string;
  symbol: string | null;
  firstSeenAt: Date;
  runnerAt: Date | null;
}

/** Erro "não adianta tentar de novo nesta execução" (sem key, 401/403). */
class ProviderDisabledError extends Error {}

/**
 * Wallets Discovery: carteiras FORA do índice de KOLs que pegaram cedo vários
 * runners recentes.
 *
 * Fluxo (cron 30 min, lock Redis, nunca lança):
 *  1. Runners dos últimos 14 dias por chain.
 *  2. Compradores cedo de cada runner ainda não buscado — Birdeye
 *     `/defi/v3/token/txs` (Solana) e Moralis `/erc20/{a}/swaps` (EVM). Uma
 *     página por runner, ≤ 20 runners por execução.
 *  3. Score por chain sobre os 6 runners mais recentes JÁ buscados; PnL 30d
 *     best-effort (≤ 30 chamadas/execução, cache 6h) e troca atômica do
 *     conjunto em `TrackerDiscoveredWallet`.
 *
 * Custo por execução (pior caso): 20 × (12 CU Birdeye | 50 CU Moralis) +
 * 30 × (20 CU Birdeye | 30 CU Moralis). Em regime, quase tudo vem do cache.
 */
@Injectable()
export class TrackerDiscoveryService {
  private readonly logger = new Logger(TrackerDiscoveryService.name);
  private readonly birdeyeKey: string;
  private readonly birdeyeBase: string;
  private readonly moralisKey: string;
  private readonly moralisBase: string;
  private lastBirdeyeAt = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: CacheRedisService,
    private readonly http: HttpService,
    config: ConfigService,
  ) {
    this.birdeyeKey = config.get<string>('BIRDEYE_API_KEY') ?? '';
    this.birdeyeBase =
      config.get<string>('BIRDEYE_BASE') ?? 'https://public-api.birdeye.so';
    this.moralisKey = config.get<string>('MORALIS_API_KEY') ?? '';
    this.moralisBase =
      config.get<string>('MORALIS_EVM_BASE') ??
      'https://deep-index.moralis.io/api/v2.2';
  }

  @Cron('7,37 * * * *')
  @CronTimeout(5 * 60 * 1000)
  async cron(): Promise<void> {
    if (!(await this.cache.tryLock(LOCK_KEY, LOCK_TTL_S))) return;
    try {
      await this.run();
    } catch (e: any) {
      this.logger.error(`Discovery falhou: ${e?.message}`, e?.stack);
    } finally {
      await this.cache.unlock(LOCK_KEY);
    }
  }

  /** Uma execução completa. Público para disparo manual/teste. */
  async run(): Promise<void> {
    const deadline = Date.now() + RUN_BUDGET_MS;
    const read = this.prisma.getReadClient();
    const since = new Date(Date.now() - RUNNER_LOOKBACK_MS);

    const runners: RunnerRow[] = await read.trackerToken.findMany({
      where: { chain: { in: DISCOVERY_CHAINS }, runnerAt: { gte: since } },
      orderBy: { runnerAt: 'desc' },
      select: { chain: true, mint: true, symbol: true, firstSeenAt: true, runnerAt: true },
      take: 500,
    });
    if (!runners.length) {
      await this.replaceAll(new Map());
      return;
    }

    const state = await this.loadState();
    const withBuyers = await this.runnersWithBuyers(runners);
    const kols = await this.kolSets();

    // ── 2. Compradores cedo dos runners pendentes (mais novos primeiro) ──
    const pending = runners.filter((r) => {
      const k = key(r.chain, r.mint);
      const s = state[k];
      // Janela cedo ainda aberta: esperar fechar (senão grava a lista pela metade).
      if (r.firstSeenAt.getTime() + EARLY_AFTER_MS > Date.now()) return false;
      return !withBuyers.has(k) && !(s && (s.ok || s.tries >= MAX_FETCH_TRIES));
    });
    const disabled = new Set<string>(); // provider sem key/negado nesta execução
    let fetched = 0;
    for (const r of pending) {
      if (fetched >= MAX_RUNNERS_PER_RUN || Date.now() > deadline) break;
      const provider = r.chain === Chain.SOLANA ? 'birdeye' : 'moralis';
      if (disabled.has(provider)) continue;
      const k = key(r.chain, r.mint);
      fetched++;
      try {
        const buyers = await this.fetchEarlyBuyers(r, kols);
        if (buyers.length) {
          await this.prisma.getWriteClient().trackerRunnerBuyer.createMany({
            data: buyers.map((b) => ({ chain: r.chain, mint: r.mint, ...b })),
            skipDuplicates: true,
          });
          withBuyers.add(k);
        }
        // Buscado (mesmo vazio): não volta a gastar API com ele.
        state[k] = { at: Date.now(), ok: true, tries: (state[k]?.tries ?? 0) + 1 };
      } catch (e: any) {
        if (e instanceof ProviderDisabledError) {
          disabled.add(provider);
          fetched--;
          continue;
        }
        state[k] = { at: Date.now(), ok: false, tries: (state[k]?.tries ?? 0) + 1 };
        this.logger.warn(`Compradores de ${k} falharam: ${e?.message}`);
      }
    }
    await this.saveState(state);

    // ── 3. Scoring por chain ──
    const done = (r: RunnerRow) =>
      withBuyers.has(key(r.chain, r.mint)) || state[key(r.chain, r.mint)]?.ok === true;
    const read2 = this.prisma.getReadClient();
    const perChain = new Map<Chain, ReturnType<typeof buildCandidates>>();
    for (const chain of DISCOVERY_CHAINS) {
      // Só runners JÁ buscados: um runner novo ainda sem compradores zeraria o
      // pattern de todo mundo naquela posição.
      const considered: DiscoveryRunner[] = runners
        .filter((r) => r.chain === chain && done(r))
        .slice(0, DISCOVERY_RUNNERS)
        .map((r) => ({ chain: r.chain, mint: r.mint, symbol: r.symbol }));
      if (!considered.length) {
        perChain.set(chain, []);
        continue;
      }
      const buyers = await read2.trackerRunnerBuyer.findMany({
        where: { chain, mint: { in: considered.map((r) => r.mint) } },
        select: { mint: true, address: true },
      });
      const kolSet = kols.get(chainTypeOf(chain))!;
      perChain.set(
        chain,
        buildCandidates(
          considered,
          // Reaplica a exclusão: o KOL pode ter sido cadastrado depois da busca.
          buyers.filter((b) => !kolSet.has(b.address)),
          { minCaught: DISCOVERY_MIN_CAUGHT, topN: TOP_PER_CHAIN },
        ),
      );
    }

    const pnl = await this.resolvePnl(perChain, deadline);
    await this.replaceAll(perChain, pnl);

    // Limpeza barata: compradores de runners que já saíram de qualquer janela.
    await this.prisma
      .getWriteClient()
      .trackerRunnerBuyer.deleteMany({
        where: { firstBuyAt: { lt: new Date(Date.now() - BUYER_RETENTION_MS) } },
      })
      .catch(() => undefined);

    this.logger.log(
      `Discovery: ${runners.length} runners, ${fetched} buscados; carteiras ` +
        DISCOVERY_CHAINS.map((c) => `${c}=${perChain.get(c)?.length ?? 0}`).join(' '),
    );
  }

  // ─────────────────────────── Compradores cedo ───────────────────────────

  /**
   * Até 100 compras do token na janela cedo, já filtradas (KOL, não-carteira)
   * e reduzidas a 1 linha por endereço (a compra mais antiga).
   */
  private async fetchEarlyBuyers(
    r: RunnerRow,
    kols: Map<ChainType, Set<string>>,
  ): Promise<Array<{ address: string; firstBuyAt: Date }>> {
    const from = new Date(r.firstSeenAt.getTime() - EARLY_BEFORE_MS);
    const to = new Date(
      Math.min(r.firstSeenAt.getTime() + EARLY_AFTER_MS, Date.now()),
    );
    const raw =
      r.chain === Chain.SOLANA
        ? await this.birdeyeBuys(r.mint, from, to)
        : await this.moralisBuys(r.chain, r.mint, from, to);

    const kolSet = kols.get(chainTypeOf(r.chain))!;
    const first = new Map<string, Date>();
    for (const b of raw) {
      if (NON_WALLETS.has(b.address) || kolSet.has(b.address)) continue;
      const prev = first.get(b.address);
      if (!prev || b.at < prev) first.set(b.address, b.at);
    }
    return [...first].map(([address, firstBuyAt]) => ({ address, firstBuyAt }));
  }

  /**
   * Birdeye `GET /defi/v3/token/txs` (plano Standard, 12 CU). A API só ordena
   * DESC — com `before_time` = fim da janela cedo, a página traz as 100 compras
   * mais próximas do MC-âncora (não as 100 primeiras desde o lançamento, que
   * seriam snipers de bloco 0 e não "quem viu cedo"). Janela ≤ 30 dias (regra
   * da API; a nossa tem 25h).
   */
  private async birdeyeBuys(
    mint: string,
    from: Date,
    to: Date,
  ): Promise<Array<{ address: string; at: Date }>> {
    const data = await this.birdeyeGet('/defi/v3/token/txs', 'solana', {
      address: mint,
      tx_type: 'buy',
      sort_by: 'block_unix_time',
      sort_type: 'desc',
      after_time: String(Math.floor(from.getTime() / 1000)),
      before_time: String(Math.floor(to.getTime() / 1000)),
      offset: '0',
      limit: String(BUYERS_PER_RUNNER),
    });
    const items: any[] = Array.isArray(data?.items) ? data.items : [];
    const out: Array<{ address: string; at: Date }> = [];
    for (const it of items) {
      const side = String(it?.side ?? it?.tx_type ?? '').toLowerCase();
      if (side !== 'buy') continue;
      const owner = typeof it?.owner === 'string' ? it.owner : '';
      if (!SOLANA_ADDR.test(owner)) continue;
      // Estrutural: carteira de gente assina a própria tx. Owner fora dos
      // signers = PDA/vault de programa (router, bot de agregação).
      const signers: unknown = it?.signers;
      if (Array.isArray(signers) && signers.length && !signers.includes(owner)) continue;
      const ts = Number(it?.block_unix_time);
      if (!Number.isFinite(ts) || ts <= 0) continue;
      out.push({ address: owner, at: new Date(ts * 1000) });
    }
    return out;
  }

  /**
   * Moralis `GET /erc20/{token}/swaps` (50 CU; dados a partir de set/2024).
   * Mesma semântica do Birdeye: DESC até o fim da janela cedo, só `buy`.
   */
  private async moralisBuys(
    chain: Chain,
    token: string,
    from: Date,
    to: Date,
  ): Promise<Array<{ address: string; at: Date }>> {
    const chainParam = MORALIS_CHAIN[chain];
    if (!chainParam || !EVM_ADDR.test(token)) return [];
    const data = await this.moralisGet(`/erc20/${token}/swaps`, {
      chain: chainParam,
      order: 'DESC',
      limit: String(BUYERS_PER_RUNNER),
      fromDate: from.toISOString(),
      toDate: to.toISOString(),
      transactionTypes: 'buy',
    });
    const rows: any[] = Array.isArray(data?.result) ? data.result : [];
    const out: Array<{ address: string; at: Date }> = [];
    for (const r of rows) {
      if (String(r?.transactionType ?? '').toLowerCase() !== 'buy') continue;
      const w = String(r?.walletAddress ?? '').toLowerCase();
      if (!EVM_ADDR.test(w)) continue;
      // Estrutural: o "comprador" não pode ser o próprio par nem a exchange.
      if (w === String(r?.pairAddress ?? '').toLowerCase()) continue;
      if (w === String(r?.exchangeAddress ?? '').toLowerCase()) continue;
      const at = new Date(r?.blockTimestamp);
      if (Number.isNaN(at.getTime())) continue;
      out.push({ address: w, at });
    }
    return out;
  }

  // ─────────────────────────── PnL 30d ───────────────────────────

  /**
   * PnL realizado 30d das candidatas, best-effort. Ordem de prioridade: quem
   * pegou mais runners primeiro (o topo do ranking é o que aparece). Cache
   * Redis 6h por endereço (inclusive "sem dado", para não insistir); sem
   * orçamento/tempo, mantém o valor da execução anterior.
   */
  private async resolvePnl(
    perChain: Map<Chain, ReturnType<typeof buildCandidates>>,
    deadline: number,
  ): Promise<Map<string, number | null>> {
    const out = new Map<string, number | null>();
    const all = DISCOVERY_CHAINS.flatMap((chain) =>
      (perChain.get(chain) ?? []).map((c) => ({ chain, c })),
    ).sort((a, b) => b.c.runnersCaught - a.c.runnersCaught);

    // Valor anterior (fallback quando não dá para buscar agora).
    const prev = all.length
      ? await this.prisma.getReadClient().trackerDiscoveredWallet.findMany({
          where: {
            OR: DISCOVERY_CHAINS.map((chain) => ({
              chain,
              address: { in: (perChain.get(chain) ?? []).map((c) => c.address) },
            })),
          },
          select: { chain: true, address: true, pnl30dUsd: true },
        })
      : [];
    for (const p of prev) {
      out.set(key(p.chain, p.address), p.pnl30dUsd == null ? null : Number(p.pnl30dUsd));
    }

    let budget = MAX_PNL_PER_RUN;
    for (const { chain, c } of all) {
      const k = key(chain, c.address);
      const cacheKey = `tracker:discovery:pnl:${k}`;
      const hit = await this.cache.getJson<{ v: number | null }>(cacheKey);
      if (hit) {
        out.set(k, hit.v);
        continue;
      }
      if (budget <= 0 || Date.now() > deadline) continue;
      budget--;
      try {
        const v = await this.fetchPnl(chain, c.address);
        out.set(k, v);
        await this.cache.setJson(cacheKey, { v }, PNL_TTL_S);
      } catch (e: any) {
        if (e instanceof ProviderDisabledError) continue;
        this.logger.warn(`PnL de ${k} falhou: ${e?.message}`);
      }
    }
    return out;
  }

  /** PnL realizado 30d em USD (null = provider sem dado para a carteira). */
  private async fetchPnl(chain: Chain, address: string): Promise<number | null> {
    if (MORALIS_PNL_CHAINS.has(chain)) {
      // Moralis `GET /wallets/{a}/profitability/summary?days=30` (30 CU).
      const data = await this.moralisGet(`/wallets/${address}/profitability/summary`, {
        chain: MORALIS_CHAIN[chain]!,
        days: '30',
      });
      return num(data?.total_realized_profit_usd);
    }
    const xChain = BIRDEYE_CHAIN[chain];
    if (!xChain) return null;
    // Birdeye `GET /wallet/v2/pnl/summary?duration=30d` (Standard, 20 CU).
    const data = await this.birdeyeGet('/wallet/v2/pnl/summary', xChain, {
      wallet: address,
      duration: '30d',
    });
    return num(data?.summary?.pnl?.realized_profit_usd);
  }

  // ─────────────────────────── Persistência ───────────────────────────

  /**
   * Troca o conjunto de cada chain numa transação: upsert das candidatas e
   * remoção de quem saiu — o leitor nunca vê o ranking pela metade.
   */
  private async replaceAll(
    perChain: Map<Chain, ReturnType<typeof buildCandidates>>,
    pnl: Map<string, number | null> = new Map(),
  ): Promise<void> {
    const db = this.prisma.getWriteClient();
    for (const chain of DISCOVERY_CHAINS) {
      const list = perChain.get(chain) ?? [];
      try {
        await db.$transaction([
          db.trackerDiscoveredWallet.deleteMany({
            where: { chain, address: { notIn: list.map((c) => c.address) } },
          }),
          ...list.map((c) => {
            const p = pnl.get(key(chain, c.address)) ?? null;
            const data = {
              runnersCaught: c.runnersCaught,
              runnersTotal: c.runnersTotal,
              pattern: c.pattern,
              recentTokens: c.recentTokens as unknown as Prisma.InputJsonValue,
              pnl30dUsd: p == null ? null : p.toFixed(2),
              score: discoveryScore(c.runnersCaught, p),
            };
            return db.trackerDiscoveredWallet.upsert({
              where: { chain_address: { chain, address: c.address } },
              create: { chain, address: c.address, ...data },
              update: data,
            });
          }),
        ]);
      } catch (e: any) {
        this.logger.error(`Gravar Discovery ${chain} falhou: ${e?.message}`);
      }
    }
  }

  /** Runners (chave chain:mint) que já têm compradores gravados. */
  private async runnersWithBuyers(runners: RunnerRow[]): Promise<Set<string>> {
    const rows = await this.prisma.getReadClient().trackerRunnerBuyer.groupBy({
      by: ['chain', 'mint'],
      where: {
        OR: DISCOVERY_CHAINS.map((chain) => ({
          chain,
          mint: { in: runners.filter((r) => r.chain === chain).map((r) => r.mint) },
        })),
      },
    });
    return new Set(rows.map((r) => key(r.chain, r.mint)));
  }

  /** Carteiras de KOL por tipo de chain (excluídas do Discovery). */
  private async kolSets(): Promise<Map<ChainType, Set<string>>> {
    // Carteira avulsa copiada no Wallet Copy NÃO é de KOL: continua no Discovery.
    const rows = await this.prisma.getReadClient().trackerWallet.findMany({
      where: { kolId: { not: { startsWith: COPY_WALLET_PREFIX } } },
      select: { chainType: true, address: true },
    });
    const out = new Map<ChainType, Set<string>>([
      [ChainType.SOLANA, new Set()],
      [ChainType.EVM, new Set()],
    ]);
    for (const r of rows) out.get(r.chainType)?.add(r.address);
    return out;
  }

  private async loadState(): Promise<FetchedState> {
    const row = await this.prisma
      .getReadClient()
      .trackerProviderState.findUnique({ where: { key: STATE_KEY } });
    const v = row?.value;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as unknown as FetchedState) : {};
  }

  /** Grava o estado podando entradas velhas (mantém o Json pequeno). */
  private async saveState(state: FetchedState): Promise<void> {
    const floor = Date.now() - BUYER_RETENTION_MS;
    const pruned: FetchedState = {};
    for (const [k, s] of Object.entries(state)) if (s.at >= floor) pruned[k] = s;
    const value = pruned as unknown as Prisma.InputJsonValue;
    await this.prisma.getWriteClient().trackerProviderState.upsert({
      where: { key: STATE_KEY },
      create: { key: STATE_KEY, value },
      update: { value },
    });
  }

  // ─────────────────────────── HTTP ───────────────────────────

  /** GET Birdeye (`data`) com throttle ~1 rps e 1 retry de 429. */
  private async birdeyeGet(
    path: string,
    xChain: string,
    params: Record<string, string>,
  ): Promise<any> {
    if (!this.birdeyeKey) throw new ProviderDisabledError('BIRDEYE_API_KEY ausente');
    for (let attempt = 0; attempt < 2; attempt++) {
      const wait = BIRDEYE_MIN_INTERVAL_MS - (Date.now() - this.lastBirdeyeAt);
      if (wait > 0) await sleep(wait);
      this.lastBirdeyeAt = Date.now();
      try {
        const resp = await firstValueFrom(
          this.http.get(`${this.birdeyeBase}${path}`, {
            params,
            headers: { 'X-API-KEY': this.birdeyeKey, 'x-chain': xChain, accept: 'application/json' },
            timeout: HTTP_TIMEOUT_MS,
          }),
        );
        return resp.data?.data;
      } catch (e: any) {
        const status = e?.response?.status;
        if (status === 429 && attempt === 0) {
          await sleep(2000);
          continue;
        }
        if (status === 401 || status === 403) {
          throw new ProviderDisabledError(`Birdeye ${status}`);
        }
        throw new Error(`Birdeye ${path} status=${status ?? 'n/a'}`);
      }
    }
    throw new Error(`Birdeye ${path} 429 persistente`);
  }

  /** GET Moralis EVM (corpo cru) com timeout. */
  private async moralisGet(path: string, params: Record<string, string>): Promise<any> {
    if (!this.moralisKey) throw new ProviderDisabledError('MORALIS_API_KEY ausente');
    try {
      const resp = await firstValueFrom(
        this.http.get(`${this.moralisBase}${path}`, {
          params,
          headers: { 'X-API-Key': this.moralisKey, accept: 'application/json' },
          timeout: HTTP_TIMEOUT_MS,
        }),
      );
      return resp.data;
    } catch (e: any) {
      const status = e?.response?.status;
      if (status === 401) throw new ProviderDisabledError('Moralis 401');
      throw new Error(`Moralis ${path} status=${status ?? 'n/a'}`);
    }
  }
}

const SOLANA_ADDR = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const EVM_ADDR = /^0x[0-9a-f]{40}$/i;

function key(chain: Chain | string, id: string): string {
  return `${chain}:${id}`;
}

function num(v: unknown): number | null {
  const n = Number(v);
  return v != null && v !== '' && Number.isFinite(n) ? n : null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
