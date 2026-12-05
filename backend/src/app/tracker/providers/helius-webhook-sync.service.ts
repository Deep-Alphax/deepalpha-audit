import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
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
import { TRACKER_WALLETS_CHANGED_EVENT } from '../tracker.constants';

/** Estado persistido em `TrackerProviderState` (key {@link STATE_KEY}). */
interface WebhookState {
  /** Um id por lote de {@link MAX_ADDRESSES_PER_WEBHOOK} endereços (na ordem). */
  webhookIds: string[];
  /** sha256(endereços ordenados + URL + hash do segredo); '' = sync incompleto. */
  hash: string;
}

const STATE_KEY = 'helius.webhook';
const LOCK_KEY = 'tracker:helius-webhook-sync';
const LOCK_TTL_S = 120;
/** Limite documentado do Helius: até 100.000 endereços por webhook via API. */
const MAX_ADDRESSES_PER_WEBHOOK = 100_000;
const WEBHOOK_PATH = '/api/v1/tracker/webhooks/helius';
const BOOT_DELAY_MS = 15_000;
const HTTP_TIMEOUT_MS = 20_000;
/** Filtro de status do webhook (Helius: "all" | "success" | "failed"). */
const WEBHOOK_TXN_STATUS = 'success';

/** Remove `api-key=...` de qualquer texto antes de logar (URLs do Helius levam a key). */
function redact(text: unknown): string {
  return String(text ?? '').replace(/api-key=[^&\s"']+/gi, 'api-key=***');
}

/**
 * Mantém UM webhook "enhanced" do Helius (ou N, se passar do teto de endereços)
 * apontando para o nosso endpoint, com as carteiras Solana dos KOLs.
 *
 * Gatilhos: boot (com atraso, sem bloquear o start), evento de carteiras mudadas
 * e cron de 15 min (rede de segurança p/ instâncias que perderam o evento).
 * Coordenação entre instâncias: lock no Redis. Custo: só chama a API do Helius
 * quando o hash do conjunto muda — o cron, no caso comum, é 1 leitura no banco.
 *
 * Inerte (um warn) sem HELIUS_API_KEY, HELIUS_WEBHOOK_SECRET ou
 * TRACKER_WEBHOOK_BASE_URL https — nunca registra webhook sem segredo.
 */
@Injectable()
export class HeliusWebhookSyncService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(HeliusWebhookSyncService.name);
  private readonly apiKey: string;
  private readonly secret: string;
  private readonly webhookURL: string | null;
  private readonly apiBase: string;
  private readonly enabled: boolean;
  /** Com o stream gRPC ligado o webhook sai: o sync registra ZERO carteiras (apaga na Helius). */
  private readonly grpc: boolean;

  private bootTimer: NodeJS.Timeout | null = null;
  /** Sync em andamento NESTA instância; `rerun` = chegou gatilho no meio. */
  private running = false;
  private rerun = false;

  constructor(
    config: ConfigService,
    private readonly http: HttpService,
    private readonly prisma: PrismaService,
    private readonly cache: CacheRedisService,
  ) {
    this.grpc = !!(config.get<string>('SOLANA_GRPC_URL') ?? '').trim();
    this.apiKey = config.get<string>('HELIUS_API_KEY') ?? '';
    this.secret = config.get<string>('HELIUS_WEBHOOK_SECRET') ?? '';
    this.apiBase = (
      config.get<string>('HELIUS_BASE') ?? 'https://api.helius.xyz'
    ).replace(/\/+$/, '');
    this.webhookURL = HeliusWebhookSyncService.buildWebhookUrl(
      config.get<string>('TRACKER_WEBHOOK_BASE_URL'),
    );

    const missing: string[] = [];
    if (!this.apiKey) missing.push('HELIUS_API_KEY');
    if (!this.secret) missing.push('HELIUS_WEBHOOK_SECRET');
    if (!this.webhookURL) missing.push('TRACKER_WEBHOOK_BASE_URL (https)');
    this.enabled = missing.length === 0;
    if (!this.enabled) {
      this.logger.warn(
        `Webhook Helius do Tracker desativado: faltando ${missing.join(', ')}.`,
      );
    }
  }

  /** `${base}/api/v1/...` só se a base for https válida; senão null (inerte). */
  static buildWebhookUrl(base: string | undefined): string | null {
    if (!base) return null;
    try {
      const u = new URL(base.trim());
      if (u.protocol !== 'https:') return null;
      return `${u.origin}${u.pathname.replace(/\/+$/, '')}${WEBHOOK_PATH}`;
    } catch {
      return null;
    }
  }

  onApplicationBootstrap(): void {
    if (!this.enabled) return;
    // Atraso: não disputa o boot com migrations/warmups; unref não segura o processo.
    this.bootTimer = setTimeout(() => {
      this.bootTimer = null;
      void this.sync(true);
    }, BOOT_DELAY_MS);
    this.bootTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.bootTimer) clearTimeout(this.bootTimer);
  }

  @OnEvent(TRACKER_WALLETS_CHANGED_EVENT)
  async onWalletsChanged(): Promise<void> {
    await this.sync(false);
  }

  @Cron('*/15 * * * *')
  async periodic(): Promise<void> {
    await this.sync(false);
  }

  /**
   * Reconciliação idempotente. `verify` (só no boot) confere se os webhooks salvos
   * ainda existem no Helius — cobre exclusão manual pelo dashboard sem pagar uma
   * chamada de API a cada cron.
   */
  async sync(verify: boolean): Promise<void> {
    if (!this.enabled) return;
    if (this.running) {
      this.rerun = true;
      return;
    }
    this.running = true;
    try {
      do {
        this.rerun = false;
        await this.syncLocked(verify);
        verify = false;
      } while (this.rerun);
    } finally {
      this.running = false;
    }
  }

  private async syncLocked(verify: boolean): Promise<void> {
    if (!(await this.cache.tryLock(LOCK_KEY, LOCK_TTL_S))) return;
    try {
      await this.reconcile(verify);
    } catch (e: any) {
      this.logger.error(`Sync do webhook Helius falhou: ${redact(e?.message)}`);
    } finally {
      await this.cache.unlock(LOCK_KEY).catch(() => undefined);
    }
  }

  private async reconcile(verify: boolean): Promise<void> {
    // Fonte = tabela `TrackerWallet` (primário, sem lag de réplica), NÃO o mapa em
    // memória: uma instância com mapa defasado regravaria o conjunto antigo no
    // Helius (ping-pong entre instâncias). A tabela é trocada atomicamente.
    const rows = await this.prisma.getWriteClient().trackerWallet.findMany({
      where: { chainType: ChainType.SOLANA },
      select: { address: true },
      orderBy: { address: 'asc' },
    });
    // gRPC ligado (30/11/2026): o webhook deixa de existir — lista vazia apaga os
    // webhooks salvos na Helius (para de cobrar entrega) e o hash trava aí.
    const addresses = this.grpc ? [] : rows.map((r) => r.address).sort(); // ordem estável p/ o hash
    const hash = this.hashOf(addresses);
    const state = await this.loadState();

    if (verify && state.webhookIds.length > 0) {
      for (const id of state.webhookIds) {
        if (!(await this.exists(id))) {
          this.logger.warn(`Webhook Helius ${id} sumiu; re-registrando.`);
          state.hash = '';
          break;
        }
      }
    }
    if (state.hash === hash) return;

    const chunks: string[][] = [];
    for (let i = 0; i < addresses.length; i += MAX_ADDRESSES_PER_WEBHOOK) {
      chunks.push(addresses.slice(i, i + MAX_ADDRESSES_PER_WEBHOOK));
    }

    const ids: string[] = [];
    try {
      for (let i = 0; i < chunks.length; i++) {
        ids.push(await this.upsertWebhook(state.webhookIds[i], chunks[i]));
      }
      // Lotes que sobraram (conjunto encolheu, ou ficou vazio): remove no Helius.
      for (const stale of state.webhookIds.slice(chunks.length)) {
        await this.deleteWebhook(stale);
      }
    } catch (e) {
      // Persiste o que já foi criado/atualizado com hash '' → a próxima rodada
      // reusa esses ids (sem duplicar webhooks) e tenta de novo.
      const keep = [...ids, ...state.webhookIds.slice(ids.length)];
      await this.saveState({ webhookIds: keep, hash: '' });
      throw e;
    }

    await this.saveState({ webhookIds: ids, hash });
    if (this.grpc) {
      this.logger.log('Webhook Helius do Tracker removido: a fonte de Solana é o stream gRPC.');
      return;
    }
    this.logger.log(
      `Webhook Helius sincronizado: ${addresses.length} carteiras em ${ids.length} webhook(s).`,
    );
  }

  /** Hash do conjunto + destino + segredo (rotacionar o segredo força o PUT). */
  private hashOf(addresses: string[]): string {
    const secretHash = createHash('sha256').update(this.secret).digest('hex');
    return createHash('sha256')
      // A config entra no hash: mudar o filtro força o PUT no webhook existente.
      .update(`${WEBHOOK_TXN_STATUS}\n${this.webhookURL}\n${secretHash}\n${addresses.join(',')}`)
      .digest('hex');
  }

  private async loadState(): Promise<WebhookState> {
    const row = await this.prisma
      .getWriteClient()
      .trackerProviderState.findUnique({ where: { key: STATE_KEY } });
    const v = (row?.value ?? {}) as any;
    const ids: string[] = Array.isArray(v.webhookIds)
      ? v.webhookIds.filter((x: unknown) => typeof x === 'string' && x)
      : typeof v.webhookId === 'string' && v.webhookId
        ? [v.webhookId]
        : [];
    return { webhookIds: ids, hash: typeof v.hash === 'string' ? v.hash : '' };
  }

  private async saveState(state: WebhookState): Promise<void> {
    const value = state as unknown as Prisma.InputJsonValue;
    await this.prisma.getWriteClient().trackerProviderState.upsert({
      where: { key: STATE_KEY },
      create: { key: STATE_KEY, value },
      update: { value },
    });
  }

  // ─────────────────────────── API do Helius ───────────────────────────

  private body(accountAddresses: string[]) {
    return {
      webhookURL: this.webhookURL,
      transactionTypes: ['ANY'],
      accountAddresses,
      webhookType: 'enhanced',
      // Só transações BEM-SUCEDIDAS: tx que falhou não é trade (o parser já a
      // descartava), mas cada entrega custa crédito — e carteira de KOL/bot
      // gera muita tx falha (Jito, slippage). Filtrar na origem corta isso.
      txnStatus: WEBHOOK_TXN_STATUS,
      // O Helius devolve este valor no header `Authorization` de cada entrega.
      authHeader: this.secret,
    };
  }

  /** PUT no id existente; sem id (ou 404) → POST. Retorna o id vigente. */
  private async upsertWebhook(
    id: string | undefined,
    addresses: string[],
  ): Promise<string> {
    if (id) {
      try {
        await this.request('put', `/v0/webhooks/${encodeURIComponent(id)}`, this.body(addresses));
        return id;
      } catch (e: any) {
        if (e?.response?.status !== 404) throw e;
        this.logger.warn(`Webhook Helius ${id} não existe mais; criando outro.`);
      }
    }
    const created = await this.request('post', '/v0/webhooks', this.body(addresses));
    const newId = created?.webhookID ?? created?.webhookId;
    if (typeof newId !== 'string' || !newId) {
      throw new Error('Helius create webhook returned no webhookID');
    }
    return newId;
  }

  private async deleteWebhook(id: string): Promise<void> {
    try {
      await this.request('delete', `/v0/webhooks/${encodeURIComponent(id)}`);
    } catch (e: any) {
      if (e?.response?.status !== 404) throw e;
    }
  }

  private async exists(id: string): Promise<boolean> {
    try {
      await this.request('get', `/v0/webhooks/${encodeURIComponent(id)}`);
      return true;
    } catch (e: any) {
      // Só 404 prova que sumiu; erro transitório não pode disparar recriação.
      return e?.response?.status !== 404;
    }
  }

  private async request(
    method: 'get' | 'post' | 'put' | 'delete',
    path: string,
    data?: unknown,
  ): Promise<any> {
    const url = `${this.apiBase}${path}`;
    try {
      const resp = await firstValueFrom(
        this.http.request({
          method,
          url,
          params: { 'api-key': this.apiKey },
          data,
          timeout: HTTP_TIMEOUT_MS,
        }),
      );
      return resp.data;
    } catch (e: any) {
      const status = e?.response?.status;
      // Loga o PATH (sem query/key) e a mensagem do Helius, nunca o config do axios.
      const detail =
        typeof e?.response?.data === 'object'
          ? JSON.stringify(e.response.data).slice(0, 300)
          : String(e?.response?.data ?? e?.message ?? '').slice(0, 300);
      this.logger.warn(
        `Helius ${method.toUpperCase()} ${path} falhou (status=${status ?? 'n/a'}): ${redact(detail)}`,
      );
      throw e;
    }
  }
}
