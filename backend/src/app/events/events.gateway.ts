import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { OnEvent } from '@nestjs/event-emitter';
import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import type { Server, Socket } from 'socket.io';
import type { CapturedMessage } from '@prisma/client';
import { Plan, Role } from '@prisma/client';
import { isTrustedOrigin } from '../../common/config/allowed-origins';
import { PrismaService } from '../../prisma/prisma.service';
import {
  SESSIONS_REVOKED_EVENT,
  type SessionsRevokedEvent,
  sessionRejection,
  tokenHash,
} from '../auth/session-rules';
import {
  WALLET_SYNC_STATE_EVENT,
  WalletSyncStateEvent,
} from '../analytics/ingestion/wallet-sync.service';
import { FEED_CAPTURED_EVENT } from '../feed/feed.service';
import { FeedAccessService, isGroupPlatform } from '../feed/feed-access.service';
import { toPublicCapture } from '../feed/feed-public';
import { EntitlementsService } from '../billing/entitlements.service';
import {
  NOTIFICATION_CREATED_EVENT,
  type NotificationCreatedEvent,
} from '../alerts/alert-dispatch.service';
import {
  PLAN_CHANGED_EVENT,
  type PlanChangedEvent,
} from '../billing/plan-events';
import { TRACKER_UPDATED_EVENT } from '../tracker/tracker.constants';
import {
  WALLET_SCAN_STATE_EVENT,
  type WalletScanStateEvent,
} from '../wallet-reader/wallet-reader.service';

/** Superfícies de sessão válidas (cada uma tem seu cookie `pt_at_<surface>`). */
const ALLOWED_SURFACES = new Set(['client', 'admin', 'organizer']);

const userRoom = (userId: string): string => `user:${userId}`;
/**
 * Salas do feed do radar, uma por plano. PRO recebe toda captura; FREE só as
 * dos grupos liberados (`FeedAccessService`) — mesma regra do GET /feed/messages.
 * Sala por plano (e não filtro por socket) mantém o emit O(1) por captura.
 */
const FEED_PRO_ROOM = 'feed:pro';
const FEED_FREE_ROOM = 'feed:free';
/**
 * ADMIN, além da sala do plano: só ela recebe a captura INTEIRA (a tela de
 * capturas do admin mostra o repasse ao Telegram). As salas de plano recebem o
 * recorte público, sem os ids de origem da mensagem (ver `feed-public.ts`).
 */
const FEED_ADMIN_ROOM = 'feed:admin';

/**
 * Teto de um `setTimeout` do Node é ~24,8 dias (2^31-1 ms); acima disso ele
 * dispara na hora. O vencimento do token (30 dias por padrão) é re-armado em
 * passos de no máximo 1 dia.
 */
const MAX_TIMER_MS = 24 * 60 * 60 * 1000;

/** O que o gateway guarda em `socket.data`. */
interface SocketSession {
  userId?: string;
  /** sha256 do access token do handshake — o logout derruba só estes. */
  tokenHash?: string;
  expiryTimer?: NodeJS.Timeout;
}

/**
 * Extrai o token de acesso do cookie do handshake. A superfície vem do header
 * `x-pt-surface` (enviado no handshake de polling); default `client` (a do front).
 * Sem lib externa: parse manual do header `cookie`.
 */
function tokenFromHandshake(client: Socket): string | null {
  const raw = client.handshake.headers.cookie;
  if (!raw) return null;

  const surfaceHeader = client.handshake.headers['x-pt-surface'];
  const surface =
    typeof surfaceHeader === 'string' && ALLOWED_SURFACES.has(surfaceHeader)
      ? surfaceHeader
      : 'client';
  const cookieName = `pt_at_${surface}`;

  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== cookieName) continue;
    const value = decodeURIComponent(part.slice(eq + 1).trim());
    return value && value !== 'undefined' && value !== 'null' ? value : null;
  }
  return null;
}

/**
 * Canal WebSocket de tempo real. Autentica o socket pelo MESMO cookie httpOnly de
 * sessão (JWT HS256), coloca o cliente numa sala privada `user:<id>` e empurra os
 * eventos do backend (ex.: fim de sync de carteira) só para o dono. Substitui o
 * polling do front: o dashboard reage à ingestão em tempo real.
 *
 * CORS espelha o do HTTP (`isTrustedOrigin` + credentials) — sem isso o browser
 * não anexa o cookie e o handshake cross-origin é barrado.
 */
