import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Interval } from '@nestjs/schedule';
import {
  BillingProvider,
  type PixPayment,
  PixPaymentStatus,
  Plan,
  Prisma,
  SubscriptionStatus,
} from '@prisma/client';
import QRCode from 'qrcode';
import { PrismaService } from '../../../prisma/prisma.service';
import { AffiliatesService } from '../../affiliates/affiliates.service';
import { cryptoBlockReason, nextCryptoPeriodEnd } from '../crypto/crypto-rules';
import { PaymentLedgerService } from '../ledger/payment-ledger.service';
import { PLAN_CHANGED_EVENT, type PlanChangedEvent } from '../plan-events';
import {
  amountMatches,
  formatRateMicros,
  KNOWN_INTENT_STATUSES,
  nextQuoteAmount,
  parseRateMicros,
  PIX_PERIOD_DAYS,
  PIX_PRICE_USD_CENTS,
  type PixAction,
  pixAction,
  pixRefusal,
  pixTransition,
  matchSignature,
  revokedPeriodEnd,
  usdToBrlCents,
  webhookRefs,
} from './pix-rules';
import {
  VdcClient,
  VdcError,
  type VdcIntent,
  type VdcOrder,
} from './vdc.client';

/**
 * Webhook da Vai de Cripto sem cobrança do PRO: o depósito via Pix (`onramp`)
 * confere se é dele. Listener devolve `true` quando reconheceu o evento.
 */
export const PIX_WEBHOOK_UNMATCHED_EVENT = 'pix.webhook.unmatched';

const SWEEP_MS = 60_000;
/** Cobranças consultadas por ciclo (cada uma = 1 ou 2 chamadas à API). */
const CHECK_PER_SWEEP = 20;
/** Cobrança recente é consultada todo ciclo; depois disso, espaçada. */
const HOT_MS = 2 * 60 * 60 * 1000;
const COLD_RECHECK_MS = 15 * 60 * 1000;
/** Sem resposta definitiva depois disto, vence localmente. */
const GIVE_UP_MS = 48 * 60 * 60 * 1000;
/**
 * Pagos recentes continuam sendo consultados: a cada 15 min até o USDT sair
 * (hash da ordem DONE), depois a cada 6 h por uma semana, atrás de estorno.
 */
const PAID_WATCH_MS = 7 * 24 * 60 * 60 * 1000;
const PAID_RECHECK_MS = 6 * 60 * 60 * 1000;
/** Cobrança gravada sem ordem (o processo caiu no meio da criação). */
const ORPHAN_MS = 10 * 60 * 1000;
/** Cobranças abertas por usuário na última hora. Cada uma é uma ordem OTC. */
const MAX_OPEN_PER_USER = 3;
const OPEN_WINDOW_MS = 60 * 60 * 1000;
/** Cotações por cobrança: com o preço em cache, a 1ª quase sempre basta. */
const MAX_QUOTES = 3;
/** Preço guardado para a estimativa do botão e para a 1ª cotação. */
const PRICE_TTL_MS = 5 * 60 * 1000;
/** Até esta idade o preço ainda é EXIBIDO (renovando em segundo plano). */
const DISPLAY_PRICE_MAX_AGE_MS = 60 * 60 * 1000;
/** Quanto o `options` espera por uma cotação antes de responder sem valor. */
const OPTIONS_WAIT_MS = 1_500;
/** 1ª estimativa sem preço em cache (R$ por USDT); a cotação corrige. */
const FALLBACK_PRICE_MICROS = 6_000_000;
/** O QR é gerado em segundo plano: a criação espera até ~5 s por ele. */
const QR_WAIT_STEPS_MS = [500, 1_000, 1_500, 2_000];
/** Sem QR ainda, o GET do front consulta a API no máximo neste intervalo. */
const QR_REFRESH_MS = 2_000;
/** Tentativas de gerar o QR (contador da Vai de Cripto) antes de desistir. */
const MAX_QR_ATTEMPTS = 3;

