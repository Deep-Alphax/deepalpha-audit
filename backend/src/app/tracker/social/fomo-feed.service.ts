import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Chain, FeedPlatform, TradeSide } from '@prisma/client';
import { randomUUID } from 'crypto';
import { CacheRedisService } from '../../../common/services/cache-redis.service';
import { FeedService, authorKeyOf } from '../../feed/feed.service';
import { TrackerIngestService } from '../tracker-ingest.service';
import { TrackerWalletsService } from '../tracker-wallets.service';

const WS_URL = 'wss://api.fomoapi.io/ws/alerts';
const LOCK_KEY = 'tracker:fomo-feed';
const LOCK_TTL_S = 60;
const RECONNECT_BASE_MS = 5_000;
const RECONNECT_MAX_MS = 5 * 60_000;
const SEEN_MAX = 5_000;

const CHAIN_BY_NAME: Record<string, Chain> = {
  solana: Chain.SOLANA,
  ethereum: Chain.ETHEREUM,
  base: Chain.BASE,
  bsc: Chain.BSC,
};
const DEX_SLUG: Partial<Record<Chain, string>> = {
  SOLANA: 'solana',
  ETHEREUM: 'ethereum',
  BASE: 'base',
  BSC: 'bsc',
};

/** Evento do feed da fomoapi.io (`type: "alert"`) — só o que usamos. */
export interface FomoAlert {
  type?: string;
  alertType?: string;
  eventId?: string;
  userId?: string;
  tradeId?: string | null;
  trader?: string;
  token?: string;
  tokenAddress?: string;
  chain?: string;
  usdValue?: number;
  text?: string;
  thesis?: string;
  ts?: number;
}

/** O que o leitor faz com um evento (puro, testável). */
export type FomoAction =
  | { kind: 'trade'; handle: string; chain: Chain; mint: string; side: TradeSide; usd: number; at: Date; ref: string }
  | { kind: 'thesis'; handle: string; chain: Chain; mint: string; text: string; at: Date; ref: string; userId: string | null }
  | null;

export function classifyFomoAlert(a: FomoAlert): FomoAction {
  if (a?.type !== 'alert') return null;
  const handle = authorKeyOf(a.trader);
  const chain = CHAIN_BY_NAME[String(a.chain ?? '').toLowerCase()];
  const raw = String(a.tokenAddress ?? '').trim();
  if (!handle || !chain || !raw) return null;
  const mint = chain === Chain.SOLANA ? raw : raw.toLowerCase();
  if (!/^(0x[0-9a-f]{40}|[1-9A-HJ-NP-Za-km-z]{32,44})$/.test(mint)) return null;
  const at = new Date(Number(a.ts) || Date.now());
  const ref = `fomo:${a.tradeId ?? a.eventId ?? `${handle}:${mint}:${at.getTime()}`}`;
  const t = String(a.alertType ?? '').toLowerCase();

  if (t === 'buy' || t === 'sell') {
    const usd = Number(a.usdValue);
    if (!(usd > 0)) return null;
    return { kind: 'trade', handle, chain, mint, side: t === 'buy' ? TradeSide.BUY : TradeSide.SELL, usd, at, ref };
  }
  if (t === 'thesis') {
    const text = String(a.thesis ?? a.text ?? '').trim().slice(0, 2000);
    if (!text) return null;
    return { kind: 'thesis', handle, chain, mint, text, at, ref: `fomo:${a.eventId ?? ref}`, userId: a.userId ?? null };
  }
  return null;
}

/**
 * Feed do app FOMO (fomo.family) via fomoapi.io — fonte de terceiros, não
 * oficial (decisão 2026-10-01: plano free para começar; após 7 dias o tempo
 * real vira 15s de atraso).
 *
 * Só KOLs do índice (casados pelo `fomoHandle` que o admin cadastra):
 *  - buy/sell → trade do KOL (`ingestExternalTrade`, deduplicado contra o
 *    mesmo trade vindo on-chain pelos webhooks);
 *  - thesis → captura do feed (platform FOMO): balão do card, Radar, Top
 *    sources — igual a uma call de grupo.
 *
 * Uma instância só (lock no Redis): duas conexões gravariam a mesma thesis 2×.
 * `FOMO_API_KEY` é segredo: nunca vai para log (a URL do socket a contém).
 */
