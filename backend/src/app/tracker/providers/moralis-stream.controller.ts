import {
  Body,
  Controller,
  Headers,
  HttpCode,
  Logger,
  Post,
  Req,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SkipThrottle } from '@nestjs/throttler';
import { ChainType } from '@prisma/client';
import { timingSafeEqual } from 'crypto';
import { keccak256 } from 'ethers';
import type { Request } from 'express';
import { TrackerIngestService } from '../tracker-ingest.service';
import { TrackerWalletsService } from '../tracker-wallets.service';
import { parseMoralisStream } from './moralis-stream.parser';

type RequestWithRawBody = Request & { rawBody?: Buffer };

/** Concorrência do processamento assíncrono (cada swap = algumas queries + DexScreener). */
const CONCURRENCY = 4;
/** Teto da fila em memória: acima disto descarta (Moralis reentrega o confirmado). */
const MAX_QUEUE = 1000;
/** Blocos não-confirmados já processados (para pular a reentrega `confirmed: true`). */
const SEEN_MAX = 5000;

/** keccak256(payload + secret) em hex minúsculo com 0x — o formato do `x-signature`. */
function signatureOf(payload: Buffer, secret: string): string {
  return keccak256(Buffer.concat([payload, Buffer.from(secret, 'utf8')]));
}

function safeEqualHex(a: string, b: string): boolean {
  const x = Buffer.from(a.toLowerCase(), 'utf8');
  const y = Buffer.from(b.toLowerCase(), 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Confere o `x-signature` da Moralis Streams: sha3(JSON.stringify(body) + secret)
 * (docs: "Webhook security"). Tenta primeiro o corpo CRU (bytes exatos que a
 * Moralis assinou) e, se não houver/divergir, o JSON re-serializado — que é o
 * que o exemplo oficial faz. Comparação em tempo constante.
 */
export function verifyMoralisSignature(
  rawBody: Buffer | undefined,
  parsedBody: unknown,
  signature: string | undefined,
  secret: string,
): boolean {
  if (!secret || typeof signature !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(signature)) {
    return false;
  }
  if (rawBody?.length && safeEqualHex(signatureOf(rawBody, secret), signature)) return true;
  try {
    const json = JSON.stringify(parsedBody ?? {});
    return safeEqualHex(signatureOf(Buffer.from(json, 'utf8'), secret), signature);
  } catch {
    return false;
  }
}

/**
 * Webhook da Moralis Streams (EVM: Ethereum, Base, BSC) → Tracker.
 *
 * SEM JWT: quem autentica é o `x-signature` contra o MORALIS_STREAMS_SECRET.
 * `@SkipThrottle()`: um bloco cheio de swaps de KOLs gera rajadas e a Moralis
 * faz retry — 429 aqui viraria atraso/perda de trade. O `RequestOriginGuard`
 * libera chamadas sem Origin (server-to-server).
 *
 * Responde 200 logo após validar e ENFILEIRAR: o parse + ingestão rodam fora do
 * request (fila em memória limitada, concorrência fixa). A ingestão é idempotente,
 * então perder um item da fila numa queda é coberto pela reentrega `confirmed`.
 */
@Controller('api/v1/tracker/webhooks')
export class MoralisStreamController {
  private readonly logger = new Logger(MoralisStreamController.name);
  private readonly secret: string;
  private warnedNoSecret = false;

  private readonly queue: unknown[] = [];
  private running = 0;
  private dropped = 0;
  /** `${streamId}|${chainId}|${blockHash}` dos blocos não-confirmados processados (LRU por inserção). */
  private readonly seen = new Map<string, true>();

  constructor(
    config: ConfigService,
    private readonly ingest: TrackerIngestService,
    private readonly wallets: TrackerWalletsService,
  ) {
    this.secret = config.get<string>('MORALIS_STREAMS_SECRET') ?? '';
  }

  @SkipThrottle()
  @Post('moralis')
  @HttpCode(200)
  receive(
    @Req() req: RequestWithRawBody,
    @Headers('x-signature') signature: string | undefined,
    @Body() body: unknown,
  ): { ok: true } {
    if (!this.secret) {
      if (!this.warnedNoSecret) {
        this.warnedNoSecret = true;
        this.logger.warn('MORALIS_STREAMS_SECRET ausente — webhook da Moralis desativado.');
      }
      throw new ServiceUnavailableException('Webhook is not configured.');
    }
    if (!verifyMoralisSignature(req.rawBody, body, signature, this.secret)) {
      throw new UnauthorizedException('Invalid signature.');
    }

    // Webhook de teste (criação/atualização do stream) e blocos sem dado: só 200.
    const b = body as any;
    const hasData =
      (Array.isArray(b?.erc20Transfers) && b.erc20Transfers.length > 0) ||
      (Array.isArray(b?.txs) && b.txs.length > 0) ||
      (Array.isArray(b?.txsInternal) && b.txsInternal.length > 0);
    if (!hasData) return { ok: true };

    // Reentrega confirmada de um bloco que já processamos não-confirmado: pula.
    const blockKey =
      typeof b?.block?.hash === 'string' ? `${b?.streamId}|${b?.chainId}|${b.block.hash}` : null;
    if (blockKey && b?.confirmed === true && this.seen.has(blockKey)) return { ok: true };

    if (this.queue.length >= MAX_QUEUE) {
      // Log agregado (não por item) para não inundar o log numa rajada.
      if (this.dropped++ % 100 === 0) {
        this.logger.warn(`Fila da Moralis cheia (${MAX_QUEUE}); descartados até agora: ${this.dropped}.`);
      }
      return { ok: true };
    }
    this.queue.push(body);
    // Só marca depois de enfileirar: se descartou, o confirmado ainda passa.
    if (blockKey && b?.confirmed !== true) this.remember(blockKey);
    this.pump();
    return { ok: true };
  }

  private remember(key: string): void {
    this.seen.delete(key);
    this.seen.set(key, true);
    if (this.seen.size > SEEN_MAX) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
  }

  private pump(): void {
    while (this.running < CONCURRENCY && this.queue.length) {
      const body = this.queue.shift();
      this.running++;
      void this.process(body).finally(() => {
        this.running--;
        this.pump();
      });
    }
  }

  private async process(body: unknown): Promise<void> {
    try {
      const swaps = parseMoralisStream(
        body,
        (addr) => this.wallets.kolForWallet(ChainType.EVM, addr) != null,
      );
      for (const s of swaps) {
        try {
          await this.ingest.ingestSwap(s);
        } catch (e: any) {
          this.logger.error(`Falha ao ingerir swap ${s.chain} ${s.txHash}: ${e?.message}`);
        }
      }
    } catch (e: any) {
      this.logger.error(`Falha ao processar webhook da Moralis: ${e?.message}`);
    }
  }
}