const CREDITABLE = [
  PixPaymentStatus.PENDING,
  PixPaymentStatus.EXPIRED,
  PixPaymentStatus.FAILED,
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface PixPaymentView {
  id: string;
  status: PixPaymentStatus;
  amountBrlCents: number;
  amountUsdCents: number;
  /** Reais por USDT da cotação aceita ("5.913600"). */
  fxRate: string;
  periodDays: number;
  /** Só enquanto dá para pagar; ausente enquanto o QR é gerado. */
  qrCopyPaste: string | null;
  /** SVG em data URL (gerado aqui: o navegador não busca imagem de terceiro). */
  qrImage: string | null;
  expiresAt: string | null;
  confirmedAt: string | null;
}

/**
 * Pré-pago em Pix pela Vai de Cripto: o usuário paga um QR em reais e a
 * Vai de Cripto nos manda USDT na Solana (on-ramp OTC). 30 dias de PRO pelo
 * equivalente a US$ 100 na cotação DELES (o usuário paga o spread); não renova,
 * como o USDC.
 *
 * Quem decide se pagou é a consulta da parcela Pix — nunca o corpo do webhook.
 * O webhook só antecipa a consulta; a varredura periódica é o caminho
 * garantido. Os dois chegam na MESMA máquina de estados (`pixTransition`),
 * idempotente: a cobrança só sai de cada estado uma vez (`updateMany`
 * condicional), então webhook + varredura + outra instância processando a
 * mesma ordem não creditam duas vezes.
 */
@Injectable()
export class PixPaymentsService {
  private readonly logger = new Logger(PixPaymentsService.name);
  private sweeping = false;
  /** Último preço visto (por instância): estimativa e 1ª cotação. */
  private price: { micros: number; at: number } | null = null;
  /** Espera entre consultas do QR (substituível nos testes). */
  private delay = sleep;
  /** Cotação de exibição em andamento (evita cotações paralelas). */
  private estimating: Promise<number> | null = null;
  /** Montagem da assinatura do webhook já registrada no log (1× por instância). */
  private loggedScheme = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly vdc: VdcClient,
    private readonly affiliates: AffiliatesService,
    private readonly events: EventEmitter2,
    private readonly ledger: PaymentLedgerService,
  ) {}

  // ─── Oferta e cobrança ──────────────────────────────────────────────────────

  /** O front decide se mostra o botão e qual valor em reais exibir. */
  async options() {
    if (!this.vdc.configured) {
      return { enabled: false, periodDays: PIX_PERIOD_DAYS };
    }
    // Sem cotação o botão aparece sem valor; a criação explica o erro.
    const micros = await this.displayPrice().catch(() => null);
    const quoteBrlCents =
      micros === null ? null : usdToBrlCents(PIX_PRICE_USD_CENTS, micros);
    return {
      enabled: true,
      periodDays: PIX_PERIOD_DAYS,
      amountUsdCents: PIX_PRICE_USD_CENTS,
      quoteBrlCents,
    };
  }

  async create(userId: string): Promise<PixPaymentView> {
    if (!this.vdc.configured) {
      throw new BadRequestException('Pix payments are not available.');
    }

    const now = new Date();
    const sub = await this.prisma.subscription.findUnique({
      where: { userId },
    });
    if (cryptoBlockReason(sub, now)) {
      throw new BadRequestException(
        'You have an active card subscription. Cancel it first — your Pix days will start when it ends.',
      );
    }

    const open = await this.prisma.pixPayment.count({
      where: {
        userId,
        status: PixPaymentStatus.PENDING,
        createdAt: { gt: new Date(now.getTime() - OPEN_WINDOW_MS) },
      },
    });
    if (open >= MAX_OPEN_PER_USER) {
      throw new BadRequestException(
        'Too many open Pix payments. Pay one of them or try again in an hour.',
      );
    }

    let quote: { quoteId: string; rateMicros: number; amountCents: number };
    try {
      quote = await this.lockQuote();
    } catch (err) {
      throw this.refusal(err, `cotação (user ${userId})`);
    }

    // Grava ANTES do `buy`: o nosso id vai como `external_id`, então uma ordem
    // com resultado incerto ainda é achável no painel deles.
    const row = await this.prisma.pixPayment.create({
      data: {
        userId,
        amountBrlCents: quote.amountCents,
        amountUsdCents: PIX_PRICE_USD_CENTS,
        fxRate: formatRateMicros(quote.rateMicros),
        fxSource: 'vaidecripto',
        periodDays: PIX_PERIOD_DAYS,
      },
    });

    let order: VdcOrder;
    try {
      order = await this.vdc.buy(quote.quoteId, row.id);
    } catch (err) {
      await this.markFailed(row.id, 'BUY_FAILED');
      throw this.refusal(err, `ordem da cobrança ${row.id}`);
    }
    const usdt = Number(order.total_usdt ?? order.total);
    if (Number.isFinite(usdt) && usdt * 100 < PIX_PRICE_USD_CENTS) {
      this.logger.warn(
        `Pix ${row.id}: ordem ${order.id} rende ${usdt} USDT (< ${PIX_PRICE_USD_CENTS / 100}).`,
      );
    }
    const withOrder = await this.prisma.pixPayment.update({
      where: { id: row.id },
      data: {
        orderId: String(order.id).slice(0, 100),
        usdtAmount:
          order.total_usdt != null
            ? String(order.total_usdt).slice(0, 40)
            : null,
      },
    });

    try {
      await this.vdc.createPayment(String(order.id), row.id);
    } catch (err) {
      if (!(err instanceof VdcError) || !err.outcomeUnknown) {
        await this.markFailed(row.id, 'PAYMENT_CREATE_FAILED');
        throw this.refusal(err, `parcela Pix da cobrança ${row.id}`);
      }
      // Incerto: a parcela pode existir lá. A consulta abaixo (ou o GET do
      // front, ou a varredura) descobre.
      this.logger.warn(
        `Pix ${row.id}: criação da parcela com resultado incerto.`,
      );
    }

    return this.view(await this.waitForQr(withOrder));
  }

  /** Só o dono enxerga — id de outro usuário é 404, não 403. */
  async get(userId: string, id: string): Promise<PixPaymentView> {
    const row = await this.prisma.pixPayment.findFirst({
      where: { id, userId },
    });
    if (!row) throw new NotFoundException('Payment not found.');

    // QR ainda sendo gerado: este GET (consultado a cada poucos segundos pelo
    // front) busca na API, com intervalo mínimo por cobrança.
    if (
      row.status === PixPaymentStatus.PENDING &&
      !row.qrCopyPaste &&
      row.orderId &&
      (!row.checkedAt || Date.now() - row.checkedAt.getTime() > QR_REFRESH_MS)
    ) {
      const fresh = await this.check(row).catch((err: unknown) => {
        this.logger.warn(
          `Pix ${id}: consulta do QR falhou: ${(err as Error).message}`,
        );
        return row;
      });
      return this.view(fresh);
    }
    return this.view(row);
  }

  /**
   * Cota até o valor em reais render `PIX_PRICE_USD_CENTS` (US$ 100) no preço
   * daquele valor. A trava dura ~20 s, então quem chama aceita (`buy`) logo em
   * seguida.
   */
  private async lockQuote() {
    let amountCents = usdToBrlCents(
      PIX_PRICE_USD_CENTS,
      this.freshPrice() ?? FALLBACK_PRICE_MICROS,
    );
    for (let i = 0; i < MAX_QUOTES; i++) {
      const q = await this.vdc.quote(amountCents);
      const rateMicros = parseRateMicros(
        typeof q.price === 'number' ? q.price.toFixed(8) : q.price,
      );
      this.price = { micros: rateMicros, at: Date.now() };
      const next = nextQuoteAmount(amountCents, rateMicros);
      if (next === null) {
        return { quoteId: q.quoteId, rateMicros, amountCents };
      }
      amountCents = next;
    }
    throw new Error('Quote did not settle.');
  }

  private freshPrice(): number | null {
    return this.price && Date.now() - this.price.at < PRICE_TTL_MS
      ? this.price.micros
      : null;
  }

  /**
   * Preço para EXIBIR no botão — nunca segura a página esperando a Vai de
   * Cripto. Preço recente sai na hora; um pouco velho também sai na hora e é
   * renovado em segundo plano (é só exibição: a criação cota de novo). Sem
   * preço utilizável, espera a cotação no máximo `OPTIONS_WAIT_MS`; se não
   * vier, devolve `null` e a cotação continua, aquecendo o cache.
   */
  private async displayPrice(): Promise<number | null> {
    const age = this.price ? Date.now() - this.price.at : Infinity;
    if (this.price && age < PRICE_TTL_MS) return this.price.micros;
    const refresh = this.refreshPrice();
    refresh.catch(() => undefined);
    if (this.price && age < DISPLAY_PRICE_MAX_AGE_MS) return this.price.micros;
    return Promise.race([
      refresh,
      this.delay(OPTIONS_WAIT_MS).then(() => null),
    ]);
  }

  /** Cotação só para o preço (não vira ordem). Uma por vez por instância. */
  private refreshPrice(): Promise<number> {
    this.estimating ??= this.vdc
      .quote(usdToBrlCents(PIX_PRICE_USD_CENTS, FALLBACK_PRICE_MICROS))
      .then((q) => {
        const micros = parseRateMicros(
          typeof q.price === 'number' ? q.price.toFixed(8) : q.price,
        );
        this.price = { micros, at: Date.now() };
        return micros;
      })
      .finally(() => {
        this.estimating = null;
      });
    return this.estimating;
  }

  /** Erro da criação → exceção HTTP com mensagem para o usuário. */
  private refusal(err: unknown, what: string) {
    const status = err instanceof VdcError ? err.httpStatus : null;
    if (status === 401 || status === 403) {
      this.logger.error(
        `Vai de Cripto recusou nossas credenciais (${status}) — conferir VDC_API_KEY/VDC_API_SECRET.`,
      );
    } else if (err instanceof VdcError && err.outcomeUnknown) {
      // A ordem pode ter nascido lá; como o QR nunca foi exibido, ninguém paga.
      this.logger.warn(`Pix: ${what} com resultado incerto.`);
    } else if (!(err instanceof VdcError)) {
      this.logger.error(`Pix: ${what} falhou: ${(err as Error).message}`);
    }
    // Erro que não veio da API (cotação fora da faixa, não convergiu) é nosso.
    const r = pixRefusal({ httpStatus: status });
    return r.transient
      ? new ServiceUnavailableException(r.message)
      : new BadRequestException(r.message);
  }

  private async markFailed(id: string, providerStatus: string) {
    await this.prisma.pixPayment.updateMany({
      where: { id, status: PixPaymentStatus.PENDING },
      data: { status: PixPaymentStatus.FAILED, providerStatus },
    });
  }

  /** Consulta até o QR sair (ou a cobrança sair de PENDING). */
  private async waitForQr(row: PixPayment): Promise<PixPayment> {
    let current = row;
    for (const ms of QR_WAIT_STEPS_MS) {
      await this.delay(ms);
      try {
        current = await this.check(current);
      } catch (err) {
        this.logger.warn(
          `Pix ${row.id}: consulta do QR falhou: ${(err as Error).message}`,
        );
      }
      if (current.qrCopyPaste || current.status !== PixPaymentStatus.PENDING) {
        break;
      }
    }
    return current;
  }

  private async view(p: PixPayment): Promise<PixPaymentView> {
    const payable = p.status === PixPaymentStatus.PENDING && !!p.qrCopyPaste;
    return {
      id: p.id,
      status: p.status,
      amountBrlCents: p.amountBrlCents,
      amountUsdCents: p.amountUsdCents,
      fxRate: p.fxRate,
      periodDays: p.periodDays,
      qrCopyPaste: payable ? p.qrCopyPaste : null,
      // SVG, não PNG: ~1 ms contra ~18 ms (codificar PNG em JS puro), e este
      // GET é consultado a cada poucos segundos enquanto o usuário paga.
      qrImage: payable
        ? `data:image/svg+xml;base64,${Buffer.from(
            await QRCode.toString(p.qrCopyPaste!, {
              type: 'svg',
              errorCorrectionLevel: 'M',
              margin: 1,
            }),
          ).toString('base64')}`
        : null,
      expiresAt: p.expiresAt?.toISOString() ?? null,
      confirmedAt: p.confirmedAt?.toISOString() ?? null,
    };
  }

  // ─── Webhook ────────────────────────────────────────────────────────────────

  /**
   * HMAC-SHA256 com o secret cadastrado no `POST /api/webhooks` (montagens
   * aceitas em `matchSignature`). Sem secret configurado (ou curto), recusa
   * tudo. A 1ª montagem que bater vai para o log, para fixarmos a certa.
   */
  isWebhookAuthorized(
    rawBody: Buffer | undefined,
    signature: string | undefined,
    timestamp?: string,
  ): boolean {
    const secret = this.config.get<string>('VDC_WEBHOOK_SECRET')?.trim();
    if (!secret || secret.length < 16 || !rawBody) return false;
    const scheme = matchSignature(rawBody, signature, secret, timestamp);
    if (scheme && !this.loggedScheme) {
      this.loggedScheme = true;
      this.logger.log(`Webhook Pix: assinatura confere (${scheme}).`);
    }
    return scheme !== null;
  }

  /**
   * Por que um webhook foi recusado, para o log — sem o secret e sem o corpo.
   * O começo da assinatura não revela nada (é um HMAC), mas mostra o formato
   * (`sha256=`, `t=…,v1=…`, hex, base64), que a doc não especifica.
   */
  describeWebhookRejection(
    rawBody: Buffer | undefined,
    signature: string | undefined,
    timestamp: string | undefined,
    headerNames: string[],
  ): string {
    const secret = this.config.get<string>('VDC_WEBHOOK_SECRET')?.trim();
    const sig = signature?.trim();
    return [
      `secret ${secret ? `${secret.length} chars` : 'AUSENTE'}`,
      `corpo ${rawBody ? `${rawBody.length} bytes` : 'AUSENTE'}`,
      `assinatura ${sig ? `${sig.length} chars, "${sig.slice(0, 12)}…"` : 'AUSENTE'}`,
      `timestamp ${timestamp ? `"${timestamp.slice(0, 32)}"` : 'AUSENTE'}`,
      `headers: ${headerNames.join(',')}`,
    ].join(' · ');
  }

  /**
   * Evento já autenticado (`OTC_TRANSFER_COMPLETED`). Só dispara a consulta
   * oficial da cobrança. O formato do corpo não está documentado: sem
   * referência conhecida, loga só as CHAVES (para aprendermos o formato).
   */
  async handleWebhook(body: unknown): Promise<void> {
    const { externalIds, orderIds } = webhookRefs(body);
    const row =
      externalIds.length || orderIds.length
        ? await this.prisma.pixPayment.findFirst({
            where: {
              OR: [{ id: { in: externalIds } }, { orderId: { in: orderIds } }],
            },
          })
        : null;
    if (!row) {
      // Um webhook só na Vai de Cripto: o que não é cobrança do PRO pode ser
      // um depósito via Pix (`onramp`), que responde `true` se for dele.
      const claimed = await this.events.emitAsync(PIX_WEBHOOK_UNMATCHED_EVENT, body).catch(() => []);
      if (claimed.some(Boolean)) return;
      // Só NOMES de campo (de fora e de `data`), nunca valores.
      const obj = (v: unknown) =>
        v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
      const top = obj(body);
      const data = obj(top?.data);
      const keys = top ? Object.keys(top).join(',') : '-';
      const dataKeys = data ? ` · data: ${Object.keys(data).join(',')}` : '';
      this.logger.warn(
        `Webhook Pix sem cobrança conhecida (chaves: ${keys}${dataKeys}).`,
      );
      return;
    }
    await this.check(row);
  }

  // ─── Varredura ──────────────────────────────────────────────────────────────

  /**
   * Caminho garantido de reconciliação. Pendentes recentes todo minuto,
   * antigas a cada 15 min; pagas, até o USDT sair e depois atrás de estorno.
   * Sequencial, com teto por ciclo.
   */
  @Interval(SWEEP_MS)
  async sweep(): Promise<void> {
    if (this.sweeping || !this.vdc.configured) return;
    this.sweeping = true;
    try {
      const now = Date.now();
      const pending = await this.prisma.pixPayment.findMany({
        where: {
          status: PixPaymentStatus.PENDING,
          orderId: { not: null },
          createdAt: { gt: new Date(now - GIVE_UP_MS) },
          OR: [
            { checkedAt: null },
            {
              createdAt: { gt: new Date(now - HOT_MS) },
              checkedAt: { lt: new Date(now - SWEEP_MS + 10_000) },
            },
            { checkedAt: { lt: new Date(now - COLD_RECHECK_MS) } },
          ],
        },
        orderBy: { checkedAt: { sort: 'asc', nulls: 'first' } },
        take: CHECK_PER_SWEEP,
      });
      const paid = await this.prisma.pixPayment.findMany({
        where: {
          status: PixPaymentStatus.CONFIRMED,
          confirmedAt: { gt: new Date(now - PAID_WATCH_MS) },
          OR: [
            { checkedAt: null },
            {
              blockchainTxId: null,
              checkedAt: { lt: new Date(now - COLD_RECHECK_MS) },
            },
            { checkedAt: { lt: new Date(now - PAID_RECHECK_MS) } },
          ],
        },
        orderBy: { checkedAt: { sort: 'asc', nulls: 'first' } },
        take: CHECK_PER_SWEEP,
      });

      for (const row of [...pending, ...paid]) {
        await this.check(row).catch((err: unknown) =>
          this.logger.warn(
            `Pix ${row.id}: consulta falhou: ${(err as Error).message}`,
          ),
        );
      }

      // Gravada e nunca virou ordem (o processo caiu entre o insert e o buy).
      const orphans = await this.prisma.pixPayment.updateMany({
        where: {
          status: PixPaymentStatus.PENDING,
          orderId: null,
          createdAt: { lt: new Date(now - ORPHAN_MS) },
        },
        data: { status: PixPaymentStatus.FAILED, providerStatus: 'NO_ORDER' },
      });
      if (orphans.count > 0) {
        this.logger.error(
          `Pix: ${orphans.count} cobrança(s) sem ordem marcadas FAILED — conferir no painel pelo external_id.`,
        );
      }

      // Nunca houve resposta definitiva: vence aqui. Se aparecer paga depois,
      // o webhook/consulta ainda credita (EXPIRED é creditável).
      await this.prisma.pixPayment.updateMany({
        where: {
          status: PixPaymentStatus.PENDING,
          createdAt: { lt: new Date(now - GIVE_UP_MS) },
        },
        data: { status: PixPaymentStatus.EXPIRED },
      });
    } catch (err) {
      this.logger.error(`Varredura Pix falhou: ${(err as Error).message}`);
    } finally {
      this.sweeping = false;
    }
  }

  // ─── Máquina de estados ─────────────────────────────────────────────────────

  /**
   * Consulta a parcela Pix (e, quando já pago, a ordem, atrás do hash do
   * USDT), grava o que veio e age. Devolve a cobrança atualizada. Erro de rede
   * propaga.
   */
  private async check(row: PixPayment): Promise<PixPayment> {
    if (!row.orderId) return row;
    const payment = await this.vdc.payment(row.orderId, row.id);
    const intent: VdcIntent | null = payment.intents[0] ?? null;
    const intentStatus = intent?.status?.toUpperCase() ?? null;

    let order: VdcOrder | null = null;
    if (
      !row.blockchainTxId &&
      (intentStatus === 'RECEIVED' || row.status === PixPaymentStatus.CONFIRMED)
    ) {
      order = await this.vdc.order(row.orderId);
    }

    if (intentStatus && !KNOWN_INTENT_STATUSES.has(intentStatus)) {
      this.logger.warn(
        `Pix ${row.id}: status de parcela novo "${intentStatus}".`,
      );
    }

    const meta = this.metaFrom(row, intent, order);
    const updated = await this.prisma.pixPayment.update({
      where: { id: row.id },
      data: { ...meta, checkedAt: new Date() },
    });

    // QR que falhou ao ser gerado: pede de novo (a API conta as tentativas).
    if (
      intentStatus === 'FAILED' &&
      !row.qrCopyPaste &&
      (intent?.create_attempts ?? 0) < MAX_QR_ATTEMPTS &&
      intent?.intent_uuid
    ) {
      this.logger.warn(
        `Pix ${row.id}: geração do QR falhou (${intent.create_error ?? '-'}); tentando de novo.`,
      );
      await this.vdc.retryPayment(intent.intent_uuid);
      return updated;
    }

    const action = pixAction(intentStatus, order?.status ?? null);
    if (
      pixTransition(row.status, action) === 'credit' &&
      !amountMatches(row.amountBrlCents, intent?.amount_brl)
    ) {
      // Valor diferente do QR = dinheiro recebido sem crédito automático.
      this.logger.error(
        `Pix ${row.id}: parcela de ${String(intent?.amount_brl)}, QR era ${row.amountBrlCents} centavos — revisar à mão.`,
      );
      return updated;
    }
    await this.apply(updated, action, intentStatus ?? '-');

    // Já pago e o USDT acabou de sair: anexa a transferência ao livro-caixa.
    if (
      row.status === PixPaymentStatus.CONFIRMED &&
      meta.blockchainTxId &&
      meta.blockchainTxId !== row.blockchainTxId
    ) {
      await this.ledger.recordPixPayment({
        userId: row.userId,
        orderId: row.orderId,
        amountUsdCents: row.amountUsdCents,
        blockchainTxId: meta.blockchainTxId,
        paidAt: row.confirmedAt ?? new Date(),
      });
    }
    return (
      (await this.prisma.pixPayment.findUnique({ where: { id: row.id } })) ??
      updated
    );
  }

  private metaFrom(
    row: PixPayment,
    intent: VdcIntent | null,
    order: VdcOrder | null,
  ) {
    const expires = intent?.expires_at ? new Date(intent.expires_at) : null;
    const text = (v: unknown, max: number) =>
      typeof v === 'string' && v ? v.slice(0, max) : undefined;
    return {
      ...(intent?.status ? { providerStatus: intent.status.slice(0, 40) } : {}),
      // O QR de uma cobrança não muda: grava só a primeira vez.
      ...(!row.qrCopyPaste && text(intent?.qr_code, 1000)
        ? { qrCopyPaste: text(intent?.qr_code, 1000) }
        : {}),
      ...(text(intent?.pix_txid, 200)
        ? { pixTxId: text(intent?.pix_txid, 200) }
        : {}),
      ...(text(order?.hash, 200)
        ? { blockchainTxId: text(order?.hash, 200) }
        : {}),
      ...(expires && !Number.isNaN(expires.getTime())
        ? { expiresAt: expires }
        : {}),
    };
  }

  private async apply(
    row: PixPayment,
    action: PixAction,
    reason: string,
  ): Promise<void> {
    const now = new Date();
    switch (pixTransition(row.status, action)) {
      case 'credit':
        await this.credit(row);
        return;
      case 'revoke':
        await this.revoke(row, reason);
        return;
      case 'mark_refunded':
        await this.prisma.pixPayment.updateMany({
          where: { id: row.id, status: { in: CREDITABLE } },
          data: {
            status: PixPaymentStatus.REFUNDED,
            refundedAt: now,
            refundReason: reason,
          },
        });
        return;
      case 'expire':
        await this.prisma.pixPayment.updateMany({
          where: { id: row.id, status: PixPaymentStatus.PENDING },
          data: { status: PixPaymentStatus.EXPIRED },
        });
        return;
      case 'fail':
        await this.prisma.pixPayment.updateMany({
          where: { id: row.id, status: PixPaymentStatus.PENDING },
          data: { status: PixPaymentStatus.FAILED },
        });
        this.logger.error(
          `Pix ${row.id}: parcela FAILED na Vai de Cripto — falar com o suporte deles.`,
        );
        return;
      case 'none':
        return;
    }
  }

  // ─── Crédito e estorno ──────────────────────────────────────────────────────

  /**
   * Marca paga e estende o PRO numa transação Serializable (duas instâncias
   * creditando o MESMO usuário perderiam 30 dias sem ela; no conflito o
   * Postgres aborta uma, que propaga, e a próxima consulta refaz).
   */
  private async credit(row: PixPayment): Promise<boolean> {
    const now = new Date();
    const credited = await this.prisma.$transaction(
      async (tx) => {
        const claimed = await tx.pixPayment.updateMany({
          where: { id: row.id, status: { in: CREDITABLE } },
          data: { status: PixPaymentStatus.CONFIRMED, confirmedAt: now },
        });
        if (claimed.count === 0) return false;

        const sub = await tx.subscription.findUnique({
          where: { userId: row.userId },
        });
        if (cryptoBlockReason(sub, now)) {
          this.logger.error(
            `Pix ${row.id} pago com cartão ativo (user ${row.userId}) — revisar.`,
          );
        }
        const data = {
          plan: Plan.PRO,
          provider: BillingProvider.PIX,
          status: SubscriptionStatus.ACTIVE,
          currentPeriodEnd: nextCryptoPeriodEnd(sub, row.periodDays, now),
          cancelAtPeriodEnd: true,
          canceledAt: null,
          providerSubscriptionId: null,
        };
        await tx.subscription.upsert({
          where: { userId: row.userId },
          create: { userId: row.userId, ...data },
          update: data,
        });
        return true;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
    if (!credited) return false;

    const ref = ledgerRef(row);
    this.logger.log(
      `Pix ${row.id} pago (ordem ${ref}) → PRO para ${row.userId}`,
    );
    this.events.emit(PLAN_CHANGED_EVENT, {
      userId: row.userId,
    } satisfies PlanChangedEvent);
    await this.ledger.recordPixPayment({
      userId: row.userId,
      orderId: ref,
      amountUsdCents: row.amountUsdCents,
      blockchainTxId: row.blockchainTxId,
      paidAt: now,
    });
    await this.affiliates.accrueForInvoice({
      referredUserId: row.userId,
      providerInvoiceId: pixInvoiceId(ref),
      paidAmountCents: row.amountUsdCents,
      currency: 'usd',
    });
    return true;
  }

  /**
   * Estorno de um Pix já creditado: tira os dias DELE do período. Se o usuário
   * já migrou para o cartão, não mexe na assinatura (o Stripe regravaria) —
   * fica para o admin, com log de erro.
   */
  private async revoke(row: PixPayment, reason: string): Promise<boolean> {
    const now = new Date();
    const result = await this.prisma.$transaction(
      async (tx) => {
        const claimed = await tx.pixPayment.updateMany({
          where: { id: row.id, status: PixPaymentStatus.CONFIRMED },
          data: {
            status: PixPaymentStatus.REFUNDED,
            refundedAt: now,
            refundReason: reason,
          },
        });
        if (claimed.count === 0) return null;

        const sub = await tx.subscription.findUnique({
          where: { userId: row.userId },
        });
        const end = revokedPeriodEnd(sub, row.periodDays, now);
        if (end === null) return { touched: false };
        await tx.subscription.update({
          where: { userId: row.userId },
          data: {
            currentPeriodEnd: end,
            ...(end.getTime() <= now.getTime() ? { canceledAt: now } : {}),
          },
        });
        return { touched: true };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
    if (!result) return false;

    this.logger.error(
      result.touched
        ? `Pix ${row.id} estornado (${reason}) — ${row.periodDays} dias de PRO retirados de ${row.userId}.`
        : `Pix ${row.id} estornado (${reason}) mas a assinatura de ${row.userId} não é pré-paga — ajustar à mão.`,
    );
    if (result.touched) {
      this.events.emit(PLAN_CHANGED_EVENT, {
        userId: row.userId,
      } satisfies PlanChangedEvent);
    }
    const ref = ledgerRef(row);
    await this.ledger.markPixRefunded(ref);
    await this.affiliates.reverseForInvoice(pixInvoiceId(ref));
    return true;
  }
}

/** Referência externa da cobrança: a ordem (sempre presente quando paga). */
function ledgerRef(row: PixPayment): string {
  return row.orderId ?? row.id;
}

/** Chave da comissão de afiliado de um Pix (mesma trava do cartão/cripto). */
export function pixInvoiceId(orderId: string): string {
  return `pix:${orderId}`;
}
