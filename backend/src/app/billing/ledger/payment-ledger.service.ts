import { Injectable, Logger } from '@nestjs/common';
import { BillingProvider, Chain, PaymentStatus, Prisma } from '@prisma/client';
import type Stripe from 'stripe';
import { PrismaService } from '../../../prisma/prisma.service';
import { StripeService } from '../stripe.service';
import { asStripeId, epochToDate } from '../stripe-mapping';
import { unitsToCents } from '../crypto/crypto-rules';
import {
  cryptoProviderRef,
  decodeCursor,
  encodeCursor,
  explorerUrl,
  mergeInvoiceStatus,
  pixProviderRef,
  statusAfterRefund,
} from './ledger-rules';

/** Metadata da assinatura que carrega o nosso userId (ver BillingService). */
const USER_ID_KEY = 'deepAlphaUserId';
/** Teto do Sync por execução — o resto entra na próxima. */
const SYNC_MAX_STRIPE = 2_000;

export interface PaymentFilters {
  provider?: BillingProvider;
  status?: PaymentStatus;
  /** Id exato OU trecho do e-mail. */
  user?: string;
  from?: string;
  to?: string;
  cursor?: string;
  limit?: number;
}

export interface PaymentItem {
  id: string;
  paidAt: string;
  provider: BillingProvider;
  status: PaymentStatus;
  amountCents: number;
  refundedCents: number;
  currency: string;
  user: { id: string | null; email: string | null };
  chain: Chain | null;
  txHash: string | null;
  payer: string | null;
  providerRef: string;
  receiptUrl: string | null;
}

/**
 * Livro-caixa: registra TODO pagamento (cartão e cripto) numa tabela só, para
 * a página de pagamentos do admin.
 *
 * Nada aqui pode derrubar a cobrança: os métodos `record*` logam e engolem
 * erro — o pagamento em si (assinatura, crédito de PRO) já aconteceu, e o
 * "Sync" do admin reconcilia o que tiver faltado.
 */
@Injectable()
export class PaymentLedgerService {
  private readonly logger = new Logger(PaymentLedgerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripeService: StripeService,
  ) {}

  // ─── Registro (eventos) ──────────────────────────────────────────────────

