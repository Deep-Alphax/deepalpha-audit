import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { Interval } from '@nestjs/schedule';
import { Chain, DepositStatus, PixDeposit } from '@prisma/client';
import QRCode from 'qrcode';
import { PrismaService } from '../../prisma/prisma.service';
import { PIX_WEBHOOK_UNMATCHED_EVENT } from '../billing/pix/pix-payments.service';
import { formatRateMicros, parseRateMicros, webhookRefs } from '../billing/pix/pix-rules';
import { VdcClient, VdcError } from '../billing/pix/vdc.client';
import { DebridgeClient } from './debridge.client';
import {
  DEPOSIT_ASSETS,
  DepositAsset,
  SOLANA_USDT_MINT,
  USDT_DECIMALS,
  debridgeOrderUrl,
  findAsset,
  solscanTx,
  validDestination,
} from './onramp.assets';
import {
  OnrampConfig,
  amountRefusal,
  dlnOutcome,
  fromRaw,
  minBrlCents,
  onrampConfigFromEnv,
  sendMicros,
  usdtToMicros,
} from './onramp.rules';

const DAY_MS = 24 * 60 * 60 * 1000;
const SWEEP_MS = 20_000;
const PRICE_TTL_MS = 2 * 60_000;
/** Cotação de exibição: valor de referência (a Vai de Cripto cota por valor). */
const REFERENCE_BRL_CENTS = 60_000;
const QR_WAIT_STEPS_MS = [600, 900, 1200, 1500, 2000];
/** PENDING sem pagamento depois disto vira EXPIRED (o QR já venceu antes). */
const GIVE_UP_MS = 2 * 60 * 60 * 1000;
/** Ordem cross-chain sem entrega depois disto → log de erro (operação confere). */
const SENT_ALERT_MS = 60 * 60 * 1000;
const MAX_OPEN_PER_USER = 3;
const JUP_PRICE = 'https://lite-api.jup.ag/price/v3';

export interface DepositView {
  id: string;
  status: DepositStatus;
  chain: Chain;
  symbol: string;
  toAddress: string;
  amountBrlCents: number;
  usdt: string;
  brlPerUsdt: string;
  qrCopyPaste: string | null;
  qrImage: string | null;
  expiresAt: string | null;
  paidAt: string | null;
  deliveredAmount: string | null;
  deliveredAt: string | null;
  txUrl: string | null;
  orderUrl: string | null;
  error: string | null;
  createdAt: string;
}

/**
 * Depósito via Pix (decisão 2026-10-22): o usuário paga em reais e recebe a
 * moeda escolhida NA CARTEIRA DELE, em qualquer rede do catálogo.
 *
 *   Pix (Vai de Cripto) → USDT na tesouraria (Solana)
 *     → destino Solana: swap no Jupiter + transferência (signer)
 *     → destino EVM: ordem do deBridge entregando no endereço dele (signer)
 *
 * Antifraude escolhido pelo usuário: SÓ LIMITES, envio na hora em que o Pix
 * compensa (com o USDT de float da tesouraria; sem float, espera o USDT da
 * ordem chegar). Aqui fica o lado SEM chave: cotação, cobrança, webhook e
 * acompanhamento; quem assina e envia é o processo signer.
 */
