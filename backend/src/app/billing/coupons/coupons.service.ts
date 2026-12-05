import {
  BadRequestException,
  ConflictException,
  GoneException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  BillingProvider,
  Coupon,
  CryptoPaymentStatus,
  PaymentStatus,
  PixPaymentStatus,
  Plan,
  Prisma,
  Role,
  SubscriptionStatus,
} from '@prisma/client';

import { PrismaService } from '../../../prisma/prisma.service';
import { isEntitled } from '../entitlement';
import { PLAN_CHANGED_EVENT, type PlanChangedEvent } from '../plan-events';
import {
  COUPON_MESSAGES,
  couponBlockReason,
  couponPeriodEnd,
  normalizeCouponCode,
  redeemerBlockReason,
} from './coupon-rules';
import type { CreateCouponDto, UpdateCouponDto } from './coupons.dto';

/** Corrida serializável perdida: tenta de novo algumas vezes antes de desistir. */
const MAX_TX_ATTEMPTS = 3;
const ADMIN_LIST_LIMIT = 500;
const REDEMPTIONS_LIST_LIMIT = 200;

/** Status que só existem depois de um PRO real (ver `ProHistory`). */
const EVER_ACTIVE: SubscriptionStatus[] = [
  SubscriptionStatus.ACTIVE,
  SubscriptionStatus.TRIALING,
  SubscriptionStatus.PAST_DUE,
];

/** Erro de negócio lançado DENTRO da transação: aborta e vira a resposta HTTP. */
class RedeemRejected extends Error {
  constructor(readonly http: HttpException) {
    super(http.message);
  }
}

export interface CouponRedemptionResult {
  plan: 'PRO';
  days: number;
  currentPeriodEnd: string;
}

/**
 * Cupons de PRO grátis (decisão 2026-11-09).
 *
 * O resgate grava na MESMA `Subscription` que cartão, cripto e Pix usam, com
 * `provider = COUPON`. Assim o gate de acesso (`EntitlementsService`) não muda
 * nada: X dias de PRO, sem renovação, e o `currentPeriodEnd` derruba o acesso
 * sozinho no fim — sem cron e sem depender de evento.
 *
 * Não é pagamento: não entra no livro-caixa (`Payment`) e não gera comissão de
 * afiliado.
 */
@Injectable()
export class CouponsService {
  private readonly logger = new Logger(CouponsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventEmitter2,
  ) {}

  // ─── Usuário ──────────────────────────────────────────────────────────────

  async redeem(userId: string, rawCode: string): Promise<CouponRedemptionResult> {
    const code = normalizeCouponCode(rawCode);
    if (!code) throw new NotFoundException(COUPON_MESSAGES.INVALID);

    for (let attempt = 1; ; attempt++) {
      try {
        const result = await this.redeemOnce(userId, code);
        this.events.emit(PLAN_CHANGED_EVENT, { userId } satisfies PlanChangedEvent);
        this.logger.log(
          `Cupom ${code} resgatado por ${userId}: PRO até ${result.currentPeriodEnd}`,
        );
        return result;
      } catch (err) {
        if (err instanceof RedeemRejected) throw err.http;
        if (err instanceof Prisma.PrismaClientKnownRequestError) {
          // Único em `CouponRedemption.userId`: dois cliques simultâneos da
          // mesma conta. O primeiro levou; este responde como "já usou".
          if (err.code === 'P2002') {
            throw new ConflictException(COUPON_MESSAGES.ALREADY_REDEEMED);
          }
          // Conflito serializável (outro resgate do mesmo cupom ou outra
          // escrita na assinatura). Refaz do zero: as checagens relêem tudo.
          if (err.code === 'P2034' && attempt < MAX_TX_ATTEMPTS) continue;
        }
        throw err;
      }
    }
  }

