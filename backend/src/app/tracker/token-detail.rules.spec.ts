import { Chain } from '@prisma/client';
import {
  buildSignals,
  deepScore,
  explorerUrl,
  holderRows,
  launchpadLabel,
  liquidityDrop,
  mcDropFromHigh,
  tokenStatus,
  volumeAccelerating,
} from './token-detail.rules';

const NOW = Date.parse('2026-10-08T12:00:00Z');
const ago = (min: number) => new Date(NOW - min * 60_000);

const base = {
  kolBuys: 2,
  calls: 1,
  volume: { h1: 30_000, h6: 60_000 },
  top10Pct: 14,
  dexId: 'pumpswap',
  rugged: false,
  liquidityDropping: false,
};

describe('Drawer do token — regras puras', () => {
  describe('volumeAccelerating', () => {
    it('última hora ≥ 1,5× a média horária das 6h', () => {
      expect(volumeAccelerating({ h1: 15_001, h6: 60_000 })).toBe(true);
      expect(volumeAccelerating({ h1: 10_000, h6: 60_000 })).toBe(false);
    });
    it('sem dado ou sem histórico = desconhecido', () => {
      expect(volumeAccelerating(null)).toBeNull();
      expect(volumeAccelerating({ h1: 100, h6: 0 })).toBeNull();
      expect(volumeAccelerating({ h1: null, h6: 100 })).toBeNull();
    });
  });

  describe('liquidityDrop', () => {
    it('queda ≥40% do pico da janela de 15 min, com os minutos desde o pico', () => {
      const ticks = [
        { at: ago(14), liq: 100_000 },
        { at: ago(10), liq: 120_000 },
        { at: ago(1), liq: 45_600 },
      ];
      expect(liquidityDrop(ticks, NOW)).toEqual({ pct: 0.62, minutes: 10 });
    });
    it('queda pequena, pico fora da janela ou série curta não contam', () => {
      expect(
        liquidityDrop(
          [
            { at: ago(5), liq: 100 },
            { at: ago(1), liq: 80 },
          ],
          NOW,
        ),
      ).toBeNull();
      expect(
        liquidityDrop(
          [
            { at: ago(40), liq: 100 },
            { at: ago(1), liq: 10 },
          ],
          NOW,
        ),
      ).toBeNull();
      expect(liquidityDrop([{ at: ago(1), liq: 10 }], NOW)).toBeNull();
    });
    it('subida (pico = último ponto) não é queda', () => {
      expect(
        liquidityDrop(
          [
            { at: ago(5), liq: 10 },
            { at: ago(1), liq: 100 },
          ],
          NOW,
        ),
      ).toBeNull();
    });
  });

  it('mcDropFromHigh só a partir de 50% abaixo do topo', () => {
    expect(mcDropFromHigh([100, 200, 90])).toBe(0.55);
    expect(mcDropFromHigh([100, 200, 150])).toBeNull();
    expect(mcDropFromHigh([100])).toBeNull();
  });

  it('tokenStatus: rug vence; queda de liquidez ou de MC = risco', () => {
    expect(
      tokenStatus({ rugAt: ago(1), liquidityDrop: null, mcDropFromHigh: null }),
    ).toBe('rugged');
    expect(
      tokenStatus({
        rugAt: null,
        liquidityDrop: { pct: 0.5, minutes: 3 },
        mcDropFromHigh: null,
      }),
    ).toBe('risk');
    expect(
      tokenStatus({ rugAt: null, liquidityDrop: null, mcDropFromHigh: 0.6 }),
    ).toBe('risk');
    expect(
      tokenStatus({ rugAt: null, liquidityDrop: null, mcDropFromHigh: null }),
    ).toBe('normal');
  });

  describe('buildSignals', () => {
    it('8 sinais na ordem do Figma; sem fonte = unknown (nunca inventado)', () => {
      const s = buildSignals(base);
      expect(s.map((x) => x.id)).toEqual([
        'kols_bought',
        'groups_called',
        'rick',
        'volume',
        'holders',
        'liquidity',
        'dev',
        'bundle',
      ]);
      expect(s.map((x) => x.state)).toEqual([
        'good',
        'good',
        'unknown',
        'good',
        'good',
        'good',
        'unknown',
        'unknown',
      ]);
    });
    it('holders concentrados e liquidez caindo viram ruins', () => {
      const s = buildSignals({
        ...base,
        top10Pct: 45,
        liquidityDropping: true,
      });
      expect(s.find((x) => x.id === 'holders')!.state).toBe('bad');
      expect(s.find((x) => x.id === 'liquidity')!.state).toBe('bad');
    });
    it('DEX sem trava de protocolo = liquidez desconhecida; sem compra/call = off', () => {
      const s = buildSignals({
        ...base,
        dexId: 'raydium',
        kolBuys: 0,
        calls: 0,
        top10Pct: null,
      });
      expect(s.find((x) => x.id === 'liquidity')!.state).toBe('unknown');
      expect(s.find((x) => x.id === 'kols_bought')!.state).toBe('off');
      expect(s.find((x) => x.id === 'groups_called')!.state).toBe('off');
      expect(s.find((x) => x.id === 'holders')!.state).toBe('unknown');
    });
  });

  describe('deepScore', () => {
    it('5 bons, nada ruim → Strong', () => {
      expect(deepScore(buildSignals(base), 'normal')).toEqual({
        score: 81,
        tier: 'strong',
      });
    });
    it('sinais de saída derrubam para Danger', () => {
      const s = buildSignals({
        ...base,
        top10Pct: 45,
        liquidityDropping: true,
      });
      expect(deepScore(s, 'risk')).toEqual({ score: 26, tier: 'danger' });
    });
    it('rug = 0', () => {
      expect(deepScore(buildSignals(base), 'rugged')).toEqual({
        score: 0,
        tier: 'danger',
      });
    });
    it('pouco dado fica no meio (Moderate), não vira Strong', () => {
      const s = buildSignals({
        ...base,
        calls: 0,
        volume: null,
        top10Pct: null,
        dexId: null,
      });
      expect(deepScore(s, 'normal')).toEqual({ score: 56, tier: 'moderate' });
    });
  });

  it('holderRows: só top 10 e LP têm fonte; o resto é "—"', () => {
    const rows = holderRows({ top10Pct: 14, dexId: 'pumpswap' });
    expect(rows.map((r) => [r.id, r.pct, r.tone])).toEqual([
      ['top10', 14, 'good'],
      ['dev', null, 'none'],
      ['snipers', null, 'none'],
      ['insiders', null, 'none'],
      ['bundlers', null, 'none'],
      ['lp', 100, 'good'],
      ['fresh', null, 'none'],
    ]);
    expect(holderRows({ top10Pct: 62, dexId: 'raydium' })[0].tone).toBe('bad');
    expect(holderRows({ top10Pct: 62, dexId: 'raydium' })[5].pct).toBeNull();
  });

  it('launchpadLabel e explorerUrl', () => {
    expect(launchpadLabel('pumpfun')).toBe('Pump.fun');
    expect(launchpadLabel('novadex')).toBe('Novadex');
    expect(launchpadLabel(null)).toBeNull();
    expect(explorerUrl(Chain.SOLANA, 'Abc')).toBe(
      'https://solscan.io/token/Abc',
    );
    expect(explorerUrl(Chain.BASE, '0xabc')).toBe(
      'https://basescan.org/token/0xabc',
    );
  });
});