@Injectable()
export class DepositsService {
  private readonly logger = new Logger(DepositsService.name);
  private readonly cfg: OnrampConfig;
  private readonly dln: DebridgeClient;
  private price: { brlPerUsdt: number; at: number } | null = null;
  private sweeping = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly vdc: VdcClient,
    config: ConfigService,
  ) {
    this.cfg = onrampConfigFromEnv((k) => config.get<string>(k));
    this.dln = new DebridgeClient(config.get<string>('DEBRIDGE_ACCESS_TOKEN') || undefined);
  }

  // ───────────────────────────── Oferta ─────────────────────────────

  private async enabled(): Promise<boolean> {
    if (this.cfg.mode !== 'live' || !this.vdc.configured) return false;
    return !!(await this.prisma.getReadClient().treasuryWallet.findUnique({ where: { id: 'onramp' }, select: { id: true } }));
  }

  async options(userId: string) {
    const enabled = await this.enabled();
    const brlPerUsdt = enabled ? await this.displayPrice().catch(() => null) : null;
    const { user } = await this.spent(userId);
    return {
      enabled,
      assets: DEPOSIT_ASSETS.map((a) => ({ chain: a.chain, symbol: a.symbol, name: a.name, native: a.native })),
      minBrlCents: brlPerUsdt ? minBrlCents(this.cfg, brlPerUsdt) : null,
      maxBrlCents: this.cfg.maxBrlCentsPerDeposit,
      dailyLeftBrlCents: Math.max(0, this.cfg.maxBrlCentsPerUserDay - user),
      feeBps: this.cfg.feeBps,
      brlPerUsdt,
    };
  }

  /** Estimativa: quanto chega na carteira por este valor em reais. */
  async quote(p: { chain: Chain; symbol: string; amountBrlCents: number }) {
    const asset = this.asset(p.chain, p.symbol);
    const brlPerUsdt = await this.displayPrice();
    const usdt = BigInt(Math.floor((p.amountBrlCents / 100 / brlPerUsdt) * 10 ** USDT_DECIMALS));
    const send = sendMicros(this.cfg, usdt, asset.chain !== 'SOLANA');
    let estimatedOut: string | null = null;
    let etaSeconds = asset.chain === 'SOLANA' ? 30 : 120;
    try {
      if (asset.chain === 'SOLANA') {
        estimatedOut = await this.solanaEstimate(asset, send);
      } else {
        const q = await this.dln.quote(asset, send);
        estimatedOut = fromRaw(q.outRaw, q.decimals ?? asset.decimals);
        if (q.etaSeconds) etaSeconds = q.etaSeconds + 30;
      }
    } catch (e: any) {
      this.logger.debug(`Depósito: estimativa ${asset.chain}/${asset.symbol} falhou: ${e?.message}`);
    }
    return {
      amountBrlCents: p.amountBrlCents,
      usdt: fromRaw(usdt, USDT_DECIMALS),
      estimatedOut,
      symbol: asset.symbol,
      etaSeconds,
    };
  }

  /** USDT → moeda na Solana pelo preço do Jupiter (estimativa; o swap real cota de novo). */
  private async solanaEstimate(asset: DepositAsset, send: bigint): Promise<string> {
    const usdt = Number(send) / 10 ** USDT_DECIMALS;
    if (asset.token === SOLANA_USDT_MINT) return usdt.toFixed(2);
    const res = await fetch(`${JUP_PRICE}?ids=${SOLANA_USDT_MINT},${asset.token}`, { signal: AbortSignal.timeout(5_000) });
    const body = (await res.json()) as Record<string, { usdPrice?: number }>;
    const pIn = Number(body[SOLANA_USDT_MINT]?.usdPrice);
    const pOut = Number(body[asset.token]?.usdPrice);
    if (!(pIn > 0 && pOut > 0)) throw new Error('no_price');
    return ((usdt * pIn) / pOut).toFixed(asset.decimals >= 9 ? 4 : 2);
  }

  // ───────────────────────────── Cobrança ─────────────────────────────

  async create(userId: string, dto: { chain: Chain; symbol: string; toAddress: string; amountBrlCents: number }): Promise<DepositView> {
    if (!(await this.enabled())) throw new BadRequestException('Pix deposits are not available right now.');
    const asset = this.asset(dto.chain, dto.symbol);
    const toAddress = dto.toAddress.trim();
    if (!validDestination(asset.chain, toAddress)) throw new BadRequestException('This address is not valid for this network.');
    // Nunca para a nossa própria tesouraria nem para uma W1 (laço de dinheiro).
    const db = this.prisma.getReadClient();
    const [treasury, w1] = await Promise.all([
      db.treasuryWallet.findFirst({ where: { address: toAddress }, select: { id: true } }),
      db.tradingWallet.findUnique({ where: { address: toAddress }, select: { id: true } }),
    ]);
    if (treasury || w1) throw new BadRequestException('Send to your own wallet address.');

    const open = await db.pixDeposit.count({
      where: { userId, status: 'PENDING', createdAt: { gt: new Date(Date.now() - GIVE_UP_MS) } },
    });
    if (open >= MAX_OPEN_PER_USER) throw new BadRequestException('You have open Pix deposits. Pay or wait for them to expire.');

    let quote: { quoteId: string; brlPerUsdt: number };
    try {
      const q = await this.vdc.quote(dto.amountBrlCents);
      quote = { quoteId: q.quoteId, brlPerUsdt: parseRateMicros(typeof q.price === 'number' ? q.price.toFixed(8) : q.price) / 1e6 };
      this.price = { brlPerUsdt: quote.brlPerUsdt, at: Date.now() };
    } catch (e) {
      throw this.refusal(e, 'cotação');
    }
    const spent = await this.spent(userId);
    const refusal = amountRefusal(this.cfg, {
      amountBrlCents: dto.amountBrlCents,
      brlPerUsdt: quote.brlPerUsdt,
      spentUserDay: spent.user,
      spentGlobalDay: spent.global,
    });
    if (refusal) throw new BadRequestException(refusal);

    const usdt = BigInt(Math.floor((dto.amountBrlCents / 100 / quote.brlPerUsdt) * 10 ** USDT_DECIMALS));
    const write = this.prisma.getWriteClient();
    // Gravado ANTES do `buy`: o nosso id vai como `external_id` (conciliação).
    const row = await write.pixDeposit.create({
      data: {
        userId,
        chain: asset.chain,
        symbol: asset.symbol,
        toAddress,
        amountBrlCents: dto.amountBrlCents,
        brlPerUsdt: formatRateMicros(Math.round(quote.brlPerUsdt * 1e6)),
        usdtMicros: usdt,
        sendMicros: sendMicros(this.cfg, usdt, asset.chain !== 'SOLANA'),
      },
    });
    try {
      const order = await this.vdc.buy(quote.quoteId, row.id);
      // O USDT da ORDEM é o que vale (a conta acima é só a estimativa).
      const real = usdtToMicros(order.total_usdt ?? order.total ?? null) ?? usdt;
      await write.pixDeposit.update({
        where: { id: row.id },
        data: { orderId: String(order.id).slice(0, 100), usdtMicros: real, sendMicros: sendMicros(this.cfg, real, asset.chain !== 'SOLANA') },
      });
      await this.vdc.createPayment(String(order.id), row.id).catch((e) => {
        if (!(e instanceof VdcError) || !e.outcomeUnknown) throw e;
        this.logger.warn(`Depósito ${row.id}: parcela Pix com resultado incerto.`);
      });
    } catch (e) {
      await write.pixDeposit.updateMany({ where: { id: row.id, status: 'PENDING' }, data: { status: 'FAILED', error: 'pix_create_failed' } });
      throw this.refusal(e, `cobrança do depósito ${row.id}`);
    }
    let current = await write.pixDeposit.findUniqueOrThrow({ where: { id: row.id } });
    for (const ms of QR_WAIT_STEPS_MS) {
      if (current.qrCopyPaste || current.status !== 'PENDING') break;
      await sleep(ms);
      current = await this.check(current).catch(() => current);
    }
    return this.view(current);
  }

  async get(userId: string, id: string): Promise<DepositView> {
    const row = await this.prisma.getReadClient().pixDeposit.findFirst({ where: { id, userId } });
    if (!row) throw new NotFoundException('Deposit not found.');
    if (row.status === 'PENDING' && !row.qrCopyPaste && row.orderId) {
      return this.view(await this.check(row).catch(() => row));
    }
    return this.view(row);
  }

  async list(userId: string): Promise<{ items: DepositView[] }> {
    const rows = await this.prisma.getReadClient().pixDeposit.findMany({
      where: { userId, NOT: { status: 'FAILED', paidAt: null } },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });
    return { items: await Promise.all(rows.map((r) => this.view(r))) };
  }

  // ───────────────────────────── Pix: estado ─────────────────────────────

  @OnEvent(PIX_WEBHOOK_UNMATCHED_EVENT, { async: true })
  async onWebhook(body: unknown): Promise<boolean> {
    const { externalIds, orderIds } = webhookRefs(body);
    if (!externalIds.length && !orderIds.length) return false;
    const row = await this.prisma.getReadClient().pixDeposit.findFirst({
      where: { OR: [{ id: { in: externalIds } }, { orderId: { in: orderIds } }] },
    });
    if (!row) return false;
    await this.check(row).catch((e) => this.logger.warn(`Depósito ${row.id}: webhook não conferiu: ${e?.message}`));
    return true;
  }

  /** Consulta a parcela Pix (e a ordem, atrás do hash do USDT) e avança o estado. */
  private async check(row: PixDeposit): Promise<PixDeposit> {
    if (!row.orderId) return row;
    const write = this.prisma.getWriteClient();
    const payment = await this.vdc.payment(row.orderId, row.id);
    const intent = payment.intents[0] ?? null;
    const status = intent?.status?.toUpperCase() ?? null;
    const data: Record<string, unknown> = { checkedAt: new Date(), providerStatus: status };
    if (intent?.qr_code && !row.qrCopyPaste) data.qrCopyPaste = intent.qr_code;
    if (intent?.expires_at && !row.expiresAt) data.expiresAt = new Date(intent.expires_at);

    if (row.status === 'PENDING' && status === 'RECEIVED') {
      // Envio na hora: a fila do signer pega agora (usa o float da tesouraria).
      Object.assign(data, { status: 'PAID', paidAt: new Date(), runAt: new Date() });
      this.logger.log(`Depósito ${row.id}: Pix recebido (R$ ${(row.amountBrlCents / 100).toFixed(2)}).`);
    } else if (row.status === 'PENDING' && (status === 'EXPIRED' || status === 'CANCELED' || status === 'FAILED')) {
      data.status = 'EXPIRED';
    }
    if (!row.usdtTxHash && (row.status !== 'PENDING' || status === 'RECEIVED')) {
      const order = await this.vdc.order(row.orderId).catch(() => null);
      if (order?.hash) data.usdtTxHash = String(order.hash).slice(0, 120);
    }
    // Só transições a partir do estado lido (o signer pode ter mexido no meio).
    const r = await write.pixDeposit.updateMany({ where: { id: row.id, status: row.status }, data });
    return r.count ? write.pixDeposit.findUniqueOrThrow({ where: { id: row.id } }) : row;
  }

  // ───────────────────────────── Varredura ─────────────────────────────

  /**
   * Caminho garantido (o webhook é atalho): pendentes recentes, pagos sem o
   * hash do USDT e ordens cross-chain até a entrega.
   */
  @Interval(SWEEP_MS)
  async sweep(): Promise<void> {
    if (this.sweeping || !this.vdc.configured) return;
    this.sweeping = true;
    try {
      const db = this.prisma.getReadClient();
      const now = Date.now();
      const pending = await db.pixDeposit.findMany({
        where: {
          status: 'PENDING',
          orderId: { not: null },
          createdAt: { gt: new Date(now - GIVE_UP_MS) },
          OR: [{ checkedAt: null }, { checkedAt: { lt: new Date(now - SWEEP_MS + 2_000) } }],
        },
        take: 30,
      });
      for (const row of pending) await this.check(row).catch((e) => this.logger.warn(`Depósito ${row.id}: ${e?.message}`));

      await this.prisma.getWriteClient().pixDeposit.updateMany({
        where: { status: 'PENDING', createdAt: { lt: new Date(now - GIVE_UP_MS) } },
        data: { status: 'EXPIRED' },
      });

      const sent = await db.pixDeposit.findMany({ where: { status: 'SENT', dlnOrderId: { not: null } }, take: 30 });
      for (const row of sent) await this.trackOrder(row);
    } catch (e: any) {
      this.logger.error(`Varredura de depósitos falhou: ${e?.message}`);
    } finally {
      this.sweeping = false;
    }
  }

  /** Ordem do deBridge: entregue → DELIVERED; cancelada → FAILED (USDT volta à tesouraria). */
  private async trackOrder(row: PixDeposit): Promise<void> {
    const status = await this.dln.status(row.dlnOrderId!).catch(() => null);
    if (!status) return;
    const outcome = dlnOutcome(status);
    const write = this.prisma.getWriteClient();
    if (outcome === 'delivered') {
      await write.pixDeposit.updateMany({
        where: { id: row.id, status: 'SENT' },
        data: { status: 'DELIVERED', dstStatus: status, deliveredAt: new Date(), deliveredRaw: row.estimatedOutRaw },
      });
    } else if (outcome === 'cancelled') {
      await write.pixDeposit.updateMany({
        where: { id: row.id, status: 'SENT' },
        data: { status: 'FAILED', dstStatus: status, error: 'bridge_cancelled' },
      });
      this.logger.error(`Depósito ${row.id}: ordem ${row.dlnOrderId} CANCELADA — USDT volta à tesouraria; reenviar ou devolver o Pix.`);
    } else {
      if (status !== row.dstStatus) await write.pixDeposit.update({ where: { id: row.id }, data: { dstStatus: status } });
      if (Date.now() - row.updatedAt.getTime() > SENT_ALERT_MS) {
        this.logger.error(`Depósito ${row.id}: ordem ${row.dlnOrderId} há mais de 1 h sem entrega (${status}).`);
      }
    }
  }

  // ───────────────────────────── Apoio ─────────────────────────────

  /** Reais já comprometidos em 24 h (pendentes contam: reservam o limite). */
  private async spent(userId: string): Promise<{ user: number; global: number }> {
    const db = this.prisma.getReadClient();
    const where = { createdAt: { gt: new Date(Date.now() - DAY_MS) }, status: { notIn: ['EXPIRED' as const] } };
    const [user, global] = await Promise.all([
      db.pixDeposit.aggregate({ where: { ...where, userId, NOT: { status: 'FAILED', paidAt: null } }, _sum: { amountBrlCents: true } }),
      db.pixDeposit.aggregate({ where: { ...where, NOT: { status: 'FAILED', paidAt: null } }, _sum: { amountBrlCents: true } }),
    ]);
    return { user: user._sum.amountBrlCents ?? 0, global: global._sum.amountBrlCents ?? 0 };
  }

  private async displayPrice(): Promise<number> {
    if (this.price && Date.now() - this.price.at < PRICE_TTL_MS) return this.price.brlPerUsdt;
    const q = await this.vdc.quote(REFERENCE_BRL_CENTS);
    const brlPerUsdt = parseRateMicros(typeof q.price === 'number' ? q.price.toFixed(8) : q.price) / 1e6;
    this.price = { brlPerUsdt, at: Date.now() };
    return brlPerUsdt;
  }

  private asset(chain: string, symbol: string): DepositAsset {
    const a = findAsset(chain, symbol);
    if (!a) throw new BadRequestException('This coin is not available for deposits.');
    return a;
  }

  private refusal(e: unknown, what: string) {
    const status = e instanceof VdcError ? e.httpStatus : null;
    this.logger.warn(`Depósito: ${what} falhou: ${(e as Error)?.message}`);
    if (status === 422) return new BadRequestException('The Pix provider refused this amount. Try a different value.');
    return new ServiceUnavailableException('Pix deposits are unavailable right now. Try again in a moment.');
  }

  private async view(d: PixDeposit): Promise<DepositView> {
    const asset = findAsset(d.chain, d.symbol);
    const payable = d.status === 'PENDING' && !!d.qrCopyPaste;
    return {
      id: d.id,
      status: d.status,
      chain: d.chain,
      symbol: d.symbol,
      toAddress: d.toAddress,
      amountBrlCents: d.amountBrlCents,
      usdt: fromRaw(d.usdtMicros, USDT_DECIMALS),
      brlPerUsdt: d.brlPerUsdt,
      qrCopyPaste: payable ? d.qrCopyPaste : null,
      qrImage: payable
        ? `data:image/svg+xml;base64,${Buffer.from(
            await QRCode.toString(d.qrCopyPaste!, { type: 'svg', errorCorrectionLevel: 'M', margin: 1 }),
          ).toString('base64')}`
        : null,
      expiresAt: d.expiresAt?.toISOString() ?? null,
      paidAt: d.paidAt?.toISOString() ?? null,
      deliveredAmount: d.deliveredRaw && asset ? fromRaw(d.deliveredRaw, asset.decimals) : null,
      deliveredAt: d.deliveredAt?.toISOString() ?? null,
      txUrl: d.txSignature ? solscanTx(d.txSignature) : null,
      orderUrl: d.dlnOrderId ? debridgeOrderUrl(d.dlnOrderId) : null,
      error: d.status === 'FAILED' ? userError(d.error) : null,
      createdAt: d.createdAt.toISOString(),
    };
  }
}

/** Erro interno → mensagem para o usuário (sem detalhe técnico). */
function userError(code: string | null): string {
  if (code === 'bridge_cancelled') return 'The cross-chain transfer was cancelled. Our team will resend it or refund your Pix.';
  if (code === 'pix_create_failed') return "We couldn't create the Pix. Nothing was charged.";
  return "We couldn't send your crypto. Our team was notified and will resend it or refund your Pix.";
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
