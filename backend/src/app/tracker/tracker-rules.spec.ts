import { TradeSide } from '@prisma/client';
import { buyMetrics, median } from './tracker-ingest.service';
import { confluenceScore, threadStatus } from './tracker-read.service';

const t = (iso: string) => new Date(iso);

describe('Tracker — regras puras', () => {
  describe('median', () => {
    it('ímpar, par e vazio', () => {
      expect(median([3, 1, 2])).toBe(2);
      expect(median([4, 1, 3, 2])).toBe(2.5);
      expect(median([])).toBeNull();
    });
  });

  describe('buyMetrics (heavy strike)', () => {
    const prior = [100, 120, 80, 110, 90]; // mediana 100

    it('≥5x a mediana com histórico suficiente = strike e maior de 30d', () => {
      const m = buyMetrics(860, prior);
      expect(m.medianMultiple).toBeCloseTo(8.6);
      expect(m.isStrike).toBe(true);
      expect(m.largest30d).toBe(true);
    });

    it('abaixo de 5x não é strike', () => {
      const m = buyMetrics(400, prior);
      expect(m.isStrike).toBe(false);
      expect(m.largest30d).toBe(true);
    });

    it('sem histórico mínimo não calcula múltiplo (evita strike falso na 1ª compra)', () => {
      const m = buyMetrics(10_000, [100, 100]);
      expect(m.medianMultiple).toBeNull();
      expect(m.isStrike).toBe(false);
      expect(m.largest30d).toBe(false);
    });
  });

  describe('confluenceScore', () => {
    it('limita a 10 e premia carteiras, rank e rapidez', () => {
      expect(confluenceScore(12, 100, 60)).toBe(10);
      expect(confluenceScore(3, 20, 3600)).toBe(2); // 1.5 + 0.6 + 0
      expect(confluenceScore(4, 50, 600)).toBe(6); // 2 + 1.5 + 2 = 5.5 → 6
    });
  });

  describe('threadStatus', () => {
    const call = t('2026-10-01T12:00:00Z');
    const buy = (iso: string, isStrike = false) => ({ side: TradeSide.BUY, at: t(iso), isStrike });
    const sell = (iso: string) => ({ side: TradeSide.SELL, at: t(iso), isStrike: false });

    it('strike tem prioridade', () => {
      expect(threadStatus([buy('2026-10-01T11:00:00Z', true)], call)).toBe('strike');
    });
    it('só call = só falou', () => {
      expect(threadStatus([], call)).toBe('talk_only');
    });
    it('comprou antes / comprou e vendeu / entrou depois / vendeu depois', () => {
      expect(threadStatus([buy('2026-10-01T11:46:00Z')], call)).toBe('bought_before');
      expect(threadStatus([buy('2026-10-01T11:46:00Z'), sell('2026-10-01T12:03:00Z')], call)).toBe('bought_sold');
      expect(threadStatus([buy('2026-10-01T12:10:00Z')], call)).toBe('entered_after');
      expect(threadStatus([sell('2026-10-01T12:03:00Z')], call)).toBe('sold_after');
    });
    it('sem call = compra silenciosa', () => {
      expect(threadStatus([buy('2026-10-01T11:00:00Z')], null)).toBe('silent_buy');
    });
  });
});
