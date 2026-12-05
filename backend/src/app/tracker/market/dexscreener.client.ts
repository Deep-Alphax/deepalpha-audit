import { Injectable, Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { Chain } from '@prisma/client';
import { firstValueFrom } from 'rxjs';
import { CacheRedisService } from '../../../common/services/cache-redis.service';

/** Mercado atual de um token (melhor par por liquidez). */
export interface TokenMarket {
  chain: Chain;
  mint: string;
  symbol: string | null;
  name: string | null;
  imageUrl: string | null;
  priceUsd: number | null;
  /** marketCap do DexScreener; sem ele, FDV (memecoin: supply ≈ circulante). */
  mcUsd: number | null;
  liquidityUsd: number | null;
  /** DEX do par ("pumpfun" = bonding curve da pump.fun, "pumpswap", "raydium"…). */
  dexId: string | null;
}

/** Tudo que o drawer do token usa do melhor par (uma chamada, cache curto). */
export interface TokenPairDetail extends TokenMarket {
  pairAddress: string | null;
  pairCreatedAt: Date | null;
  /** FDV — com o preço, dá o supply (memecoin: supply ≈ circulante). */
  fdvUsd: number | null;
  volume: { h1: number | null; h6: number | null; h24: number | null };
  /** Variação de preço em 24h, em fração (0.38 = +38%). */
  change24h: number | null;
  /** Só URLs https (o resto é descartado na leitura). */
  twitter: string | null;
  telegram: string | null;
  website: string | null;
  dexUrl: string | null;
}

const CHAIN_ID: Partial<Record<Chain, string>> = {
  SOLANA: 'solana',
  ETHEREUM: 'ethereum',
  BASE: 'base',
  BSC: 'bsc',
  ARBITRUM: 'arbitrum',
  POLYGON: 'polygon',
  OPTIMISM: 'optimism',
};
const CHAIN_BY_ID: Record<string, Chain> = Object.fromEntries(
  Object.entries(CHAIN_ID).map(([c, id]) => [id, c as Chain]),
);

/** Token "embrulhado" do nativo de cada chain — preço do SOL/ETH/BNB. */
const WRAPPED_NATIVE: Partial<Record<Chain, string>> = {
  SOLANA: 'So11111111111111111111111111111111111111112',
  ETHEREUM: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
  BASE: '0x4200000000000000000000000000000000000006',
  BSC: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c',
  ARBITRUM: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1',
  OPTIMISM: '0x4200000000000000000000000000000000000006',
  POLYGON: '0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270',
};

/** Limite documentado do endpoint `tokens/v1`: 30 endereços por chamada. */
const BATCH = 30;
const TIMEOUT_MS = 8_000;
const NATIVE_TTL_S = 60;
/** Cache curto do mercado: várias leituras do mesmo token no mesmo minuto. */
const MARKET_TTL_S = 30;
const PAID_TTL_S = 10 * 60;

/** Link externo exibido no drawer: só https, com tamanho limitado. */
export const httpsUrl = (v: unknown): string | null => {
  if (typeof v !== 'string' || v.length > 300) return null;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
};

/** Endereço EVM (0x + 40 hex) ou mint Solana (base58, 32–44). */
export const isTokenAddress = (s: string): boolean =>
  /^0x[0-9a-fA-F]{40}$/.test(s) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);

const num = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? n : null;
};

/**
 * DexScreener: metadados + preço + MC de qualquer token com par, em Solana e
 * EVM, sem key e em lote. Best-effort — falha vira `null`, nunca exceção: o
 * Tracker mostra o card sem MC em vez de derrubar a ingestão.
 */
@Injectable()
export class DexScreenerClient {
  private readonly logger = new Logger(DexScreenerClient.name);
  private readonly base = 'https://api.dexscreener.com';

  constructor(
    private readonly http: HttpService,
    private readonly cache: CacheRedisService,
  ) {}

  static chainOf(dexChainId: string): Chain | null {
    return CHAIN_BY_ID[dexChainId] ?? null;
  }