  /** Fatura paga ou que falhou (webhook `invoice.paid` / `invoice.payment_failed`). */
  async recordStripeInvoice(
    invoice: Stripe.Invoice,
    userId: string | null,
    outcome: 'PAID' | 'FAILED',
  ): Promise<void> {
    try {
      if (!invoice.id) return;
      const amount =
        outcome === 'PAID' ? invoice.amount_paid : invoice.amount_due;
      // Fatura de valor zero (trial, cupom 100%) não é pagamento.
      if (!amount || amount <= 0) return;

      const key = { provider: BillingProvider.STRIPE, providerRef: invoice.id };
      const existing = await this.prisma.payment.findUnique({
        where: { provider_providerRef: key },
      });
      const status = mergeInvoiceStatus(existing?.status ?? null, outcome);
      const paymentIntentId =
        existing?.paymentIntentId ??
        (outcome === 'PAID' ? await this.paymentIntentFor(invoice.id) : null);
      const paidAt =
        epochToDate(invoice.status_transitions?.paid_at) ??
        epochToDate(invoice.created) ??
        new Date();
      const userEmail = await this.emailFor(userId, invoice.customer_email);
      // Uma fatura já paga não tem o valor sobrescrito por um evento de falha atrasado.
      const keepAmount =
        existing &&
        existing.status !== PaymentStatus.FAILED &&
        outcome === 'FAILED';

      await this.prisma.payment.upsert({
        where: { provider_providerRef: key },
        create: {
          ...key,
          userId,
          userEmail,
          status,
          amountCents: amount,
          currency: invoice.currency ?? 'usd',
          paymentIntentId,
          receiptUrl: invoice.hosted_invoice_url ?? null,
          paidAt,
        },
        update: {
          status,
          ...(keepAmount ? {} : { amountCents: amount, paidAt }),
          ...(paymentIntentId ? { paymentIntentId } : {}),
          ...(invoice.hosted_invoice_url
            ? { receiptUrl: invoice.hosted_invoice_url }
            : {}),
          ...(userId && !existing?.userId ? { userId, userEmail } : {}),
        },
      });
    } catch (err) {
      this.logger.error(
        `Livro-caixa: fatura ${invoice.id} não registrada: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Reembolso (webhook `charge.refunded`). A cobrança só traz a PaymentIntent;
   * a fatura é achada pela PI gravada ou, se ainda não houver, perguntando ao
   * Stripe de qual fatura aquela PI é.
   */
  async recordStripeRefund(charge: Stripe.Charge): Promise<void> {
    try {
      const pi = asStripeId(charge.payment_intent);
      if (!pi) return;
      let payment = await this.prisma.payment.findUnique({
        where: { paymentIntentId: pi },
      });
      if (!payment) {
        const invoiceId = await this.invoiceForPaymentIntent(pi);
        if (invoiceId) {
          payment = await this.prisma.payment.findUnique({
            where: {
              provider_providerRef: {
                provider: BillingProvider.STRIPE,
                providerRef: invoiceId,
              },
            },
          });
        }
      }
      if (!payment) {
        this.logger.warn(
          `Livro-caixa: reembolso da PI ${pi} sem pagamento correspondente (rode o Sync).`,
        );
        return;
      }
      const refunded = charge.amount_refunded ?? 0;
      await this.prisma.payment.update({
        where: { id: payment.id },
        data: {
          refundedCents: refunded,
          status: statusAfterRefund(payment.amountCents, refunded),
          paymentIntentId: pi,
        },
      });
    } catch (err) {
      this.logger.error(
        `Livro-caixa: reembolso não registrado: ${(err as Error).message}`,
      );
    }
  }

  /** Pagamento cripto creditado. */
  async recordCryptoPayment(p: {
    userId: string;
    amountUnits: bigint;
    chain: Chain;
    txHash: string;
    payer: string | null;
    paidAt: Date;
  }): Promise<void> {
    try {
      const key = {
        provider: BillingProvider.CRYPTO,
        providerRef: cryptoProviderRef(p.chain, p.txHash),
      };
      await this.prisma.payment.upsert({
        where: { provider_providerRef: key },
        create: {
          ...key,
          userId: p.userId,
          userEmail: await this.emailFor(p.userId, null),
          status: PaymentStatus.PAID,
          amountCents: unitsToCents(p.amountUnits),
          currency: 'usd',
          chain: p.chain,
          txHash: p.txHash,
          payer: p.payer,
          receiptUrl: explorerUrl(p.chain, p.txHash),
          paidAt: p.paidAt,
        },
        update: {},
      });
    } catch (err) {
      this.logger.error(
        `Livro-caixa: pagamento cripto ${p.txHash} não registrado: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Pix creditado. Entra em USD (o equivalente travado na cobrança), como o
   * resto do livro-caixa — o valor em reais fica na `PixPayment`. Chamado de
   * novo quando a ordem fica DONE só para anexar a transferência do USDT
   * (Solana). Sem pagador: a Vai de Cripto não informa quem pagou.
   */
  async recordPixPayment(p: {
    userId: string;
    orderId: string;
    amountUsdCents: number;
    blockchainTxId: string | null;
    paidAt: Date;
  }): Promise<void> {
    try {
      const key = {
        provider: BillingProvider.PIX,
        providerRef: pixProviderRef(p.orderId),
      };
      const onChain = p.blockchainTxId
        ? {
            txHash: p.blockchainTxId,
            receiptUrl: explorerUrl(Chain.SOLANA, p.blockchainTxId),
          }
        : {};
      await this.prisma.payment.upsert({
        where: { provider_providerRef: key },
        create: {
          ...key,
          userId: p.userId,
          userEmail: await this.emailFor(p.userId, null),
          status: PaymentStatus.PAID,
          amountCents: p.amountUsdCents,
          currency: 'usd',
          paidAt: p.paidAt,
          ...onChain,
        },
        update: onChain,
      });
    } catch (err) {
      this.logger.error(
        `Livro-caixa: Pix ${p.orderId} não registrado: ${(err as Error).message}`,
      );
    }
  }

  /** Pix estornado: o valor inteiro volta. */
  async markPixRefunded(orderId: string): Promise<void> {
    try {
      const payment = await this.prisma.payment.findUnique({
        where: {
          provider_providerRef: {
            provider: BillingProvider.PIX,
            providerRef: pixProviderRef(orderId),
          },
        },
        select: { id: true, amountCents: true },
      });
      if (!payment) return;
      await this.prisma.payment.update({
        where: { id: payment.id },
        data: {
          status: PaymentStatus.REFUNDED,
          refundedCents: payment.amountCents,
        },
      });
    } catch (err) {
      this.logger.error(
        `Livro-caixa: estorno do Pix ${orderId} não registrado: ${(err as Error).message}`,
      );
    }
  }

  // ─── Consulta (admin) ────────────────────────────────────────────────────

  async list(filters: PaymentFilters): Promise<{
    items: PaymentItem[];
    nextCursor: string | null;
    summary: {
      receivedCents: number;
      refundedCents: number;
      paidCount: number;
      failedCount: number;
      currency: 'usd';
    };
  }> {
    const limit = Math.min(Math.max(filters.limit ?? 50, 1), 100);
    const where: Prisma.PaymentWhereInput = {};
    if (filters.provider) where.provider = filters.provider;
    if (filters.status) where.status = filters.status;
    if (filters.user) {
      const u = filters.user.trim();
      where.OR = [
        { userId: u },
        { userEmail: { contains: u, mode: 'insensitive' } },
      ];
    }
    if (filters.from || filters.to) {
      where.paidAt = {
        ...(filters.from ? { gte: new Date(filters.from) } : {}),
        ...(filters.to ? { lte: new Date(filters.to) } : {}),
      };
    }

    const cursor = decodeCursor(filters.cursor);
    const pageWhere: Prisma.PaymentWhereInput = cursor
      ? {
          AND: [
            where,
            {
              OR: [
                { paidAt: { lt: cursor.paidAt } },
                { paidAt: cursor.paidAt, id: { lt: cursor.id } },
              ],
            },
          ],
        }
      : where;

    const [rows, summary] = await Promise.all([
      this.prisma.payment.findMany({
        where: pageWhere,
        orderBy: [{ paidAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
      }),
      this.summary(where),
    ]);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((r) => ({
        id: r.id,
        paidAt: r.paidAt.toISOString(),
        provider: r.provider,
        status: r.status,
        amountCents: r.amountCents,
        refundedCents: r.refundedCents,
        currency: r.currency,
        user: { id: r.userId, email: r.userEmail },
        chain: r.chain,
        txHash: r.txHash,
        payer: r.payer,
        providerRef: r.providerRef,
        receiptUrl: r.receiptUrl,
      })),
      nextCursor:
        rows.length > limit && last ? encodeCursor(last.paidAt, last.id) : null,
      summary,
    };
  }

  /**
   * Totais sobre os MESMOS filtros da lista. Somas só em USD: se um dia
   * existir preço em BRL, somar moedas diferentes daria um número sem sentido.
   */
  private async summary(where: Prisma.PaymentWhereInput) {
    const received: PaymentStatus[] = [
      PaymentStatus.PAID,
      PaymentStatus.PARTIALLY_REFUNDED,
      PaymentStatus.REFUNDED,
    ];
    const [sums, paidCount, failedCount] = await Promise.all([
      this.prisma.payment.aggregate({
        where: { AND: [where, { status: { in: received }, currency: 'usd' }] },
        _sum: { amountCents: true, refundedCents: true },
      }),
      this.prisma.payment.count({
        where: { AND: [where, { status: { in: received } }] },
      }),
      this.prisma.payment.count({
        where: { AND: [where, { status: PaymentStatus.FAILED }] },
      }),
    ]);
    return {
      receivedCents: sums._sum.amountCents ?? 0,
      refundedCents: sums._sum.refundedCents ?? 0,
      paidCount,
      failedCount,
      currency: 'usd' as const,
    };
  }

  // ─── Sync (reconciliação / histórico) ────────────────────────────────────

  /**
   * Importa o que o livro-caixa ainda não tem: pagamentos cripto confirmados,
   * faturas pagas do Stripe e reembolsos. Idempotente — pode rodar à vontade.
   */
  async sync(): Promise<{
    stripe: { imported: number };
    crypto: { imported: number };
    errors: string[];
  }> {
    const errors: string[] = [];

    // Cripto: tudo que está no banco.
    const confirmed = await this.prisma.cryptoPayment.findMany({
      where: { status: 'CONFIRMED', txHash: { not: null } },
      include: { user: { select: { email: true } } },
    });
    const crypto = await this.prisma.payment.createMany({
      skipDuplicates: true,
      data: confirmed.map((c) => ({
        provider: BillingProvider.CRYPTO,
        providerRef: cryptoProviderRef(c.chain, c.txHash!),
        userId: c.userId,
        userEmail: c.user?.email ?? null,
        status: PaymentStatus.PAID,
        amountCents: unitsToCents(c.amountUnits),
        currency: 'usd',
        chain: c.chain,
        txHash: c.txHash,
        payer: c.payer,
        receiptUrl: explorerUrl(c.chain, c.txHash!),
        paidAt: c.confirmedAt ?? c.createdAt,
      })),
    });

    let stripeImported = 0;
    if (!this.stripeService.enabled) {
      errors.push('Stripe is not configured in this environment.');
    } else {
      try {
        stripeImported = await this.syncStripeInvoices();
        await this.syncStripeRefunds();
      } catch (err) {
        errors.push(`Stripe: ${(err as Error).message}`);
      }
    }
    return {
      stripe: { imported: stripeImported },
      crypto: { imported: crypto.count },
      errors,
    };
  }

  private async syncStripeInvoices(): Promise<number> {
    const rows: Prisma.PaymentCreateManyInput[] = [];
    const customerToUser = await this.customerUserMap();
    let seen = 0;
    for await (const invoice of this.stripeService.stripe.invoices.list({
      status: 'paid',
      limit: 100,
    })) {
      if (++seen > SYNC_MAX_STRIPE) break;
      if (!invoice.id || !invoice.amount_paid) continue;
      const meta = (invoice.parent?.subscription_details?.metadata ??
        {}) as Record<string, string>;
      const customer = asStripeId(invoice.customer);
      const userId =
        meta[USER_ID_KEY] ??
        (customer ? customerToUser.get(customer) : undefined) ??
        null;
      rows.push({
        provider: BillingProvider.STRIPE,
        providerRef: invoice.id,
        userId,
        userEmail: invoice.customer_email ?? null,
        status: PaymentStatus.PAID,
        amountCents: invoice.amount_paid,
        currency: invoice.currency ?? 'usd',
        receiptUrl: invoice.hosted_invoice_url ?? null,
        paidAt:
          epochToDate(invoice.status_transitions?.paid_at) ??
          epochToDate(invoice.created) ??
          new Date(),
      });
    }
    if (rows.length === 0) return 0;
    // userId pode apontar para conta já apagada: filtra para não violar a FK.
    const known = new Set(
      (
        await this.prisma.user.findMany({
          where: {
            id: {
              in: rows.map((r) => r.userId).filter((x): x is string => !!x),
            },
          },
          select: { id: true },
        })
      ).map((u) => u.id),
    );
    const res = await this.prisma.payment.createMany({
      skipDuplicates: true,
      data: rows.map((r) => ({
        ...r,
        userId: r.userId && known.has(r.userId) ? r.userId : null,
      })),
    });
    return res.count;
  }

  /** Reembolsos: aplica em cima das faturas já no livro-caixa. */
  private async syncStripeRefunds(): Promise<void> {
    let seen = 0;
    for await (const charge of this.stripeService.stripe.charges.list({
      limit: 100,
    })) {
      if (++seen > SYNC_MAX_STRIPE) break;
      if (charge.amount_refunded > 0) await this.recordStripeRefund(charge);
    }
  }

  // ─── Auxiliares ──────────────────────────────────────────────────────────

  private async paymentIntentFor(invoiceId: string): Promise<string | null> {
    try {
      const list = await this.stripeService.stripe.invoicePayments.list({
        invoice: invoiceId,
        limit: 5,
      });
      for (const p of list.data) {
        const pi = asStripeId(p.payment?.payment_intent);
        if (pi) return pi;
      }
    } catch (err) {
      // Chave restrita sem "Invoices: Read" cai aqui: o reembolso ainda acha a
      // fatura pelo caminho inverso, e o Sync reconcilia.
      this.logger.warn(
        `Livro-caixa: PI da fatura ${invoiceId} indisponível: ${(err as Error).message}`,
      );
    }
    return null;
  }

  private async invoiceForPaymentIntent(pi: string): Promise<string | null> {
    try {
      const list = await this.stripeService.stripe.invoicePayments.list({
        payment: { type: 'payment_intent', payment_intent: pi },
        limit: 1,
      });
      return asStripeId(list.data[0]?.invoice) ?? null;
    } catch {
      return null;
    }
  }

  private async customerUserMap(): Promise<Map<string, string>> {
    const subs = await this.prisma.subscription.findMany({
      where: { providerCustomerId: { not: null } },
      select: { userId: true, providerCustomerId: true },
    });
    return new Map(subs.map((s) => [s.providerCustomerId!, s.userId]));
  }

  private async emailFor(
    userId: string | null,
    fallback: string | null | undefined,
  ): Promise<string | null> {
    if (!userId) return fallback ?? null;
    const u = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { email: true },
    });
    return u?.email ?? fallback ?? null;
  }
}
