import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PublicKey } from '@solana/web3.js';
import { CacheRedisService } from '../../../common/services/cache-redis.service';
import { SolanaRpc } from '../signer/solana';
import { WSOL_MINT } from '../signer/tx-policy';

const PRICE_TTL_S = 15;
const DECIMALS_TTL_S = 30 * 24 * 60 * 60;
const BATCH = 50;

/**
 * Preço das posições do Copy Trade: USD por token (Jupiter Price v3, mesma
 * fonte do Analytics) e decimais do mint (RPC, imutáveis → cache longo). As
 * posições guardam o token na UNIDADE MÍNIMA; aqui vira SOL.
 * Sem preço → `null` (a tela mostra "—", o monitor de metas não dispara).
 */
@Injectable()
export class CopyPriceService {
  private readonly logger = new Logger(CopyPriceService.name);
  private readonly base: string;
  private rpc: SolanaRpc | null = null;

  constructor(
    private readonly cache: CacheRedisService,
    config: ConfigService,
  ) {
    this.base = config.get<string>('JUPITER_PRICE_BASE') ?? 'https://lite-api.jup.ag/price/v3';
    try {
      this.rpc = SolanaRpc.fromEnv((k) => config.get<string>(k));
    } catch {
      this.rpc = null;
    }
  }

  /** USD por token (inclui o SOL, pela chave do wSOL). */
  async usdPrices(mints: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    const missing: string[] = [];
    for (const m of new Set([...mints, WSOL_MINT])) {
      const hit = await this.cache.getJson<number>(`copytrade:px:${m}`);
      if (hit != null) out.set(m, hit);
      else missing.push(m);
    }
    for (let i = 0; i < missing.length; i += BATCH) {
      const chunk = missing.slice(i, i + BATCH);
      try {
        const res = await fetch(`${this.base}?ids=${chunk.join(',')}`, { signal: AbortSignal.timeout(8_000) });
        const data = (await res.json()) as Record<string, { usdPrice?: number }>;
        for (const m of chunk) {
          const p = Number(data?.[m]?.usdPrice);
          if (Number.isFinite(p) && p > 0) {
            out.set(m, p);
            await this.cache.setJson(`copytrade:px:${m}`, p, PRICE_TTL_S);
          }
        }
      } catch (e: any) {
        this.logger.warn(`Preço Jupiter falhou (${chunk.length} mints): ${e?.message}`);
      }
    }
    return out;
  }

  async decimals(mint: string): Promise<number | null> {
    const key = `copytrade:dec:${mint}`;
    const hit = await this.cache.getJson<number>(key);
    if (hit != null) return hit;
    if (!this.rpc) return null;
    try {
      const r = await this.rpc.conn.getTokenSupply(new PublicKey(mint));
      await this.cache.setJson(key, r.value.decimals, DECIMALS_TTL_S);
      return r.value.decimals;
    } catch {
      return null;
    }
  }

  /** Valor em SOL de cada posição `{ mint, rawTokens }`; null = sem preço/decimais. */
  async valueSol(positions: Array<{ mint: string; rawTokens: string }>): Promise<Array<number | null>> {
    const prices = await this.usdPrices(positions.map((p) => p.mint));
    const solUsd = prices.get(WSOL_MINT);
    return Promise.all(
      positions.map(async (p) => {
        const px = prices.get(p.mint);
        const dec = await this.decimals(p.mint);
        if (!solUsd || px == null || dec == null) return null;
        return (Number(p.rawTokens) / 10 ** dec) * (px / solUsd);
      }),
    );
  }
}
