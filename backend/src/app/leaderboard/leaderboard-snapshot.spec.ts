import { BadRequestException } from '@nestjs/common';
import {
  MAX_TRADERS,
  normalizeXHandle,
  sanitizeLeaderboardSnapshot,
  snapshotDay,
} from './leaderboard-snapshot';

/**
 * A foto vem de fora (coletor). O que estes testes travam:
 *  - só `version`, `takenAt` e as listas recusam a foto (400);
 *  - campo fora do formato some ou volta ao padrão, sem derrubar o resto;
 *  - textos e listas internas cortados nos tetos do contrato;
 *  - avatar só `https:`.
 */

const SOL = 'So1anaWa11etAddressxxxxxxxxxxxxxxxxxx1';
const EVM = '0xABCDEFabcdef0123456789abcdef0123456789ab';
const NOW = new Date('2026-11-28T12:00:00Z');

const trader = (over: Record<string, unknown> = {}) => ({
  handle: 'Ansem',
  name: 'Ansem',
  avatarUrl: 'https://pbs.twimg.com/a.jpg',
  radarTier: 'alpha',
  score: 80,
  pnlAll: 1000,
  pnl30: 100,
  winRate: 0.6,
  holdSec: 3600,
  tokens30: 12,
  chains: ['solana'],
  risk: 'low',
  smartFollowers: 50,
  followers: 1000,
  alerts: 0,
  breakdown: [{ key: 'track', score: 70, weight: 20 }],
  traits: [
    { kind: 'buff', icon: 'trending-up', label: 'Early', why: 'Buys early' },
  ],
  reasons: ['Consistent'],
  wallets: [SOL],
  ...over,
});

const snap = (over: Record<string, unknown> = {}) => ({
  version: 1,
  takenAt: '2026-11-28T06:00:00Z',
  traders: [trader()],
  wallets: [
    {
      address: SOL,
      chain: 'solana',
      ownerHandle: 'Ansem',
      pnl30: 10,
      pnlAll: 20,
      winRate: 0.5,
      holdSec: 60,
      tokens30: 3,
      washFlag: false,
      created: 0,
    },
  ],
  ...over,
});