  /** Mercado de vários tokens da MESMA chain. Todo mint pedido volta no Map. */
  async markets(chain: Chain, mints: string[]): Promise<Map<string, TokenMarket | null>> {
    const out = new Map<string, TokenMarket | null>();
    const chainId = CHAIN_ID[chain];
    const unique = [...new Set(mints)];
    // O endereço entra no PATH da URL: só passa o formato de endereço real.
    for (const m of unique) if (!isTokenAddress(m)) out.set(m, null);
    const valid = unique.filter(isTokenAddress);
    if (!chainId || !valid.length) {
      valid.forEach((m) => out.set(m, null));
      return out;
    }

    const misses: string[] = [];
    await Promise.all(
      valid.map(async (m) => {
        const hit = await this.cache.getJson<TokenMarket>(this.key(chain, m));
        if (hit) out.set(m, hit);
        else misses.push(m);
      }),
    );

    for (let i = 0; i < misses.length; i += BATCH) {
      const chunk = misses.slice(i, i + BATCH);
      const pairs = await this.get(`/tokens/v1/${chainId}/${chunk.join(',')}`);
      for (const m of chunk) {
        const mkt = this.bestMarket(chain, m, pairs);
        out.set(m, mkt);
        if (mkt) await this.cache.setJson(this.key(chain, m), mkt, MARKET_TTL_S);
      }
    }
    return out;
  }

  async market(chain: Chain, mint: string): Promise<TokenMarket | null> {
    return (await this.markets(chain, [mint])).get(mint) ?? null;
  }

  /**
   * Detalhe do melhor par de UM token (drawer): volume, variação 24h, criação
   * do par e redes sociais. Mesma chamada do `markets`, só lê mais campos.
   */
  async detail(chain: Chain, mint: string): Promise<TokenPairDetail | null> {
    const chainId = CHAIN_ID[chain];
    if (!chainId || !isTokenAddress(mint)) return null;
    const key = `tracker:pair:${chain}:${mint}`;
    const hit = await this.cache.getJson<TokenPairDetail & { pairCreatedAt: string | null }>(key);
    if (hit) return { ...hit, pairCreatedAt: hit.pairCreatedAt ? new Date(hit.pairCreatedAt) : null };

    const pair = this.bestPair(chain, mint, await this.get(`/tokens/v1/${chainId}/${mint}`));
    if (!pair) return null;
    const socials: any[] = Array.isArray(pair.info?.socials) ? pair.info.socials : [];
    const websites: any[] = Array.isArray(pair.info?.websites) ? pair.info.websites : [];
    const social = (type: string) => httpsUrl(socials.find((s) => s?.type === type)?.url);
    const created = num(pair.pairCreatedAt);
    const out: TokenPairDetail = {
      ...this.toMarket(chain, mint, pair),
      pairAddress: typeof pair.pairAddress === 'string' ? pair.pairAddress : null,
      pairCreatedAt: created ? new Date(created) : null,
      fdvUsd: num(pair.fdv),
      volume: { h1: num(pair.volume?.h1), h6: num(pair.volume?.h6), h24: num(pair.volume?.h24) },
      change24h: num(pair.priceChange?.h24) != null ? num(pair.priceChange.h24)! / 100 : null,
      twitter: social('twitter'),
      telegram: social('telegram'),
      website: httpsUrl(websites[0]?.url),
      dexUrl: httpsUrl(pair.url),
    };
    await this.cache.setJson(key, out, MARKET_TTL_S);
    return out;
  }

