import { createPrivateKey, randomUUID, sign as cryptoSign, constants, KeyObject } from 'crypto';
import { request } from 'https';
import { GmgnChain } from './gmgn-metrics';

/*
 * Cliente mínimo da OpenAPI da GMGN — só as 3 leituras de portfólio que o
 * coletor usa (profits, stats, holdings). Substitui o `gmgn-cli`: nada de
 * subprocesso nem pacote global na imagem.
 *
 * Autenticação (mesma do gmgn-cli 1.7.2):
 *  - toda chamada: header X-APIKEY + query `timestamp` (s, ±5 s no servidor) e
 *    `client_id` (UUID, replay recusado em 7 s);
 *  - holdings é rota "assinada": X-Signature = assinatura de
 *    `{path}:{query ordenada}:{corpo}:{timestamp}` com a chave privada
 *    (Ed25519 ou RSA-PSS/SHA-256).
 *
 * Só IPv4 (a GMGN não aceita IPv6) e timeout em toda chamada.
 */

const HOST = 'openapi.gmgn.ai';
const TIMEOUT_MS = 60_000;
const MAX_BODY = 20 * 1024 * 1024;

export class GmgnError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly apiError: string | null = null,
    /** Unix (s) em que o limite de requisições zera, se a GMGN disse. */
    readonly resetAt: number | null = null,
  ) {
    super(message);
  }
  get rateLimited(): boolean {
    return (
      this.status === 429 ||
      this.apiError === 'RATE_LIMIT_EXCEEDED' ||
      this.apiError === 'RATE_LIMIT_BANNED'
    );
  }
  get planRequired(): boolean {
    return this.apiError === 'PLAN_UPGRADE_REQUIRED' || /PLAN_UPGRADE_REQUIRED/.test(this.message);
  }
}

type Query = Record<string, string | number | string[]>;

export interface HttpResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}
export type HttpFn = (opts: {
  method: 'GET' | 'POST';
  path: string;
  headers: Record<string, string>;
  body: string | null;
}) => Promise<HttpResponse>;

/** HTTPS só IPv4, com timeout e teto de corpo. */
export const httpsIpv4: HttpFn = ({ method, path, headers, body }) =>
  new Promise((resolve, reject) => {
    const req = request(
      { host: HOST, method, path, headers, family: 4, timeout: TIMEOUT_MS },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > MAX_BODY) {
            req.destroy(new Error('resposta da GMGN acima do teto'));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error(`timeout de ${TIMEOUT_MS / 1000}s`)));
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });

/** URLSearchParams na ordem dada (array = chave repetida), como o gmgn-cli. */
function buildQuery(q: Query): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) {
    if (Array.isArray(v)) for (const x of v) p.append(k, x);
    else p.set(k, String(v));
  }
  return p.toString();
}

/** `{path}:{query ordenada por chave (arrays por valor)}:{corpo}:{timestamp}` */
export function signatureMessage(path: string, q: Query, body: string, timestamp: number): string {
  const qs = Object.keys(q)
    .sort()
    .flatMap((k) => {
      const ek = encodeURIComponent(k);
      const v = q[k];
      if (Array.isArray(v)) return [...v].sort().map((x) => `${ek}=${encodeURIComponent(x)}`);
      return [`${ek}=${encodeURIComponent(String(v))}`];
    })
    .join('&');
  return `${path}:${qs}:${body}:${timestamp}`;
}

export function signWith(key: KeyObject, message: string): string {
  const msg = Buffer.from(message, 'utf8');
  if (key.asymmetricKeyType === 'ed25519') return cryptoSign(null, msg, key).toString('base64');
  if (key.asymmetricKeyType === 'rsa') {
    return cryptoSign('sha256', msg, {
      key,
      padding: constants.RSA_PKCS1_PSS_PADDING,
      saltLength: 32,
    }).toString('base64');
  }
  throw new Error(`Tipo de chave da GMGN não suportado: ${key.asymmetricKeyType}`);
}

export class GmgnClient {
  private readonly key: KeyObject | null;

  constructor(
    private readonly apiKey: string,
    privateKeyPem: string | null,
    private readonly http: HttpFn = httpsIpv4,
    private readonly now: () => number = Date.now,
  ) {
    // .env de uma linha só costuma trazer o PEM com "\n" literal
    this.key = privateKeyPem ? createPrivateKey(privateKeyPem.replace(/\\n/g, '\n')) : null;
  }

  /** Lote de até 100 wallets, 30 dias. */
  walletProfits(chain: GmgnChain, wallets: string[]): Promise<unknown> {
    return this.call('POST', '/v1/user/wallet_profits', {}, { chain, period: '30d', wallet_addresses: wallets });
  }

  walletStats(chain: GmgnChain, wallet: string): Promise<unknown> {
    return this.call('GET', '/v1/user/wallet_stats', { chain, wallet_address: [wallet], period: '30d' });
  }

  /** Posições com trade nos últimos 30 dias, abertas e fechadas, até 50. */
  walletHoldings(chain: GmgnChain, wallet: string): Promise<unknown> {
    return this.call(
      'GET',
      '/v1/user/wallet_holdings',
      {
        chain,
        wallet_address: wallet,
        limit: 50,
        order_by: 'last_active_timestamp',
        direction: 'desc',
        hide_abnormal: 'false',
        hide_airdrop: 'true',
        hide_closed: 'false',
        tx30d: 'true',
      },
      null,
      true,
    );
  }

  private async call(
    method: 'GET' | 'POST',
    path: string,
    extra: Query,
    body: unknown = null,
    signed = false,
  ): Promise<unknown> {
    const timestamp = Math.floor(this.now() / 1000);
    const q: Query = { ...extra, timestamp, client_id: randomUUID() };
    const bodyStr = body === null || body === undefined ? null : JSON.stringify(body);
    const headers: Record<string, string> = {
      'X-APIKEY': this.apiKey,
      'Content-Type': 'application/json',
      'User-Agent': 'deepalpha-leaderboard/1',
    };
    if (signed) {
      if (!this.key) {
        throw new GmgnError('GMGN_PRIVATE_KEY ausente: holdings exige rota assinada', 0, null, null);
      }
      headers['X-Signature'] = signWith(this.key, signatureMessage(path, q, bodyStr ?? '', timestamp));
    }
    const res = await this.http({ method, path: `${path}?${buildQuery(q)}`, headers, body: bodyStr });
    const reset = Number.parseInt(String(res.headers['x-ratelimit-reset'] ?? ''), 10);
    const resetAt = Number.isFinite(reset) && reset > 0 ? reset : null;
    let json: any;
    try {
      json = JSON.parse(res.body);
    } catch {
      throw new GmgnError(`${method} ${path}: HTTP ${res.status} (resposta não é JSON)`, res.status, null, resetAt);
    }
    if (json?.code !== 0) {
      const apiError = typeof json?.error === 'string' ? json.error : null;
      const msg = String(json?.message ?? json?.error ?? 'erro').slice(0, 200);
      throw new GmgnError(`${method} ${path}: HTTP ${res.status} ${apiError ?? ''} ${msg}`.trim(), res.status, apiError, resetAt);
    }
    return json.data;
  }
}
