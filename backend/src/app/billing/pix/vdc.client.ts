import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

const DEFAULT_BASE_URL = 'https://core.westeagle.com.br';
const REQUEST_TIMEOUT_MS = 15_000;
/** Renova o token um pouco antes de vencer (relógio e latência). */
const TOKEN_MARGIN_MS = 60_000;

/** Erro da API da Vai de Cripto (WestEagle), com o que a regra precisa. */
export class VdcError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number | null,
    readonly code: string | null = null,
    readonly retryAfterSec: number | null = null,
  ) {
    super(message);
    this.name = 'VdcError';
  }

  /**
   * A operação PODE ter acontecido do lado de lá (timeout, 5xx). Num POST,
   * nunca repita às cegas: a API não tem chave de idempotência (o
   * `external_id` só serve para conciliar depois).
   */
  get outcomeUnknown(): boolean {
    if (this.httpStatus === null) return true;
    if (this.httpStatus === 503) return this.retryAfterSec === null;
    return [500, 502, 504].includes(this.httpStatus);
  }
}

export interface VdcQuote {
  quoteId: string;
  /** Reais por USDT, com o spread deles. */
  price: number;
  lockSeconds: number;
}

export interface VdcOrder {
  id: string;
  external_id?: string;
  status: string;
  total_usdt?: number | string;
  total?: number | string;
  hash?: string | null;
  scan_link?: string | null;
}

/** Uma parcela Pix da ordem. Usamos sempre 1 parcela. */
export interface VdcIntent {
  uuid?: string;
  intent_uuid?: string;
  /** CREATING → PENDING → RECEIVED; ou FAILED / EXPIRED / CANCELED. */
  status: string;
  amount_brl?: string | number;
  expires_at?: string | null;
  qr_code?: string | null;
  pix_txid?: string | null;
  create_attempts?: number;
  create_error?: string | null;
}

export interface VdcPayment {
  order_id?: string;
  intents: VdcIntent[];
}

interface TokenResponse {
  access_token: string;
  expires_in?: number;
}

/**
 * Cliente da API OTC da Vai de Cripto (on-ramp BRL → USDT na Solana).
 *
 * Fluxo: `price` (cotação travada por ~20 s) → `buy` (ordem, com nosso
 * `external_id`) → `payment/create` (gera a parcela Pix) → `payment` (consulta
 * até sair o QR e, depois, até virar RECEIVED). O USDT cai na carteira
 * cadastrada no painel deles; o `buy` não recebe endereço.
 *
 * Token Bearer de ~30 min, guardado em memória por instância e reaproveitado,
 * como a doc pede ("não autentique a cada request").
 */
@Injectable()
export class VdcClient {
  private readonly logger = new Logger(VdcClient.name);
  private token: { value: string; expiresAt: number } | null = null;
  private login: Promise<string> | null = null;

  constructor(private readonly config: ConfigService) {}

  get configured(): boolean {
    return !!(this.apiKey && this.apiSecret);
  }

  private get baseUrl(): string {
    return (
      this.config.get<string>('VDC_API_URL')?.trim().replace(/\/+$/, '') ||
      DEFAULT_BASE_URL
    );
  }

  private get apiKey(): string | undefined {
    return this.config.get<string>('VDC_API_KEY')?.trim() || undefined;
  }

  private get apiSecret(): string | undefined {
    return this.config.get<string>('VDC_API_SECRET')?.trim() || undefined;
  }

  /** `amountCents` em centavos de real; a API recebe reais. */
  async quote(amountCents: number): Promise<VdcQuote> {
    const res = await this.call<VdcQuote>('POST', '/api/on-ramp/price', {
      amount: amountCents / 100,
    });
    if (!res?.quoteId || typeof res.price !== 'number') {
      throw new VdcError('Quote response without quoteId/price.', 200);
    }
    return res;
  }

  async buy(quoteId: string, externalId: string): Promise<VdcOrder> {
    const res = await this.call<VdcOrder>('POST', '/api/on-ramp/buy', {
      quoteId,
      external_id: externalId,
    });
    if (!res?.id) throw new VdcError('Buy response without order id.', 200);
    return res;
  }