  /**
   * Uma tentativa, numa transação SERIALIZABLE: a elegibilidade é lida e o
   * resgate é gravado no mesmo instantâneo. Sem isso, um pagamento em cripto
   * confirmado em paralelo, ou dois resgates do último uso do cupom, passariam
   * pelas checagens ao mesmo tempo.
   */
  private redeemOnce(userId: string, code: string): Promise<CouponRedemptionResult> {
    const now = new Date();
    return this.prisma.$transaction(
      async (tx) => {
        const coupon = await tx.coupon.findUnique({ where: { code } });
        const couponBlock = couponBlockReason(coupon, now);
        if (couponBlock) throw rejection(couponBlock);

        const [user, paid, crypto, pix] = await Promise.all([
          tx.user.findUnique({
            where: { id: userId },
            select: {
              email: true,
              role: true,
              subscription: {
                select: { plan: true, status: true, currentPeriodEnd: true },
              },
              couponRedemption: { select: { id: true } },
            },
          }),
          tx.payment.findFirst({
            where: { userId, status: { not: PaymentStatus.FAILED } },
            select: { id: true },
          }),
          tx.cryptoPayment.findFirst({
            where: { userId, status: CryptoPaymentStatus.CONFIRMED },
            select: { id: true },
          }),
          tx.pixPayment.findFirst({
            where: {
              userId,
              status: { in: [PixPaymentStatus.CONFIRMED, PixPaymentStatus.REFUNDED] },
            },
            select: { id: true },
          }),
        ]);
        if (!user) throw new RedeemRejected(new NotFoundException('User not found.'));

        const sub = user.subscription;
        const userBlock = redeemerBlockReason({
          isAdmin: user.role === Role.ADMIN,
          entitledNow: isEntitled(sub, now),
          subscriptionEverActive: !!sub && EVER_ACTIVE.includes(sub.status),
          hasPaidPayment: !!paid,
          hasConfirmedPrepaid: !!crypto || !!pix,
          alreadyRedeemed: !!user.couponRedemption,
        });
        if (userBlock) throw rejection(userBlock);

        // Teto no WHERE: se outro resgate levou o último uso entre a leitura e
        // aqui, nada é atualizado e a transação aborta.
        const claimed = await tx.coupon.updateMany({
          where: {
            id: coupon!.id,
            active: true,
            redeemedCount: { lt: coupon!.maxRedemptions },
          },
          data: { redeemedCount: { increment: 1 } },
        });
        if (claimed.count === 0) throw rejection('EXHAUSTED');

        const periodEnd = couponPeriodEnd(coupon!.days, now);
        await tx.couponRedemption.create({
          data: {
            couponId: coupon!.id,
            userId,
            userEmail: user.email,
            periodEnd,
          },
        });

        const data = {
          plan: Plan.PRO,
          provider: BillingProvider.COUPON,
          status: SubscriptionStatus.ACTIVE,
          currentPeriodEnd: periodEnd,
          // Não renova: para a UI é "acaba em <data>".
          cancelAtPeriodEnd: true,
          canceledAt: null,
          // Um checkout de cartão que nunca foi pago pode ter deixado o id da
          // assinatura INCOMPLETE. Sai daqui como no crédito em cripto; o
          // `providerCustomerId` fica para reaproveitar o cliente do Stripe.
          providerSubscriptionId: null,
        };
        await tx.subscription.upsert({
          where: { userId },
          create: { userId, ...data },
          update: data,
        });

        return {
          plan: 'PRO' as const,
          days: coupon!.days,
          currentPeriodEnd: periodEnd.toISOString(),
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }

  // ─── Admin ────────────────────────────────────────────────────────────────

  list() {
    return this.prisma.coupon
      .findMany({ orderBy: { createdAt: 'desc' }, take: ADMIN_LIST_LIMIT })
      .then((rows) => rows.map(toAdminCoupon));
  }

  async create(dto: CreateCouponDto, adminId: string) {
    const expiresAt = futureDateOrNull(dto.expiresAt);
    try {
      const row = await this.prisma.coupon.create({
        data: {
          code: dto.code,
          days: dto.days,
          maxRedemptions: dto.maxRedemptions,
          expiresAt,
          note: cleanNote(dto.note),
          createdById: adminId,
        },
      });
      return toAdminCoupon(row);
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException('A coupon with this code already exists.');
      }
      throw err;
    }
  }

  async update(id: string, dto: UpdateCouponDto) {
    // Só escalares: serve tanto ao `update` quanto ao `updateMany` condicional.
    const data: Prisma.CouponUpdateManyMutationInput = {};
    if (dto.active !== undefined) data.active = dto.active;
    if (dto.expiresAt !== undefined) data.expiresAt = futureDateOrNull(dto.expiresAt);
    if (dto.note !== undefined) data.note = cleanNote(dto.note);

    if (dto.maxRedemptions !== undefined) {
      // Condicional no WHERE: um resgate entre ler e gravar não deixa o teto
      // ficar abaixo do que já foi usado.
      const res = await this.prisma.coupon.updateMany({
        where: { id, redeemedCount: { lte: dto.maxRedemptions } },
        data: { ...data, maxRedemptions: dto.maxRedemptions },
      });
      if (res.count === 0) {
        const exists = await this.prisma.coupon.findUnique({ where: { id }, select: { id: true } });
        if (!exists) throw new NotFoundException('Coupon not found.');
        throw new BadRequestException(
          'Max redemptions cannot be lower than the number already redeemed.',
        );
      }
      return toAdminCoupon(await this.prisma.coupon.findUniqueOrThrow({ where: { id } }));
    }

    try {
      return toAdminCoupon(await this.prisma.coupon.update({ where: { id }, data }));
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2025'
      ) {
        throw new NotFoundException('Coupon not found.');
      }
      throw err;
    }
  }

  async redemptions(id: string) {
    const exists = await this.prisma.coupon.findUnique({ where: { id }, select: { id: true } });
    if (!exists) throw new NotFoundException('Coupon not found.');
    const rows = await this.prisma.couponRedemption.findMany({
      where: { couponId: id },
      orderBy: { createdAt: 'desc' },
      take: REDEMPTIONS_LIST_LIMIT,
    });
    return rows.map((r) => ({
      id: r.id,
      userId: r.userId,
      userEmail: r.userEmail,
      redeemedAt: r.createdAt.toISOString(),
      periodEnd: r.periodEnd.toISOString(),
    }));
  }
}

function rejection(reason: keyof typeof COUPON_MESSAGES): RedeemRejected {
  const message = COUPON_MESSAGES[reason];
  switch (reason) {
    case 'INVALID':
      return new RedeemRejected(new NotFoundException(message));
    case 'EXPIRED':
    case 'EXHAUSTED':
      return new RedeemRejected(new GoneException(message));
    default:
      return new RedeemRejected(new ConflictException(message));
  }
}

/** `undefined`/`null` = sem validade. Data no passado é recusada. */
function futureDateOrNull(iso: string | null | undefined): Date | null {
  if (iso == null) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime()) || date <= new Date()) {
    throw new BadRequestException('Expiry date must be in the future.');
  }
  return date;
}

function cleanNote(note: string | null | undefined): string | null {
  const trimmed = note?.trim();
  return trimmed ? trimmed : null;
}

function toAdminCoupon(c: Coupon) {
  return {
    id: c.id,
    code: c.code,
    days: c.days,
    maxRedemptions: c.maxRedemptions,
    redeemedCount: c.redeemedCount,
    expiresAt: c.expiresAt?.toISOString() ?? null,
    active: c.active,
    note: c.note,
    createdAt: c.createdAt.toISOString(),
  };
}
