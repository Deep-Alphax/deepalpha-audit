import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { OnEvent } from '@nestjs/event-emitter';
import { Cron } from '@nestjs/schedule';
import { ChainType, Prisma } from '@prisma/client';
import { createHash } from 'crypto';
import { firstValueFrom } from 'rxjs';
import { PrismaService } from '../../../prisma/prisma.service';
import { CacheRedisService } from '../../../common/services/cache-redis.service';
import { TrackerWalletsService } from '../tracker-wallets.service';
import { TRACKER_WALLETS_CHANGED_EVENT } from '../tracker.constants';
import { MORALIS_STREAM_CHAINS } from './moralis-stream.parser';

/** Estado persistido em `TrackerProviderState` (sobrevive a restart e é compartilhado entre instâncias). */
interface StreamState {
  streamId: string | null;
  /** Hash da configuração aplicada (webhookUrl + opções) — muda → atualiza o stream. */
  configHash: string | null;
  /** Endereços já registrados no stream (minúsculos). */
  addresses: string[];
}

const STATE_KEY = 'moralis.stream';
const LOCK_KEY = 'tracker:moralis-stream-sync';
/** TTL do lock > pior caso de uma sync (vários lotes × timeout). */
const LOCK_TTL_S = 5 * 60;
/** Endereços por chamada de add/remove (conservador; a API aceita lista). */
const ADDRESS_BATCH = 100;
const BOOT_DELAY_MS = 20_000;
const HTTP_TIMEOUT_MS = 15_000;
const STREAM_TAG = 'deepalpha-tracker';

/** ABI do evento Transfer do ERC20 — a Moralis decodifica em `erc20Transfers`. */
const ERC20_TRANSFER_ABI = [
  {
    anonymous: false,
    inputs: [
      { indexed: true, name: 'from', type: 'address' },
      { indexed: true, name: 'to', type: 'address' },
      { indexed: false, name: 'value', type: 'uint256' },
    ],
    name: 'Transfer',
    type: 'event',
  },
];

/**
 * Mantém UM stream da Moralis (Ethereum + Base + BSC) observando todas as
 * carteiras EVM dos KOLs. Sincroniza no boot (atrasado, sem bloquear), quando
 * o conjunto de carteiras muda e a cada 15 min (rede de segurança: stream
 * apagado/em erro no painel, evento perdido em outra instância).
 *
 * Diff incremental contra o estado salvo: só adiciona os novos e remove os
 * apagados — não reenvia milhares de endereços a cada mudança. Lock no Redis
 * para que só uma instância mexa no stream por vez.
 *
 * Inerte (um warn) sem MORALIS_API_KEY, MORALIS_STREAMS_SECRET ou
 * TRACKER_WEBHOOK_BASE_URL https — sem o secret o webhook rejeitaria tudo.
 */