@Injectable()
export class FomoFeedService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(FomoFeedService.name);
  private readonly owner = randomUUID();
  private ws: WebSocket | null = null;
  private lockTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private attempts = 0;
  private stopped = false;
  private connected = false;
  private readonly seen = new Map<string, true>();
  private stats = { events: 0, trades: 0, theses: 0, ignored: 0 };

  constructor(
    private readonly config: ConfigService,
    private readonly cache: CacheRedisService,
    private readonly feed: FeedService,
    private readonly ingest: TrackerIngestService,
    private readonly wallets: TrackerWalletsService,
  ) {}

  private key(): string | null {
    return this.config.get<string>('FOMO_API_KEY')?.trim() || null;
  }

  onModuleInit(): void {
    if (!this.key()) {
      this.logger.warn('FOMO_API_KEY ausente → feed do FOMO DESLIGADO.');
      return;
    }
    // Liderança: tenta a cada 20s; só o dono do lock mantém o socket.
    this.lockTimer = setInterval(() => void this.leadership(), 20_000);
    this.lockTimer.unref();
    void this.leadership();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.lockTimer) clearInterval(this.lockTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.ws?.close();
  }

  getStatus() {
    return { enabled: !!this.key(), connected: this.connected, ...this.stats };
  }

  private async leadership(): Promise<void> {
    if (this.stopped) return;
    const leader = await this.cache.tryLock(LOCK_KEY, LOCK_TTL_S, this.owner);
    if (leader && !this.ws && !this.reconnectTimer) this.connect();
    if (!leader && this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  private connect(): void {
    const key = this.key();
    if (!key || this.stopped) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(`${WS_URL}?key=${encodeURIComponent(key)}`);
    } catch (e: any) {
      this.logger.error(`FOMO: falha ao abrir socket (${e?.message})`);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      this.connected = true;
      this.attempts = 0;
      this.logger.log('FOMO: feed conectado.');
    };
    ws.onmessage = (ev) => {
      void this.handle(String(ev.data)).catch((e) =>
        this.logger.debug(`FOMO: evento ignorado (${e?.message})`),
      );
    };
    ws.onerror = () => {
      // Detalhe sai no close; a URL (com a key) nunca vai para log.
    };
    ws.onclose = (ev) => {
      this.connected = false;
      this.ws = null;
      if (this.stopped) return;
      this.logger.warn(`FOMO: socket fechado (code ${ev.code}) → reconectando`);
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.attempts += 1;
    const backoff = Math.min(RECONNECT_BASE_MS * 2 ** (this.attempts - 1), RECONNECT_MAX_MS);
    const wait = backoff + Math.floor(backoff * 0.2 * Math.random());
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.leadership();
    }, wait);
    this.reconnectTimer.unref();
  }

  private alreadySeen(ref: string): boolean {
    if (this.seen.has(ref)) return true;
    this.seen.set(ref, true);
    if (this.seen.size > SEEN_MAX) this.seen.delete(this.seen.keys().next().value as string);
    return false;
  }

  private async handle(raw: string): Promise<void> {
    this.stats.events += 1;
    let alert: FomoAlert;
    try {
      alert = JSON.parse(raw);
    } catch {
      return;
    }
    const action = classifyFomoAlert(alert);
    if (!action) return;
    // Escopo (decisão 2026-10-01): só KOLs do índice.
    const kolId = this.wallets.kolForAuthor(FeedPlatform.FOMO, action.handle);
    if (!kolId) {
      this.stats.ignored += 1;
      return;
    }
    if (this.alreadySeen(action.ref)) return;

    if (action.kind === 'trade') {
      await this.ingest.ingestExternalTrade({
        kolId,
        chain: action.chain,
        mint: action.mint,
        side: action.side,
        usd: action.usd,
        at: action.at,
        ref: action.ref,
      });
      this.stats.trades += 1;
      return;
    }

    await this.feed.create({
      platform: FeedPlatform.FOMO,
      monitorId: null,
      guildName: 'FOMO',
      guildId: null,
      guildIconUrl: null,
      channelId: 'fomo:theses',
      channelName: 'Theses',
      authorTag: action.handle,
      authorId: action.userId,
      matchedPattern: null,
      discordMessageId: action.ref,
      text: action.text,
      embed: { source: 'fomo' },
      // O link leva o CA para a extração de calls (vira MessageCall do token).
      links: [`https://dexscreener.com/${DEX_SLUG[action.chain]}/${action.mint}`],
      sentToTelegram: false,
      telegramError: null,
    });
    this.stats.theses += 1;
  }
}
