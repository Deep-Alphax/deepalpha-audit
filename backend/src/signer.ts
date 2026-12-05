import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { SignerModule } from './app/copy-trade/signer/signer.module';

/*
 * Entrypoint do SIGNER do Copy Trade (`node dist/signer`) — processo separado
 * da API, sem porta HTTP. Consome a fila de ordens e saques no Postgres e é o
 * único que decifra chaves da W1 (decisão 2026-10-20).
 */

process.on('unhandledRejection', (reason) => {
  console.error('Signer: unhandled rejection:', reason);
});

async function bootstrap() {
  const app = await NestFactory.createApplicationContext(SignerModule, { bufferLogs: false });
  // SIGTERM (deploy): para de pegar ordens e espera a que está em andamento.
  app.enableShutdownHooks();
  new Logger('Signer').log('Processo signer iniciado.');
}

void bootstrap();
