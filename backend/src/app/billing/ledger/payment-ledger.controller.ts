import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { BillingProvider, PaymentStatus } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { AdminGuard } from '../../auth/guards/admin.guard';
import { RawResponse } from '../../../common/decorators/raw-response.decorator';
import { PaymentLedgerService } from './payment-ledger.service';

export class PaymentQueryDto {
  @IsOptional() @IsEnum(BillingProvider) provider?: BillingProvider;
  @IsOptional() @IsEnum(PaymentStatus) status?: PaymentStatus;
  @IsOptional() @IsString() @MaxLength(200) user?: string;
  @IsOptional() @IsISO8601() from?: string;
  @IsOptional() @IsISO8601() to?: string;
  /** "ISO|id" — gerado pela própria listagem. */
  @IsOptional()
  @MaxLength(100)
  @Matches(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\|[a-z0-9]+$/)
  cursor?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}

/**
 * Pagamentos da plataforma (cartão e cripto) — só ADMIN. `@RawResponse`: o
 * interceptor global apagaria os `null` (ex.: pagamento sem usuário vinculado).
 */
@UseGuards(JwtAuthGuard, AdminGuard)
@RawResponse()
@Controller('api/v1/admin/payments')
export class PaymentLedgerController {
  constructor(private readonly ledger: PaymentLedgerService) {}

  @Get()
  list(@Query() query: PaymentQueryDto) {
    return this.ledger.list(query);
  }

  /** Importa/reconcilia o histórico (Stripe + cripto). Idempotente; limitado. */
  @Post('sync')
  @HttpCode(HttpStatus.OK)
  @Throttle({ long: { limit: 5, ttl: 60_000 } })
  sync() {
    return this.ledger.sync();
  }
}
