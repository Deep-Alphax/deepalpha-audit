import { Plan, Role } from '@prisma/client';

import { EventsGateway } from './events.gateway';

/**
 * Captura nova no socket do Radar.
 *
 * O que estes testes travam:
 *  - as salas de plano (PRO/FREE) recebem o recorte público, sem os ids de
 *    origem da mensagem, e o envio público pula a sala do ADMIN;
 *  - a sala do ADMIN recebe a linha inteira;
 *  - o ADMIN entra na sala dele ao conectar; o usuário comum não.
 */

interface Sent {
  rooms: string[];
  except: string[];
  event: string;
  payload: any;
}

function fakeServer() {
  const sent: Sent[] = [];
  const builder = () => {
    const b = {
      rooms: [] as string[],
      excepts: [] as string[],
      to(room: string) {
        b.rooms.push(room);
        return b;
      },
      except(room: string) {
        b.excepts.push(room);
        return b;
      },
      emit(event: string, payload: unknown) {
        sent.push({ rooms: [...b.rooms], except: [...b.excepts], event, payload });
        return true;
      },
    };
    return b;
  };
  const server = { to: (room: string) => builder().to(room) };
  return { server, sent };
}

function makeGateway(opts: { role?: Role; plan?: Plan; free?: string[] } = {}) {
  const entitlements = {
    accessFor: jest.fn(async () => ({
      role: opts.role ?? Role.USER,
      plan: opts.plan ?? Plan.PRO,
      restricted: false,
      mentorship: false,
    })),
  };
  const feedAccess = { freeMonitorIds: jest.fn(async () => opts.free ?? []) };
  const jwt = { verifyAsync: jest.fn(async () => ({ sub: 'u1' })) };
  const config = { get: jest.fn(() => 'segredo') };
  // O handshake confere a conta (session-rules): aqui ela está ativa.
  const prisma = {
    getReadClient: () => ({
      user: {
        findUnique: jest.fn(async () => ({ isActive: true, deletedAt: null, passwordChangedAt: null })),
      },
    }),
  };
  const gateway = new EventsGateway(
    jwt as any,
    config as any,
    entitlements as any,
    feedAccess as any,
    prisma as any,
  );
  const { server, sent } = fakeServer();
  (gateway as any).server = server;
  return { gateway, sent };
}

const row = {
  id: 'm1',
  monitorId: 'mon-free',
  guildName: 'Grupo',
  guildId: '111',
  guildIconUrl: null,
  channelId: '222',
  channelName: 'calls',
  authorTag: 'autor',
  authorId: '333',
  matchedPattern: null,
  discordMessageId: '444',
  text: 'texto',
  embed: null,
  links: [],
  sentToTelegram: true,
  telegramError: null,
  platform: 'DISCORD',
  createdAt: new Date(),
};

describe('EventsGateway: feed:new', () => {
  it('grupo liberado: PRO+FREE recebem o recorte público, fora a sala do admin', async () => {
    const { gateway, sent } = makeGateway({ free: ['mon-free'] });
    await gateway.handleFeedCaptured(row as any);

    const pub = sent.find((s) => s.rooms.includes('feed:pro'))!;
    expect(pub.rooms).toEqual(['feed:pro', 'feed:free']);
    expect(pub.except).toEqual(['feed:admin']);
    expect(pub.event).toBe('feed:new');
    for (const k of ['guildId', 'discordMessageId', 'authorId', 'monitorId', 'sentToTelegram', 'platform']) {
      expect(pub.payload).not.toHaveProperty(k);
    }
    expect(pub.payload).toMatchObject({ id: 'm1', channelId: '222', text: 'texto' });
  });

  it('a sala do admin recebe a linha inteira, uma vez', async () => {
    const { gateway, sent } = makeGateway({ free: [] });
    await gateway.handleFeedCaptured(row as any);

    const admin = sent.filter((s) => s.rooms.includes('feed:admin'));
    expect(admin).toHaveLength(1);
    expect(admin[0].payload).toBe(row);
    // grupo pago: o público vai só para o PRO
    const pub = sent.find((s) => s.rooms.includes('feed:pro'))!;
    expect(pub.rooms).toEqual(['feed:pro']);
  });
});

describe('EventsGateway: salas ao conectar', () => {
  const client = () => ({
    handshake: { headers: { cookie: 'pt_at_client=token' } },
    // Todo socket do socket.io tem `data`: o gateway guarda a sessão nele.
    data: {},
    join: jest.fn(async () => undefined),
    disconnect: jest.fn(),
  });

  it('ADMIN entra na sala da captura inteira', async () => {
    const { gateway } = makeGateway({ role: Role.ADMIN });
    const c = client();
    await gateway.handleConnection(c as any);
    expect(c.join).toHaveBeenCalledWith('feed:admin');
    expect(c.join).toHaveBeenCalledWith('feed:pro');
  });

  it('usuário comum não entra na sala do admin', async () => {
    const { gateway } = makeGateway({ role: Role.USER, plan: Plan.FREE });
    const c = client();
    await gateway.handleConnection(c as any);
    expect(c.join).not.toHaveBeenCalledWith('feed:admin');
    expect(c.join).toHaveBeenCalledWith('feed:free');
  });
});
