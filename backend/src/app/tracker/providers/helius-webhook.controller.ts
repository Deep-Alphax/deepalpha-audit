import {
  BeforeApplicationShutdown,
  Body,
  Controller,
  Headers,
  HttpCode,
  Injectable,
  Logger,
  NotFoundException,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { SkipThrottle } from '@nestjs/throttler';
import { ChainType, TradeSide } from '@prisma/client';
import { createHash, timingSafeEqual } from 'crypto';
import { firstValueFrom } from 'rxjs';
import { TrackerIngestService } from '../tracker-ingest.service';
import { TrackerWalletsService } from '../tracker-wallets.service';
import { HeliusWebhookSwap, parseHeliusWebhook } from './helius-webhook.parser';
import type { StreamSwap } from '../../solana-stream/swap-from-tx';

/** Swap na fila: do webhook antigo (saldo via RPC) ou do gRPC (saldo exato). */
type QueuedSwap = HeliusWebhookSwap | StreamSwap;

/**
 * Confere o header `Authorization` contra o segredo em tempo constante. Os dois
 * lados passam por sha256 antes do `timingSafeEqual`: buffers sempre do mesmo
 * tamanho (32 bytes) → nem o comprimento do segredo vaza por timing.
 */
export function isValidWebhookAuth(
  header: string | undefined | null,
  secret: string | undefined | null,
): boolean {
  if (!secret || typeof header !== 'string' || !header) return false;
  const a = createHash('sha256').update(header).digest();
  const b = createHash('sha256').update(secret).digest();
  return timingSafeEqual(a, b);
}

/**
 * Fila em memória que tira o trabalho (RPC + banco) do request do webhook.
 * Também recebe os swaps do stream gRPC (`acceptSwaps`), que é a fonte de
 * Solana desde 30/11/2026; o webhook fica como caminho legado.
 *
 * POR QUÊ: o Helius tenta a entrega só 3× com 1s de intervalo e depois DESCARTA
 * o evento — responder devagar = perder trade. Então o controller só valida o
 * segredo e enfileira; aqui processamos com concorrência limitada (protege o pool
 * do Prisma e o rate limit do RPC) e fila com teto (backpressure: sob rajada
 * anômala descartamos com warn em vez de crescer a memória sem limite).
 *
 * Trade-off aceito: a fila é volátil — um restart com itens pendentes os perde.
 * A ingestão é idempotente (txHash), então reentregas do Helius não duplicam.
 */
@Injectable()
export class HeliusWebhookProcessor implements BeforeApplicationShutdown {
  private readonly logger = new Logger(HeliusWebhookProcessor.name);

  private static readonly CONCURRENCY = 4;
  private static readonly MAX_QUEUE = 5_000;
  /** Timeout do getBalance: é enfeite ("% do saldo"), não pode segurar a fila. */
  private static readonly RPC_TIMEOUT_MS = 3_000;
  /** Espera máxima para drenar a fila no shutdown (graceful). */
  private static readonly DRAIN_TIMEOUT_MS = 5_000;

  private readonly queue: QueuedSwap[] = [];
  private running = 0;
  private droppedSinceWarn = 0;
  private readonly rpcUrl: string | null;

  constructor(
    config: ConfigService,
    private readonly http: HttpService,
    private readonly ingest: TrackerIngestService,
    private readonly wallets: TrackerWalletsService,
  ) {
    const key = config.get<string>('HELIUS_API_KEY');
    this.rpcUrl = key
      ? `https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(key)}`
      : null;
  }

  /** Parse fora do tick do request (setImmediate) e enfileira os swaps. */
  accept(body: unknown): void {
    setImmediate(() => {
      const swaps = parseHeliusWebhook(
        body,
        (addr) => this.wallets.kolForWallet(ChainType.SOLANA, addr) != null,
      );
      for (const s of swaps) this.enqueue(s);
    });
  }

  /** Swaps já reconstruídos (stream gRPC). */
  acceptSwaps(swaps: StreamSwap[]): void {
    for (const s of swaps) this.enqueue(s);
  }

  private enqueue(s: QueuedSwap): void {
    if (this.queue.length >= HeliusWebhookProcessor.MAX_QUEUE) {
      // Warn agregado: sob rajada, um log por item viraria o próprio gargalo.
      if (this.droppedSinceWarn++ % 500 === 0) {
        this.logger.warn(
          `Fila do webhook Helius cheia (${HeliusWebhookProcessor.MAX_QUEUE}); descartando swaps (${this.droppedSinceWarn} até agora).`,
        );
      }
      return;
    }
    this.queue.push(s);
    this.pump();
  }

  private pump(): void {
    while (
      this.running < HeliusWebhookProcessor.CONCURRENCY &&
      this.queue.length > 0
    ) {
      const job = this.queue.shift()!;
      this.running++;
      this.process(job)
        .catch((e: any) =>
          this.logger.error(`Ingestão de swap ${job.txHash} falhou: ${e?.message}`),
        )
        .finally(() => {
          this.running--;
          this.pump();
        });
    }
  }

  private async process(s: QueuedSwap): Promise<void> {
    if ('nativeBalanceBeforeSol' in s) {
      // gRPC: o saldo antes do trade veio na própria tx (preBalances), sem RPC.
      const { nativeBalanceBeforeSol, ...input } = s;
      await this.ingest.ingestSwap({ ...input, nativeBalanceBefore: nativeBalanceBeforeSol });
      return;
    }
    const { nativeBalanceChangeSol, ...input } = s;
    if (input.side === TradeSide.BUY) {
      // Preguiçoso: o "% do saldo" só aparece no card de heavy strike, então
      // o getBalance (1 chamada RPC paga) só roda se a ingestão decidir que é
      // strike — e não em toda compra das ~450 carteiras.
      input.resolveNativeBalanceBefore = () =>
        this.balanceBefore(input.wallet, nativeBalanceChangeSol);
    }
    await this.ingest.ingestSwap(input);
  }

  /**
   * Saldo SOL ANTES do trade = saldo atual (pós-trade) − delta nativo da tx.
   * Aproximação: se a carteira mexeu de novo entre o trade e esta leitura, o valor
   * desvia — aceitável para um indicador de "% do saldo". Falha → null.
   */
  private async balanceBefore(
    wallet: string,
    changeSol: number,
  ): Promise<number | null> {
    if (!this.rpcUrl) return null;
    try {
      const resp = await firstValueFrom(
        this.http.post(
          this.rpcUrl,
          { jsonrpc: '2.0', id: 1, method: 'getBalance', params: [wallet] },
          { timeout: HeliusWebhookProcessor.RPC_TIMEOUT_MS },
        ),
      );
      const lamports = Number(resp.data?.result?.value);
      if (!Number.isFinite(lamports)) return null;
      const before = lamports / 1e9 - (Number(changeSol) || 0);
      return before > 0 ? before : null;
    } catch (e: any) {
      // Só a mensagem: o erro do axios carrega a URL (com api-key) em `config`.
      this.logger.debug(`getBalance falhou (${wallet}): ${e?.message}`);
      return null;
    }
  }

  async beforeApplicationShutdown(): Promise<void> {
    const deadline = Date.now() + HeliusWebhookProcessor.DRAIN_TIMEOUT_MS;
    while ((this.queue.length > 0 || this.running > 0) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (this.queue.length > 0) {
      this.logger.warn(
        `Shutdown com ${this.queue.length} swaps do webhook não processados.`,
      );
    }
  }
}

/**
 * Webhook "enhanced" do Helius com os swaps das carteiras de KOL (Solana).
 *
 * SEM JWT de propósito: quem autentica é o `authHeader` que registramos no
 * webhook (HeliusWebhookSyncService) — o Helius o devolve em `Authorization`.
 *
 * `@SkipThrottle()`: o `IpThrottlerGuard` global (10 req/s por IP) daria 429 nas
 * rajadas do Helius (poucos IPs de saída) e ele DESCARTA o evento após 3 tentativas.
 * A proteção desta rota é o segredo, não o rate-limit por IP.
 *
 * Sem `HELIUS_WEBHOOK_SECRET` a rota fica inerte (404): nunca aceita sem segredo.
 */
@Controller('api/v1/tracker/webhooks')
export class HeliusWebhookController {
  private readonly secret: string;

  constructor(
    config: ConfigService,
    private readonly processor: HeliusWebhookProcessor,
  ) {
    this.secret = config.get<string>('HELIUS_WEBHOOK_SECRET') ?? '';
  }

  @SkipThrottle()
  @Post('helius')
  @HttpCode(200)
  receive(
    @Headers('authorization') authorization: string | undefined,
    @Body() body: unknown,
  ): { received: true } {
    if (!this.secret) throw new NotFoundException();
    if (!isValidWebhookAuth(authorization, this.secret)) {
      throw new UnauthorizedException('Invalid webhook authorization.');
    }
    this.processor.accept(body);
    return { received: true };
  }
}
