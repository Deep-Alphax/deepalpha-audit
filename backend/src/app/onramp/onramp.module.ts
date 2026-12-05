import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from '../../prisma/prisma.module';
import { VdcClient } from '../billing/pix/vdc.client';
import { DepositsController } from './deposits.controller';
import { DepositsService } from './deposits.service';

/**
 * Depósito via Pix (decisão 2026-10-22). Só o lado SEM chave (cotação,
 * cobrança, webhook, acompanhamento); o envio é do processo signer.
 * `VdcClient` próprio (token Bearer por instância, igual ao do billing).
 */
@Module({
  imports: [PrismaModule, ConfigModule],
  controllers: [DepositsController],
  providers: [DepositsService, VdcClient],
})
export class OnrampModule {}
