import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { BillingService } from './billing.service';
import { EntitlementsService } from './entitlements.service';
import { AllowRestricted } from '../auth/decorators/allow-restricted.decorator';

type RequestWithRawBody = Request & { rawBody?: Buffer };

// Liberado para a conta restrita (Elixir Alpha): ver o plano e assinar o PRO (que libera tudo).
@AllowRestricted()
@Controller('api/v1/billing')
export class BillingController {
  constructor(
    private readonly billing: BillingService,
    private readonly entitlements: EntitlementsService,
  ) {}

  /**
   * Plano efetivo do usuário logado — o front usa para marcar o card atual.
   * `billing` detalha a cobrança vigente (null sem assinatura viva, ou ADMIN).
   */
  @UseGuards(JwtAuthGuard)
  @Get('me')
  async me(@Req() req: Request & { user: { id: string } }) {
    const [access, billing] = await Promise.all([
      this.entitlements.accessFor(req.user.id),
      this.billing.billingStatus(req.user.id),
    ]);
    // `access` (2026-11-24): cargo Elixir Alpha — o front esconde/bloqueia as
    // telas que o `JwtAuthGuard` recusaria (contrato em
    // `frontend/src/lib/api/access.ts`).
    return {
      plan: access.plan,
      billing,
      access: {
        role: access.role,
        restricted: access.restricted,
        mentorship: access.mentorship,
      },
    };
  }

  /** Abre o Checkout de assinatura e devolve a URL para redirecionar. */
  @UseGuards(JwtAuthGuard)
  @Post('checkout')
  async checkout(@Req() req: Request & { user: { id: string } }) {
    return this.billing.createCheckoutSession(req.user.id);
  }

  /**
   * Webhook do Stripe.
   *
   * SEM guard de autenticação de propósito: o Stripe não manda cookie nem JWT.
   * Quem autentica é a assinatura em `stripe-signature`, conferida contra o
   * `STRIPE_WEBHOOK_SECRET` — é isso que prova a origem.
   *
   * `@SkipThrottle()`: o `IpThrottlerGuard` é global e o Stripe faz retry com
   * backoff, podendo rajar num incidente. Tomar 429 faria ele desistir e a
   * assinatura ficaria dessincronizada. A proteção desta rota é a assinatura,
   * não o rate-limit por IP.
   *
   * O `RequestOriginGuard` (CSRF) não precisa de exceção: ele libera quando não
   * há `Origin`/`Referer`, que é o caso de chamada server-to-server.
   *
   * Responde 2xx rápido: qualquer trabalho pesado deve sair do request, senão o
   * Stripe considera falha e reentrega.
   */
  @SkipThrottle()
  @Post('webhook/stripe')
  async webhook(
    @Req() req: RequestWithRawBody,
    @Headers('stripe-signature') signature: string,
    @Body() _body: unknown,
  ) {
    if (!signature) throw new BadRequestException('stripe-signature header is missing.');
    const event = this.billing.constructEvent(req.rawBody, signature);
    const { handled } = await this.billing.handleEvent(event);
    return { received: true, handled };
  }
}