  /**
   * "DS pago": o token tem perfil (Enhanced Token Info) aprovado no
   * DexScreener — `GET /orders/v1/{chain}/{token}`. Muda raramente: 10 min.
   * Falha = `null` (desconhecido), nunca "não pago".
   */
  async dexPaid(chain: Chain, mint: string): Promise<boolean | null> {
    const chainId = CHAIN_ID[chain];
    if (!chainId || !isTokenAddress(mint)) return null;
    const key = `tracker:dspaid:${chain}:${mint}`;
    const hit = await this.cache.getJson<{ paid: boolean }>(key);
    if (hit) return hit.paid;
    const data: any = await this.get(`/orders/v1/${chainId}/${mint}`);
    if (!data) return null;
    const orders: any[] = Array.isArray(data) ? data : Array.isArray(data.orders) ? data.orders : [];
    const paid = orders.some((o) => o?.type === 'tokenProfile' && o?.status === 'approved');
    await this.cache.setJson(key, { paid }, PAID_TTL_S);
    return paid;
  }

  /**
   * Descobre a chain de um endereço EVM (a call só traz "0x…", sem chain):
   * o par mais líquido entre as chains suportadas.
   */
  async resolveEvmChain(address: string): Promise<Chain | null> {
    if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return null;
    const pairs = await this.get(`/latest/dex/tokens/${address}`);
    const list = Array.isArray((pairs as any)?.pairs) ? (pairs as any).pairs : [];
    let best: { chain: Chain; liq: number } | null = null;
    for (const p of list) {
      const chain = CHAIN_BY_ID[p?.chainId];
      if (!chain || chain === 'SOLANA') continue;
      if (String(p?.baseToken?.address ?? '').toLowerCase() !== address.toLowerCase()) continue;
      const liq = num(p?.liquidity?.usd) ?? 0;
      if (!best || liq > best.liq) best = { chain, liq };
    }
    return best?.chain ?? null;
  }

  /** Preço USD do nativo da chain (SOL/ETH/BNB). Cache de 60s. */
  async nativeUsd(chain: Chain): Promise<number | null> {
    const wrapped = WRAPPED_NATIVE[chain];
    if (!wrapped) return null;
    const key = `tracker:native:${chain}`;
    const hit = await this.cache.getJson<number>(key);
    if (hit) return hit;
    const mkt = await this.market(chain, wrapped);
    const price = mkt?.priceUsd ?? null;
    if (price) await this.cache.setJson(key, price, NATIVE_TTL_S);
    return price;
  }

  private key(chain: Chain, mint: string): string {
    return `tracker:mkt:${chain}:${mint}`;
  }

  /** Entre os pares do token, o de maior liquidez em que ele é a BASE. */
  private bestMarket(chain: Chain, mint: string, pairs: unknown): TokenMarket | null {
    const best = this.bestPair(chain, mint, pairs);
    return best ? this.toMarket(chain, mint, best) : null;
  }

  private bestPair(chain: Chain, mint: string, pairs: unknown): any {
    const list: any[] = Array.isArray(pairs) ? pairs : [];
    const norm = chain === 'SOLANA' ? mint : mint.toLowerCase();
    let best: any = null;
    let bestLiq = -1;
    for (const p of list) {
      const addr = String(p?.baseToken?.address ?? '');
      if ((chain === 'SOLANA' ? addr : addr.toLowerCase()) !== norm) continue;
      const liq = num(p?.liquidity?.usd) ?? 0;
      if (liq > bestLiq) {
        best = p;
        bestLiq = liq;
      }
    }
    return best;
  }

  private toMarket(chain: Chain, mint: string, best: any): TokenMarket {
    return {
      chain,
      mint,
      symbol: best.baseToken?.symbol ?? null,
      name: best.baseToken?.name ?? null,
      imageUrl: typeof best.info?.imageUrl === 'string' ? best.info.imageUrl : null,
      priceUsd: num(best.priceUsd),
      mcUsd: num(best.marketCap) ?? num(best.fdv),
      liquidityUsd: num(best.liquidity?.usd),
      dexId: typeof best.dexId === 'string' ? best.dexId : null,
    };
  }

  private async get(path: string): Promise<unknown> {
    try {
      const res = await firstValueFrom(
        this.http.get(`${this.base}${path}`, { timeout: TIMEOUT_MS }),
      );
      return res.data;
    } catch (e: any) {
      this.logger.warn(`DexScreener ${path.slice(0, 60)}… falhou: ${e?.message}`);
      return null;
    }
  }
}