@WebSocketGateway({
  cors: {
    origin: (
      origin: string | undefined,
      cb: (err: Error | null, allow?: boolean) => void,
    ) =>
      !origin || isTrustedOrigin(origin)
        ? cb(null, true)
        : cb(new Error('Not allowed by CORS')),
    credentials: true,
  },
})
export class EventsGateway implements OnGatewayConnection, OnGatewayDisconnect {
  private readonly logger = new Logger(EventsGateway.name);

  @WebSocketServer() private server!: Server;

  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly entitlements: EntitlementsService,
    private readonly feedAccess: FeedAccessService,
    private readonly prisma: PrismaService,
  ) {}

  /**
   * Salas do feed conforme o acesso. `room: null` = nenhuma: a conta restrita
   * (Elixir Alpha sem PRO) não tem Radar, então não recebe nem as capturas
   * gratuitas. `admin` = entra também na sala da captura inteira.
   */
  private async feedRoomsFor(userId: string): Promise<{ room: string | null; admin: boolean }> {
    const access = await this.entitlements.accessFor(userId);
    const admin = access.role === Role.ADMIN;
    if (access.restricted) return { room: null, admin };
    return { room: access.plan === Plan.PRO ? FEED_PRO_ROOM : FEED_FREE_ROOM, admin };
  }

  async handleConnection(client: Socket): Promise<void> {
    try {
      const token = tokenFromHandshake(client);
      if (!token) return void client.disconnect();

      const payload = await this.jwt.verifyAsync<{
        sub?: string;
        mfaPending?: boolean;
        iat?: number;
        exp?: number;
      }>(token, {
        secret: this.config.get<string>('JWT_SECRET'),
        algorithms: ['HS256'],
      });
      // Token de challenge MFA não abre canal — mesma regra da JwtStrategy.
      if (!payload?.sub || payload.mfaPending) return void client.disconnect();

      // A conta, como a JwtStrategy confere no REST: antes o socket só olhava
      // a assinatura, e uma conta desativada, excluída ou com a senha trocada
      // seguia recebendo o feed (inclusive o PRO) até o token vencer.
      const user = await this.prisma.getReadClient().user.findUnique({
        where: { id: payload.sub },
        select: { isActive: true, deletedAt: true, passwordChangedAt: true },
      });
      if (sessionRejection(user, payload.iat) !== null) return void client.disconnect();

      const session = client.data as SocketSession;
      session.userId = payload.sub;
      session.tokenHash = tokenHash(token);
      this.armExpiry(client, payload.exp);

      await client.join(userRoom(payload.sub));

      // Sala do feed conforme o plano. Mudança de plano com o socket aberto é
      // tratada em `handlePlanChanged`, sem exigir reconexão.
      const { room: feedRoom, admin } = await this.feedRoomsFor(payload.sub);
      if (feedRoom) await client.join(feedRoom);
      if (admin) await client.join(FEED_ADMIN_ROOM);
    } catch {
      // Assinatura/exp inválida → sem canal (silencioso; é ruído esperado).
      client.disconnect();
    }
  }

  handleDisconnect(client: Socket): void {
    const session = client.data as SocketSession | undefined;
    if (session?.expiryTimer) clearTimeout(session.expiryTimer);
  }

  /**
   * Derruba o socket quando o access token vence. O handshake só confere o
   * token uma vez; sem isto a conexão ficava aberta além da validade dele.
   */
  private armExpiry(client: Socket, exp: number | undefined): void {
    if (typeof exp !== 'number') return;
    const session = client.data as SocketSession;
    const tick = () => {
      const left = exp * 1000 - Date.now();
      if (left <= 0) {
        client.disconnect(true);
        return;
      }
      session.expiryTimer = setTimeout(tick, Math.min(left, MAX_TIMER_MS));
      // Não segura o processo vivo no shutdown.
      session.expiryTimer.unref?.();
    };
    tick();
  }

  /**
   * Sessões encerradas (logout, troca de senha, desativação, exclusão) →
   * derruba os sockets abertos. No logout, só os do token daquela sessão; nos
   * outros casos, todos os da conta. Quem ainda tem sessão válida reconecta
   * sozinho (o cliente do socket.io tenta de novo) e passa pelo handshake.
   */
  @OnEvent(SESSIONS_REVOKED_EVENT)
  async handleSessionsRevoked(event: SessionsRevokedEvent): Promise<void> {
    try {
      const room = userRoom(event.userId);
      if (!event.accessTokenHash) {
        this.server.in(room).disconnectSockets(true);
        return;
      }
      const sockets = await this.server.in(room).fetchSockets();
      for (const socket of sockets) {
        if ((socket.data as SocketSession | undefined)?.tokenHash === event.accessTokenHash) {
          socket.disconnect(true);
        }
      }
    } catch (err) {
      // Sem derrubar agora, o socket cai na próxima reconexão (handshake confere).
      this.logger.warn(`Falha ao derrubar sockets (${event.reason}): ${(err as Error).message}`);
    }
  }

  /** Fim do sync de uma carteira OWN → notifica só o dono para refazer as queries. */
  @OnEvent(WALLET_SYNC_STATE_EVENT)
  handleWalletSyncState(payload: WalletSyncStateEvent): void {
    this.server.to(userRoom(payload.userId)).emit('sync:update', {
      walletId: payload.walletId,
      status: payload.status,
      inserted: payload.inserted,
    });
  }

  /**
   * Nova captura do Discord → PRO sempre; FREE só se o grupo for liberado.
   * Captura sem monitor não é gratuita (fail-closed, igual ao REST).
   *
   * As salas de plano recebem o recorte público; o ADMIN recebe a linha
   * inteira, uma vez só (fica fora do envio público pelo `except`).
   */
  @OnEvent(FEED_CAPTURED_EVENT)
  async handleFeedCaptured(message: CapturedMessage): Promise<void> {
    // pump.fun / FOMO não são grupos: não vão para o feed do Radar.
    if (!isGroupPlatform(message.platform)) return;
    // Listener async: rejeição solta aqui derrubaria o processo. Se a consulta
    // dos grupos liberados falhar, o PRO ainda recebe (fail-closed para o FREE).
    let isFree = false;
    try {
      isFree =
        message.monitorId !== null &&
        (await this.feedAccess.freeMonitorIds()).includes(message.monitorId);
    } catch (err) {
      this.logger.warn(`Recorte FREE indisponível: ${(err as Error).message}`);
    }
    // `to(a).to(b)` entrega UMA vez por socket, mesmo em duas salas.
    const target = isFree
      ? this.server.to(FEED_PRO_ROOM).to(FEED_FREE_ROOM)
      : this.server.to(FEED_PRO_ROOM);
    target.except(FEED_ADMIN_ROOM).emit('feed:new', toPublicCapture(message));
    this.server.to(FEED_ADMIN_ROOM).emit('feed:new', message);
  }

  /**
   * Varredura terminou → só PRO. O resultado traz carteiras de KOL, que o FREE
   * não vê (nem pelo REST — o controller de scans é PRO).
   */
  @OnEvent(WALLET_SCAN_STATE_EVENT)
  handleWalletScanState(payload: WalletScanStateEvent): void {
    this.server.to(FEED_PRO_ROOM).emit('scan:update', payload.result);
  }

  private trackerFlush: NodeJS.Timeout | null = null;

  /**
   * Tracker mudou → só PRO (a tela é PRO). Rajada de trades vira UM aviso por
   * segundo (trailing): o front só invalida e rebusca a página do cache curto,
   * então mandar o dado em si não compensaria — e o aviso não carrega nada.
   */
  @OnEvent(TRACKER_UPDATED_EVENT)
  handleTrackerUpdated(): void {
    if (this.trackerFlush) return;
    this.trackerFlush = setTimeout(() => {
      this.trackerFlush = null;
      this.server.to(FEED_PRO_ROOM).emit('tracker:update');
    }, 1000);
  }

  /** Alerta disparou → sininho do dono atualiza na hora (sem polling). */
  @OnEvent(NOTIFICATION_CREATED_EVENT)
  handleNotificationCreated({
    userId,
    notification,
  }: NotificationCreatedEvent): void {
    this.server.to(userRoom(userId)).emit('notification:new', notification);
  }

  /**
   * Assinatura mudou → move as conexões abertas do usuário para a sala certa e
   * avisa o front (`plan:update`) para refazer as queries que dependem do plano.
   */
  @OnEvent(PLAN_CHANGED_EVENT)
  async handlePlanChanged({ userId }: PlanChangedEvent): Promise<void> {
    try {
      const { room, admin } = await this.feedRoomsFor(userId);
      const sockets = this.server.in(userRoom(userId));
      sockets.socketsLeave([FEED_PRO_ROOM, FEED_FREE_ROOM, FEED_ADMIN_ROOM]);
      if (room) sockets.socketsJoin(room);
      if (admin) sockets.socketsJoin(FEED_ADMIN_ROOM);
      this.server.to(userRoom(userId)).emit('plan:update', {
        plan: room === FEED_PRO_ROOM ? 'PRO' : 'FREE',
      });
    } catch (err) {
      // Sem troca de sala o usuário só fica na sala antiga até reconectar.
      this.logger.warn(
        `Troca de sala por plano falhou: ${(err as Error).message}`,
      );
    }
  }
}
