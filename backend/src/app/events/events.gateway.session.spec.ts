import { EventsGateway } from './events.gateway';
import { tokenHash } from '../auth/session-rules';

/**
 * Sessão no socket. O que estes testes travam:
 *  - o handshake confere a conta como o REST (desativada, excluída ou com a
 *    senha trocada depois do token não conecta);
 *  - logout derruba só os sockets do token daquela sessão; troca de senha e
 *    desativação derrubam todos os da conta.
 */
function socket(token = 'at-1') {
  return {
    handshake: { headers: { cookie: `pt_at_client=${token}` } },
    data: {} as Record<string, unknown>,
    join: jest.fn(async () => undefined),
    disconnect: jest.fn(),
  };
}

function make(user: Record<string, unknown> | null, iat = Math.floor(Date.now() / 1000)) {
  const jwt: any = { verifyAsync: jest.fn(async () => ({ sub: 'u1', iat, exp: iat + 3600 })) };
  const config: any = { get: () => 'secret' };
  const entitlements: any = { accessFor: jest.fn(async () => ({ restricted: false, plan: 'PRO' })) };
  const prisma: any = { getReadClient: () => ({ user: { findUnique: jest.fn(async () => user) } }) };
  const gateway = new EventsGateway(jwt, config, entitlements, {} as any, prisma);
  return { gateway };
}

const active = { isActive: true, deletedAt: null, passwordChangedAt: null };

describe('EventsGateway — sessão', () => {
  it('conta ativa conecta e guarda o hash do token', async () => {
    const { gateway } = make(active);
    const s = socket();
    await gateway.handleConnection(s as any);
    expect(s.disconnect).not.toHaveBeenCalled();
    expect(s.join).toHaveBeenCalledWith('user:u1');
    expect(s.data.tokenHash).toBe(tokenHash('at-1'));
    gateway.handleDisconnect(s as any);
  });

  it.each([
    ['desativada', { ...active, isActive: false }],
    ['excluída', { ...active, deletedAt: new Date() }],
    ['inexistente', null],
  ])('conta %s não conecta', async (_label, user) => {
    const { gateway } = make(user);
    const s = socket();
    await gateway.handleConnection(s as any);
    expect(s.disconnect).toHaveBeenCalled();
    expect(s.join).not.toHaveBeenCalled();
  });

  it('token anterior à troca de senha não conecta', async () => {
    const iat = Math.floor(Date.now() / 1000) - 3600;
    const { gateway } = make({ ...active, passwordChangedAt: new Date() }, iat);
    const s = socket();
    await gateway.handleConnection(s as any);
    expect(s.disconnect).toHaveBeenCalled();
  });

  it('logout derruba só o socket do mesmo token', async () => {
    const { gateway } = make(active);
    const mine = { data: { tokenHash: tokenHash('at-1') }, disconnect: jest.fn() };
    const other = { data: { tokenHash: tokenHash('at-2') }, disconnect: jest.fn() };
    const disconnectSockets = jest.fn();
    (gateway as any).server = {
      in: () => ({ fetchSockets: async () => [mine, other], disconnectSockets }),
    };
    await gateway.handleSessionsRevoked({ userId: 'u1', reason: 'logout', accessTokenHash: tokenHash('at-1') });
    expect(mine.disconnect).toHaveBeenCalledWith(true);
    expect(other.disconnect).not.toHaveBeenCalled();
    expect(disconnectSockets).not.toHaveBeenCalled();
  });

  it('troca de senha ou desativação derruba todos os sockets da conta', async () => {
    const { gateway } = make(active);
    const rooms: string[] = [];
    const disconnectSockets = jest.fn();
    (gateway as any).server = {
      in: (room: string) => {
        rooms.push(room);
        return { fetchSockets: async () => [], disconnectSockets };
      },
    };
    await gateway.handleSessionsRevoked({ userId: 'u1', reason: 'deactivated' });
    expect(rooms).toEqual(['user:u1']);
    expect(disconnectSockets).toHaveBeenCalledWith(true);
  });
});
