import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from '../../../prisma/prisma.module';
import { SignerService } from './signer.service';

/**
 * Módulo do processo SIGNER (`src/signer.ts`). Só banco + config: sem HTTP,
 * sem Redis, sem os módulos da API. É o único processo com credencial
 * `kms:Decrypt` (ver DEPLOY.md → "Copy Trade · signer").
 */
@Module({
  imports: [ConfigModule.forRoot({ isGlobal: true, envFilePath: ['.env.local', '.env'] }), PrismaModule],
  providers: [SignerService],
})
export class SignerModule {}
