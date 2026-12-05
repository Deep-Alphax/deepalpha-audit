import {
  CanActivate,
  ExecutionContext,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, timingSafeEqual } from 'crypto';

/** Header que o coletor diário manda com a chave. */
export const LEADERBOARD_KEY_HEADER = 'x-leaderboard-key';

/**
 * Compara a chave em tempo constante. Os dois lados passam por sha256 antes do
 * `timingSafeEqual` (mesmo jeito do webhook do Helius): buffers sempre de 32
 * bytes, então nem o comprimento da chave vaza por timing.
 */
export function isValidIngestKey(given: unknown, secret: string): boolean {
  if (!secret || typeof given !== 'string' || !given) return false;
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(secret).digest();
  return timingSafeEqual(a, b);
}

/**
 * Guarda da ingestão do Leaderboard (servidor → servidor, sem JWT).
 *
 * Sem `LEADERBOARD_INGEST_KEY` no ambiente a rota responde 503: nunca aceita
 * foto sem chave configurada. Chave ausente ou errada no header = 401.
 *
 * Os guards globais não atrapalham: o `RequestOriginGuard` libera POST sem
 * `Origin`/`Referer` (é o caso do coletor) e o `IpThrottlerGuard` fica ligado de
 * propósito — uma chamada por dia não chega perto do limite, e o limite por IP
 * freia quem tentar adivinhar a chave.
 */
@Injectable()
export class LeaderboardIngestGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const secret = (
      this.config.get<string>('LEADERBOARD_INGEST_KEY') ?? ''
    ).trim();
    if (!secret) {
      throw new ServiceUnavailableException(
        'Leaderboard ingest is not configured',
      );
    }
    const req = context
      .switchToHttp()
      .getRequest<{ headers: Record<string, unknown> }>();
    const raw = req.headers[LEADERBOARD_KEY_HEADER];
    const given = Array.isArray(raw) ? raw[0] : raw;
    if (!isValidIngestKey(given, secret)) {
      throw new UnauthorizedException('Invalid leaderboard key');
    }
    return true;
  }
}