  /** Gera a parcela Pix (assíncrono do lado de lá: o QR sai em instantes). */
  async createPayment(orderId: string, paymentId: string): Promise<void> {
    await this.call('POST', '/api/on-ramp/payment/create', {
      order_id: orderId,
      payment_id: paymentId,
      installments: 1,
      remainder_strategy: 'LAST',
    });
  }

  async payment(orderId: string, paymentId: string): Promise<VdcPayment> {
    const qs = `order_id=${encodeURIComponent(orderId)}&payment_id=${encodeURIComponent(paymentId)}`;
    const res = await this.call<VdcPayment>(
      'GET',
      `/api/on-ramp/payment?${qs}`,
    );
    if (!res || !Array.isArray(res.intents)) {
      throw new VdcError('Payment response without intents.', 200);
    }
    return res;
  }

  /** Refaz a geração de parcelas que falharam. */
  async retryPayment(intentUuid: string): Promise<void> {
    await this.call(
      'POST',
      `/api/on-ramp/payment/${encodeURIComponent(intentUuid)}/retry`,
    );
  }

  async order(orderId: string): Promise<VdcOrder> {
    const res = await this.call<VdcOrder>(
      'GET',
      `/api/on-ramp/order/${encodeURIComponent(orderId)}`,
    );
    if (!res || typeof res.status !== 'string') {
      throw new VdcError('Order response without status.', 200);
    }
    return res;
  }

  // ─── HTTP ───────────────────────────────────────────────────────────────────

  /**
   * Chamada autenticada. 401 = token vencido do lado de lá: autentica de novo
   * e repete UMA vez (a doc pede exatamente isso). Seguro no POST: 401 quer
   * dizer que a requisição não foi processada.
   */
  private async call<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<T> {
    // Login fora do try: credencial errada (401 no login) não vira 2º login.
    const token = await this.accessToken();
    try {
      return (await this.fetchJson(method, path, body, token)) as T;
    } catch (err) {
      if (!(err instanceof VdcError) || err.httpStatus !== 401) throw err;
      this.token = null;
      return (await this.fetchJson(
        method,
        path,
        body,
        await this.accessToken(),
      )) as T;
    }
  }

  /** Um login por vez por instância; quem chega durante ele espera o mesmo. */
  private async accessToken(): Promise<string> {
    if (this.token && Date.now() < this.token.expiresAt)
      return this.token.value;
    if (!this.configured) {
      throw new VdcError('Vai de Cripto credentials are not configured.', null);
    }
    this.login ??= this.fetchJson('POST', '/api/auth', {
      key: this.apiKey,
      secret: this.apiSecret,
    })
      .then((raw) => {
        const r = raw as TokenResponse;
        if (!r?.access_token) {
          throw new VdcError('Auth response without access_token.', 200);
        }
        const ttlMs = Math.max(
          (r.expires_in ?? 1800) * 1000 - TOKEN_MARGIN_MS,
          30_000,
        );
        this.token = { value: r.access_token, expiresAt: Date.now() + ttlMs };
        return r.access_token;
      })
      .finally(() => {
        this.login = null;
      });
    return this.login;
  }

  private async fetchJson(
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    token?: string,
  ): Promise<unknown> {
    const route = path.split('?')[0];
    let res: Response;
    try {
      res = await fetch(this.baseUrl + path, {
        method,
        headers: {
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      // Timeout ou rede: o POST pode ter chegado lá.
      throw new VdcError(
        `VdC ${method} ${route} failed: ${(err as Error).message}`,
        null,
      );
    }

    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (res.ok) return json;

    // Erro: `{ message, status, code }` (visto no 401 do /api/auth).
    const flat = (json ?? {}) as Record<string, unknown>;
    const str = (v: unknown) =>
      typeof v === 'string' && v ? v.slice(0, 200) : null;
    const retryAfter = Number(res.headers.get('retry-after'));
    const err = new VdcError(
      str(flat.message) ?? str(flat.error) ?? `HTTP ${res.status}`,
      res.status,
      str(flat.code) ??
        (typeof flat.code === 'number' ? String(flat.code) : null),
      Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null,
    );
    // Não mandamos dado pessoal a eles, então a mensagem pode ir para o log.
    this.logger.warn(
      `VdC ${method} ${route} → ${res.status} ${err.code ?? ''} ${err.message}`,
    );
    throw err;
  }
}
