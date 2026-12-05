import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { PixPaymentStatus } from '@prisma/client';
import { isEntitled } from '../entitlement';
import {
  isPrepaidProvider,
  PRO_PERIOD_DAYS,
  PRO_PRICE_UNITS,
  type SubscriptionSnapshot,
  unitsToCents,
} from '../crypto/crypto-rules';

/*
 * Regras PURAS do Pix via Vai de Cripto. Sem Prisma, sem rede — o que decide
 * crédito, preço e assinatura precisa ser testável com um JSON na mão
 * (`pix-rules.spec.ts`).
 */

/**
 * Mesmo produto do USDC: 30 dias de PRO por US$ 100 (recebidos em USDT). Não
 * pode ficar abaixo de US$ 100: é o mínimo de compra da Vai de Cripto (422
 * MIN_LIMIT). A cobrança grava `amountUsdCents`; crédito e comissão usam o
 * valor gravado, então cobrança aberta antes de uma troca de preço vale o dela.
 */
export const PIX_PERIOD_DAYS = PRO_PERIOD_DAYS;
export const PIX_PRICE_USD_CENTS = unitsToCents(PRO_PRICE_UNITS);

/**
 * Faixa aceitável de reais por USDT. Fora dela a cotação está quebrada (ou
 * veio invertida): recusar é mais seguro que cobrar R$ 0,90 ou R$ 900.
 */
export const MIN_USD_BRL = 2;
export const MAX_USD_BRL = 20;

// ─── Cotação ──────────────────────────────────────────────────────────────────

/**
 * Cotação em milionésimos ("5.9136" → 5913600). Inteiro de propósito: a conta
 * do preço não passa por float, que arredonda centavo para o lado errado.
 */
export function parseRateMicros(value: string | number): number {
  const text = String(value).trim();
  const m = /^(\d{1,3})(?:\.(\d{1,10}))?$/.exec(text);
  if (!m) throw new Error(`Invalid BRL/USDT rate "${text}".`);
  const frac = (m[2] ?? '').padEnd(6, '0');
  // Arredonda a 7ª casa em diante (meio para cima).
  let micros = Number(m[1]) * 1_000_000 + Number(frac.slice(0, 6));
  if (frac.length > 6 && Number(frac[6]) >= 5) micros += 1;
  if (micros < MIN_USD_BRL * 1_000_000 || micros > MAX_USD_BRL * 1_000_000) {
    throw new Error(`BRL/USDT rate ${text} is out of range.`);
  }
  return micros;
}

/** 5913600 → "5.913600". É o texto gravado na cobrança. */
export function formatRateMicros(micros: number): string {
  return `${Math.floor(micros / 1_000_000)}.${String(micros % 1_000_000).padStart(6, '0')}`;
}

/** US$ → R$ em centavos, arredondando para CIMA (nunca recebe menos que o preço). */
export function usdToBrlCents(usdCents: number, rateMicros: number): number {
  const product = BigInt(usdCents) * BigInt(rateMicros);
  const million = BigInt(1_000_000);
  const cents =
    product / million +
    (product % million === BigInt(0) ? BigInt(0) : BigInt(1));
  return Number(cents);
}

/**
 * Folga aceita entre o valor cotado e o necessário. A cotação pede o valor em
 * reais ANTES de sabermos o preço; se o preço daquele valor pedir só um pouco
 * menos, aceitamos em vez de cotar de novo (a trava dura ~20 s).
 */
export const QUOTE_SLACK_CENTS = 50;

/**
 * Dado o valor cotado e o preço que veio, decide: aceitar (`null`) ou cotar
 * de novo com o valor que garante `PIX_PRICE_USD_CENTS` (US$ 100). Nunca
 * aceita valor que renda menos que isso.
 */
export function nextQuoteAmount(
  quotedCents: number,
  rateMicros: number,
): number | null {
  const need = usdToBrlCents(PIX_PRICE_USD_CENTS, rateMicros);
  if (need <= quotedCents && quotedCents - need <= QUOTE_SLACK_CENTS) {
    return null;
  }
  return need;
}

/** "271.61" / "5000.00000000" / 271.61 → centavos. `null` se não for valor. */
export function parseBrlCents(value: unknown): number | null {
  const text = typeof value === 'number' ? value.toFixed(2) : value;
  if (typeof text !== 'string') return null;
  const m = /^(\d{1,9})(?:\.(\d+))?$/.exec(text.trim());
  if (!m) return null;
  const frac = (m[2] ?? '').padEnd(3, '0');
  let cents = Number(m[1]) * 100 + Number(frac.slice(0, 2));
  if (Number(frac[2]) >= 5) cents += 1;
  return cents;
}

