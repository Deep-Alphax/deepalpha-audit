import type { ProviderSwap } from '../analytics/providers/market-data-provider.interface';
import { WSOL_MINT, historyStats, previewStats, solLeg } from './copy-wallet.rules';
import { copyWalletId, copyWalletLabel, isCopyWalletId } from '../tracker/tracker.constants';

const now = new Date('2026-10-22T12:00:00Z');
const ago = (h: number) => new Date(now.getTime() - h * 3600_000);
const MINT = 'Tok1111111111111111111111111111111111111111';

const swap = (p: Partial<ProviderSwap> = {}): ProviderSwap => ({
  txHash: 'sig1',
  blockTime: ago(1),
  side: 'BUY',
  baseMint: MINT,
  baseAmount: '1000',
  quoteMint: WSOL_MINT,
  quoteAmount: '2',
  usdValue: '300',
  priceUsd: '0.3',
  ...p,
});

describe('solLeg', () => {
  it('token comprado com SOL: lado e quantidades diretos', () => {
    expect(solLeg(swap())).toEqual({
      txHash: 'sig1',
      at: ago(1),
      side: 'BUY',
      mint: MINT,
      tokenAmount: 1000,
      solAmount: 2,
      usdValue: 300,
    });
  });

  it('base em SOL (perna invertida): o token é a quote e o lado vira', () => {
    const leg = solLeg(
      swap({ side: 'BUY', baseMint: WSOL_MINT, baseAmount: '2', quoteMint: MINT, quoteAmount: '1000' }),
    );
    expect(leg).toMatchObject({ side: 'SELL', mint: MINT, tokenAmount: 1000, solAmount: 2 });
  });

  it('fora: sem SOL (stable), SOL↔SOL, quantidade zero e sem assinatura', () => {
    expect(solLeg(swap({ quoteMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' }))).toBeNull();
    expect(solLeg(swap({ baseMint: WSOL_MINT }))).toBeNull();
    expect(solLeg(swap({ quoteAmount: '0' }))).toBeNull();
    expect(solLeg(swap({ txHash: '' }))).toBeNull();
  });
});

describe('prévia da carteira', () => {
  it('histórico: resultado e trades de 30d, sem acerto (sem MC da época)', () => {
    const swaps = [
      solLeg(swap({ txHash: 'a', blockTime: ago(48) }))!,
      solLeg(swap({ txHash: 'b', side: 'SELL', quoteAmount: '5', blockTime: ago(24) }))!,
    ];
    expect(historyStats(swaps, now, false)).toEqual({ hitRate: null, pnlSol: 3, trades: 2, partial: false });
  });

  it('sem atividade na janela → null (o cartão mostra "—")', () => {
    expect(historyStats([], now, false)).toBeNull();
    expect(previewStats(null, false)).toBeNull();
  });

  it('histórico cortado no teto fica marcado como parcial', () => {
    const swaps = [solLeg(swap())!];
    expect(historyStats(swaps, now, true)?.partial).toBe(true);
  });
});

describe('kolId sintético', () => {
  const addr = '7xKXq2Nf8wTzR1bV9mYcA3dLpE6sJ4hU9fQ2';
  it('ida e volta, e o nome curto 4…4', () => {
    const id = copyWalletId(addr);
    expect(id).toBe(`wallet:${addr}`);
    expect(isCopyWalletId(id)).toBe(true);
    expect(isCopyWalletId('reefcalls')).toBe(false);
    expect(copyWalletLabel(id)).toBe('7xKX…9fQ2');
    expect(copyWalletLabel(addr)).toBe('7xKX…9fQ2');
  });
});
