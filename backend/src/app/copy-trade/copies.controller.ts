import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Request, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Plan } from '@prisma/client';
import { RawResponse } from '../../common/decorators/raw-response.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PlanGuard } from '../billing/guards/plan.guard';
import { RequiresPlan } from '../billing/decorators/requires-plan.decorator';
import { CopiesService } from './copies.service';
import { W1Service } from './custody/w1.service';
import { WithdrawalsService } from './custody/withdrawals.service';
import {
  ConfirmWithdrawDto,
  ConfirmWithdrawalAddressDto,
  CopyFeedQueryDto,
  CopyIdParamDto,
  CreateCopyDto,
  ResolveAddressQueryDto,
  UpdateCopyDto,
  WithdrawDto,
  WithdrawalAddressDto,
} from './dto/copy.dto';
import { CopyTradeKolParamDto } from './dto/copy-trade.dto';

/**
 * Copies do usuário — PRO (decisão 2026-10-20). `@RawResponse`: `null`
 * carrega significado (sem preço, sem W1).
 */
@ApiTags('Copy Trade')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PlanGuard)
@RequiresPlan(Plan.PRO)
@RawResponse()
@Controller('api/v1/copy-trade/me')
export class CopiesController {
  constructor(private readonly copies: CopiesService) {}

  @Get()
  @ApiOperation({ summary: 'Home com copies: modo, W1, resumo, ativos e histórico' })
  overview(@Request() req) {
    return this.copies.overview(req.user.id);
  }

  @Get('feed')
  @ApiOperation({ summary: '"Agora nos seus copies": o que as carteiras fizeram e o que você fez junto' })
  feed(@Request() req, @Query() q: CopyFeedQueryDto) {
    return this.copies.feed(req.user.id, q.page ?? 1, q.pageSize ?? 10);
  }

  @Get('kols/:kolId')
  @ApiOperation({ summary: 'Seu copy deste KOL (3ª coluna) e o que aconteceu em cada ação dele' })
  forKol(@Request() req, @Param() p: CopyTradeKolParamDto) {
    return this.copies.forKol(req.user.id, p.kolId);
  }

  @Get('kols/:kolId/copiers')
  @ApiOperation({ summary: '"Quem copia": resumo, dica do Deep Score e ranking ANÔNIMO' })
  copiers(@Request() req, @Param() p: CopyTradeKolParamDto, @Query() q: CopyFeedQueryDto) {
    return this.copies.copiersOf(req.user.id, p.kolId, q.page ?? 1, q.pageSize ?? 10);
  }

  @Get('resolve')
  // Busca o histórico on-chain no provider pago quando a carteira é nova (cache 15 min).
  @Throttle({ short: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: 'Novo Wallet Copy: prévia de qualquer carteira Solana (KOL ou avulsa) com os 30d' })
  resolve(@Query() q: ResolveAddressQueryDto) {
    return this.copies.resolveAddress(q.address);
  }

  @Post('copies')
  @Throttle({ short: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Começar a copiar (cria a W1 se for o 1º copy)' })
  create(@Request() req, @Body() dto: CreateCopyDto) {
    return this.copies.create(req.user.id, dto);
  }

  @Patch('copies/:copyId')
  @ApiOperation({ summary: 'Ajustar copy' })
  update(@Request() req, @Param() p: CopyIdParamDto, @Body() dto: UpdateCopyDto) {
    return this.copies.update(req.user.id, p.copyId, dto.config);
  }

  @Post('copies/:copyId/pause')
  pause(@Request() req, @Param() p: CopyIdParamDto) {
    return this.copies.pause(req.user.id, p.copyId);
  }

  @Post('copies/:copyId/resume')
  resume(@Request() req, @Param() p: CopyIdParamDto) {
    return this.copies.resume(req.user.id, p.copyId);
  }

  @Post('copies/:copyId/end')
  @ApiOperation({ summary: 'Parar de copiar (vai para o histórico)' })
  end(@Request() req, @Param() p: CopyIdParamDto) {
    return this.copies.end(req.user.id, p.copyId);
  }
}

/**
 * W1 e saque — SÓ login, sem plano: o saldo é do usuário mesmo que o PRO
 * acabe. Códigos e confirmações com throttle apertado (anti força-bruta).
 * A API só grava o pedido; quem move o dinheiro é o signer, que revalida.
 */
@ApiTags('Copy Trade · W1')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@RawResponse()
@Controller('api/v1/copy-trade/w1')
export class W1Controller {
  constructor(
    private readonly w1: W1Service,
    private readonly withdrawals: WithdrawalsService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'W1 (endereço de depósito e saldo), endereços de saque e saques' })
  async get(@Request() req) {
    const [wallet, addresses, history] = await Promise.all([
      this.w1.get(req.user.id),
      this.withdrawals.addresses(req.user.id),
      this.withdrawals.list(req.user.id),
    ]);
    return { enabled: this.w1.enabled, wallet, addresses, withdrawals: history };
  }

  @Post('addresses/code')
  @Throttle({ short: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Envia o código que confirma um novo endereço de saque' })
  addressCode(@Request() req, @Body() dto: WithdrawalAddressDto) {
    return this.withdrawals.requestAddressCode(req.user.id, dto.address);
  }

  @Post('addresses')
  @Throttle({ short: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Confirma o endereço (libera 24 h depois)' })
  addAddress(@Request() req, @Body() dto: ConfirmWithdrawalAddressDto) {
    return this.withdrawals.confirmAddress(req.user.id, dto.address, dto.code, dto.label);
  }

  @Delete('addresses/:copyId')
  @ApiOperation({ summary: 'Remove um endereço de saque' })
  async removeAddress(@Request() req, @Param() p: CopyIdParamDto) {
    await this.withdrawals.revokeAddress(req.user.id, p.copyId);
    return { ok: true };
  }

  @Post('withdraw/code')
  @Throttle({ short: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Envia o código do saque (amarrado ao endereço e ao valor)' })
  withdrawCode(@Request() req, @Body() dto: WithdrawDto) {
    return this.withdrawals.requestWithdrawCode(req.user.id, dto.address, dto.amountSol);
  }

  @Post('withdraw')
  @Throttle({ short: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Confirma o saque com o código — o signer executa' })
  withdraw(@Request() req, @Body() dto: ConfirmWithdrawDto) {
    return this.withdrawals.confirmWithdraw(req.user.id, dto.address, dto.amountSol, dto.code);
  }
}