/** Valor informado confere com o QR? Campo ausente não reprova. */
export function amountMatches(
  expectedCents: number,
  reported: unknown,
): boolean {
  if (reported === undefined || reported === null) return true;
  return parseBrlCents(reported) === expectedCents;
}

// ─── Status da Vai de Cripto → o que fazer ────────────────────────────────────

export type PixAction = 'WAIT' | 'CREDIT' | 'EXPIRE' | 'FAIL' | 'REFUND';

/**
 * Status da parcela Pix (e da ordem) → ação. O PRO sai no `RECEIVED` da
 * parcela (decisão do usuário): o Pix caiu lá, o USDT vem depois. A ordem
 * `DONE` também credita, caso a parcela atrase em relação à ordem.
 *
 * `REFUNDED` não está documentado; se um dia aparecer, corta o PRO. Status
 * desconhecido = esperar: nunca credita nem descarta por um valor que não
 * conhecemos.
 */
export function pixAction(
  intentStatus: string | null,
  orderStatus: string | null = null,
): PixAction {
  const intent = intentStatus?.toUpperCase() ?? null;
  const order = orderStatus?.toUpperCase() ?? null;
  if (intent === 'REFUNDED' || order === 'REFUNDED') return 'REFUND';
  if (intent === 'RECEIVED' || order === 'DONE') return 'CREDIT';
  switch (intent) {
    case 'EXPIRED':
    case 'CANCELED':
    case 'CANCELLED':
      return 'EXPIRE';
    case 'FAILED':
      return 'FAIL';
    default:
      return 'WAIT';
  }
}

/** Status de parcela documentados (o resto vira log, para aprendermos a lista). */
export const KNOWN_INTENT_STATUSES = new Set([
  'CREATING',
  'PENDING',
  'RECEIVED',
  'FAILED',
  'EXPIRED',
  'CANCELED',
]);

export type PixTransition =
  | 'credit'
  | 'revoke'
  | 'mark_refunded'
  | 'expire'
  | 'fail'
  | 'none';

/**
 * Próximo passo dado o estado local e o que a Vai de Cripto disse.
 *
 * - Credita a partir de PENDING, EXPIRED e FAILED: o QR vencido localmente
 *   que depois aparece pago é dinheiro recebido — não pode ficar sem acesso.
 * - CONFIRMED nunca volta para trás; só sai por estorno (`revoke`).
 * - REFUNDED é terminal.
 */
export function pixTransition(
  local: PixPaymentStatus,
  action: PixAction,
): PixTransition {
  if (local === PixPaymentStatus.REFUNDED) return 'none';
  if (local === PixPaymentStatus.CONFIRMED) {
    return action === 'REFUND' ? 'revoke' : 'none';
  }
  switch (action) {
    case 'CREDIT':
      return 'credit';
    case 'REFUND':
      return 'mark_refunded';
    case 'EXPIRE':
      return local === PixPaymentStatus.PENDING ? 'expire' : 'none';
    case 'FAIL':
      return local === PixPaymentStatus.PENDING ? 'fail' : 'none';
    default:
      return 'none';
  }
}

const MSG_UNAVAILABLE =
  'Pix is temporarily unavailable. Try again in a few minutes.';

/**
 * Recusa da Vai de Cripto → mensagem para o usuário. `transient` = falha
 * nossa/deles, não do pagador (vira 503); o resto é 400. A doc não lista
 * códigos de erro, então a decisão é só pelo HTTP.
 */
export function pixRefusal(e: { httpStatus: number | null }): {
  transient: boolean;
  message: string;
} {
  const s = e.httpStatus;
  // null = timeout/rede; 401/403 = credencial nossa; 429/5xx = deles.
  if (s === null || s === 401 || s === 403 || s === 429 || s >= 500) {
    return { transient: true, message: MSG_UNAVAILABLE };
  }
  return {
    transient: false,
    message:
      "We couldn't create the Pix payment. Try again, or pay by card or USDC instead.",
  };
}

// ─── Webhook ──────────────────────────────────────────────────────────────────

