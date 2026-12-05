import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { BillingController } from './billing.controller';
import { BillingService } from './billing.service';
import { EntitlementsModule } from './entitlements.module';
import { StripeService } from './stripe.service';
import { AffiliatesModule } from '../affiliates/affiliates.module';
import { CryptoPaymentsController } from './crypto/crypto-payments.controller';
import { CryptoPaymentsService } from './crypto/crypto-payments.service';
import { PaymentLedgerController } from './ledger/payment-ledger.controller';
import { PaymentLedgerService } from './ledger/payment-ledger.service';
import { PixPaymentsController } from './pix/pix-payments.controller';
import { PixPaymentsService } from './pix/pix-payments.service';
import { VdcClient } from './pix/vdc.client';
import { CouponsAdminController, CouponsController } from './coupons/coupons.controller';
import { CouponsService } from './coupons/coupons.service';

/**
 * Billing: assinatura, webhook e o gate de plano.
 *
 * A divisão importa: `EntitlementsService` + `PlanGuard` não conhecem provedor
 * nenhum — decidem acesso a partir da tabela local. Só `StripeService` e
 * `BillingService` falam com o Stripe. Trocar (ou somar) um provedor mexe
 * naqueles dois, e o gate de acesso continua igual. O pré-pago em cripto
 * (`crypto/`) é o segundo provedor e o Pix via Vai de Cripto (`pix/`) o terceiro:
 * ambos gravam na mesma `Subscription`.
 */
@Module({
  imports: [PrismaModule, AffiliatesModule, EntitlementsModule],
  controllers: [
    BillingController,
    CryptoPaymentsController,
    PixPaymentsController,
    PaymentLedgerController,
    CouponsController,
    CouponsAdminController,
  ],
  providers: [
    CouponsService,
    StripeService,
    BillingService,
    CryptoPaymentsService,
    VdcClient,
    PixPaymentsService,
    PaymentLedgerService,
  ],
  exports: [EntitlementsModule],
})
export class BillingModule {}