describe('sanitizeLeaderboardSnapshot', () => {
  it('aceita a foto válida e devolve takenAt em ISO', () => {
    const out = sanitizeLeaderboardSnapshot(snap(), NOW);
    expect(out.takenAt).toBe('2026-11-28T06:00:00.000Z');
    expect(out.traders).toHaveLength(1);
    expect(out.wallets).toHaveLength(1);
    expect(out.traders[0]).toMatchObject({
      handle: 'Ansem',
      radarTier: 'alpha',
      wallets: [SOL],
    });
  });

  it.each([
    ['sem objeto', null],
    ['versão errada', snap({ version: 2 })],
    ['takenAt inválido', snap({ takenAt: 'ontem' })],
    ['takenAt no futuro', snap({ takenAt: '2026-12-05T00:00:00Z' })],
    ['traders não é lista', snap({ traders: {} })],
    ['wallets ausente', snap({ wallets: undefined })],
    [
      'traders acima do teto',
      snap({ traders: Array(MAX_TRADERS + 1).fill(trader()) }),
    ],
  ])('400: %s', (_label, input) => {
    expect(() => sanitizeLeaderboardSnapshot(input, NOW)).toThrow(
      BadRequestException,
    );
  });

  it('descarta campo malformado sem recusar a foto', () => {
    const out = sanitizeLeaderboardSnapshot(
      snap({
        traders: [
          trader({
            score: 'alto',
            pnl30: Infinity,
            winRate: 7,
            risk: 'enorme',
            chains: ['solana', 'tron', 'solana'],
            smartFollowers: '50',
            breakdown: [
              { key: 'track', score: 50, weight: 1 },
              { key: 'xpto', score: 1 },
              'x',
            ],
            traits: [
              { kind: 'weird', icon: '<script>', label: 'L', why: 'w' },
              { kind: 'buff' },
            ],
            wallets: [SOL, 'nao-e-endereco', EVM, SOL],
          }),
        ],
      }),
      NOW,
    );
    const t = out.traders[0];
    expect(t.score).toBe(0);
    expect(t.pnl30).toBeNull();
    expect(t.winRate).toBe(1);
    expect(t.risk).toBe('unrated');
    expect(t.chains).toEqual(['solana']);
    expect(t.smartFollowers).toBeNull();
    expect(t.breakdown).toEqual([{ key: 'track', score: 50, weight: 1 }]);
    expect(t.traits).toEqual([
      { kind: 'buff', icon: '', label: 'L', why: 'w' },
    ]);
    // EVM vira minúsculo; endereço repetido e inválido saem.
    expect(t.wallets).toEqual([SOL, EVM.toLowerCase()]);
  });

  it('avatar só https', () => {
    const urls = [
      'http://x.com/a.jpg',
      'javascript:alert(1)',
      'data:image/png;base64,AA',
      'https://ok.com/a.png',
    ];
    const out = sanitizeLeaderboardSnapshot(
      snap({
        traders: urls.map((avatarUrl, i) =>
          trader({ handle: `t${i}`, avatarUrl }),
        ),
      }),
      NOW,
    );
    expect(out.traders.map((t) => t.avatarUrl)).toEqual([
      null,
      null,
      null,
      'https://ok.com/a.png',
    ]);
  });

  it('corta textos e listas internas nos tetos', () => {
    const out = sanitizeLeaderboardSnapshot(
      snap({
        traders: [
          trader({
            name: 'n'.repeat(200),
            reasons: Array(10).fill('r'.repeat(500)),
            traits: Array(12).fill({
              kind: 'buff',
              icon: 'zap',
              label: 'L',
              why: 'w',
            }),
            wallets: Array.from(
              { length: 40 },
              (_, i) => `0x${String(i).padStart(40, '0')}`,
            ),
          }),
        ],
      }),
      NOW,
    );
    const t = out.traders[0];
    expect(t.name).toHaveLength(80);
    expect(t.reasons).toHaveLength(6);
    expect(t.reasons[0]).toHaveLength(300);
    expect(t.traits).toHaveLength(8);
    expect(t.wallets).toHaveLength(30);
  });

  it('tira trader sem handle ou nível, e handle repetido fica com a 1ª posição', () => {
    const out = sanitizeLeaderboardSnapshot(
      snap({
        traders: [
          trader({ handle: '@Ansem', score: 90 }),
          trader({ handle: 'ansem', score: 10 }),
          trader({ handle: 'com espaço' }),
          trader({ handle: 'ok', radarTier: 'bronze' }),
          trader({ handle: 'https://x.com/Zeta' }),
        ],
      }),
      NOW,
    );
    expect(out.traders.map((t) => [t.handle, t.score])).toEqual([
      ['Ansem', 90],
      ['Zeta', 80],
    ]);
  });

  it('wallet: rede tem que bater com o formato; dono malformado vira null', () => {
    const base = snap().wallets[0];
    const out = sanitizeLeaderboardSnapshot(
      snap({
        wallets: [
          { ...base, chain: 'base' }, // Solana marcada como Base
          {
            ...base,
            address: EVM,
            chain: 'bsc',
            ownerHandle: 'dono inválido',
            washFlag: 'yes',
          },
          { ...base, chain: 'tron' },
          { ...base, address: EVM.toLowerCase(), chain: 'base' }, // repetida (caixa diferente)
        ],
      }),
      NOW,
    );
    expect(out.wallets).toEqual([
      expect.objectContaining({
        address: EVM.toLowerCase(),
        chain: 'bsc',
        ownerHandle: null,
        washFlag: false,
      }),
    ]);
  });
});

describe('normalizeXHandle / snapshotDay', () => {
  it.each([
    ['@Ansem', 'ansem'],
    ['https://x.com/Ansem', 'ansem'],
    ['twitter.com/Ansem?lang=en', 'ansem'],
    ['https://www.x.com/Ansem/status/1', 'ansem'],
    ['  ansem ', 'ansem'],
    ['', ''],
  ])('%s → %s', (input, out) => {
    expect(normalizeXHandle(input)).toBe(out);
  });

  it('dia UTC da foto', () => {
    expect(snapshotDay('2026-11-28T23:59:00-03:00').toISOString()).toBe(
      '2026-11-29T00:00:00.000Z',
    );
  });
});
