import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { Chain } from '@prisma/client';
import { firstValueFrom } from 'rxjs';
import { CacheRedisService } from '../../../common/services/cache-redis.service';
import { isTokenAddress } from './dexscreener.client';

/** Distribuição de holders de um token (null = fonte não respondeu). */
export interface HolderStats {
  holders: number | null;
  /** % do supply nas 10 maiores carteiras, SEM o pool/curva de liquidez. */
  top10Pct: number | null;
  at: string;
}

const TIMEOUT_MS = 8_000;
/** Distribuição muda devagar e cada leitura custa crédito: 2 min por token. */
const TTL_S = 120;
const MORALIS_CHAIN: Partial<Record<Chain, string>> = {
  ETHEREUM: '0x1',
  BASE: '0x2105',
  BSC: '0x38',
};

/**
 * Holders do drawer do token, com os providers que já pagamos:
 *  - Solana: RPC da Helius (`getTokenLargestAccounts` + `getTokenSupply` +
 *    dono de cada conta) para o top 10 fora do pool; contagem de holders
 *    pelo Birdeye (`/defi/v3/token/holder`) — best-effort, o plano tem cota.
 *  - EVM: Moralis (`/erc20/{a}/holders` para a contagem e `/owners` para o
 *    top 10, descartando contratos — pools/routers).
 *
 * O pool sai do top 10 de propósito: na bonding curve da pump.fun a curva
 * segura a maior parte do supply, e contá-la marcaria TODO token novo como
 * "concentrado". Best-effort: falha vira `null` (o drawer mostra "—").
 */
@Injectable()
export class TokenHoldersService {
  private readonly logger = new Logger(TokenHoldersService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly http: HttpService,
    private readonly cache: CacheRedisService,
  ) {}

  /** `poolAddress` = par do DexScreener (na pump.fun, a própria curva). */
  async stats(
    chain: Chain,
    mint: string,
    poolAddress: string | null,
  ): Promise<HolderStats | null> {
    if (!isTokenAddress(mint)) return null;
    const key = `tracker:holders:${chain}:${mint}`;
    const hit = await this.cache.getJson<HolderStats>(key);
    if (hit) return hit;
    const out =
      chain === Chain.SOLANA
        ? await this.solana(mint, poolAddress)
        : await this.evm(chain, mint);
    if (out && (out.holders != null || out.top10Pct != null))
      await this.cache.setJson(key, out, TTL_S);
    return out;
  }

  // ─────────────────────────────── Solana ───────────────────────────────

  private async solana(
    mint: string,
    pool: string | null,
  ): Promise<HolderStats> {
    const [top10Pct, holders] = await Promise.all([
      this.solanaTop10(mint, pool),
      this.birdeyeHolders(mint),
    ]);
    return { holders, top10Pct, at: new Date().toISOString() };
  }

  private async solanaTop10(
    mint: string,
    pool: string | null,
  ): Promise<number | null> {
    const [largest, supply] = await Promise.all([
      this.rpc('getTokenLargestAccounts', [mint]),
      this.rpc('getTokenSupply', [mint]),
    ]);
    const accounts: Array<{ address: string; uiAmount: number | null }> =
      Array.isArray(largest?.value) ? largest.value : [];
    const total = Number(supply?.value?.uiAmount);
    if (!accounts.length || !Number.isFinite(total) || total <= 0) return null;

    // A RPC devolve CONTAS de token; o pool é identificado pelo DONO da conta.
    const owners = await this.rpc('getMultipleAccounts', [
      accounts.map((a) => a.address),
      { encoding: 'jsonParsed' },
    ]);
    const infos: any[] = Array.isArray(owners?.value) ? owners.value : [];
    const held = accounts
      .map((a, i) => ({
        owner: infos[i]?.data?.parsed?.info?.owner ?? null,
        amount: a.uiAmount ?? 0,
      }))
      .filter((a) => !pool || a.owner !== pool)
      .slice(0, 10)
      .reduce((s, a) => s + a.amount, 0);
    return round1((held / total) * 100);
  }

  private async rpc(method: string, params: unknown[]): Promise<any> {
    const key = this.config.get<string>('HELIUS_API_KEY');
    if (!key) return null;
    try {
      const res = await firstValueFrom(
        this.http.post(
          'https://mainnet.helius-rpc.com/',
          { jsonrpc: '2.0', id: 'tracker-holders', method, params },
          { params: { 'api-key': key }, timeout: TIMEOUT_MS },
        ),
      );
      return res.data?.result ?? null;
    } catch (e: any) {
      // A api-key vai em `params`; a mensagem do axios não a inclui.
      this.logger.warn(`Helius ${method} falhou: ${e?.message}`);
      return null;
    }
  }

  private async birdeyeHolders(mint: string): Promise<number | null> {
    const key = this.config.get<string>('BIRDEYE_API_KEY');
    if (!key) return null;
    const base =
      this.config.get<string>('BIRDEYE_BASE') ??
      'https://public-api.birdeye.so';
    try {
      const res = await firstValueFrom(
        this.http.get(`${base}/defi/v3/token/holder`, {
          params: { address: mint, limit: 1 },
          headers: {
            'X-API-KEY': key,
            'x-chain': 'solana',
            accept: 'application/json',
          },
          timeout: TIMEOUT_MS,
        }),
      );
      const n = Number(res.data?.data?.holder);
      return Number.isFinite(n) && n >= 0 ? n : null;
    } catch (e: any) {
      this.logger.warn(`Birdeye token/holder falhou: ${e?.message}`);
      return null;
    }
  }

  // ─────────────────────────────── EVM ───────────────────────────────

  private async evm(
    chain: Chain,
    address: string,
  ): Promise<HolderStats | null> {
    const key = this.config.get<string>('MORALIS_API_KEY');
    const chainId = MORALIS_CHAIN[chain];
    if (!key || !chainId) return null;
    const base =
      this.config.get<string>('MORALIS_EVM_BASE') ??
      'https://deep-index.moralis.io/api/v2.2';
    const get = async (
      path: string,
      params: Record<string, string | number>,
    ) => {
      try {
        const res = await firstValueFrom(
          this.http.get(`${base}${path}`, {
            params: { chain: chainId, ...params },
            headers: { accept: 'application/json', 'X-API-Key': key },
            timeout: TIMEOUT_MS,
          }),
        );
        return res.data;
      } catch (e: any) {
        this.logger.warn(
          `Moralis ${path.split('/').pop()} falhou: ${e?.message}`,
        );
        return null;
      }
    };
    const a = address.toLowerCase();
    const [stats, owners] = await Promise.all([
      get(`/erc20/${a}/holders`, {}),
      get(`/erc20/${a}/owners`, { limit: 20, order: 'DESC' }),
    ]);
    const total = Number(stats?.totalHolders);
    const list: any[] = Array.isArray(owners?.result) ? owners.result : [];
    const top10 = list
      .filter((o) => !o?.is_contract)
      .slice(0, 10)
      .reduce(
        (s, o) => s + (Number(o?.percentage_relative_to_total_supply) || 0),
        0,
      );
    return {
      holders: Number.isFinite(total) ? total : null,
      top10Pct: list.length ? round1(top10) : null,
      at: new Date().toISOString(),
    };
  }
}

const round1 = (v: number): number => Math.round(v * 10) / 10;
