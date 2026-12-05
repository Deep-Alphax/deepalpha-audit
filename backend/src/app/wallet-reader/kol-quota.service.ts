import { HttpException, HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';

import { CacheRedisService } from '../../common/services/cache-redis.service';

/**
 * Cotas POR CONTA nas leituras do índice de KOLs.
 *
 * O limite por IP não basta: quem quer copiar o índice paga uma conta e troca
 * de IP à vontade. O que segura é contar por conta, somando as rotas, com teto
 * por minuto (ritmo de robô) e teto por dia (volume de cópia). Um humano usando
 * o produto não chega perto destes números; um script que tenta levar o índice
 * inteiro chega em minutos, para, e deixa o rastro no log.
 *
 * Todos os números mudam por variável de ambiente, sem deploy.
 */
export type KolQuotaBucket =
  /** Toda leitura do índice e dos scans, por minuto. */
  | 'reads'
  /** Fichas abertas (`GET kols/:kolId`), por dia. */
  | 'profiles'
  /** Carteiras entregues pela seleção em massa, por dia. */
  | 'wallets'
  /** Detalhe de scan de um KOL (sidewallets com evidência), por dia. */
  | 'scanDetails'
  /** Pedidos de scan novos (custam chamada no provedor pago), por dia. */
  | 'scanRequests';

interface BucketRule {
  env: string;
  fallback: number;
  window: 'minute' | 'day';
  label: string;
}

const RULES: Record<KolQuotaBucket, BucketRule> = {
  reads: { env: 'KOL_READS_PER_MINUTE', fallback: 120, window: 'minute', label: 'KOL index requests per minute' },
  profiles: { env: 'KOL_PROFILES_PER_DAY', fallback: 150, window: 'day', label: 'KOL profiles per day' },
  wallets: { env: 'KOL_WALLETS_PER_DAY', fallback: 600, window: 'day', label: 'selected wallets per day' },
  scanDetails: { env: 'KOL_SCAN_DETAILS_PER_DAY', fallback: 200, window: 'day', label: 'scan details per day' },
  scanRequests: { env: 'KOL_SCAN_REQUESTS_PER_DAY', fallback: 60, window: 'day', label: 'new scans per day' },
};

/** Máximo de carteiras numa seleção só ("selecionar tudo do filtro"). */
export const walletsPerSelection = (): number => envInt('KOL_WALLETS_PER_SELECTION', 300);

function envInt(name: string, fallback: number): number {
  const n = parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export interface QuotaUser {
  id: string;
  role?: string | null;
}

@Injectable()
export class KolQuotaService {
  private readonly logger = new Logger(KolQuotaService.name);
  /** Sem Redis, conta em memória (uma instância só, que é o caso hoje). */
  private readonly memory = new Map<string, { n: number; expiresAt: number }>();

  constructor(@Optional() private readonly redis?: CacheRedisService) {}

  /**
   * Gasta `amount` da cota da conta. Estourou: 429 com a mensagem para a tela,
   * e um aviso no log (é o sinal de alguém copiando o índice). ADMIN não conta.
   */
  async consume(user: QuotaUser, bucket: KolQuotaBucket, amount = 1): Promise<void> {
    if (!user?.id || user.role === 'ADMIN' || amount <= 0) return;
    const rule = RULES[bucket];
    const limit = envInt(rule.env, rule.fallback);
    const now = new Date();
    const windowKey =
      rule.window === 'minute'
        ? String(Math.floor(now.getTime() / 60_000))
        : now.toISOString().slice(0, 10);
    const ttl = rule.window === 'minute' ? 120 : 2 * 24 * 3600;
    const key = `kolq:${bucket}:${user.id}:${windowKey}`;

    const used = await this.increment(key, amount, ttl);
    if (used <= limit) return;

    this.logger.warn(`Cota estourada: conta ${user.id}, ${bucket} = ${used}/${limit}`);
    const resets = rule.window === 'minute' ? 'in a minute' : 'at 00:00 UTC';
    throw new HttpException(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        code: 'ACCOUNT_LIMIT',
        bucket,
        limit,
        message: `You reached the limit of ${limit} ${rule.label}. It resets ${resets}.`,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  private async increment(key: string, amount: number, ttlSeconds: number): Promise<number> {
    const fromRedis = await this.redis?.incrWithTtl(key, amount, ttlSeconds);
    if (typeof fromRedis === 'number') return fromRedis;

    const now = Date.now();
    if (this.memory.size > 50_000) {
      for (const [k, v] of this.memory) if (v.expiresAt <= now) this.memory.delete(k);
    }
    const cur = this.memory.get(key);
    const n = (cur && cur.expiresAt > now ? cur.n : 0) + amount;
    this.memory.set(key, { n, expiresAt: cur && cur.expiresAt > now ? cur.expiresAt : now + ttlSeconds * 1000 });
    return n;
  }
}
