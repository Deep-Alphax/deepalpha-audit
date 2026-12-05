import { BadRequestException, Injectable, Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../../prisma/prisma.service';
import { SolanaRpc } from '../signer/solana';

/*
 * Excluir conta com dinheiro na W1 (decisão 2026-10-20): a exclusão é um
 * soft-delete e a W1 fica sob custódia — fundos de quem saiu da conta ficariam
 * presos. Enquanto houver SOL, posição real aberta ou saque em andamento, a
 * exclusão é recusada. Sem conseguir ler o saldo, também recusa (fail secure).
 *
 * Módulo próprio e mínimo (banco + RPC): o AuthModule importa só isto, não o
 * módulo inteiro do Copy Trade.
 */

/** Acima disto (≈ 2 taxas de tx) a W1 ainda "tem dinheiro". */
export const CLOSURE_DUST_LAMPORTS = BigInt(10_000);

export interface ClosureFacts {
  hasWallet: boolean;
  pendingWithdrawals: number;
  /** Posições REAIS abertas (as simuladas não têm token on-chain). */
  openPositions: number;
  /** null = leitura do RPC falhou. */
  balanceLamports: bigint | null;
}

/** Motivo para recusar a exclusão, ou null se pode excluir. PURA. */
export function closureBlock(f: ClosureFacts): string | null {
  if (!f.hasWallet) return null;
  if (f.pendingWithdrawals > 0) return 'A withdrawal from your W1 is still in progress. Try again when it completes.';
  if (f.openPositions > 0) {
    return 'Your copies or snipes still hold tokens in your W1. Wait for them to be sold before deleting your account.';
  }
  if (f.balanceLamports == null) return "We couldn't check your W1 balance. Try again in a moment.";
  if (f.balanceLamports >= CLOSURE_DUST_LAMPORTS) {
    const sol = (Number(f.balanceLamports) / 1e9).toLocaleString('en-US', { maximumFractionDigits: 9 });
    return `Your W1 still has ${sol} SOL. Withdraw it before deleting your account.`;
  }
  return null;
}

@Injectable()
export class AccountClosureGuard {
  private readonly logger = new Logger(AccountClosureGuard.name);
  private rpc: SolanaRpc | null = null;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService,
  ) {
    try {
      this.rpc = SolanaRpc.fromEnv((k) => config.get<string>(k));
    } catch {
      this.rpc = null;
    }
  }

  /** Lança 400 com o motivo se a conta ainda tem dinheiro na W1. */
  async assertCanClose(userId: string): Promise<void> {
    const db = this.prisma.getReadClient();
    const wallet = await db.tradingWallet.findUnique({ where: { userId }, select: { address: true } });
    if (!wallet) return;
    const [pendingWithdrawals, copyPositions, snipePositions] = await Promise.all([
      db.withdrawal.count({ where: { userId, status: { in: ['PENDING', 'EXECUTING'] } } }),
      db.copyPosition.count({ where: { copy: { userId }, closedAt: null, simulated: false } }),
      db.snipePosition.count({ where: { snipe: { userId }, closedAt: null, simulated: false } }),
    ]);
    const openPositions = copyPositions + snipePositions;
    let balanceLamports: bigint | null = null;
    if (this.rpc) {
      try {
        balanceLamports = await this.rpc.balance(wallet.address);
      } catch (e: any) {
        this.logger.warn(`Exclusão de conta: saldo da W1 ilegível (${userId}): ${e?.message}`);
      }
    }
    const reason = closureBlock({ hasWallet: true, pendingWithdrawals, openPositions, balanceLamports });
    if (reason) throw new BadRequestException(reason);
  }

  /** Conta excluída: encerra copies e snipes para os motores não operarem mais por ela. */
  async endCopies(userId: string): Promise<void> {
    const db = this.prisma.getWriteClient();
    const ended = { status: 'ENDED' as const, endedAt: new Date(), statusAt: new Date() };
    await db.copy.updateMany({ where: { userId, status: { not: 'ENDED' } }, data: ended });
    await db.devSnipe.updateMany({ where: { userId, status: { not: 'ENDED' } }, data: ended });
  }
}

@Module({
  providers: [AccountClosureGuard],
  exports: [AccountClosureGuard],
})
export class AccountClosureModule {}
