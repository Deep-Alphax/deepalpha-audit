import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CopyEvent, Prisma, SnipeEvent, TradingWallet, Withdrawal } from '@prisma/client';
import { Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js';
import bs58 from 'bs58';
import { PrismaService } from '../../../prisma/prisma.service';
import { envelopeAad, open, wipe } from '../custody/envelope';
import { KeyVault, keyVaultFromEnv } from '../custody/key-vault';
import { CopyConfig } from '../engine/copy-config';
import { ExecConfig, execConfigFromEnv, modeFor } from '../engine/execution-config';
import { SnipeConfig, slippageFor } from '../snipe/snipe-config';
import { OnrampDelivery } from './onramp-delivery';
import { JupBuild, JupiterClient } from './jupiter.client';
import { SolanaRpc } from './solana';
import { assembleSwap, assembleTransfer, resolveMessage } from './swap-builder';
import { JITO_TIP_ACCOUNTS, WSOL_MINT, checkSimulation, checkSwapTx, checkWithdrawalTx } from './tx-policy';

const D = Prisma.Decimal;
const LAMPORTS = new D(1e9);
/** Ocioso: consulta a fila a cada 250 ms (snipe disputa o lançamento; a consulta é por índice). */
const POLL_MS = 250;
const BATCH = 4;
/**
 * Token recém-lançado pode ainda não ter rota no Jupiter: a compra do snipe
 * tenta montar de novo por até 20 s. Seguro — nada foi enviado ainda.
 */
const SNIPE_BUILD_RETRY_MS = 20_000;
const SNIPE_BUILD_EVERY_MS = 400;
/** EXECUTING sem resposta por mais que isto = worker caiu no meio. */
const STALE_MS = 3 * 60 * 1000;
const MAX_SELL_ATTEMPTS = 3;
const BASE_FEE_LAMPORTS = 10_000;
/** Sobra de até 1% depois de uma venda conta como posição encerrada. */
const DUST = new D('0.01');

class Refused extends Error {}

/**
 * SIGNER (decisão 2026-10-20) — processo SEPARADO da API (`src/signer.ts`),
 * sem porta HTTP, único com permissão `kms:Decrypt`. Consome a fila em
 * Postgres (`CopyEvent.decision = PENDING`, `Withdrawal.status = PENDING`)
 * com `FOR UPDATE SKIP LOCKED`, UMA ordem por vez por usuário.
 *
 * Para cada ordem: cota/monta no Jupiter (/build) → política → simulação →
 * assina (chave aberta só durante a assinatura) → grava a assinatura ANTES de
 * enviar (um restart não reenvia) → envia (RPC ou Jito) → confirma → lê o
 * fill on-chain e atualiza a posição na mesma transação do evento.
 *
 * Compra que falhou depois de enviada NUNCA é reenviada (risco de comprar em
 * dobro); venda tenta até 3 vezes (vender reduz risco).
 */
@Injectable()
export class SignerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SignerService.name);
  private readonly exec: ExecConfig;
  private readonly vault: KeyVault | null;
  private rpc: SolanaRpc | null = null;
  private readonly jup: JupiterClient;
  private running = false;
  private loop: Promise<void> | null = null;
  private readonly onrampLive: boolean;
  private readonly debridgeToken: string | undefined;
  private onramp: OnrampDelivery | null = null;
  private onrampRunning = false;
  private onrampLoop: Promise<void> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService,
  ) {
    const env = (k: string) => config.get<string>(k);
    this.exec = execConfigFromEnv(env);
    this.vault = keyVaultFromEnv(env);
    this.jup = new JupiterClient(env('JUPITER_SWAP_BASE') || 'https://api.jup.ag/swap/v2', env('JUPITER_API_KEY'));
    this.onrampLive = env('ONRAMP_MODE') === 'live';
    this.debridgeToken = env('DEBRIDGE_ACCESS_TOKEN') || undefined;
    try {
      this.rpc = SolanaRpc.fromEnv(env);
    } catch (e: any) {
      this.logger.warn(`Signer sem RPC: ${e?.message}`);
    }
  }

  onModuleInit(): void {
    if (!this.rpc) return;
    // Depósito via Pix: laço próprio (uma entrega pode levar ~30 s confirmando;
    // não pode atrasar as ordens de copy/snipe). Só com cofre e ONRAMP_MODE=live.
    if (this.vault && this.onrampLive) {
      this.onramp = new OnrampDelivery(this.prisma, this.rpc, this.jup, this.vault, this.exec, this.debridgeToken);
      this.onrampLoop = this.runOnramp();
      this.logger.log('Signer: entregas do depósito via Pix ligadas.');
    }
    if (!this.vault && this.exec.mode === 'live') {
      this.logger.error('COPY_EXECUTION_MODE=live sem W1_KEY_VAULT — signer não inicia.');
      return;
    }
    this.running = true;
    this.loop = this.run();
    this.logger.log(`Signer ligado (modo ${this.exec.mode}, cofre ${this.vault?.kekId ?? 'nenhum'}).`);
  }

  async onModuleDestroy(): Promise<void> {
    this.running = false;
    this.onrampRunning = false;
    await Promise.all([this.loop, this.onrampLoop]);
  }

  private async runOnramp(): Promise<void> {
    this.onrampRunning = true;
    while (this.onrampRunning) {
      let worked = false;
      try {
        worked = await this.onramp!.tick();
      } catch (e: any) {
        this.logger.error(`Signer: ciclo de depósitos falhou: ${e?.message}`, e?.stack);
      }
      if (!worked) await sleep(1_000);
    }
  }

  private async run(): Promise<void> {
    while (this.running) {
      let worked = false;
      try {
        await this.recoverStale();
        await this.recoverStaleSnipes();
        const [events, snipes] = await Promise.all([this.claimEvents(), this.claimSnipes()]);
        const withdrawals = this.vault ? await this.claimWithdrawals() : [];
        worked = events.length + snipes.length + withdrawals.length > 0;
        await Promise.all([
          ...snipes.map((e) => this.runSnipe(e)),
          ...events.map((e) => this.runEvent(e)),
          ...withdrawals.map((w) => this.runWithdrawal(w)),
        ]);
      } catch (e: any) {
        this.logger.error(`Signer: ciclo falhou: ${e?.message}`, e?.stack);
      }
      if (!worked) await sleep(POLL_MS);
    }
  }

  // ───────────────────────────── Fila ─────────────────────────────

  /** Uma ordem por usuário por vez: quem já tem EXECUTING espera. */
  private claimEvents(): Promise<CopyEvent[]> {
    return this.prisma.getWriteClient().$queryRaw<CopyEvent[]>`
      UPDATE "CopyEvent" SET "decision" = 'EXECUTING', "lockedAt" = NOW(), "attempts" = "attempts" + 1
       WHERE "id" IN (
         SELECT e."id" FROM "CopyEvent" e
          WHERE e."decision" = 'PENDING'
            AND NOT EXISTS (SELECT 1 FROM "CopyEvent" x WHERE x."userId" = e."userId" AND x."decision" = 'EXECUTING')
          ORDER BY e."createdAt"
          LIMIT ${BATCH}
          FOR UPDATE SKIP LOCKED)
      RETURNING *`;
  }

  private claimWithdrawals(): Promise<Withdrawal[]> {
    return this.prisma.getWriteClient().$queryRaw<Withdrawal[]>`
      UPDATE "Withdrawal" SET "status" = 'EXECUTING', "lockedAt" = NOW(), "attempts" = "attempts" + 1
       WHERE "id" IN (
         SELECT "id" FROM "Withdrawal" WHERE "status" = 'PENDING'
          ORDER BY "createdAt" LIMIT 2 FOR UPDATE SKIP LOCKED)
      RETURNING *`;
  }

  /**
   * Worker caiu com ordem em EXECUTING: sem assinatura → volta para a fila
   * (venda) ou falha (compra); com assinatura → confere on-chain antes de
   * qualquer coisa — nunca reenvia uma compra que pode ter entrado.
   */
  private async recoverStale(): Promise<void> {
    const db = this.prisma.getWriteClient();
    const stale = await db.copyEvent.findMany({
      where: { decision: 'EXECUTING', lockedAt: { lt: new Date(Date.now() - STALE_MS) } },
      take: 10,
    });
    for (const e of stale) {
      if (e.txSignature && this.rpc) {
        const w = await db.tradingWallet.findUnique({ where: { userId: e.userId } });
        try {
          const fill = await this.rpc.fill(e.txSignature, w!.address, e.mint);
          await this.finalizeFill(e, fill.lamportsDelta, fill.tokenDelta);
          continue;
        } catch {
          await this.fail(e, 'not_landed_after_restart');
          this.logger.error(`Copy ${e.id}: tx ${e.txSignature} sem confirmação após restart — conferir à mão.`);
          continue;
        }
      }
      const retry = e.side === 'SELL' && e.attempts < MAX_SELL_ATTEMPTS;
      await db.copyEvent.update({
        where: { id: e.id },
        data: retry ? { decision: 'PENDING', lockedAt: null } : { decision: 'FAILED', error: 'stale' },
      });
    }
  }

  // ───────────────────────────── Ordens de copy ─────────────────────────────

  private async runEvent(e: CopyEvent): Promise<void> {
    const db = this.prisma.getReadClient();
    try {
      const [copy, wallet] = await Promise.all([
        db.copy.findUnique({ where: { id: e.copyId } }),
        db.tradingWallet.findUnique({ where: { userId: e.userId } }),
      ]);
      if (!copy || !wallet) throw new Refused('copy_or_wallet_missing');
      const config = copy.config as unknown as CopyConfig;
      const mode = modeFor(this.exec, e.userId);
      if (mode === 'off') throw new Refused('execution_off');

      if (e.side === 'BUY') await this.buy(e, wallet, config, mode);
      else await this.sell(e, wallet, config, mode);
    } catch (err: any) {
      if (err instanceof Refused) {
        await this.prisma.getWriteClient().copyEvent.update({
          where: { id: e.id },
          data: { decision: 'NOT_COPIED', reason: err.message, lockedAt: null },
        });
        return;
      }
      // A assinatura é gravada DEPOIS do claim: relê — venda que já saiu não volta para a fila.
      const sent = !!(
        await this.prisma.getWriteClient().copyEvent.findUnique({ where: { id: e.id }, select: { txSignature: true } })
      )?.txSignature;
      const retry = e.side === 'SELL' && e.attempts < MAX_SELL_ATTEMPTS && !sent;
      this.logger.warn(`Copy ${e.id} (${e.side}) falhou: ${err?.message}`);
      if (retry) {
        await this.prisma.getWriteClient().copyEvent.update({
          where: { id: e.id },
          data: { decision: 'PENDING', lockedAt: null, error: String(err?.message ?? err).slice(0, 300) },
        });
      } else {
        await this.fail(e, String(err?.message ?? err));
      }
    }
  }

  private async buy(e: CopyEvent, w: TradingWallet, config: CopyConfig, mode: 'shadow' | 'live'): Promise<void> {
    const plan = new D(e.planSol ?? 0);
    if (plan.lte(0)) throw new Refused('no_plan');

    if (mode === 'live' && (await this.spentToday(e.userId)).plus(plan).gt(this.exec.maxDailySolPerUser)) {
      throw new Refused('daily_cap');
    }

    const lamports = BigInt(plan.mul(LAMPORTS).floor().toFixed(0));
    const build = await this.jup.build({
      inputMint: WSOL_MINT,
      outputMint: e.mint,
      amount: lamports,
      taker: w.address,
      slippageBps: config.execution.slippageBps,
      forJitoBundle: config.execution.antiMev,
    });

    if (mode === 'shadow') {
      // O que FARIA: gasto = plano, recebido = cota do Jupiter (unidade mínima).
      await this.finalize(e, 'SHADOW', plan.neg(), new D(build.outAmount));
      return;
    }
    const fill = await this.swap(e, w, config.execution, build, Number(lamports), (sig) => this.markCopySigned(e, sig));
    await this.finalizeFill(e, fill.lamportsDelta, fill.tokenDelta);
  }

  /** Teto diário vale para Copy Trade e Dev Snipe JUNTOS (é o mesmo dinheiro da W1). */
  private async spentToday(userId: string): Promise<Prisma.Decimal> {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const db = this.prisma.getReadClient();
    const where = { userId, side: 'BUY' as const, decision: 'COPIED' as const, executedAt: { gte: since } };
    const [copy, snipe] = await Promise.all([
      db.copyEvent.aggregate({ where, _sum: { filledSol: true } }),
      db.snipeEvent.aggregate({ where, _sum: { filledSol: true } }),
    ]);
    return new D(copy._sum.filledSol ?? 0).plus(snipe._sum.filledSol ?? 0);
  }

  private markCopySigned(e: CopyEvent, signature: string) {
    return this.prisma.getWriteClient().copyEvent.update({ where: { id: e.id }, data: { txSignature: signature } });
  }

  private async sell(e: CopyEvent, w: TradingWallet, config: CopyConfig, mode: 'shadow' | 'live'): Promise<void> {
    // Só a posição do MESMO modo: live nunca vende o que só existiu na simulação.
    const pos = await this.prisma.getReadClient().copyPosition.findUnique({
      where: { copyId_mint_simulated: { copyId: e.copyId, mint: e.mint, simulated: mode === 'shadow' } },
    });
    if (!pos || pos.closedAt || new D(pos.tokens).lte(0)) throw new Refused('no_position');
    const fraction = new D(e.planFraction ?? 1);
    const amount = new D(pos.tokens).mul(fraction).floor();
    if (amount.lte(0)) throw new Refused('nothing_to_sell');

    const build = await this.jup.build({
      inputMint: e.mint,
      outputMint: WSOL_MINT,
      amount: BigInt(amount.toFixed(0)),
      taker: w.address,
      slippageBps: config.execution.slippageBps,
      forJitoBundle: config.execution.antiMev,
    });

    if (mode === 'shadow') {
      await this.finalize(e, 'SHADOW', new D(build.outAmount).div(LAMPORTS), amount.neg());
      return;
    }
    const fill = await this.swap(e, w, config.execution, build, 0, (sig) => this.markCopySigned(e, sig));
    await this.finalizeFill(e, fill.lamportsDelta, fill.tokenDelta);
  }

  /**
   * Monta, valida, simula, assina, envia e confirma. Devolve o fill on-chain.
   * `onSigned` grava a assinatura ANTES do envio (o restart confere on-chain).
   */
  private async swap(
    e: { id: string; mint: string },
    w: TradingWallet,
    execution: { priorityFeeSol: number; antiMev: boolean },
    build: JupBuild,
    spendLamports: number,
    onSigned: (signature: string) => Promise<unknown>,
  ) {
    const rpc = this.rpc!;
    const alts = await rpc.fetchAlts(Object.keys(build.addressesByLookupTableAddress ?? {}));
    const bh = await rpc.latestBlockhash();
    const priority = Math.min(Math.round(execution.priorityFeeSol * 1e9), this.exec.maxPriorityLamports);
    const tipLamports = Math.min(this.exec.jitoTipLamports, this.exec.maxTipLamports);
    const tip = execution.antiMev ? { account: new PublicKey(randomTipAccount()), lamports: tipLamports } : null;
    const wallet = new PublicKey(w.address);
    const tx = assembleSwap({ build, wallet, priorityLamports: priority, tip, blockhash: bh.blockhash, alts });

    const verdict = checkSwapTx(resolveMessage(tx.message as never, alts), {
      wallet: w.address,
      maxTipLamports: this.exec.maxTipLamports,
      maxPriorityLamports: this.exec.maxPriorityLamports,
    });
    if (!verdict.ok) {
      this.logger.error(`POLÍTICA recusou a tx do copy ${e.id}: ${verdict.reason}`);
      throw new Error(`policy:${verdict.reason}`);
    }

    const pre = Number(await rpc.balance(w.address));
    const sim = await rpc.simulate(tx, w.address);
    if (sim.err) throw new Error(`simulation:${JSON.stringify(sim.err).slice(0, 200)}`);
    const simCheck = checkSimulation({
      preLamports: pre,
      postLamports: sim.postLamports ?? 0,
      spendLamports,
      maxFeesLamports: priority + (tip?.lamports ?? 0) + BASE_FEE_LAMPORTS,
    });
    if (!simCheck.ok) {
      this.logger.error(`SIMULAÇÃO recusou a tx do copy ${e.id}: ${simCheck.reason}`);
      throw new Error(`policy:${simCheck.reason}`);
    }

    await this.withKeypair(w, (kp) => tx.sign([kp]));
    const signature = signatureOf(tx);
    // Gravada ANTES de enviar: se o processo cair, o restart confere on-chain.
    await onSigned(signature);
    await rpc.send(tx, !!tip);
    await rpc.confirm(signature, bh.blockhash, bh.lastValidBlockHeight);
    return rpc.fill(signature, w.address, e.mint);
  }

  /** Fill real (lamports/unidade mínima) → SOL/tokens do evento e da posição. */
  private finalizeFill(e: CopyEvent, lamportsDelta: bigint, tokenDelta: bigint) {
    return this.finalize(e, 'COPIED', new D(lamportsDelta.toString()).div(LAMPORTS), new D(tokenDelta.toString()));
  }

  /**
   * Grava o resultado e move a posição NA MESMA transação. `solDelta` < 0 na
   * compra (gastou), > 0 na venda (recebeu, já líquido de taxas).
   */
  private async finalize(
    e: CopyEvent,
    decision: 'COPIED' | 'SHADOW',
    solDelta: Prisma.Decimal,
    tokenDelta: Prisma.Decimal,
  ): Promise<void> {
    await this.prisma.getWriteClient().$transaction(async (tx) => {
      // SHADOW mexe só na posição simulada; COPIED, só na real.
      const simulated = decision === 'SHADOW';
      const key = { copyId_mint_simulated: { copyId: e.copyId, mint: e.mint, simulated } };
      const pos = await tx.copyPosition.findUnique({ where: key });
      let pnl: Prisma.Decimal | null = null;

      if (e.side === 'BUY') {
        const spent = solDelta.neg();
        const got = tokenDelta;
        if (!pos || pos.closedAt) {
          await tx.copyPosition.upsert({
            where: key,
            create: { copyId: e.copyId, mint: e.mint, simulated, tokens: got, costSol: spent },
            update: { tokens: got, costSol: spent, realizedSol: 0, openedAt: new Date(), closedAt: null, targetsHit: [] },
          });
        } else {
          await tx.copyPosition.update({
            where: key,
            data: { tokens: new D(pos.tokens).plus(got), costSol: new D(pos.costSol).plus(spent) },
          });
        }
      } else if (pos) {
        const sold = tokenDelta.neg();
        const held = new D(pos.tokens);
        const share = held.gt(0) ? D.min(sold.div(held), 1) : new D(1);
        const costPart = new D(pos.costSol).mul(share);
        pnl = solDelta.minus(costPart);
        const left = held.minus(sold);
        await tx.copyPosition.update({
          where: key,
          data: {
            tokens: D.max(left, 0),
            costSol: D.max(new D(pos.costSol).minus(costPart), 0),
            realizedSol: new D(pos.realizedSol).plus(pnl),
            // Sobra de até 1% do que havia antes da venda = posição encerrada.
            closedAt: left.lte(held.mul(DUST)) ? new Date() : null,
          },
        });
      }

      await tx.copyEvent.update({
        where: { id: e.id },
        data: {
          decision,
          filledSol: solDelta.abs(),
          filledTokens: tokenDelta.abs(),
          pnlSol: pnl,
          executedAt: new Date(),
          lockedAt: null,
          error: null,
        },
      });
    });
  }

  private fail(e: CopyEvent, error: string) {
    return this.prisma.getWriteClient().copyEvent.update({
      where: { id: e.id },
      data: { decision: 'FAILED', error: error.slice(0, 300), lockedAt: null },
    });
  }

  // ───────────────────────────── Dev Snipe ─────────────────────────────

  /**
   * Fila do Dev Snipe (decisão 2026-10-22): mesma mecânica do copy — uma
   * ordem por usuário por vez nesta fila, `runAt` respeitado (atraso das
   * vendas). Compra primeiro na ordenação: o lançamento não espera.
   */
  private claimSnipes(): Promise<SnipeEvent[]> {
    return this.prisma.getWriteClient().$queryRaw<SnipeEvent[]>`
      UPDATE "SnipeEvent" SET "decision" = 'EXECUTING', "lockedAt" = NOW(), "attempts" = "attempts" + 1
       WHERE "id" IN (
         SELECT e."id" FROM "SnipeEvent" e
          WHERE e."decision" = 'PENDING' AND e."runAt" <= NOW()
            AND NOT EXISTS (SELECT 1 FROM "SnipeEvent" x WHERE x."userId" = e."userId" AND x."decision" = 'EXECUTING')
          ORDER BY (e."side" = 'BUY') DESC, e."runAt"
          LIMIT ${BATCH}
          FOR UPDATE SKIP LOCKED)
      RETURNING *`;
  }

  /** Igual ao copy: com assinatura, confere on-chain; compra sem assinatura não volta. */
  private async recoverStaleSnipes(): Promise<void> {
    const db = this.prisma.getWriteClient();
    const stale = await db.snipeEvent.findMany({
      where: { decision: 'EXECUTING', lockedAt: { lt: new Date(Date.now() - STALE_MS) } },
      take: 10,
    });
    for (const e of stale) {
      if (e.txSignature && this.rpc) {
        const w = await db.tradingWallet.findUnique({ where: { userId: e.userId } });
        try {
          const fill = await this.rpc.fill(e.txSignature, w!.address, e.mint);
          await this.finalizeSnipe(e, 'COPIED', toSol(fill.lamportsDelta), new D(fill.tokenDelta.toString()));
        } catch {
          await this.failSnipe(e, 'not_landed_after_restart');
          this.logger.error(`Snipe ${e.id}: tx ${e.txSignature} sem confirmação após restart — conferir à mão.`);
        }
        continue;
      }
      const retry = e.side === 'SELL' && e.attempts < MAX_SELL_ATTEMPTS;
      await db.snipeEvent.update({
        where: { id: e.id },
        data: retry ? { decision: 'PENDING', lockedAt: null } : { decision: 'FAILED', error: 'stale' },
      });
    }
  }

  private async runSnipe(e: SnipeEvent): Promise<void> {
    const db = this.prisma.getReadClient();
    try {
      const [snipe, wallet] = await Promise.all([
        db.devSnipe.findUnique({ where: { id: e.snipeId } }),
        db.tradingWallet.findUnique({ where: { userId: e.userId } }),
      ]);
      if (!snipe || !wallet) throw new Refused('snipe_or_wallet_missing');
      const config = snipe.config as unknown as SnipeConfig;
      const mode = modeFor(this.exec, e.userId);
      if (mode === 'off') throw new Refused('execution_off');
      if (e.side === 'BUY') await this.snipeBuy(e, wallet, config, mode);
      else await this.snipeSell(e, wallet, config, mode);
    } catch (err: any) {
      const db = this.prisma.getWriteClient();
      if (err instanceof Refused) {
        await db.snipeEvent.update({
          where: { id: e.id },
          data: { decision: 'NOT_COPIED', reason: err.message, lockedAt: null },
        });
        if (e.side === 'BUY') await this.releaseSlot(e);
        return;
      }
      // A assinatura é gravada DEPOIS do claim: relê para saber se a tx chegou a sair.
      const sent = !!(await db.snipeEvent.findUnique({ where: { id: e.id }, select: { txSignature: true } }))?.txSignature;
      const retry = e.side === 'SELL' && e.attempts < MAX_SELL_ATTEMPTS && !sent;
      this.logger.warn(`Snipe ${e.id} (${e.side}) falhou: ${err?.message}`);
      if (retry) {
        await db.snipeEvent.update({
          where: { id: e.id },
          data: { decision: 'PENDING', lockedAt: null, error: String(err?.message ?? err).slice(0, 300) },
        });
      } else {
        await this.failSnipe(e, String(err?.message ?? err));
        // Compra que NÃO chegou a ser enviada não gasta a vaga; a enviada pode ter entrado.
        if (e.side === 'BUY' && !sent && !String(err?.message ?? '').startsWith('policy:')) {
          await this.releaseSlot(e);
        }
      }
    }
  }

  /**
   * Compra que não aconteceu devolve a vaga do "Para depois de N tokens" — o
   * usuário quer N tokens comprados, não N tentativas. DONE volta a esperar.
   */
  private async releaseSlot(e: SnipeEvent): Promise<void> {
    const db = this.prisma.getWriteClient();
    await db.$transaction([
      db.devSnipe.updateMany({ where: { id: e.snipeId, sniped: { gt: 0 } }, data: { sniped: { decrement: 1 } } }),
      db.devSnipe.updateMany({ where: { id: e.snipeId, status: 'DONE' }, data: { status: 'ACTIVE', statusAt: new Date() } }),
    ]);
  }

  private async snipeBuy(e: SnipeEvent, w: TradingWallet, config: SnipeConfig, mode: 'shadow' | 'live'): Promise<void> {
    // Teto global por cima do que o usuário escolheu (o motor já cortou; o signer confere de novo).
    const plan = D.min(new D(e.planSol ?? 0), new D(this.exec.globalMaxBuySol));
    if (plan.lte(0)) throw new Refused('no_plan');
    if (mode === 'live' && (await this.spentToday(e.userId)).plus(plan).gt(this.exec.maxDailySolPerUser)) {
      throw new Refused('daily_cap');
    }
    const lamports = BigInt(plan.mul(LAMPORTS).floor().toFixed(0));
    const build = await this.buildWithRetry({
      inputMint: WSOL_MINT,
      outputMint: e.mint,
      amount: lamports,
      taker: w.address,
      slippageBps: slippageFor(config, 'BUY'),
      forJitoBundle: config.execution.antiMev,
    });
    if (mode === 'shadow') {
      await this.finalizeSnipe(e, 'SHADOW', plan.neg(), new D(build.outAmount));
      return;
    }
    const fill = await this.swap(e, w, config.execution, build, Number(lamports), (sig) => this.markSnipeSigned(e, sig));
    await this.finalizeSnipe(e, 'COPIED', toSol(fill.lamportsDelta), new D(fill.tokenDelta.toString()));
  }

  private async snipeSell(e: SnipeEvent, w: TradingWallet, config: SnipeConfig, mode: 'shadow' | 'live'): Promise<void> {
    // Só a posição do MESMO modo: live nunca vende o que só existiu na simulação.
    const pos = await this.prisma.getReadClient().snipePosition.findUnique({
      where: { snipeId_mint_simulated: { snipeId: e.snipeId, mint: e.mint, simulated: mode === 'shadow' } },
    });
    if (!pos || pos.closedAt || new D(pos.tokens).lte(0)) throw new Refused('no_position');
    const amount = new D(pos.tokens).mul(new D(e.planFraction ?? 1)).floor();
    if (amount.lte(0)) throw new Refused('nothing_to_sell');
    const build = await this.jup.build({
      inputMint: e.mint,
      outputMint: WSOL_MINT,
      amount: BigInt(amount.toFixed(0)),
      taker: w.address,
      slippageBps: slippageFor(config, 'SELL'),
      forJitoBundle: config.execution.antiMev,
    });
    if (mode === 'shadow') {
      await this.finalizeSnipe(e, 'SHADOW', new D(build.outAmount).div(LAMPORTS), amount.neg());
      return;
    }
    const fill = await this.swap(e, w, config.execution, build, 0, (sig) => this.markSnipeSigned(e, sig));
    await this.finalizeSnipe(e, 'COPIED', toSol(fill.lamportsDelta), new D(fill.tokenDelta.toString()));
  }

  /** Token recém-criado pode demorar a ganhar rota: tenta de novo até o prazo. */
  private async buildWithRetry(p: Parameters<JupiterClient['build']>[0]): Promise<JupBuild> {
    const deadline = Date.now() + SNIPE_BUILD_RETRY_MS;
    for (;;) {
      try {
        return await this.jup.build(p);
      } catch (e) {
        if (Date.now() + SNIPE_BUILD_EVERY_MS > deadline) throw e;
        await sleep(SNIPE_BUILD_EVERY_MS);
      }
    }
  }

  private markSnipeSigned(e: SnipeEvent, signature: string) {
    return this.prisma.getWriteClient().snipeEvent.update({ where: { id: e.id }, data: { txSignature: signature } });
  }

  /** Resultado do snipe e a posição NA MESMA transação (mesma conta do copy). */
  private async finalizeSnipe(
    e: SnipeEvent,
    decision: 'COPIED' | 'SHADOW',
    solDelta: Prisma.Decimal,
    tokenDelta: Prisma.Decimal,
  ): Promise<void> {
    await this.prisma.getWriteClient().$transaction(async (tx) => {
      const simulated = decision === 'SHADOW';
      const key = { snipeId_mint_simulated: { snipeId: e.snipeId, mint: e.mint, simulated } };
      const pos = await tx.snipePosition.findUnique({ where: key });
      let pnl: Prisma.Decimal | null = null;

      if (e.side === 'BUY') {
        const spent = solDelta.neg();
        if (!pos || pos.closedAt) {
          await tx.snipePosition.upsert({
            where: key,
            create: { snipeId: e.snipeId, mint: e.mint, simulated, tokens: tokenDelta, costSol: spent },
            update: {
              tokens: tokenDelta,
              costSol: spent,
              realizedSol: 0,
              peakPriceSol: null,
              rulesFired: [],
              openedAt: new Date(),
              closedAt: null,
            },
          });
        } else {
          await tx.snipePosition.update({
            where: key,
            data: { tokens: new D(pos.tokens).plus(tokenDelta), costSol: new D(pos.costSol).plus(spent) },
          });
        }
      } else if (pos) {
        const sold = tokenDelta.neg();
        const held = new D(pos.tokens);
        const share = held.gt(0) ? D.min(sold.div(held), 1) : new D(1);
        const costPart = new D(pos.costSol).mul(share);
        pnl = solDelta.minus(costPart);
        const left = held.minus(sold);
        await tx.snipePosition.update({
          where: key,
          data: {
            tokens: D.max(left, 0),
            costSol: D.max(new D(pos.costSol).minus(costPart), 0),
            realizedSol: new D(pos.realizedSol).plus(pnl),
            closedAt: left.lte(held.mul(DUST)) ? new Date() : null,
          },
        });
      }

      await tx.snipeEvent.update({
        where: { id: e.id },
        data: {
          decision,
          filledSol: solDelta.abs(),
          filledTokens: tokenDelta.abs(),
          pnlSol: pnl,
          executedAt: new Date(),
          lockedAt: null,
          error: null,
        },
      });
    });
  }

  private failSnipe(e: SnipeEvent, error: string) {
    return this.prisma.getWriteClient().snipeEvent.update({
      where: { id: e.id },
      data: { decision: 'FAILED', error: error.slice(0, 300), lockedAt: null },
    });
  }

  // ───────────────────────────── Saques ─────────────────────────────

  private async runWithdrawal(wd: Withdrawal): Promise<void> {
    const db = this.prisma.getWriteClient();
    try {
      const [w, addr] = await Promise.all([
        db.tradingWallet.findUnique({ where: { userId: wd.userId } }),
        db.withdrawalAddress.findUnique({ where: { userId_address: { userId: wd.userId, address: wd.toAddress } } }),
      ]);
      // A API já validou; o signer revalida — é ele quem move o dinheiro.
      if (!w) throw new Error('wallet_missing');
      if (!addr || !addr.confirmedAt || addr.revokedAt || addr.activeAt > new Date()) throw new Error('address_not_active');

      const rpc = this.rpc!;
      const priority = 5_000;
      const balance = await rpc.balance(w.address);
      if (balance < wd.lamports + BigInt(priority + BASE_FEE_LAMPORTS)) throw new Error('insufficient_balance');

      const bh = await rpc.latestBlockhash();
      const tx = assembleTransfer({
        wallet: new PublicKey(w.address),
        to: new PublicKey(wd.toAddress),
        lamports: wd.lamports,
        priorityLamports: priority,
        blockhash: bh.blockhash,
      });
      const verdict = checkWithdrawalTx(resolveMessage(tx.message as never, []), {
        wallet: w.address,
        to: wd.toAddress,
        lamports: wd.lamports,
      });
      if (!verdict.ok) throw new Error(`policy:${verdict.reason}`);
      const sim = await rpc.simulate(tx, w.address);
      if (sim.err) throw new Error(`simulation:${JSON.stringify(sim.err).slice(0, 200)}`);

      await this.withKeypair(w, (kp) => tx.sign([kp]));
      const signature = signatureOf(tx);
      await db.withdrawal.update({ where: { id: wd.id }, data: { txSignature: signature } });
      await rpc.send(tx, false);
      await rpc.confirm(signature, bh.blockhash, bh.lastValidBlockHeight);
      await db.withdrawal.update({
        where: { id: wd.id },
        data: { status: 'SENT', sentAt: new Date(), lockedAt: null, error: null },
      });
    } catch (err: any) {
      this.logger.error(`Saque ${wd.id} falhou: ${err?.message}`);
      await db.withdrawal.update({
        where: { id: wd.id },
        data: { status: 'FAILED', error: String(err?.message ?? err).slice(0, 300), lockedAt: null },
      });
    }
  }

  // ───────────────────────────── Chave ─────────────────────────────

  /**
   * Abre a chave da W1 SÓ durante `fn` e zera a DEK e a secret key em
   * seguida. Confere que a chave aberta é mesmo a do endereço gravado.
   */
  private async withKeypair<T>(w: TradingWallet, fn: (kp: Keypair) => T): Promise<T> {
    if (!this.vault) throw new Error('no_key_vault');
    const dek = await this.vault.decryptDataKey(Buffer.from(w.dekCiphertext), w.userId, w.kekId);
    let secret: Buffer | null = null;
    try {
      secret = open(Buffer.from(w.secretCiphertext), dek, envelopeAad(w.userId, w.id, w.envelopeVersion));
      const kp = Keypair.fromSecretKey(secret);
      if (kp.publicKey.toBase58() !== w.address) throw new Error('key_address_mismatch');
      return fn(kp);
    } finally {
      wipe(dek, secret);
    }
  }
}

/** A assinatura da W1 (1ª da tx) é o id da transação na rede. */
function signatureOf(tx: VersionedTransaction): string {
  const sig = tx.signatures[0];
  if (!sig || sig.every((b) => b === 0)) throw new Error('unsigned');
  return bs58.encode(sig);
}

/** Variação de lamports (fill on-chain) → SOL. */
function toSol(lamports: bigint): Prisma.Decimal {
  return new D(lamports.toString()).div(LAMPORTS);
}

function randomTipAccount(): string {
  const list = [...JITO_TIP_ACCOUNTS];
  return list[Math.floor(Math.random() * list.length)];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
