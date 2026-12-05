import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { getClientIp } from '../utils/client-ip.util';

/**
 * ThrottlerGuard que identifica o cliente pelo IP REAL (via `getClientIp`) em vez do
 * `req.ip` padrão.
 *
 * Por quê: atrás da Cloudflare, o `req.ip` é a borda da Cloudflare — compartilhada por
 * muitos clientes. `getClientIp` usa o `CF-Connecting-IP` só quando a conexão veio mesmo
 * da Cloudflare, e nunca o X-Forwarded-For escrito pelo cliente (que furava o limite).
 */
@Injectable()
export class IpThrottlerGuard extends ThrottlerGuard {
  protected async getTracker(req: Record<string, any>): Promise<string> {
    return getClientIp(req as any) || req.ip;
  }
}
