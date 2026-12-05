import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { Chain } from '@prisma/client';
import { firstValueFrom } from 'rxjs';
import { PrismaService } from '../../../prisma/prisma.service';
import { CacheRedisService } from '../../../common/services/cache-redis.service';

export interface TokenMeta {
  symbol: string | null;
  name: string | null;
  imageUrl: string | null;
}

const TIMEOUT_MS = 8_000;
/** Lote do `getAssetBatch` (DAS aceita até 1000; 100 mantém a resposta pequena). */
const SOL_BATCH = 100;
/** Lote do `/erc20/metadata` da Moralis (endereços por query string). */
const EVM_BATCH = 25;
/** Token sem metadado na fonte: não pergunta de novo por 6h. */
const MISS_TTL_S = 6 * 60 * 60;
const MORALIS_CHAIN: Partial<Record<Chain, string>> = {
  ETHEREUM: '0x1',
  BASE: '0x2105',
  BSC: '0x38',
};
/** Só guardamos imagem de hosts liberados na CSP do front (ver `src/proxy.ts`). */
const IMAGE_HOSTS = /^https:\/\/(cdn\.helius-rpc\.com|logo\.moralis\.io|dd\.dexscreener\.com|cdn\.dexscreener\.com)\//;

const clean = (s: unknown, max: number): string | null => {
  const v = typeof s === 'string' ? s.trim() : '';
  return v ? v.slice(0, max) : null;
};

/**
 * Símbolo/nome/imagem de tokens que o DexScreener ainda não conhece — o caso
 * normal de memecoin recém-lançada na bonding curve da pump.fun, que aparecia
 * como "$???" no Tracker. Fonte primária de cada chain:
 *  - Solana: DAS da Helius (`getAssetBatch`), já pago (HELIUS_API_KEY);
 *  - EVM: metadados ERC-20 da Moralis.
 * Em lote e com cache negativo — não vira uma chamada por card.
 */
@Injectable()
export class TokenMetadataService {
  private readonly logger = new Logger(TokenMetadataService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly http: HttpService,
    private readonly prisma: PrismaService,
    private readonly cache: CacheRedisService,
  ) {}

  /** Completa os tokens ATIVOS sem símbolo (cron de mercado). */
  async fillMissing(limit = 300): Promise<number> {
    const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const rows = await this.prisma.getReadClient().trackerToken.findMany({
      where: { symbol: null, lastActivityAt: { gte: since } },
      orderBy: { lastActivityAt: 'desc' },
      take: limit,
      select: { chain: true, mint: true },
    });
    const byChain = new Map<Chain, string[]>();
    for (const r of rows) byChain.set(r.chain, [...(byChain.get(r.chain) ?? []), r.mint]);
    let filled = 0;
    for (const [chain, mints] of byChain) filled += await this.fill(chain, mints);
    return filled;
  }

  /** Busca e grava metadados de `mints` (uma chain). Retorna quantos completou. */
  async fill(chain: Chain, mints: string[]): Promise<number> {
    const todo: string[] = [];
    for (const m of [...new Set(mints)]) {
      if (!(await this.cache.getJson<boolean>(this.missKey(chain, m)))) todo.push(m);
    }
    if (!todo.length) return 0;

    const found = chain === Chain.SOLANA ? await this.solana(todo) : await this.evm(chain, todo);
    let filled = 0;
    const db = this.prisma.getWriteClient();
    for (const m of todo) {
      const meta = found.get(m);
      if (!meta?.symbol) {
        await this.cache.setJson(this.missKey(chain, m), true, MISS_TTL_S);
        continue;
      }
      // Não sobrescreve o que o DexScreener já tiver gravado entretanto.
      await db.$executeRaw`
        UPDATE "TrackerToken"
           SET "symbol" = COALESCE("symbol", ${meta.symbol}),
               "name" = COALESCE("name", ${meta.name}),
               "imageUrl" = COALESCE("imageUrl", ${meta.imageUrl}),
               "updatedAt" = NOW()
         WHERE "chain" = ${chain}::"Chain" AND "mint" = ${m}`;
      filled += 1;
    }
    return filled;
  }

  private missKey(chain: Chain, mint: string): string {
    return `tracker:meta:miss:${chain}:${mint}`;
  }

  /** DAS `getAssetBatch`: metadata on-chain (Metaplex/Token-2022) + CDN da imagem. */
  private async solana(mints: string[]): Promise<Map<string, TokenMeta>> {
    const out = new Map<string, TokenMeta>();
    const key = this.config.get<string>('HELIUS_API_KEY');
    if (!key) return out;
    for (let i = 0; i < mints.length; i += SOL_BATCH) {
      const ids = mints.slice(i, i + SOL_BATCH);
      try {
        const res = await firstValueFrom(
          this.http.post(
            'https://mainnet.helius-rpc.com/',
            { jsonrpc: '2.0', id: 'tracker-meta', method: 'getAssetBatch', params: { ids } },
            { params: { 'api-key': key }, timeout: TIMEOUT_MS },
          ),
        );
        const assets: any[] = Array.isArray(res.data?.result) ? res.data.result : [];
        for (const a of assets) {
          if (!a?.id) continue;
          const md = a.content?.metadata ?? {};
          const cdn = a.content?.files?.[0]?.cdn_uri;
          out.set(a.id, {
            symbol: clean(md.symbol ?? a.token_info?.symbol, 32),
            name: clean(md.name, 80),
            imageUrl: typeof cdn === 'string' && IMAGE_HOSTS.test(cdn) ? cdn : null,
          });
        }
      } catch (e: any) {
        // A api-key vai em `params`; a mensagem do axios não a inclui.
        this.logger.warn(`Helius getAssetBatch falhou: ${e?.message}`);
      }
    }
    return out;
  }

  /** Moralis `/erc20/metadata` (endereços minúsculos de volta como chave). */
  private async evm(chain: Chain, mints: string[]): Promise<Map<string, TokenMeta>> {
    const out = new Map<string, TokenMeta>();
    const key = this.config.get<string>('MORALIS_API_KEY');
    const chainId = MORALIS_CHAIN[chain];
    if (!key || !chainId) return out;
    const base = this.config.get<string>('MORALIS_EVM_BASE') ?? 'https://deep-index.moralis.io/api/v2.2';
    for (let i = 0; i < mints.length; i += EVM_BATCH) {
      const batch = mints.slice(i, i + EVM_BATCH);
      const qs = new URLSearchParams({ chain: chainId });
      batch.forEach((a, j) => qs.append(`addresses[${j}]`, a));
      try {
        const res = await firstValueFrom(
          this.http.get(`${base}/erc20/metadata?${qs.toString()}`, {
            headers: { accept: 'application/json', 'X-API-Key': key },
            timeout: TIMEOUT_MS,
          }),
        );
        for (const t of Array.isArray(res.data) ? res.data : []) {
          const addr = String(t?.address ?? '').toLowerCase();
          if (!addr) continue;
          const logo = t.logo ?? t.thumbnail;
          out.set(addr, {
            symbol: clean(t.symbol, 32),
            name: clean(t.name, 80),
            imageUrl: typeof logo === 'string' && IMAGE_HOSTS.test(logo) ? logo : null,
          });
        }
      } catch (e: any) {
        this.logger.warn(`Moralis erc20/metadata falhou: ${e?.message}`);
      }
    }
    return out;
  }
}