/**
 * Confere a assinatura do webhook e devolve QUAL montagem bateu (para o log),
 * ou `null`.
 *
 * Na prática a Vai de Cripto manda `X-Webhook-Signature` + `X-Webhook-Timestamp`
 * (a doc fala só em `Signature` = HMAC-SHA256 do corpo). Sem a montagem exata
 * documentada, aceitamos o HMAC-SHA256 com o NOSSO secret sobre: o corpo cru,
 * `timestamp.corpo` ou `timestamp+corpo`; em hex ou base64; com ou sem prefixo
 * (`sha256=`, `v1=`) ou no formato `t=…,v1=…`. Todas exigem o secret, então
 * aceitar mais de uma não abre brecha. Replay não é risco: o webhook só
 * dispara a consulta oficial na API.
 *
 * Comparação em tempo constante sobre o hash, sem curto-circuito.
 */
export function matchSignature(
  rawBody: Buffer,
  header: string | undefined,
  secret: string,
  timestamp?: string,
): string | null {
  if (!header?.trim()) return null;
  let given = header.trim();
  let ts = timestamp?.trim() || undefined;
  // `t=123,v1=abc` (estilo Stripe).
  const parts = Object.fromEntries(
    given
      .split(',')
      .map((p) => p.trim().split('='))
      .filter((kv) => kv.length === 2)
      .map(([k, v]) => [k.toLowerCase(), v]),
  );
  if (parts.v1) {
    given = parts.v1;
    ts ??= parts.t;
  }
  given = given.replace(/^(sha256|v1)=/i, '');

  const payloads: [string, Buffer][] = [['corpo', rawBody]];
  if (ts) {
    payloads.push(
      ['ts.corpo', Buffer.concat([Buffer.from(`${ts}.`), rawBody])],
      ['ts+corpo', Buffer.concat([Buffer.from(ts), rawBody])],
    );
  }
  const digest = (s: string) => createHash('sha256').update(s).digest();
  const givenLower = digest(given.toLowerCase());
  const givenRaw = digest(given);
  let hit: string | null = null;
  for (const [label, payload] of payloads) {
    const mac = createHmac('sha256', secret).update(payload).digest();
    const hex = timingSafeEqual(givenLower, digest(mac.toString('hex')));
    const b64 = timingSafeEqual(givenRaw, digest(mac.toString('base64')));
    if (!hit && hex) hit = `${label}/hex`;
    if (!hit && b64) hit = `${label}/base64`;
  }
  return hit;
}

/**
 * Referências que o webhook pode trazer. O formato do `OTC_TRANSFER_COMPLETED`
 * não está documentado: procura `external_id` (o NOSSO id) e o id da ordem no
 * topo e em `data`/`order`/`payload`. O evento só antecipa a consulta oficial.
 */
export function webhookRefs(body: unknown): {
  externalIds: string[];
  orderIds: string[];
} {
  const top = (body ?? {}) as Record<string, unknown>;
  const scopes = [top, top.data, top.order, top.payload].filter(
    (s): s is Record<string, unknown> => !!s && typeof s === 'object',
  );
  const pick = (keys: string[]) => [
    ...new Set(
      scopes
        .flatMap((s) => keys.map((k) => s[k]))
        .filter(
          (v): v is string =>
            typeof v === 'string' && v.length > 0 && v.length <= 100,
        ),
    ),
  ];
  return {
    externalIds: pick(['external_id', 'externalId', 'payment_id']).slice(0, 4),
    orderIds: pick(['order_id', 'orderId', 'id']).slice(0, 4),
  };
}

// ─── Estorno ──────────────────────────────────────────────────────────────────

/**
 * Novo fim de período depois de estornar UM pagamento Pix: tira os dias dele.
 * Se o resultado já passou, o acesso acaba agora.
 *
 * `null` = não mexe sozinho: sem assinatura, ou o usuário já migrou para o
 * cartão (o período é do Stripe e a próxima renovação regravaria). Fica para o
 * admin.
 */
export function revokedPeriodEnd(
  sub: SubscriptionSnapshot | null,
  periodDays: number,
  now: Date,
): Date | null {
  if (!sub || !isPrepaidProvider(sub.provider) || !sub.currentPeriodEnd) {
    return null;
  }
  if (!isEntitled(sub, now)) return sub.currentPeriodEnd;
  const end = new Date(
    sub.currentPeriodEnd.getTime() - periodDays * 24 * 60 * 60 * 1000,
  );
  return end > now ? end : now;
}
