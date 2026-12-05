import {
  Controller,
  Get,
  Headers,
  HttpCode,
  Logger,
  Param,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PixPaymentsService } from './pix-payments.service';
import { AllowRestricted } from '../../auth/decorators/allow-restricted.decorator';

type AuthedRequest = Request & { user: { id: string } };
type RawRequest = Request & { rawBody?: Buffer };

// Liberado para a conta restrita (Elixir Alpha): pagar o PRO em Pix.
@AllowRestricted()
@Controller('api/v1/billing/pix')
export class PixPaymentsController {
  private readonly logger = new Logger(PixPaymentsController.name);

  constructor(private readonly pix: PixPaymentsService) {}

  @UseGuards(JwtAuthGuard)
  @Get('options')
  options() {
    return this.pix.options();
  }

  /** Cada chamada abre uma ordem OTC na Vai de Cripto: limitada. */
  @UseGuards(JwtAuthGuard)
  @Throttle({ short: { limit: 5, ttl: 60_000 } })
  @Post('payments')
  create(@Req() req: AuthedRequest) {
    return this.pix.create(req.user.id);
  }

  /** Status da cobrança — o front consulta até sair de PENDING. */
  @UseGuards(JwtAuthGuard)
  @Get('payments/:id')
  get(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.pix.get(req.user.id, id);
  }

  /**
   * Webhook da Vai de Cripto (`OTC_TRANSFER_COMPLETED`).
   *
   * Sem JWT: a prova de origem é o HMAC no header `X-Webhook-Signature` (a doc
   * diz `Signature`; na prática vem `X-Webhook-*`, então lemos os dois).
   * `@SkipThrottle` pelo mesmo motivo do Stripe — 429 aqui seria evento
   * perdido. Responde 200 na hora e processa fora do request (o processamento
   * consulta a API deles). Se o processo cair no meio, a varredura recupera.
   */
  @SkipThrottle()
  @HttpCode(200)
  @Post('webhook')
  webhook(
    @Req() req: RawRequest,
    @Headers('x-webhook-signature') webhookSignature: string | undefined,
    @Headers('signature') legacySignature: string | undefined,
    @Headers('x-webhook-timestamp') timestamp: string | undefined,
  ) {
    const signature = webhookSignature ?? legacySignature;
    if (!this.pix.isWebhookAuthorized(req.rawBody, signature, timestamp)) {
      this.logger.warn(
        `Webhook Pix recusado: ${this.pix.describeWebhookRejection(
          req.rawBody,
          signature,
          timestamp,
          Object.keys(req.headers),
        )}`,
      );
      throw new UnauthorizedException();
    }
    void this.pix
      .handleWebhook(req.body)
      .catch((err: unknown) =>
        this.logger.warn(
          `Webhook Pix: ${(err as Error).message} (a varredura refaz).`,
        ),
      );
    return { received: true };
  }
}
