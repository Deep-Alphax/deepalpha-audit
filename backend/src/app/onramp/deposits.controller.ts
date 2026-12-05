import { Body, Controller, Get, Param, Post, Query, Request, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Chain } from '@prisma/client';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { RawResponse } from '../../common/decorators/raw-response.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { DepositsService } from './deposits.service';

const CHAINS = Object.values(Chain);

class DepositQuoteQueryDto {
  @IsIn(CHAINS)
  chain!: Chain;

  @IsString()
  @Matches(/^[A-Za-z]{2,8}$/)
  symbol!: string;

  @Type(() => Number)
  @IsInt()
  @Min(100)
  @Max(10_000_000)
  amountBrlCents!: number;
}

class CreateDepositDto {
  @IsIn(CHAINS)
  chain!: Chain;

  @IsString()
  @Matches(/^[A-Za-z]{2,8}$/)
  symbol!: string;

  /** Formato por rede conferido no serviço (`validDestination`). */
  @IsString()
  @MaxLength(64)
  @Matches(/^(0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44})$/)
  toAddress!: string;

  @IsInt()
  @Min(100)
  @Max(10_000_000)
  amountBrlCents!: number;
}

class DepositIdParamDto {
  @IsString()
  @MaxLength(40)
  @Matches(/^[a-z0-9]+$/)
  id!: string;
}

/**
 * Depósito via Pix (decisão 2026-10-22) — qualquer usuário logado (não é
 * recurso PRO). `@RawResponse`: `null` carrega significado (sem QR, sem envio).
 */
@ApiTags('Deposits')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@RawResponse()
@Controller('api/v1/deposits')
export class DepositsController {
  constructor(private readonly deposits: DepositsService) {}

  @Get('options')
  @ApiOperation({ summary: 'Moedas/redes, mínimo e limites do depósito via Pix' })
  options(@Request() req) {
    return this.deposits.options(req.user.id);
  }

  @Get('quote')
  @Throttle({ short: { limit: 60, ttl: 60_000 } })
  @ApiOperation({ summary: 'Estimativa: quanto chega na carteira por este valor em reais' })
  quote(@Query() q: DepositQuoteQueryDto) {
    return this.deposits.quote(q);
  }

  @Post()
  @Throttle({ short: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Gerar o Pix do depósito (QR)' })
  create(@Request() req, @Body() dto: CreateDepositDto) {
    return this.deposits.create(req.user.id, dto);
  }

  @Get()
  @ApiOperation({ summary: 'Depósitos recentes do usuário' })
  list(@Request() req) {
    return this.deposits.list(req.user.id);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Estado de um depósito (QR, envio, entrega)' })
  get(@Request() req, @Param() p: DepositIdParamDto) {
    return this.deposits.get(req.user.id, p.id);
  }
}
