import { BadRequestException, Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Chain, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CacheRedisService } from '../../common/services/cache-redis.service';
import {
  MARKET_DATA_PROVIDER,
  MarketDataProvider,
} from '../analytics/providers/market-data-provider.interface';
import {
  HISTORY_DEADLINE_MS,
  HISTORY_MAX_PAGES,
  HISTORY_TTL_S,
  SYSTEM_PROGRAM,
  WalletSwap,
  solLeg,
} from './copy-wallet.rules';
import { COST_LOOKBACK_DAYS, STATS_WINDOW_DAYS } from './copy-trade.rules';
import { SolanaRpc } from './signer/solana';

const DAY_MS = 24 * 60 * 60 * 1000;
const PAGE_SIZE = 100;

export interface WalletHistory {
  swaps: WalletSwap[];
  /** Cortado no teto de páginas/tempo (há mais swaps na janela). */
  partial: boolean;
}

interface CachedHistory {
  swaps: Array<Omit<WalletSwap, 'at'> & { at: string }>;
  partial: boolean;
}

/**
 * Carteira avulsa do Wallet Copy (decisão 2026-10-22): histórico on-chain sob
 * demanda para a prévia, checagem de que o endereço é carteira de gente e o
 * backfill dos 30d no Tracker quando o copy é criado.
 *
 * Custo: cada busca usa o provider de swaps pago (Birdeye/Helius). Por isso o
 * histórico fica 15 min no Redis (por endereço, igual para todos) e uma busca
 * em andamento é reaproveitada na mesma instância.
 */
@Injectable()
export class CopyWalletsService {
  private readonly logger = new Logger(CopyWalletsService.name);
  private readonly inflight = new Map<string, Promise<WalletHistory | null>>();
  private rpc: SolanaRpc | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: CacheRedisService,
    @Inject(MARKET_DATA_PROVIDER) private readonly market: MarketDataProvider,
    config: ConfigService,
  ) {
    try {
      this.rpc = SolanaRpc.fromEnv((k) => config.get<string>(k));
    } catch {
      this.rpc = null;
    }
  }

  /**
   * Recusa o que não pode ser copiado: a W1 de alguém (copiar uma W1 que copia
   * de volta vira laço de compras) e conta que não é carteira (token, programa).
   * A checagem de dono é best-effort: sem RPC, deixa passar — uma conta que não
   * é carteira só nunca gera swap, não move dinheiro.
   */
  async assertCopyable(address: string): Promise<void> {
    const w1 = await this.prisma.getReadClient().tradingWallet.findUnique({
      where: { address },
      select: { id: true },
    });
    if (w1) throw new BadRequestException("This is a Deep Alpha W1 wallet. It can't be copied.");
    if (!this.rpc) return;
    const owner = await this.rpc.ownerOf(address).catch(() => undefined);
    if (owner && owner !== SYSTEM_PROGRAM) {
      throw new BadRequestException('This is a token or program address, not a wallet.');
    }
  }

  /** Swaps em SOL dos últimos 30d (+ folga de custo); null = provider indisponível. */
  async history(address: string): Promise<WalletHistory | null> {
    const key = `copytrade:wallet-history:v1:${address}`;
    const hit = await this.cache.getJson<CachedHistory>(key);
    if (hit) return { partial: hit.partial, swaps: hit.swaps.map((s) => ({ ...s, at: new Date(s.at) })) };

    let p = this.inflight.get(address);
    if (!p) {
      p = this.fetchHistory(address)
        .then(async (h) => {
          if (h) {
            const out: CachedHistory = { partial: h.partial, swaps: h.swaps.map((s) => ({ ...s, at: s.at.toISOString() })) };
            await this.cache.setJson(key, out, HISTORY_TTL_S);
          }
          return h;
        })
        .finally(() => this.inflight.delete(address));
      this.inflight.set(address, p);
    }
    return p;
  }

  /**
   * Grava o histórico no Tracker sob o kolId sintético, para o detalhe da 3ª
   * coluna ter os 30d desde já. `createMany` direto, SEM evento e sem card do
   * feed: o motor do copy não pode reagir a swap antigo. `mcUsd` fica nulo —
   * o desfecho de acerto só existe para swap ao vivo (ver `resolveOutcomes`).
   */
  async backfill(kolId: string, address: string): Promise<number> {
    const h = await this.history(address);
    if (!h?.swaps.length) return 0;
    const r = await this.prisma.getWriteClient().trackerTrade.createMany({
      skipDuplicates: true,
      data: h.swaps.map((s) => ({
        kolId,
        chain: Chain.SOLANA,
        wallet: address,
        txHash: s.txHash,
        blockTime: s.at,
        side: s.side,
        mint: s.mint,
        tokenAmount: new Prisma.Decimal(s.tokenAmount.toString()),
        quoteSymbol: 'SOL',
        quoteAmount: new Prisma.Decimal(s.solAmount.toString()),
        usdValue: new Prisma.Decimal(s.usdValue.toFixed(2)),
        priceUsd: s.usdValue > 0 ? new Prisma.Decimal((s.usdValue / s.tokenAmount).toPrecision(18)) : null,
      })),
    });
    return r.count;
  }

  private async fetchHistory(address: string): Promise<WalletHistory | null> {
    const since = new Date(Date.now() - (STATS_WINDOW_DAYS + COST_LOOKBACK_DAYS) * DAY_MS);
    const deadline = Date.now() + HISTORY_DEADLINE_MS;
    const swaps: WalletSwap[] = [];
    let cursor: string | null = null;
    try {
      for (let page = 0; page < HISTORY_MAX_PAGES; page++) {
        const left = deadline - Date.now();
        if (left <= 0) break;
        const res = await withTimeout(
          this.market.fetchSwaps({ chain: Chain.SOLANA, address, cursor, sinceBlockTime: since, limit: PAGE_SIZE }),
          left,
        );
        for (const sw of res.swaps) {
          if (sw.blockTime < since) continue;
          const leg = solLeg(sw);
          if (leg) swaps.push(leg);
        }
        cursor = res.nextCursor;
        if (!cursor) break;
      }
    } catch (e: any) {
      // Página que falhou no meio: usa o que veio (marcado parcial); sem nada, indisponível.
      this.logger.warn(`Wallet Copy: histórico de ${address} falhou: ${e?.message}`);
      if (!swaps.length) return null;
      cursor ??= 'error';
    }
    return { swaps: dedupe(swaps), partial: cursor != null };
  }
}

/** Mesmo swap em duas páginas (cursor por tempo) conta uma vez — chave do TrackerTrade. */
function dedupe(swaps: WalletSwap[]): WalletSwap[] {
  const seen = new Set<string>();
  return swaps.filter((s) => {
    const k = `${s.txHash}|${s.mint}|${s.side}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
