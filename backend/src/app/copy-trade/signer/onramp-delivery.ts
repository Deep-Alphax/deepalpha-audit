import { Logger } from '@nestjs/common';
import { PixDeposit, TreasuryWallet } from '@prisma/client';
import { Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js';
import bs58 from 'bs58';
import { PrismaService } from '../../../prisma/prisma.service';
import { DebridgeClient } from '../../onramp/debridge.client';
import { SOLANA_USDT_MINT, SOLANA_WSOL_MINT, findAsset } from '../../onramp/onramp.assets';
import { envelopeAad, open, wipe } from '../custody/envelope';
import { KeyVault } from '../custody/key-vault';
import { ExecConfig } from '../engine/execution-config';
import { JupiterClient } from './jupiter.client';
import { SolanaRpc } from './solana';
import { assembleDelivery, assembleSwap, resolveMessage } from './swap-builder';
import { ataOf, checkBridgeTx, checkDeliveryTx, checkSwapTx, checkTreasurySimulation } from './tx-policy';

export const TREASURY_ID = 'onramp';
/** AAD do envelope da tesouraria (no lugar do userId da W1). */
export const TREASURY_OWNER = 'treasury:onramp';

const STALE_MS = 3 * 60 * 1000;
/** Sem USDT suficiente (float acabou): tenta de novo quando o USDT da ordem chegar. */
const AWAIT_USDT_MS = 30_000;
const RETRY_MS = 60_000;
const MAX_ATTEMPTS = 5;
const PRIORITY_LAMPORTS = 20_000;
const BASE_FEE = 10_000;
/** Aluguel de ATA nova (~0,002 SOL) + folga. */
const RENT_BUFFER = 3_000_000;
/** Teto de SOL que a ordem do deBridge pode gastar (taxa fixa ~0,015 SOL + folga). */
const MAX_BRIDGE_SOL = 50_000_000;
/** Slippage do swap na tesouraria: estável→estável apertado, resto mais solto. */
const SWAP_SLIPPAGE = { stable: 50, other: 300 } as const;

class Retry extends Error {}

/**
 * Entrega do depósito via Pix (decisão 2026-10-22), no processo SIGNER — o
 * único com `kms:Decrypt`. Uma entrega por vez no cluster (a tesouraria é uma
 * carteira só: saldo e ordem das txs não podem correr em paralelo).
 *
 *  - destino Solana USDT: transferência direta.
 *  - destino Solana SOL/USDC: swap no Jupiter na tesouraria → transferência do
 *    que o swap rendeu (duas txs; cada assinatura gravada antes de enviar).
 *  - destino EVM: ordem do deBridge entregando no endereço do usuário. Depois
 *    de enviada, a API acompanha o status (SENT → DELIVERED).
 *
 * Toda tx passa por política + simulação antes da chave abrir. Depois que uma
 * tx SAIU, nada é reenviado às cegas: falha vira FAILED para a operação.
 */
export class OnrampDelivery {
  private readonly logger = new Logger(OnrampDelivery.name);
  private readonly dln: DebridgeClient;

  constructor(
    private readonly prisma: PrismaService,
    private readonly rpc: SolanaRpc,
    private readonly jup: JupiterClient,
    private readonly vault: KeyVault,
    private readonly exec: ExecConfig,
    debridgeToken?: string,
  ) {
    this.dln = new DebridgeClient(debridgeToken);
  }

  /** Um ciclo: recupera travados e entrega no máximo UM depósito. true = trabalhou. */
  async tick(): Promise<boolean> {
    await this.recoverStale();
    const [d] = await this.prisma.getWriteClient().$queryRaw<PixDeposit[]>`
      UPDATE "PixDeposit" SET "status" = 'SENDING', "lockedAt" = NOW(), "attempts" = "attempts" + 1
       WHERE "id" IN (
         SELECT "id" FROM "PixDeposit"
          WHERE "status" = 'PAID' AND "runAt" <= NOW()
            AND NOT EXISTS (SELECT 1 FROM "PixDeposit" WHERE "status" = 'SENDING')
          ORDER BY "paidAt" LIMIT 1
          FOR UPDATE SKIP LOCKED)
      RETURNING *`;
    if (!d) return false;
    await this.deliver(d);
    return true;
  }

  private async deliver(d: PixDeposit): Promise<void> {
    const db = this.prisma.getWriteClient();
    try {
      const treasury = await db.treasuryWallet.findUnique({ where: { id: TREASURY_ID } });
      if (!treasury) throw new Retry('no_treasury');
      const asset = findAsset(d.chain, d.symbol);
      if (!asset) throw new Error('unknown_asset');

      // Float: precisa do USDT AGORA (o da ordem pode ainda não ter chegado).
      if (!d.swapSignature) {
        const usdt = await this.rpc.tokenBalance(ataOf(treasury.address, SOLANA_USDT_MINT));
        if (usdt < d.sendMicros) {
          await db.pixDeposit.update({
            where: { id: d.id },
            data: { status: 'PAID', lockedAt: null, runAt: new Date(Date.now() + AWAIT_USDT_MS), error: 'awaiting_usdt', attempts: { decrement: 1 } },
          });
          return;
        }
      }

      if (asset.chain !== 'SOLANA') return await this.bridge(d, treasury);
      if (asset.token === SOLANA_USDT_MINT) {
        return await this.send(d, treasury, SOLANA_USDT_MINT, d.sendMicros, 6);
      }
      const out = d.swapOutRaw ? BigInt(d.swapOutRaw) : await this.swap(d, treasury, asset.token);
      const native = asset.token === SOLANA_WSOL_MINT;
      await this.send(d, treasury, native ? null : asset.token, out, asset.decimals);
    } catch (e: any) {
      await this.failOrRetry(d, e);
    }
  }

  // ───────────────────────────── Solana ─────────────────────────────

  /** Swap USDT → moeda na tesouraria. Devolve o que rendeu (fill on-chain). */
  private async swap(d: PixDeposit, t: TreasuryWallet, outMint: string): Promise<bigint> {
    const stable = outMint !== SOLANA_WSOL_MINT;
    const build = await this.jup.build({
      inputMint: SOLANA_USDT_MINT,
      outputMint: outMint,
      amount: d.sendMicros,
      taker: t.address,
      slippageBps: stable ? SWAP_SLIPPAGE.stable : SWAP_SLIPPAGE.other,
      forJitoBundle: false,
    });
    const alts = await this.rpc.fetchAlts(Object.keys(build.addressesByLookupTableAddress ?? {}));
    const bh = await this.rpc.latestBlockhash();
    const tx = assembleSwap({ build, wallet: new PublicKey(t.address), priorityLamports: PRIORITY_LAMPORTS, tip: null, blockhash: bh.blockhash, alts });
    const verdict = checkSwapTx(resolveMessage(tx.message as never, alts), {
      wallet: t.address,
      maxTipLamports: 0,
      maxPriorityLamports: this.exec.maxPriorityLamports,
    });
    if (!verdict.ok) throw new Error(`policy:${verdict.reason}`);
    await this.simulate(tx, t, BigInt(PRIORITY_LAMPORTS + BASE_FEE + RENT_BUFFER), d.sendMicros);

    const sig = await this.sign(tx, t);
    await this.prisma.getWriteClient().pixDeposit.update({ where: { id: d.id }, data: { swapSignature: sig } });
    await this.rpc.send(tx, false);
    await this.rpc.confirm(sig, bh.blockhash, bh.lastValidBlockHeight);
    const out = await this.swapFill(sig, t.address, outMint);
    await this.prisma.getWriteClient().pixDeposit.update({ where: { id: d.id }, data: { swapOutRaw: out.toString() } });
    return out;
  }

  /** O que o swap rendeu: SOL = lamports a mais (já líquidos da taxa); token = delta do mint. */
  private async swapFill(sig: string, wallet: string, outMint: string): Promise<bigint> {
    const fill = await this.rpc.fill(sig, wallet, outMint);
    const out = outMint === SOLANA_WSOL_MINT ? fill.lamportsDelta : fill.tokenDelta;
    if (out <= BigInt(0)) throw new Error('swap_no_output');
    return out;
  }

  /** Transferência final para o usuário (SOL ou token), valor exato. */
  private async send(d: PixDeposit, t: TreasuryWallet, mint: string | null, amount: bigint, decimals: number): Promise<void> {
    const bh = await this.rpc.latestBlockhash();
    const tx = assembleDelivery({
      wallet: new PublicKey(t.address),
      to: new PublicKey(d.toAddress),
      mint: mint ? new PublicKey(mint) : null,
      amount,
      decimals,
      priorityLamports: PRIORITY_LAMPORTS,
      blockhash: bh.blockhash,
    });
    const verdict = checkDeliveryTx(resolveMessage(tx.message as never, []), { wallet: t.address, to: d.toAddress, amount, mint });
    if (!verdict.ok) throw new Error(`policy:${verdict.reason}`);
    const fees = BigInt(PRIORITY_LAMPORTS + BASE_FEE + RENT_BUFFER);
    // SOL: o próprio envio sai do saldo de SOL; token: o USDT não pode mexer (só USDT se for ele).
    await this.simulate(tx, t, mint ? fees : fees + amount, mint === SOLANA_USDT_MINT ? amount : BigInt(0));

    const sig = await this.sign(tx, t);
    const db = this.prisma.getWriteClient();
    await db.pixDeposit.update({ where: { id: d.id }, data: { txSignature: sig } });
    await this.rpc.send(tx, false);
    await this.rpc.confirm(sig, bh.blockhash, bh.lastValidBlockHeight);
    await db.pixDeposit.update({
      where: { id: d.id },
      data: { status: 'DELIVERED', deliveredRaw: amount.toString(), deliveredAt: new Date(), lockedAt: null, error: null },
    });
    this.logger.log(`Depósito ${d.id}: entregue (${d.symbol} na Solana).`);
  }

  // ───────────────────────────── EVM (deBridge) ─────────────────────────────

  private async bridge(d: PixDeposit, t: TreasuryWallet): Promise<void> {
    const asset = findAsset(d.chain, d.symbol)!;
    const order = await this.dln.createTx(asset, d.sendMicros, t.address, d.toAddress);
    const tx = VersionedTransaction.deserialize(order.tx);
    const lookups = tx.message.addressTableLookups.map((l) => l.accountKey.toBase58());
    const alts = await this.rpc.fetchAlts(lookups);
    const verdict = checkBridgeTx(resolveMessage(tx.message as never, alts), {
      wallet: t.address,
      maxPriorityLamports: this.exec.maxPriorityLamports,
    });
    if (!verdict.ok) throw new Error(`policy:${verdict.reason}`);
    const bh = await this.rpc.latestBlockhash();
    tx.message.recentBlockhash = bh.blockhash;
    await this.simulate(tx, t, BigInt(MAX_BRIDGE_SOL), d.sendMicros);

    const sig = await this.sign(tx, t);
    const db = this.prisma.getWriteClient();
    await db.pixDeposit.update({
      where: { id: d.id },
      data: { txSignature: sig, dlnOrderId: order.orderId, estimatedOutRaw: order.outRaw },
    });
    await this.rpc.send(tx, false);
    await this.rpc.confirm(sig, bh.blockhash, bh.lastValidBlockHeight);
    await db.pixDeposit.update({ where: { id: d.id }, data: { status: 'SENT', lockedAt: null, error: null } });
    this.logger.log(`Depósito ${d.id}: ordem ${order.orderId} criada (${d.symbol} na ${d.chain}).`);
  }

  // ───────────────────────────── Apoio ─────────────────────────────

  private async simulate(tx: VersionedTransaction, t: TreasuryWallet, maxSol: bigint, maxUsdt: bigint): Promise<void> {
    const usdtAta = ataOf(t.address, SOLANA_USDT_MINT);
    const [preLamports, preToken] = await Promise.all([this.rpc.balance(t.address), this.rpc.tokenBalance(usdtAta)]);
    const sim = await this.rpc.simulateWithToken(tx, t.address, usdtAta);
    if (sim.err) throw new Retry(`simulation:${JSON.stringify(sim.err).slice(0, 160)}`);
    const verdict = checkTreasurySimulation({
      preLamports: Number(preLamports),
      postLamports: sim.postLamports ?? 0,
      maxSolLamports: Number(maxSol),
      preToken,
      postToken: sim.postToken ?? BigInt(0),
      maxTokenDrop: maxUsdt,
    });
    if (!verdict.ok) throw new Error(`policy:${verdict.reason}`);
  }

  /** Abre a chave da tesouraria SÓ para assinar e zera em seguida. */
  private async sign(tx: VersionedTransaction, t: TreasuryWallet): Promise<string> {
    const dek = await this.vault.decryptDataKey(Buffer.from(t.dekCiphertext), TREASURY_OWNER, t.kekId);
    let secret: Buffer | null = null;
    try {
      secret = open(Buffer.from(t.secretCiphertext), dek, envelopeAad(TREASURY_OWNER, t.id, t.envelopeVersion));
      const kp = Keypair.fromSecretKey(secret);
      if (kp.publicKey.toBase58() !== t.address) throw new Error('key_address_mismatch');
      tx.sign([kp]);
    } finally {
      wipe(dek, secret);
    }
    const s = tx.signatures[0];
    if (!s || s.every((b) => b === 0)) throw new Error('unsigned');
    return bs58.encode(s);
  }

  /**
   * Antes de qualquer tx sair (sem assinatura gravada nesta etapa): volta para
   * a fila com espera. Depois que algo saiu, ou erro de política: FAILED e log
   * — a operação confere on-chain e reenvia ou devolve o Pix.
   */
  private async failOrRetry(d: PixDeposit, e: any): Promise<void> {
    const db = this.prisma.getWriteClient();
    const fresh = await db.pixDeposit.findUnique({ where: { id: d.id } });
    const sentFinal = !!fresh?.txSignature;
    const swapInFlight = !!fresh?.swapSignature && !fresh?.swapOutRaw;
    const msg = String(e?.message ?? e).slice(0, 300);
    const retryable = !sentFinal && !swapInFlight && !msg.startsWith('policy:') && d.attempts < MAX_ATTEMPTS;
    if (retryable) {
      await db.pixDeposit.update({
        where: { id: d.id },
        data: { status: 'PAID', lockedAt: null, runAt: new Date(Date.now() + RETRY_MS), error: msg },
      });
      this.logger.warn(`Depósito ${d.id}: envio adiado (${msg}).`);
      return;
    }
    await db.pixDeposit.update({ where: { id: d.id }, data: { status: 'FAILED', lockedAt: null, error: msg } });
    this.logger.error(`Depósito ${d.id}: envio FALHOU (${msg}) — conferir on-chain e reenviar ou devolver o Pix.`);
  }

  /**
   * Signer caiu no meio: swap enviado sem o fill gravado → lê o fill on-chain
   * e segue; envio final com assinatura → confere on-chain; sem nada enviado →
   * volta para a fila.
   */
  private async recoverStale(): Promise<void> {
    const db = this.prisma.getWriteClient();
    const stale = await db.pixDeposit.findMany({
      where: { status: 'SENDING', lockedAt: { lt: new Date(Date.now() - STALE_MS) } },
      take: 5,
    });
    for (const d of stale) {
      const treasury = await db.treasuryWallet.findUnique({ where: { id: TREASURY_ID } });
      try {
        if (d.txSignature) {
          // A última tx saiu: confirmada = entregue/enviada; senão, operação confere.
          const st = await this.rpc.conn.getSignatureStatus(d.txSignature, { searchTransactionHistory: true });
          const ok = st.value && !st.value.err && st.value.confirmationStatus;
          await db.pixDeposit.update({
            where: { id: d.id },
            data: ok
              ? d.dlnOrderId
                ? { status: 'SENT', lockedAt: null }
                : { status: 'DELIVERED', deliveredAt: new Date(), lockedAt: null }
              : { status: 'FAILED', lockedAt: null, error: 'not_landed_after_restart' },
          });
          continue;
        }
        if (d.swapSignature && !d.swapOutRaw && treasury) {
          const asset = findAsset(d.chain, d.symbol)!;
          const out = await this.swapFill(d.swapSignature, treasury.address, asset.token);
          await db.pixDeposit.update({ where: { id: d.id }, data: { swapOutRaw: out.toString(), status: 'PAID', lockedAt: null } });
          continue;
        }
        await db.pixDeposit.update({ where: { id: d.id }, data: { status: 'PAID', lockedAt: null } });
      } catch (e: any) {
        await db.pixDeposit.update({ where: { id: d.id }, data: { status: 'FAILED', lockedAt: null, error: `stale:${e?.message}` } });
        this.logger.error(`Depósito ${d.id}: recuperação após restart falhou — conferir à mão.`);
      }
    }
  }
}
