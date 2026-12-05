import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Chain } from '@prisma/client';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import type { Request } from 'express';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CRYPTO_CHAINS, type CryptoChain } from './crypto-rules';
import { CryptoPaymentsService } from './crypto-payments.service';
import { AllowRestricted } from '../../auth/decorators/allow-restricted.decorator';

export class CreateCryptoPaymentDto {
  @IsIn(CRYPTO_CHAINS as unknown as Chain[])
  chain!: CryptoChain;
}

/**
 * "Enviei": o hash que a carteira conectada devolveu, a carteira de onde saiu e
 * (EVM) a prova de posse dela.
 * Aqui só forma e tamanho; o formato por rede (EVM × Solana) é validado no
 * serviço, que sabe a rede da cobrança.
 */
export class SubmitCryptoPaymentDto {
  @IsString()
  @MaxLength(100)
  txHash!: string;

  @IsString()
  @MaxLength(100)
  payer!: string;

  /**
   * EVM (obrigatória lá; o serviço exige): assinatura da `ownershipMessage` da
   * cobrança pela `payer`. EIP-1271 (Safe, passkeys) pode ser longa.
   */
  @IsOptional()
  @IsString()
  @MaxLength(4200)
  signature?: string;
}

type AuthedRequest = Request & { user: { id: string } };

/**
 * Pré-pago em USDC. O front paga pela carteira conectada e informa o hash; o
 * serviço verifica ESSA transação on-chain. Não há webhook nem varredura de
 * blocos — o front só consulta o status da cobrança.
 */
@UseGuards(JwtAuthGuard)
// Liberado para a conta restrita (Elixir Alpha): pagar o PRO em cripto.
@AllowRestricted()
@Controller('api/v1/billing/crypto')
export class CryptoPaymentsController {
  constructor(private readonly crypto: CryptoPaymentsService) {}

  /** Redes disponíveis e preço. */
  @Get('options')
  options() {
    return this.crypto.options();
  }

  /** Abre (ou reaproveita) uma cobrança na rede escolhida. */
  @Post('payments')
  create(@Req() req: AuthedRequest, @Body() body: CreateCryptoPaymentDto) {
    return this.crypto.create(req.user.id, body.chain);
  }

  /**
   * "Enviei": grava o hash e verifica na hora. Responde com a cobrança —
   * CONFIRMED se já confirmou, PENDING se ainda aguarda confirmações; 400 se a
   * transação não paga esta cobrança. Cada chamada pode custar RPC: limitada.
   */
  @Throttle({ short: { limit: 10, ttl: 60_000 } })
  @Post('payments/:id/submit')
  submit(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() body: SubmitCryptoPaymentDto,
  ) {
    return this.crypto.submit(
      req.user.id,
      id,
      body.txHash,
      body.payer,
      body.signature,
    );
  }

  /**
   * Blockhash recente para o front montar a transação Solana sem falar com RPC
   * nenhum (o serviço cacheia por poucos segundos).
   */
  @Throttle({ short: { limit: 20, ttl: 60_000 } })
  @Get('solana/blockhash')
  solanaBlockhash() {
    return this.crypto.solanaBlockhash();
  }

  /** Status da cobrança — o front consulta até virar CONFIRMED. */
  @Get('payments/:id')
  get(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.crypto.get(req.user.id, id);
  }
}
