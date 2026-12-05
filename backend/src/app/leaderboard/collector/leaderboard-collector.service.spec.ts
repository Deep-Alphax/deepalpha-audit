import { generateKeyPairSync } from 'crypto';
import { LeaderboardCollectorService } from './leaderboard-collector.service';
import { RadarBase } from './radar-base';

jest.mock('./radar-base', () => ({ loadRadarBase: jest.fn() }));
jest.mock('./gmgn-scan', () => ({ GmgnScanner: jest.fn() }));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { loadRadarBase } = require('./radar-base');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { GmgnScanner } = require('./gmgn-scan');

// base58: sem 0, O, I, l
const SOL = (i: number) => `So${'abcdefghijkmnopqrstuvwxyz'[i]}`.padEnd(44, 'A');
const PEM = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;

function base(n: number): RadarBase {
  return {
    version: 2,
    people: [
      {
        handle: 'alice', oldHandle: null, name: 'Alice', photoUrl: null, origins: ['kolscan'], tags: [],
        smartFollowers: 500, followers: 50_000, followedBy: 3, xValidated: 'sim', verified: true,
        smartList: false, eliteFollowers: [], bigName: false, manualMotion: null,
        kolscan: null, deletedCas: null, dd: null,
        wallets: [{ address: SOL(0), net: 'SOLANA', tags: [], pnlUsd: null }],
      },
    ],
    wallets: Array.from({ length: n }, (_, i) => ({ address: SOL(i), net: 'SOLANA', bscRanked: false })),
    reputation: [],
    onchain: {},
    launches: {},
  };
}

function reading(buys: number) {
  return {
    sol: {
      profits: { buy: buys, sell: buys, realized_profit: '5000', total_profit: '90000' },
      stats: { native_balance: '10', pnl_stat: { token_num: 40, winrate: 0.6 }, common: { tags: [] } },
      holdings: { list: [] },
    },
  };
}

function setup(env: Record<string, string | undefined>) {
  const state: { tierHistory?: unknown } = {};
  const upserts: any[] = [];
  const prisma = {
    getReadClient: () => ({
      leaderboardCollectorState: { findUnique: jest.fn(async () => (state.tierHistory ? { tierHistory: state.tierHistory } : null)) },
    }),
    getWriteClient: () => ({
      leaderboardCollectorState: {
        upsert: jest.fn(async (a: any) => {
          upserts.push(a);
          if (a.update.tierHistory) state.tierHistory = a.update.tierHistory;
        }),
      },
    }),
  };
  const config = { get: (k: string) => env[k] };
  const cache = { tryLock: jest.fn(async () => true), unlock: jest.fn(async () => undefined) };
  const leaderboard = { ingest: jest.fn(async (s: any) => ({ id: '1', takenAt: s.takenAt, traders: s.traders.length, wallets: s.wallets.length })) };
  const svc = new LeaderboardCollectorService(prisma as any, config as any, cache as any, leaderboard as any);
  return { svc, upserts, leaderboard, cache, state };
}

function fakeScan(n: number, failures: number) {
  GmgnScanner.mockImplementation(() => ({
    scan: async () => ({
      readings: new Map(Array.from({ length: n }, (_, i) => [SOL(i), reading(2)])),
      active: n,
      read: n,
      withError: failures,
      failures: new Set(Array.from({ length: failures }, (_, i) => SOL(i))),
      errors: failures ? ['stats: timeout'] : [],
    }),
  }));
}

const KEYS = { GMGN_API_KEY: 'k', GMGN_PRIVATE_KEY: PEM };

describe('LeaderboardCollectorService', () => {
  beforeEach(() => jest.clearAllMocks());

  it('sem as chaves da GMGN não lê nada e registra o motivo', async () => {
    const { svc, leaderboard, upserts } = setup({});
    const r = await svc.run('admin');
    expect(r?.status).toBe('config');
    expect(r?.message).toContain('GMGN_API_KEY');
    expect(GmgnScanner).not.toHaveBeenCalled();
    expect(leaderboard.ingest).not.toHaveBeenCalled();
    expect(upserts[upserts.length - 1].update.lastStatus).toBe('config');
  });

  it('chave privada inválida é erro de config, sem vazar o valor', async () => {
    const { svc } = setup({ GMGN_API_KEY: 'k', GMGN_PRIVATE_KEY: 'segredo-que-nao-e-pem' });
    const r = await svc.run('admin');
    expect(r?.status).toBe('config');
    expect(r?.message).not.toContain('segredo');
  });

  it('GMGN falhou em mais de 20%: não publica e não grava histórico', async () => {
    loadRadarBase.mockResolvedValue(base(10));
    fakeScan(10, 3);
    const { svc, leaderboard, upserts, state } = setup(KEYS);
    const r = await svc.run('cron');
    expect(r?.status).toBe('gmgn_failed');
    expect(leaderboard.ingest).not.toHaveBeenCalled();
    expect(state.tierHistory).toBeUndefined();
    expect(upserts[upserts.length - 1].update.lastStatus).toBe('gmgn_failed');
  });

  it('até 20% de falha publica pela ingestão e grava o histórico depois', async () => {
    loadRadarBase.mockResolvedValue(base(10));
    fakeScan(10, 2);
    const { svc, leaderboard, state, cache } = setup(KEYS);
    const r = await svc.run('cron');
    expect(r?.status).toBe('ok');
    expect(leaderboard.ingest).toHaveBeenCalledTimes(1);
    const snap = leaderboard.ingest.mock.calls[0][0];
    expect(snap.version).toBe(1);
    expect(snap.wallets.length).toBe(10);
    expect(state.tierHistory).toBeDefined();
    expect(cache.unlock).toHaveBeenCalled();
  });

  it('ingestão que falha não grava histórico', async () => {
    loadRadarBase.mockResolvedValue(base(5));
    fakeScan(5, 0);
    const { svc, leaderboard, state } = setup(KEYS);
    leaderboard.ingest.mockRejectedValueOnce(new Error('db down'));
    const r = await svc.run('admin');
    expect(r?.status).toBe('error');
    expect(state.tierHistory).toBeUndefined();
  });

  it('outra instância com o lock: não roda', async () => {
    const { svc, cache } = setup(KEYS);
    cache.tryLock.mockResolvedValueOnce(false);
    expect(await svc.run('cron')).toBeNull();
    expect(loadRadarBase).not.toHaveBeenCalled();
  });

  it('cron desligado sem LEADERBOARD_COLLECTOR_ENABLED=true', async () => {
    const { svc, cache } = setup(KEYS);
    await svc.daily();
    expect(cache.tryLock).not.toHaveBeenCalled();
  });
});