@Injectable()
export class MoralisStreamSyncService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(MoralisStreamSyncService.name);
  private readonly apiKey: string;
  private readonly base: string;
  private readonly webhookUrl: string | null;
  private readonly enabled: boolean;
  private bootTimer: NodeJS.Timeout | null = null;
  /** Evita sync concorrente na mesma instância (o lock cobre as demais). */
  private inFlight: Promise<void> | null = null;

  constructor(
    config: ConfigService,
    private readonly http: HttpService,
    private readonly prisma: PrismaService,
    private readonly cache: CacheRedisService,
    private readonly wallets: TrackerWalletsService,
  ) {
    this.apiKey = config.get<string>('MORALIS_API_KEY') ?? '';
    this.base = (
      config.get<string>('MORALIS_STREAMS_BASE') ?? 'https://api.moralis-streams.com'
    ).replace(/\/+$/, '');
    const hookBase = (config.get<string>('TRACKER_WEBHOOK_BASE_URL') ?? '').replace(/\/+$/, '');
    this.webhookUrl = /^https:\/\/[^\s/]+/i.test(hookBase)
      ? `${hookBase}/api/v1/tracker/webhooks/moralis`
      : null;
    const secret = config.get<string>('MORALIS_STREAMS_SECRET') ?? '';

    this.enabled = !!(this.apiKey && secret && this.webhookUrl);
    if (!this.enabled) {
      const missing = [
        !this.apiKey && 'MORALIS_API_KEY',
        !secret && 'MORALIS_STREAMS_SECRET',
        !this.webhookUrl && 'TRACKER_WEBHOOK_BASE_URL (https)',
      ].filter(Boolean);
      this.logger.warn(`Moralis Streams inativo — faltando: ${missing.join(', ')}.`);
    }
  }

  onApplicationBootstrap(): void {
    if (!this.enabled) return;
    // Atrasado e fora do boot: a API da Moralis fora do ar não pode travar o start.
    this.bootTimer = setTimeout(() => void this.sync(), BOOT_DELAY_MS);
    this.bootTimer.unref();
  }

  onApplicationShutdown(): void {
    if (this.bootTimer) clearTimeout(this.bootTimer);
  }

  @OnEvent(TRACKER_WALLETS_CHANGED_EVENT)
  async onWalletsChanged(): Promise<void> {
    await this.sync();
  }

  @Cron('*/15 * * * *')
  async periodic(): Promise<void> {
    await this.sync();
  }

  /** Sincroniza o stream (nunca lança; coalesce chamadas simultâneas). */
  sync(): Promise<void> {
    if (!this.enabled) return Promise.resolve();
    if (!this.inFlight) {
      this.inFlight = this.runLocked().finally(() => {
        this.inFlight = null;
      });
    }
    return this.inFlight;
  }

  private async runLocked(): Promise<void> {
    if (!(await this.cache.tryLock(LOCK_KEY, LOCK_TTL_S))) return;
    try {
      await this.doSync();
    } catch (e: any) {
      this.logger.error(`Falha ao sincronizar o stream da Moralis: ${e?.message}`);
    } finally {
      await this.cache.unlock(LOCK_KEY).catch(() => undefined);
    }
  }

  private async doSync(): Promise<void> {
    const desired = new Set(this.wallets.addresses(ChainType.EVM));
    const state = await this.loadState();
    const config = this.streamConfig();
    const configHash = createHash('sha256').update(JSON.stringify(config)).digest('hex');

    // 1) Garante o stream (existe, configurado e ativo).
    let streamId = state.streamId;
    if (streamId) {
      const stream = await this.call('GET', `/streams/evm/${streamId}`).catch((e) => {
        if (e?.status === 404) return null;
        throw e;
      });
      if (!stream) {
        this.logger.warn(`Stream ${streamId} não existe mais na Moralis — recriando.`);
        streamId = null;
      } else {
        if (state.configHash !== configHash) {
          await this.call('POST', `/streams/evm/${streamId}`, config);
          state.configHash = configHash;
          await this.saveState(state);
        }
        // A Moralis põe o stream em "error" após falhas seguidas do webhook.
        if (stream?.status === 'error') {
          await this.call('POST', `/streams/evm/${streamId}/status`, { status: 'active' });
          this.logger.warn(`Stream ${streamId} estava em erro — reativado.`);
        }
      }
    }
    if (!streamId) {
      const created = await this.call('PUT', '/streams/evm', config);
      if (typeof created?.id !== 'string') throw new Error('Moralis did not return a stream id');
      streamId = created.id as string;
      Object.assign(state, { streamId, configHash, addresses: [] });
      // Salva já: se a sync cair depois, o próximo ciclo reaproveita o stream.
      await this.saveState(state);
      this.logger.log(`Stream da Moralis criado: ${streamId}.`);
    }

    // 2) Diff de endereços.
    const current = new Set(state.addresses);
    const toAdd = [...desired].filter((a) => !current.has(a));
    // Conjunto desejado vazio = provável falha ao ler o preset: não apaga nada (fail-safe).
    const toRemove = desired.size ? [...current].filter((a) => !desired.has(a)) : [];
    if (!toAdd.length && !toRemove.length) return;

    try {
      for (let i = 0; i < toAdd.length; i += ADDRESS_BATCH) {
        const batch = toAdd.slice(i, i + ADDRESS_BATCH);
        await this.call('POST', `/streams/evm/${streamId}/address`, { address: batch });
        batch.forEach((a) => current.add(a));
      }
      for (let i = 0; i < toRemove.length; i += ADDRESS_BATCH) {
        const batch = toRemove.slice(i, i + ADDRESS_BATCH);
        await this.call('DELETE', `/streams/evm/${streamId}/address`, { address: batch });
        batch.forEach((a) => current.delete(a));
      }
      this.logger.log(
        `Stream da Moralis sincronizado: +${toAdd.length} −${toRemove.length} (total ${current.size}).`,
      );
    } finally {
      // Persiste o progresso parcial também: o próximo ciclo continua de onde parou.
      state.addresses = [...current].sort();
      await this.saveState(state);
    }
  }

  /** Corpo de criação/atualização do stream (determinístico → entra no hash). */
  private streamConfig(): Record<string, unknown> {
    return {
      webhookUrl: this.webhookUrl,
      description: 'DeepAlpha Tracker — KOL wallets (EVM)',
      tag: STREAM_TAG,
      chainIds: Object.keys(MORALIS_STREAM_CHAINS),
      // Tx do próprio swap (ETH/BNB enviado na compra).
      includeNativeTxs: true,
      // Nativo devolvido pelo router na venda (unwrap do WETH/WBNB).
      includeInternalTxs: true,
      // Logs de Transfer onde a carteira aparece → `erc20Transfers` decodificado.
      includeContractLogs: true,
      topic0: ['Transfer(address,address,uint256)'],
      abi: ERC20_TRANSFER_ABI,
      allAddresses: false,
      filterPossibleSpamAddresses: true,
    };
  }

  private async loadState(): Promise<StreamState> {
    const row = await this.prisma
      .getWriteClient()
      .trackerProviderState.findUnique({ where: { key: STATE_KEY } });
    const v = (row?.value ?? {}) as any;
    return {
      streamId: typeof v.streamId === 'string' ? v.streamId : null,
      configHash: typeof v.configHash === 'string' ? v.configHash : null,
      addresses: Array.isArray(v.addresses)
        ? v.addresses.filter((a: unknown): a is string => typeof a === 'string')
        : [],
    };
  }

  private async saveState(state: StreamState): Promise<void> {
    const value = state as unknown as Prisma.InputJsonValue;
    await this.prisma.getWriteClient().trackerProviderState.upsert({
      where: { key: STATE_KEY },
      create: { key: STATE_KEY, value },
      update: { value },
    });
  }

  /** Chamada à Streams API. Erros carregam `status`; nunca loga a chave. */
  private async call(
    method: 'GET' | 'PUT' | 'POST' | 'DELETE',
    path: string,
    data?: unknown,
  ): Promise<any> {
    try {
      const resp = await firstValueFrom(
        this.http.request({
          method,
          url: `${this.base}${path}`,
          data,
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            'x-api-key': this.apiKey,
          },
          timeout: HTTP_TIMEOUT_MS,
        }),
      );
      return resp.data;
    } catch (err: any) {
      const status = err?.response?.status;
      const detail = err?.response?.data?.message ?? err?.message;
      const e = new Error(`Moralis Streams ${method} ${path} failed (status=${status ?? 'n/a'}): ${detail}`);
      (e as any).status = status;
      throw e;
    }
  }
}
