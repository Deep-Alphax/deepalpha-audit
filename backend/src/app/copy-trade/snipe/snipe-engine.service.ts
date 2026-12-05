import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { DevSnipe, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { ExecConfig, execConfigFromEnv } from '../engine/execution-config';
import { PUMP_LAUNCH_EVENT, PumpLaunchEvent } from '../../solana-stream/pump.events';
import { SnipeConfig } from './snipe-config';
import { decideLaunchBuy } from './snipe.rules';

class Skip extends Error {}

/**
 * Motor do Dev Snipe — COMPRA (decisão 2026-10-22). Ouve o lançamento no
 * stream gRPC da pump.fun (instância líder) e, para cada snipe do criador,
 * grava a ordem na fila do signer (`SnipeEvent` PENDING). Sem rede no
 * caminho: uma consulta pelo índice `dev, status` e uma transação por snipe.
 *
 * O limite de tokens ("Para depois de N tokens") é atômico: o incremento só
 * acontece se ainda houver vaga, então dois lançamentos quase juntos não
 * passam do limite. Chegou no limite → DONE.
 */
@Injectable()
export class SnipeEngineService {
  private readonly logger = new Logger(SnipeEngineService.name);
  private readonly exec: ExecConfig;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService,
  ) {
    this.exec = execConfigFromEnv((k) => config.get<string>(k));
  }

  @OnEvent(PUMP_LAUNCH_EVENT, { async: true })
  async onLaunch(ev: PumpLaunchEvent): Promise<void> {
    if (this.exec.mode === 'off') return;
    try {
      const snipes = await this.prisma.getReadClient().devSnipe.findMany({
        where: { dev: ev.creator, status: { in: ['ACTIVE', 'PAUSED'] } },
      });
      for (const s of snipes) await this.fire(s, ev);
    } catch (e: any) {
      this.logger.error(`Snipe: lançamento ${ev.mint} falhou: ${e?.message}`, e?.stack);
    }
  }

  private async fire(s: DevSnipe, ev: PumpLaunchEvent): Promise<void> {
    const config = s.config as unknown as SnipeConfig;
    const v = decideLaunchBuy({ status: s.status, config, globalMaxBuySol: this.exec.globalMaxBuySol });
    const db = this.prisma.getWriteClient();
    const base = { snipeId: s.id, userId: s.userId, trigger: 'LAUNCH' as const, sourceId: ev.mint, side: 'BUY' as const, mint: ev.mint };
    try {
      if (v.decision !== 'PENDING') {
        // Registro do lançamento perdido (pausado) — aparece no histórico do snipe.
        await db.snipeEvent.create({ data: { ...base, decision: 'NOT_COPIED', reason: v.reason } });
        return;
      }
      await db.$transaction(async (tx) => {
        const max = config.maxTokens;
        const r = await tx.devSnipe.updateMany({
          where: { id: s.id, status: 'ACTIVE', ...(max != null ? { sniped: { lt: max } } : {}) },
          data: { sniped: { increment: 1 } },
        });
        if (!r.count) throw new Skip();
        await tx.snipeEvent.create({
          data: { ...base, decision: 'PENDING', planSol: new Prisma.Decimal(v.planSol.toFixed(9)) },
        });
        if (max != null) {
          await tx.devSnipe.updateMany({
            where: { id: s.id, sniped: { gte: max } },
            data: { status: 'DONE', statusAt: new Date() },
          });
        }
      });
      this.logger.log(`Snipe ${s.id}: compra de ${ev.mint} na fila (${v.planSol} SOL).`);
    } catch (e) {
      if (e instanceof Skip) return;
      // Mesmo lançamento entregue duas vezes (reconexão) → já registrado.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return;
      throw e;
    }
  }
}
