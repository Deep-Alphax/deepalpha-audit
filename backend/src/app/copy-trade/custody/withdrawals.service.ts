import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuditAction } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { CacheRedisService } from '../../../common/services/cache-redis.service';
import { EmailService } from '../../../common/services/email.service';
import { auditBuffer } from '../../../common/audit/audit-buffer';
import { StepUp, StepUpError } from './step-up';
import { W1Service } from './w1.service';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Carência de um endereço novo: conta invadida não saca na hora. */
export const ADDRESS_COOLDOWN_MS = DAY_MS;
/** Reserva para a taxa do próprio saque. */
const WITHDRAW_FEE_SOL = 0.00002;

/**
 * Saque da W1 (decisão 2026-10-20): só para endereço CADASTRADO — confirmado
 * por código e liberado 24 h depois — e cada saque confirmado por código
 * amarrado ao endereço + valor exatos (`StepUp`). Limite diário por usuário.
 *
 * A API só grava o pedido (`Withdrawal PENDING`); quem move o dinheiro é o
 * signer, que revalida endereço, saldo e a própria transação.
 *
 * Funciona SEM plano PRO: o dinheiro é do usuário mesmo se a assinatura cair.
 */
@Injectable()
export class WithdrawalsService {
  private readonly stepUp: StepUp;
  private readonly maxDailySol: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly w1: W1Service,
    private readonly email: EmailService,
    cache: CacheRedisService,
    config: ConfigService,
  ) {
    this.stepUp = new StepUp(cache);
    const v = Number(config.get<string>('W1_MAX_DAILY_WITHDRAW_SOL'));
    this.maxDailySol = Number.isFinite(v) && v > 0 ? v : 50;
  }

  async addresses(userId: string) {
    const rows = await this.prisma.getReadClient().withdrawalAddress.findMany({
      where: { userId, revokedAt: null, confirmedAt: { not: null } },
      orderBy: { createdAt: 'asc' },
    });
    const now = Date.now();
    return rows.map((r) => ({
      id: r.id,
      address: r.address,
      label: r.label,
      activeAt: r.activeAt.toISOString(),
      active: r.activeAt.getTime() <= now,
    }));
  }

  async requestAddressCode(userId: string, address: string): Promise<{ sent: true }> {
    await this.assertNotOwnW1(userId, address);
    const code = await this.issue(userId, { kind: 'address', address });
    await this.email.sendWithdrawalCode(await this.emailOf(userId), code, { kind: 'address', address });
    return { sent: true };
  }

  async confirmAddress(userId: string, address: string, code: string, label = '') {
    await this.assertNotOwnW1(userId, address);
    await this.consume(userId, { kind: 'address', address }, code);
    const now = new Date();
    const row = await this.prisma.getWriteClient().withdrawalAddress.upsert({
      where: { userId_address: { userId, address } },
      // Recadastrar um endereço removido reinicia a carência.
      create: { userId, address, label: label.trim(), confirmedAt: now, activeAt: new Date(now.getTime() + ADDRESS_COOLDOWN_MS) },
      update: { label: label.trim(), confirmedAt: now, revokedAt: null, activeAt: new Date(now.getTime() + ADDRESS_COOLDOWN_MS) },
    });
    auditBuffer.push({ action: AuditAction.WITHDRAW_ADDRESS_CONFIRMED, entity: 'WithdrawalAddress', entityId: row.id, meta: { address } });
    return { id: row.id, address, activeAt: row.activeAt.toISOString() };
  }

  async revokeAddress(userId: string, id: string): Promise<void> {
    const r = await this.prisma.getWriteClient().withdrawalAddress.updateMany({
      where: { id, userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (!r.count) throw new NotFoundException('Address not found');
  }

  async requestWithdrawCode(userId: string, address: string, amountSol: number): Promise<{ sent: true }> {
    const lamports = await this.validateWithdraw(userId, address, amountSol);
    const code = await this.issue(userId, { kind: 'withdraw', address, lamports: lamports.toString() });
    await this.email.sendWithdrawalCode(await this.emailOf(userId), code, {
      kind: 'withdraw',
      address,
      amountSol: formatSol(lamports),
    });
    return { sent: true };
  }

  async confirmWithdraw(userId: string, address: string, amountSol: number, code: string) {
    const lamports = await this.validateWithdraw(userId, address, amountSol);
    await this.consume(userId, { kind: 'withdraw', address, lamports: lamports.toString() }, code);
    const wd = await this.prisma.getWriteClient().withdrawal.create({
      data: { userId, toAddress: address, lamports },
    });
    auditBuffer.push({
      action: AuditAction.WITHDRAW_REQUESTED,
      entity: 'Withdrawal',
      entityId: wd.id,
      meta: { address, sol: formatSol(lamports) },
    });
    return { id: wd.id, status: wd.status };
  }

  async list(userId: string) {
    const rows = await this.prisma.getReadClient().withdrawal.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    return rows.map((w) => ({
      id: w.id,
      toAddress: w.toAddress,
      amountSol: Number(w.lamports) / 1e9,
      status: w.status,
      txSignature: w.txSignature,
      error: w.status === 'FAILED' ? w.error : null,
      createdAt: w.createdAt.toISOString(),
      sentAt: w.sentAt?.toISOString() ?? null,
    }));
  }

  // ───────────────────────────── Regras ─────────────────────────────

  private async validateWithdraw(userId: string, address: string, amountSol: number): Promise<bigint> {
    const db = this.prisma.getReadClient();
    const lamports = BigInt(Math.round(amountSol * 1e9));
    if (lamports <= BigInt(0)) throw new BadRequestException('Enter an amount.');

    const addr = await db.withdrawalAddress.findUnique({ where: { userId_address: { userId, address } } });
    if (!addr || !addr.confirmedAt || addr.revokedAt) throw new BadRequestException('Add and confirm this address first.');
    if (addr.activeAt > new Date()) {
      throw new BadRequestException(`This address unlocks at ${addr.activeAt.toISOString()} (24 h after confirmation).`);
    }
    const pending = await db.withdrawal.count({ where: { userId, status: { in: ['PENDING', 'EXECUTING'] } } });
    if (pending) throw new BadRequestException('A withdrawal is already in progress.');

    const sent = await db.withdrawal.aggregate({
      where: { userId, status: { in: ['PENDING', 'EXECUTING', 'SENT'] }, createdAt: { gte: new Date(Date.now() - DAY_MS) } },
      _sum: { lamports: true },
    });
    const today = Number(sent._sum.lamports ?? 0) / 1e9;
    if (today + amountSol > this.maxDailySol) {
      throw new BadRequestException(`Daily withdrawal limit is ${this.maxDailySol} SOL.`);
    }

    const w = await this.w1.walletOf(userId);
    const bal = w ? await this.w1.balanceSol(w.address, true) : null;
    if (bal == null) throw new BadRequestException('Could not read your W1 balance. Try again.');
    if (amountSol + WITHDRAW_FEE_SOL > bal) throw new BadRequestException('Amount is above your W1 balance.');
    return lamports;
  }

  private async assertNotOwnW1(userId: string, address: string) {
    const w = await this.w1.walletOf(userId);
    if (w?.address === address) throw new BadRequestException('This is your W1 itself.');
  }

  private async issue(userId: string, op: Parameters<StepUp['issue']>[1]) {
    try {
      return await this.stepUp.issue(userId, op);
    } catch (e) {
      if (e instanceof StepUpError) throw new BadRequestException(e.message);
      throw e;
    }
  }

  private async consume(userId: string, op: Parameters<StepUp['consume']>[1], code: string) {
    try {
      await this.stepUp.consume(userId, op, code);
    } catch (e) {
      if (e instanceof StepUpError) throw new BadRequestException(e.message);
      throw e;
    }
  }

  private async emailOf(userId: string): Promise<string> {
    const u = await this.prisma.getReadClient().user.findUnique({ where: { id: userId }, select: { email: true } });
    if (!u) throw new NotFoundException('User not found');
    return u.email;
  }
}

function formatSol(lamports: bigint): string {
  return (Number(lamports) / 1e9).toLocaleString('en-US', { maximumFractionDigits: 9 });
}
