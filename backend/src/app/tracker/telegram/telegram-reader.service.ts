import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { DiscordMonitor, FeedPlatform } from '@prisma/client';
import { Api, TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions';
import { NewMessage, NewMessageEvent } from 'telegram/events';
import { Raw } from 'telegram/events';
import { UpdateConnectionState } from 'telegram/network';
import { Logger as GramLogger, LogLevel } from 'telegram/extensions/Logger';
import { FeedService } from '../../feed/feed.service';
import { MonitorsService, MONITORS_CHANGED_EVENT } from '../../feed/monitors.service';
import { TelegramService } from '../../feed/telegram.service';
import {
  bareChatId,
  forwardHtml,
  pickRule,
  toCaptureInput,
  topicIdOf,
  type TgChatLike,
  type TgSenderLike,
} from './telegram-mapping';

/** Erros de sessão MORTA: relogar não resolve (precisa gerar nova sessão). */
const FATAL_AUTH_ERRORS = new Set([
  'AUTH_KEY_UNREGISTERED',
  'AUTH_KEY_INVALID',
  'SESSION_REVOKED',
  'SESSION_EXPIRED',
  'USER_DEACTIVATED',
  'USER_DEACTIVATED_BAN',
  'AUTH_KEY_DUPLICATED',
]);

/**
 * Leitor MTProto (GramJS) com uma conta de USUÁRIO DEDICADA. O QUE é lido vem
 * das MESMAS regras do admin do Discord (/admin/feed, `DiscordMonitor` com
 * platform=TELEGRAM): grupo (+ tópico opcional), padrão de filtro, plano
 * FREE/PRO e repasse opcional a um chat. Mensagem casada vira captura com
 * `monitorId` — Radar, recorte FREE e Tracker tratam igual ao Discord
 * (FeedService → MessageCall + FEED_CAPTURED_EVENT).
 *
 * SÓ LEITURA: nunca envia, encaminha ou marca nada a partir desta conta.
 * SEGURANÇA: `TELEGRAM_SESSION` é credencial de acesso TOTAL à conta — nunca vai
 * para log. Conteúdo de mensagem também não (só contagens/ids). O serviço é
 * INERTE sem as 3 variáveis e nunca derruba o boot (conecta em background).
 * ESCALA: uma sessão = UMA instância. Duas réplicas com a mesma sessão geram
 * AUTH_KEY_DUPLICATED e o Telegram invalida a chave.
 */
@Injectable()
export class TelegramReaderService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TelegramReaderService.name);
  private client: TelegramClient | null = null;
  private ready = false;
  private meUsername: string | null = null;
  private chatsWatched = 0;
  private lastError: string | null = null;
  /** Sessão morta (fatal) → para de tentar até alguém trocar a sessão e reiniciar. */
  private halted = false;

  // ── Reconexão resiliente (mesmo padrão do self-bot do Discord) ──
  private reconnectTimer: NodeJS.Timeout | null = null;
  private watchdog: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private loggingIn = false;
  private lastLoginAt = 0;
  private destroyed = false;
  /** Espaçamento MÍNIMO entre logins (login em rajada é o que o Telegram pune). */
  private static readonly MIN_LOGIN_INTERVAL_MS = 60_000;
  private static readonly RECONNECT_BASE_MS = 30_000;
  private static readonly RECONNECT_MAX_MS = 15 * 60_000;
  private static readonly WATCHDOG_MS = 60_000;
  /** O guard global de unhandledRejection é instalado uma única vez por processo. */
  private static safetyNetInstalled = false;

  // ── Dedupe de reentregas (LRU limitado em memória) ──
  private readonly seen = new Map<string, true>();
  private static readonly SEEN_MAX = 5_000;

  // ── Fila serial com teto (backpressure: rajada não afoga o banco) ──
  private queue: Promise<void> = Promise.resolve();
  private pending = 0;
  private static readonly QUEUE_MAX = 1_000;
  private captured = 0;
  private dropped = 0;

  /** Regras ativas do Telegram por id "nu" do chat (sem -100). */
  private rulesByChat = new Map<string, DiscordMonitor[]>();

  /** Cache curto da lista de grupos da conta (tela do admin). */
  private chatsCache: { at: number; items: TelegramChatOption[] } | null = null;
  private static readonly CHATS_TTL_MS = 60_000;

  constructor(
    private readonly config: ConfigService,
    private readonly feed: FeedService,
    private readonly monitors: MonitorsService,
    private readonly telegram: TelegramService,
  ) {}

  /** Recarrega as regras do Telegram (boot + toda mudança no CRUD do admin). */
  @OnEvent(MONITORS_CHANGED_EVENT)
  async refreshRules(): Promise<void> {
    try {
      const active = await this.monitors.listActive(FeedPlatform.TELEGRAM);
      const byChat = new Map<string, DiscordMonitor[]>();
      for (const m of active) {
        if (!m.guildId) continue;
        const key = bareChatId(m.guildId);
        const list = byChat.get(key) ?? [];
        list.push(m);
        byChat.set(key, list);
      }
      this.rulesByChat = byChat;
      this.chatsWatched = byChat.size;
      this.logger.log(`Regras do Telegram recarregadas: ${active.length} (${byChat.size} grupos).`);
    } catch (err: any) {
      this.logger.error(`Falha ao recarregar regras do Telegram: ${err?.message}`);
    }
  }

  private creds(): { apiId: number; apiHash: string; session: string } | null {
    const apiId = Number(this.config.get<string>('TELEGRAM_API_ID'));
    const apiHash = this.config.get<string>('TELEGRAM_API_HASH')?.trim();
    const session = this.config.get<string>('TELEGRAM_SESSION')?.trim();
    if (!Number.isInteger(apiId) || apiId <= 0 || !apiHash || !session) {
      return null;
    }
    return { apiId, apiHash, session };
  }

  onModuleInit(): void {
    void this.refreshRules();
    if (!this.creds()) {
      this.logger.warn(
        'TELEGRAM_API_ID/TELEGRAM_API_HASH/TELEGRAM_SESSION ausentes → leitor do Telegram DESLIGADO.',
      );
      return;
    }
    // Rede de segurança: o loop de updates do GramJS pode soltar rejeições não
    // tratadas (TIMEOUT de ping etc.) que, por padrão no Node, derrubam o processo.
    this.installSafetyNet();
    // Não bloqueia o boot: conecta em background e se reconecta sozinho se cair.
    void this.connect();
    this.watchdog = setInterval(
      () => this.checkHealth(),
      TelegramReaderService.WATCHDOG_MS,
    );
    this.watchdog.unref();
  }

  async onModuleDestroy(): Promise<void> {
    this.destroyed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.watchdog) clearInterval(this.watchdog);
    this.reconnectTimer = null;
    this.watchdog = null;
    await this.disposeClient();
  }

  /** Instala o guard global de unhandledRejection (uma vez por processo). */
  private installSafetyNet(): void {
    if (TelegramReaderService.safetyNetInstalled) return;
    TelegramReaderService.safetyNetInstalled = true;
    // Outro serviço (ex.: self-bot do Discord) já pode ter instalado o seu.
    if (process.listenerCount('unhandledRejection') > 0) return;
    process.on('unhandledRejection', (reason: any) => {
      this.logger.error(
        `unhandledRejection isolada (app SEGUE no ar): ${reason?.message ?? reason}`,
      );
    });
  }

  private async disposeClient(): Promise<void> {
    const c = this.client;
    this.client = null;
    this.ready = false;
    try {
      // destroy() também encerra o loop de updates/ping (disconnect() não).
      await c?.destroy();
    } catch {
      /* cliente antigo pode já estar morto */
    }
  }

  /**
   * (Re)conecta. Idempotente: descarta o cliente antigo, respeita o intervalo
   * mínimo entre logins, trata FLOOD_WAIT (espera o tempo pedido) e, em qualquer
   * falha, agenda nova tentativa com backoff. NUNCA propaga erro.
   */
  private async connect(): Promise<void> {
    const creds = this.creds();
    if (!creds || this.destroyed || this.loggingIn || this.halted) return;

    const since = Date.now() - this.lastLoginAt;
    if (since < TelegramReaderService.MIN_LOGIN_INTERVAL_MS) {
      this.scheduleReconnect(TelegramReaderService.MIN_LOGIN_INTERVAL_MS - since);
      return;
    }

    this.loggingIn = true;
    this.lastLoginAt = Date.now();
    try {
      await this.disposeClient();
      const client = new TelegramClient(
        new StringSession(creds.session),
        creds.apiId,
        creds.apiHash,
        {
          connectionRetries: 5,
          autoReconnect: true,
          // FLOOD_WAIT curto o GramJS dorme sozinho; longo vira erro (tratado abaixo).
          floodSleepThreshold: 60,
          // Logger interno do GramJS só em ERROR (o padrão INFO é verboso).
          baseLogger: new GramLogger(LogLevel.ERROR),
        },
      );
      this.client = client;

      await client.connect();
      if (!(await client.checkAuthorization())) {
        throw Object.assign(new Error('sessão não autorizada'), {
          errorMessage: 'AUTH_KEY_UNREGISTERED',
        });
      }
      const me = await client.getMe();
      this.meUsername = me?.username ?? null;

      // Só mensagens RECEBIDAS (nunca as próprias).
      client.addEventHandler(
        (ev: NewMessageEvent) => this.enqueue(ev),
        new NewMessage({ incoming: true }),
      );
      // Estado da conexão (o GramJS reconecta sozinho em quedas curtas).
      client.addEventHandler(
        (u: any) => this.onConnectionState(u),
        new Raw({ types: [UpdateConnectionState as any] }),
      );

      this.ready = true;
      this.reconnectAttempts = 0;
      this.lastError = null;
      this.logger.log(
        `Leitor do Telegram conectado como @${this.meUsername ?? '(sem username)'}`,
      );

    } catch (err: any) {
      this.ready = false;
      const code = String(err?.errorMessage ?? err?.code ?? '');
      this.lastError = code || (err?.message ?? 'erro desconhecido');

      if (FATAL_AUTH_ERRORS.has(code)) {
        this.halted = true;
        await this.disposeClient();
        this.logger.error(
          `Sessão do Telegram inválida (${code}) → leitor PARADO. Gere nova TELEGRAM_SESSION (pnpm telegram:login) e reinicie.` +
            (code === 'AUTH_KEY_DUPLICATED'
              ? ' Causa provável: a MESMA sessão rodando em 2 instâncias.'
              : ''),
        );
        return;
      }

      const floodSec = Number(err?.seconds);
      if (code.startsWith('FLOOD') && Number.isFinite(floodSec) && floodSec > 0) {
        const wait = floodSec * 1000 + Math.floor(5_000 * Math.random());
        this.logger.warn(`FLOOD_WAIT do Telegram: aguardando ${floodSec}s.`);
        this.scheduleReconnect(wait);
        return;
      }

      this.logger.error(
        `Conexão do leitor do Telegram falhou: ${this.lastError}. Reagendando…`,
      );
      this.scheduleReconnect();
    } finally {
      this.loggingIn = false;
    }
  }

  private onConnectionState(u: any): void {
    if (!(u instanceof UpdateConnectionState)) return;
    if (u.state === UpdateConnectionState.connected) {
      this.ready = true;
    } else {
      this.ready = false;
      this.logger.warn('Leitor do Telegram desconectado (GramJS tentando reconectar).');
    }
  }

  /** Watchdog: se o cliente morreu e o auto-reconnect do GramJS desistiu, relogamos. */
  private checkHealth(): void {
    if (this.destroyed || this.halted || this.loggingIn || this.reconnectTimer) return;
    if (this.client?.connected) return;
    this.ready = false;
    this.logger.warn('Leitor do Telegram fora do ar → agendando reconexão');
    this.scheduleReconnect();
  }

  /** Agenda uma reconexão com backoff exponencial + jitter (ou um delay fixo). */
  private scheduleReconnect(delayMs?: number): void {
    if (this.destroyed || this.halted || this.reconnectTimer) return;
    this.reconnectAttempts += 1;
    const backoff = Math.min(
      TelegramReaderService.RECONNECT_BASE_MS * 2 ** (this.reconnectAttempts - 1),
      TelegramReaderService.RECONNECT_MAX_MS,
    );
    const jitter = Math.floor(backoff * 0.2 * Math.random());
    const wait = delayMs ?? backoff + jitter;
    this.logger.warn(
      `Reconexão do leitor do Telegram em ${Math.round(wait / 1000)}s (tentativa ${this.reconnectAttempts}).`,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, wait);
    this.reconnectTimer.unref();
  }

  /**
   * Grupos/canais em que a conta está — o admin escolhe daqui ao criar uma
   * regra (em vez de caçar o id -100… na mão). Cache de 60s: abrir o
   * formulário várias vezes não vira rajada de chamadas ao Telegram.
   */
  async listChats(): Promise<TelegramChatOption[]> {
    if (!this.client || !this.ready) return [];
    const c = this.chatsCache;
    if (c && Date.now() - c.at < TelegramReaderService.CHATS_TTL_MS) return c.items;
    const items: TelegramChatOption[] = [];
    try {
      for await (const d of this.client.iterDialogs({ limit: 500 })) {
        if (d.isUser) continue;
        const ent: any = d.entity;
        items.push({
          id: String(d.id),
          title: d.title ?? String(d.id),
          username: ent?.username ?? null,
          kind: d.isChannel && !ent?.megagroup ? 'channel' : 'group',
          forum: !!ent?.forum,
          watched: this.rulesByChat.has(bareChatId(String(d.id))),
        });
      }
    } catch (err: any) {
      this.logger.warn(`Falha ao listar chats: ${err?.errorMessage ?? err?.message}`);
      return c?.items ?? [];
    }
    items.sort((a, b) => a.title.localeCompare(b.title));
    this.chatsCache = { at: Date.now(), items };
    return items;
  }

  /** Status para o endpoint de admin (nunca expõe sessão/credenciais). */
  getStatus() {
    return {
      enabled: !!this.creds(),
      connected: this.ready,
      halted: this.halted,
      reconnecting: !this.ready && this.reconnectTimer != null,
      reconnectAttempts: this.reconnectAttempts,
      me: this.meUsername,
      chatsWatched: this.chatsWatched,
      captured: this.captured,
      dropped: this.dropped,
      queued: this.pending,
      lastError: this.lastError,
    };
  }

  // ─────────────────────────── Handler ───────────────────────────

  /** Fila serial com teto: preserva ordem e protege o banco em rajadas. */
  private enqueue(ev: NewMessageEvent): void {
    if (this.pending >= TelegramReaderService.QUEUE_MAX) {
      this.dropped += 1;
      if (this.dropped % 100 === 1) {
        this.logger.warn(`Fila do leitor cheia → ${this.dropped} mensagem(ns) descartada(s).`);
      }
      return;
    }
    this.pending += 1;
    this.queue = this.queue
      .then(() => this.handleMessage(ev))
      .catch((err) =>
        this.logger.debug(`Erro ao processar mensagem: ${err?.message}`),
      )
      .finally(() => {
        this.pending -= 1;
      });
  }

  /** True se o id externo já foi visto (e o marca). LRU via ordem de inserção do Map. */
  private alreadySeen(key: string): boolean {
    if (this.seen.has(key)) {
      this.seen.delete(key);
      this.seen.set(key, true);
      return true;
    }
    this.seen.set(key, true);
    if (this.seen.size > TelegramReaderService.SEEN_MAX) {
      this.seen.delete(this.seen.keys().next().value as string);
    }
    return false;
  }

  private async handleMessage(ev: NewMessageEvent): Promise<void> {
    const msg = ev.message;
    if (!msg || msg.out) return;
    // DMs NUNCA (a conta só serve para ler grupos/canais de calls).
    if (ev.isPrivate || msg.isPrivate) return;
    if (!msg.message?.trim()) return; // sem texto (mídia pura, serviço)

    const chatId = msg.chatId?.toString();
    if (!chatId) return;
    // Só grupos com regra ativa no admin (mesmo modelo do Discord).
    const rules = this.rulesByChat.get(bareChatId(chatId));
    if (!rules?.length) return;
    const rule = pickRule(
      rules,
      topicIdOf({
        id: msg.id,
        message: msg.message,
        replyTo: msg.replyTo
          ? {
              forumTopic: msg.replyTo.forumTopic,
              replyToTopId: msg.replyTo.replyToTopId,
              replyToMsgId: msg.replyTo.replyToMsgId,
            }
          : null,
      }),
      msg.message,
    );
    if (!rule) return;

    const externalId = `tg:${chatId}:${msg.id}`;
    if (this.alreadySeen(externalId)) return;

    // Entidades normalmente chegam junto do update (cache); getX() é o fallback.
    const chatEnt: any = msg.chat ?? (await msg.getChat().catch(() => undefined));
    const senderEnt: any =
      msg.sender ?? (await msg.getSender().catch(() => undefined));
    if (chatEnt instanceof Api.User) return; // defesa extra contra DM

    const chat: TgChatLike = {
      id: chatId,
      title: chatEnt?.title ?? null,
      username: chatEnt?.username ?? null,
    };
    // Post de canal: o "remetente" é o próprio canal → trata como sem autor humano.
    const senderId = msg.senderId?.toString();
    const sender: TgSenderLike | null =
      senderId && senderId !== chatId
        ? {
            id: senderId,
            username: senderEnt?.username ?? null,
            usernames: senderEnt?.usernames ?? null,
            firstName: senderEnt?.firstName ?? null,
            lastName: senderEnt?.lastName ?? null,
            title: senderEnt?.title ?? null,
          }
        : null;

    const input = toCaptureInput(
      {
        id: msg.id,
        message: msg.message,
        post: !!msg.post,
        entities: (msg.entities ?? []).map((e: any) => ({
          className: e?.className,
          url: e?.url,
        })),
        replyTo: msg.replyTo
          ? {
              forumTopic: msg.replyTo.forumTopic,
              replyToTopId: msg.replyTo.replyToTopId,
              replyToMsgId: msg.replyTo.replyToMsgId,
            }
          : null,
      },
      chat,
      sender,
    );
    if (!input) return;
    input.monitorId = rule.id;
    input.matchedPattern = rule.pattern;

    // Repasse opcional (Bot API), igual ao espelho do Discord.
    if (rule.telegramChatId) {
      const sent = await this.telegram.sendMessage(rule.telegramChatId, forwardHtml(input));
      input.sentToTelegram = sent.ok;
      input.telegramError = sent.ok ? null : (sent.error ?? null);
    }

    try {
      await this.feed.create(input);
      this.captured += 1;
      this.logger.debug(`Captura Telegram [${externalId}] links=${input.links.length}`);
    } catch (err: any) {
      // Falhou ao gravar → libera o id p/ uma eventual reentrega tentar de novo.
      this.seen.delete(externalId);
      this.logger.error(`Falha ao persistir captura do Telegram [${externalId}]: ${err?.message}`);
    }
  }
}

/** Um grupo/canal da conta, para o seletor do admin. */
export interface TelegramChatOption {
  /** Id marcado (-100…) — é o que vai no `guildId` da regra. */
  id: string;
  title: string;
  username: string | null;
  kind: 'group' | 'channel';
  /** Supergrupo com tópicos (a regra pode mirar um tópico). */
  forum: boolean;
  /** Já tem regra ativa. */
  watched: boolean;
}
