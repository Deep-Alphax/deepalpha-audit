import { randomBytes } from 'node:crypto';
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Interval } from '@nestjs/schedule';
import {
  BillingProvider,
  Chain,
  CryptoPayment,
  CryptoPaymentStatus,
  Plan,
  Prisma,
  SubscriptionStatus,
} from '@prisma/client';
import bs58 from 'bs58';
import { getAddress, hashMessage, Interface } from 'ethers';
import { PrismaService } from '../../../prisma/prisma.service';
import { AffiliatesService } from '../../affiliates/affiliates.service';
import { PLAN_CHANGED_EVENT, type PlanChangedEvent } from '../plan-events';
import {
  addressTopic,
  cryptoBlockReason,
  type CryptoChain,
  DETECTION_WINDOW_MS,
  DISPLAY_TTL_MS,
  EVM,
  EVM_CHAINS,
  type EvmChain,
  type EvmLog,
  evmMissingReceiptPlan,
  type EvmReceipt,
  evmReceiptPayment,
  isEip1271Magic,
  isEoaSignature,
  isEvmChain,
  matchReplacementTransfer,
  nextCryptoPeriodEnd,
  normalizePayerAddress,
  normalizeSignature,
  normalizeTxHash,
  ownershipMessage,
  PRO_PERIOD_DAYS,
  PRO_PRICE_UNITS,
  replacementCandidates,
  replacementScanRange,
  type SolanaTx,
  solanaSubmittedPayment,
  TRANSFER_TOPIC,
  unitsToCents,
  unitsToDecimal,
  USDC,
  USDC_DECIMALS,
} from './crypto-rules';
import { jsonRpc } from './json-rpc';
import { PaymentLedgerService } from '../ledger/payment-ledger.service';

/** Frequência da re-verificação dos hashes informados e ainda não confirmados. */
const SWEEP_MS = 15_000;
/** Teto de verificações por ciclo — cada uma custa algumas chamadas de RPC. */
const VERIFY_PER_SWEEP = 25;
/** Hash informado há mais que isto (ex.: tx presa na mempool)… */
const HOT_SUBMIT_MS = 60 * 60 * 1000;
/** …é re-verificado no máximo a cada 5 min — economiza RPC. */
const COLD_RECHECK_MS = 5 * 60 * 1000;
/** Cobranças abertas por usuário. Segura custo de RPC. */
const MAX_OPEN_PER_USER = 3;
/** Intervalo mínimo entre consultas imediatas ("enviei") da mesma cobrança. */
const SUBMIT_RECHECK_MS = 10_000;
/**
 * Solana: assinatura informada que NUNCA aparece finalizada é descartada depois
 * disto, e o usuário pode pagar de novo. O blockhash expira em ~1–2 min, então
 * 5 min já é certeza de que a transação caiu. (EVM tem regra própria — ver
 * `evmMissingReceiptPlan`: tx na mempool nunca é descartada.)
 */
export const SOLANA_NOT_FOUND_DROP_MS = 5 * 60 * 1000;
/** Cache do blockhash Solana entregue ao front (ele vale ~60s na rede). */
const BLOCKHASH_CACHE_MS = 5_000;

/** `isValidSignature(bytes32,bytes)` do EIP-1271 (carteiras-contrato). */
const EIP1271 = new Interface([
  'function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)',
]);

/** Motivo técnico (`TxVerdict.reason`) → mensagem para o usuário. */
const INVALID_MESSAGE: Record<string, string> = {
  TX_FAILED:
    'This transaction failed on-chain, so no payment was made. Please try again.',
  TX_TOO_OLD: 'This transaction is older than this charge.',
  WRONG_SENDER: 'This transaction was not sent from the connected wallet.',
  TX_ALREADY_USED: 'This transaction was already used for another payment.',
};
const INVALID_DEFAULT = 'This transaction does not pay this charge.';

/**
 * Mensagem do motivo. O valor do WRONG_AMOUNT vem da COBRANÇA (não do preço
 * atual): quem abriu a cobrança antes de uma troca de preço paga o valor dela.
 */
function invalidMessage(reason: string, amountUnits: bigint): string {
  if (reason === 'WRONG_AMOUNT') {
    return `This transaction did not send exactly ${unitsToDecimal(amountUnits)} USDC. Contact support with the transaction hash.`;
  }
  return INVALID_MESSAGE[reason] ?? INVALID_DEFAULT;
}

export interface CryptoPaymentView {
  id: string;
  /** Rede da cobrança — a carteira precisa estar nela para pagar. */
  chain: CryptoChain;
  status: CryptoPaymentStatus;
  token: 'USDC';
  tokenAddress: string;
  /** Casas do token NA REDE (6; 18 no Binance-Peg da BSC). */
  tokenDecimals: number;
  /** Chain id EVM (para trocar a rede da carteira); null na Solana. */
  chainId: number | null;
  /** Valor EXATO a enviar, em decimal ("100"), o GRAVADO na cobrança. */
  amount: string;
  receiver: string;
  /** Solana: chave a incluir (somente leitura) na instrução de transferência. */
  reference: string | null;
  /** EVM: mensagem que a carteira assina para provar a posse; null na Solana. */
  ownershipMessage: string | null;
  periodDays: number;
  expiresAt: string;
  confirmedAt: string | null;
  txHash: string | null;
  /** Hash informado pelo front, ainda em verificação (null = pode pagar). */
  submittedTxHash: string | null;
  /** Carteira conectada que enviou o pagamento. */
  declaredPayer: string | null;
}

/**
 * O que a rede disse sobre o hash informado. `PAID.txHash` é a transação que DE
 * FATO pagou — a substituta, num "speed up".
 */
type TxCheck =
  | { status: 'PAID'; payer: string; txHash: string }
  | { status: 'INVALID'; reason: string; detail?: string }
  | 'WAIT'
  | 'DROP';

/** Subconjunto de `eth_getTransactionByHash`. */
interface EvmTx {
  from: string;
  nonce: string;
}

/** Resultado de uma verificação — o `submit` usa para responder ao usuário. */
type VerifyOutcome =
  | { kind: 'PAID' }
  | { kind: 'PENDING' }
  | { kind: 'DROPPED' }
  | { kind: 'INVALID'; reason: string };

type Blockhash = { blockhash: string; lastValidBlockHeight: number };

/**
 * Pré-pago em USDC (Solana + 6 redes EVM), verificado pelo PRÓPRIO backend.
 *
 * Fluxo: o usuário abre uma cobrança → paga EXATAMENTE o valor dela (o
 * `PRO_PRICE_UNITS` da criação, hoje 100 USDC) pela carteira conectada no
 * front (nas EVM, assina antes a mensagem da cobrança) → o front informa o
 * hash → o backend confere ESSA transação on-chain (recibo nas EVM,
 * `getTransaction` na Solana) e credita 30 dias de PRO. Não há varredura de
 * blocos: o ciclo periódico só re-verifica cobranças com hash informado que
 * ainda aguardam confirmação (e, nas EVM, procura a substituta de um "speed
 * up"). Não renova: vencido o `currentPeriodEnd`, o `entitlement.ts` devolve
 * FREE sem evento nenhum.
 *
 * O hash sozinho não basta (é público): a transação precisa sair da carteira
 * que PROVOU a posse assinando a mensagem da cobrança (EVM) ou conter a
 * `reference` da cobrança (Solana).
 *
 * Idempotência (verifica no "enviei" E no ciclo, possivelmente em mais de uma
 * instância):
 *  - a cobrança só sai de PENDING uma vez (`updateMany where status=PENDING`);
 *  - `@@unique([chain, txHash])` impede a mesma transação creditar duas cobranças;
 *  - a comissão de afiliado é travada por (`crypto:<chain>:<tx>`, nível).
 *
 * Sem carteira configurada, a família (Solana / EVM) fica desligada — o backend
 * sobe normalmente, como o Stripe sem chave.
 */
@Injectable()
export class CryptoPaymentsService implements OnModuleInit {
  private readonly logger = new Logger(CryptoPaymentsService.name);
  private readonly receivers = new Map<CryptoChain, string>();
  private sweeping = false;
  private blockhashCache: { at: number; value: Promise<Blockhash> } | null =
    null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly affiliates: AffiliatesService,
    private readonly events: EventEmitter2,
    private readonly ledger: PaymentLedgerService,
  ) {}

  onModuleInit(): void {
    const sol = this.config.get<string>('CRYPTO_RECEIVER_SOLANA')?.trim();
    if (sol) {
      try {
        if (bs58.decode(sol).length !== 32) throw new Error('len');
        this.receivers.set(Chain.SOLANA, sol);
      } catch {
        this.logger.error(
          'CRYPTO_RECEIVER_SOLANA inválido — Solana desligada.',
        );
      }
    }

    const evm = this.config.get<string>('CRYPTO_RECEIVER_EVM')?.trim();
    if (evm) {
      let address: string | null = null;
      try {
        address = getAddress(evm);
      } catch {
        this.logger.error(
          'CRYPTO_RECEIVER_EVM inválido — redes EVM desligadas.',
        );
      }
      if (address) {
        for (const chain of this.enabledEvmChains()) {
          this.receivers.set(chain, address);
        }
      }
    }

    if (this.receivers.size === 0) {
      this.logger.warn(
        'Nenhuma carteira cripto configurada — pagamento em cripto desligado.',
      );
    } else {
      this.logger.log(
        `Cripto ligado em: ${[...this.receivers.keys()].join(', ')}`,
      );
    }
  }

  // ─── Configuração ─────────────────────────────────────────────────────────

  /**
   * `CRYPTO_EVM_CHAINS=BASE,ARBITRUM` restringe as redes; ausente = todas. Nome
   * desconhecido é ignorado com aviso (erro de digitação não liga rede errada).
   */
  private enabledEvmChains(): EvmChain[] {
    const raw = this.config.get<string>('CRYPTO_EVM_CHAINS')?.trim();
    if (!raw) return [...EVM_CHAINS];
    const chosen: EvmChain[] = [];
    for (const name of raw.split(',').map((s) => s.trim().toUpperCase())) {
      if (isEvmChain(name)) chosen.push(name);
      else if (name)
        this.logger.warn(`CRYPTO_EVM_CHAINS: rede desconhecida "${name}".`);
    }
    return chosen;
  }

  /** Helius (com key) se houver; senão o RPC público configurado. */
  private get solanaRpc(): string {
    const key = this.config.get<string>('HELIUS_API_KEY');
    return key
      ? `https://mainnet.helius-rpc.com/?api-key=${key}`
      : (this.config.get<string>('SOLANA_RPC_URL') ??
          'https://api.mainnet-beta.solana.com');
  }

  /** `EVM_RPC_<CHAIN>` se houver; senão o RPC público da tabela. */
  private evmRpc(chain: EvmChain): string {
    return this.config.get<string>(`EVM_RPC_${chain}`) ?? EVM[chain].defaultRpc;
  }

  /** Blocos de margem antes de confiar num recibo. `EVM_CONFIRMATIONS_<CHAIN>` sobrescreve. */
  private evmConfirmations(chain: EvmChain): bigint {
    const n = Number(this.config.get<string>(`EVM_CONFIRMATIONS_${chain}`));
    return BigInt(Number.isInteger(n) && n >= 1 ? n : EVM[chain].confirmations);
  }

  /** Redes ligadas + preço — o front monta o seletor com isto. */
  options() {
    return {
      token: 'USDC' as const,
      amount: unitsToDecimal(PRO_PRICE_UNITS),
      periodDays: PRO_PERIOD_DAYS,
      chains: [...this.receivers.keys()],
    };
  }

  // ─── Cobranças ────────────────────────────────────────────────────────────

  async create(userId: string, chain: CryptoChain): Promise<CryptoPaymentView> {
    const receiver = this.receivers.get(chain);
    if (!receiver) {
      throw new BadRequestException(`Payments on ${chain} are not available.`);
    }

    const now = new Date();
    const sub = await this.prisma.subscription.findUnique({
      where: { userId },
    });
    if (cryptoBlockReason(sub, now)) {
      throw new BadRequestException(
        'You have an active card subscription. Cancel it first — your crypto days will start when it ends.',
      );
    }

    // Reaproveita a cobrança da mesma rede em vez de abrir outra. Primeiro a que
    // já tem hash em verificação, MESMO vencida: reabrir o modal enquanto confirma
    // não pode oferecer um segundo pagamento. Depois, a aberta ainda no prazo —
    // clicar duas vezes (ou recarregar) não gera duas cobranças. Cobrança antiga
    // com outro valor (centavos únicos antes do valor fixo, ou preço antigo)
    // não é reaproveitada: a nova sai pelo preço atual. A antiga, se o usuário
    // já pagou por ela, continua sendo verificada pelo valor GRAVADO nela.
    // Cobrança velha sem hash só ocupa vaga até vencer (DETECTION_WINDOW_MS).
    const confirming = await this.prisma.cryptoPayment.findFirst({
      where: {
        userId,
        chain,
        status: CryptoPaymentStatus.PENDING,
        submittedTxHash: { not: null },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (confirming) return this.view(confirming);

    const reusable = await this.prisma.cryptoPayment.findFirst({
      where: {
        userId,
        chain,
        status: CryptoPaymentStatus.PENDING,
        receiver,
        amountUnits: PRO_PRICE_UNITS,
        submittedTxHash: null,
        expiresAt: { gt: new Date(now.getTime() + 5 * 60 * 1000) },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (reusable) return this.view(reusable);

    const open = await this.prisma.cryptoPayment.count({
      where: {
        userId,
        status: CryptoPaymentStatus.PENDING,
        expiresAt: { gt: now },
      },
    });
    if (open >= MAX_OPEN_PER_USER) {
      throw new BadRequestException(
        'Too many open payments. Finish or wait for one to expire.',
      );
    }

    const payment = await this.prisma.cryptoPayment.create({
      data: {
        userId,
        chain,
        receiver,
        amountUnits: PRO_PRICE_UNITS,
        periodDays: PRO_PERIOD_DAYS,
        expiresAt: new Date(now.getTime() + DISPLAY_TTL_MS),
        ...(isEvmChain(chain)
          ? { reference: null, fromBlock: await this.blockNumberOrNull(chain) }
          : { reference: bs58.encode(randomBytes(32)), fromBlock: null }),
      },
    });
    return this.view(payment);
  }

  /**
   * Piso de bloco da cobrança: transação anterior a ela não a paga. RPC fora do
   * ar não impede abrir a cobrança (o `txHash` único ainda barra reúso).
   */
  private async blockNumberOrNull(chain: EvmChain): Promise<bigint | null> {
    try {
      return BigInt(
        await jsonRpc<string>(this.evmRpc(chain), 'eth_blockNumber', []),
      );
    } catch (err) {
      this.logger.warn(
        `${chain}: eth_blockNumber falhou (${(err as Error).message}).`,
      );
      return null;
    }
  }

  /** Só o dono enxerga a cobrança — id de outro usuário é 404, não 403. */
  async get(userId: string, id: string): Promise<CryptoPaymentView> {
    return this.view(await this.owned(userId, id));
  }

  private async owned(userId: string, id: string): Promise<CryptoPayment> {
    const payment = await this.prisma.cryptoPayment.findFirst({
      where: { id, userId },
    });
    if (!payment) throw new NotFoundException('Payment not found.');
    return payment;
  }

  /**
   * "Enviei": o front informa o hash que a carteira conectada devolveu, de qual
   * carteira ele saiu e (EVM) a assinatura da mensagem da cobrança por ela. O
   * servidor confere a prova de posse, grava e verifica NA HORA; ainda não
   * confirmado → continua PENDING e o ciclo periódico segue verificando.
   *
   * Transação que DEFINITIVAMENTE não paga esta cobrança (revertida, valor ou
   * remetente errado…) → o hash é descartado e responde 400, para o usuário
   * poder pagar de novo.
   */
  async submit(
    userId: string,
    id: string,
    rawTxHash: string,
    rawPayer: string,
    rawSignature?: string,
  ): Promise<CryptoPaymentView> {
    const payment = await this.owned(userId, id);
    if (payment.status !== CryptoPaymentStatus.PENDING)
      return this.view(payment);

    const chain = payment.chain as CryptoChain;
    let txHash: string;
    let payer: string;
    let signature: string | null = null;
    try {
      txHash = normalizeTxHash(chain, rawTxHash);
      payer = normalizePayerAddress(chain, rawPayer);
      if (isEvmChain(chain)) signature = normalizeSignature(rawSignature);
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }

    if (payment.submittedTxHash && payment.submittedTxHash !== txHash) {
      throw new BadRequestException(
        'A payment for this charge is already being confirmed.',
      );
    }
    // Prova de posse ANTES de gravar qualquer coisa.
    if (isEvmChain(chain)) {
      await this.assertOwnership(payment, chain, payer, signature!);
    }

    if (!payment.submittedTxHash) {
      // Só grava se ninguém gravou antes (duas abas / duplo clique).
      const saved = await this.prisma.cryptoPayment.updateMany({
        where: {
          id: payment.id,
          status: CryptoPaymentStatus.PENDING,
          submittedTxHash: null,
        },
        data: {
          submittedTxHash: txHash,
          submittedAt: new Date(),
          declaredPayer: payer,
          payerSignature: signature,
        },
      });
      if (saved.count === 0) {
        const raced = await this.owned(userId, id);
        if (raced.status !== CryptoPaymentStatus.PENDING)
          return this.view(raced);
        if (raced.submittedTxHash !== txHash) {
          throw new BadRequestException(
            'A payment for this charge is already being confirmed.',
          );
        }
      } else if (isEvmChain(chain)) {
        await this.recordEvmSubmission(payment, chain, txHash, payer);
      }
    } else if (payment.declaredPayer !== payer) {
      // Mesmo hash, outra carteira: não troca a carteira de uma verificação em curso.
      throw new BadRequestException(INVALID_MESSAGE.WRONG_SENDER);
    }

    // Consulta imediata no máximo a cada 10s por cobrança: clicar "enviei"
    // várias vezes não vira rajada de RPC.
    const current = await this.owned(userId, id);
    const recentlyChecked =
      current.checkedAt !== null &&
      Date.now() - current.checkedAt.getTime() < SUBMIT_RECHECK_MS;
    if (!recentlyChecked && current.status === CryptoPaymentStatus.PENDING) {
      let outcome: VerifyOutcome = { kind: 'PENDING' };
      try {
        outcome = await this.verify(current);
      } catch (err) {
        // RPC fora do ar não é culpa do usuário: fica PENDING e o ciclo tenta.
        this.logger.warn(
          `${chain}: verificação de ${txHash} falhou (${(err as Error).message}).`,
        );
      }
      if (outcome.kind === 'INVALID') {
        throw new BadRequestException(
          invalidMessage(outcome.reason, current.amountUnits),
        );
      }
    }

    return this.view(await this.owned(userId, id));
  }

  /**
   * EVM: `payer` assinou a mensagem desta cobrança? Carteira comum (EOA) é
   * conferida localmente; se não bater, tenta o EIP-1271 (carteira-contrato:
   * Safe, smart wallets) com um `eth_call` na rede da cobrança. Falhou → 400.
   *
   * É isto que impede usar o hash alheio: a transação é pública, mas só o dono
   * da carteira que a enviou consegue assinar.
   */
  private async assertOwnership(
    payment: CryptoPayment,
    chain: EvmChain,
    payer: string,
    signature: string,
  ): Promise<void> {
    const message = ownershipMessage(payment.id, chain);
    if (isEoaSignature(message, signature, payer)) return;

    let valid = false;
    try {
      const result = await jsonRpc<string>(this.evmRpc(chain), 'eth_call', [
        {
          to: payer,
          data: EIP1271.encodeFunctionData('isValidSignature', [
            hashMessage(message),
            signature,
          ]),
        },
        'latest',
      ]);
      valid = isEip1271Magic(result);
    } catch {
      // Endereço sem contrato (EOA) reverte/retorna vazio: assinatura inválida.
      valid = false;
    }
    if (!valid) throw new BadRequestException('Wallet signature is invalid.');
  }

  /**
   * EVM, no "enviei": lê da REDE o remetente e o nonce da tx (e o bloco atual).
   * É o que depois reconhece um "speed up" / "cancel". Tx ainda invisível → só
   * o bloco; remetente e nonce entram quando ela aparecer (ver `verifyEvm`).
   * Remetente diferente da carteira provada → descarta e responde 400. RPC fora
   * do ar não impede o "enviei": o ciclo completa depois.
   */
  private async recordEvmSubmission(
    payment: CryptoPayment,
    chain: EvmChain,
    txHash: string,
    payer: string,
  ): Promise<void> {
    const rpc = this.evmRpc(chain);
    let tx: EvmTx | null = null;
    let head: bigint | null = null;
    try {
      [tx, head] = await Promise.all([
        jsonRpc<EvmTx | null>(rpc, 'eth_getTransactionByHash', [txHash]),
        jsonRpc<string>(rpc, 'eth_blockNumber', []).then((n) => BigInt(n)),
      ]);
    } catch (err) {
      this.logger.warn(
        `${chain}: leitura de ${txHash} no "enviei" falhou (${(err as Error).message}).`,
      );
    }
    if (tx && tx.from.toLowerCase() !== payer) {
      await this.discardSubmitted(payment, txHash);
      throw new BadRequestException(INVALID_MESSAGE.WRONG_SENDER);
    }
    await this.prisma.cryptoPayment.updateMany({
      where: {
        id: payment.id,
        status: CryptoPaymentStatus.PENDING,
        submittedTxHash: txHash,
      },
      data: {
        ...(head !== null ? { submittedBlock: head } : {}),
        ...(tx
          ? {
              submittedFrom: tx.from.toLowerCase(),
              submittedNonce: Number(BigInt(tx.nonce)),
            }
          : {}),
      },
    });
  }

  /**
   * Blockhash recente da Solana para o front montar a transação. Existe para o
   * navegador nunca falar com um RPC (a URL da Helius carrega a API key, e o CSP
   * não precisa liberar nada). Cache curto: vários usuários pagando ao mesmo
   * tempo viram UMA chamada, e a rota não serve para martelar o RPC.
   */
  async solanaBlockhash(): Promise<Blockhash> {
    if (!this.receivers.has(Chain.SOLANA)) {
      throw new BadRequestException('Payments on SOLANA are not available.');
    }
    const now = Date.now();
    if (
      !this.blockhashCache ||
      now - this.blockhashCache.at >= BLOCKHASH_CACHE_MS
    ) {
      const value = jsonRpc<{ value: Blockhash }>(
        this.solanaRpc,
        'getLatestBlockhash',
        [{ commitment: 'confirmed' }],
      ).then((r) => ({
        blockhash: r.value.blockhash,
        lastValidBlockHeight: r.value.lastValidBlockHeight,
      }));
      this.blockhashCache = { at: now, value };
    }
    const cached = this.blockhashCache;
    try {
      return await cached.value;
    } catch (err) {
      // Erro não fica em cache: a próxima chamada tenta de novo.
      if (this.blockhashCache === cached) this.blockhashCache = null;
      this.logger.warn(
        `SOLANA: getLatestBlockhash falhou (${(err as Error).message}).`,
      );
      throw new BadRequestException(
        'Could not reach the Solana network. Try again in a moment.',
      );
    }
  }

  private view(p: CryptoPayment): CryptoPaymentView {
    const chain = p.chain as CryptoChain;
    const evm = isEvmChain(chain) ? EVM[chain] : null;
    return {
      id: p.id,
      chain,
      status: p.status,
      token: 'USDC',
      tokenAddress: USDC[chain],
      tokenDecimals: evm?.decimals ?? USDC_DECIMALS,
      chainId: evm?.chainId ?? null,
      amount: unitsToDecimal(p.amountUnits),
      receiver: p.receiver,
      reference: p.reference,
      ownershipMessage: evm ? ownershipMessage(p.id, chain) : null,
      periodDays: p.periodDays,
      expiresAt: p.expiresAt.toISOString(),
      confirmedAt: p.confirmedAt?.toISOString() ?? null,
      txHash: p.txHash,
      submittedTxHash: p.submittedTxHash,
      declaredPayer: p.declaredPayer,
    };
  }

  // ─── Verificação ──────────────────────────────────────────────────────────

  /**
   * Verifica o hash informado de UMA cobrança e age: credita, descarta (inválido
   * ou não vai pagar) ou deixa pendente. Erro de RPC propaga — quem chama decide.
   */
  private async verify(p: CryptoPayment): Promise<VerifyOutcome> {
    const hash = p.submittedTxHash;
    if (!hash || !p.declaredPayer || p.status !== CryptoPaymentStatus.PENDING)
      return { kind: 'PENDING' };
    const chain = p.chain as CryptoChain;

    const result: TxCheck = isEvmChain(chain)
      ? await this.verifyEvm(p, chain, hash)
      : await this.verifySolana(p, hash);

    await this.prisma.cryptoPayment.updateMany({
      where: { id: p.id, status: CryptoPaymentStatus.PENDING },
      data: { checkedAt: new Date() },
    });

    if (result === 'WAIT') return { kind: 'PENDING' };
    if (result === 'DROP') {
      await this.discardSubmitted(p, hash);
      this.logger.warn(
        `${chain}: ${hash} não pagou e não vai pagar (sumiu/cancelada) — descartado da cobrança ${p.id}.`,
      );
      return { kind: 'DROPPED' };
    }
    if (result.status === 'INVALID') {
      await this.discardSubmitted(p, hash);
      const log = `${chain}: ${hash} não paga a cobrança ${p.id} (${result.reason}${result.detail ? `: ${result.detail}` : ''}) — descartado.`;
      // Valor errado = dinheiro recebido sem crédito: precisa de olho humano.
      if (result.reason === 'WRONG_AMOUNT') this.logger.error(log);
      else this.logger.warn(log);
      return { kind: 'INVALID', reason: result.reason };
    }

    if (result.txHash !== hash) {
      this.logger.log(
        `${chain}: ${hash} foi substituída por ${result.txHash} (speed up) — cobrança ${p.id}.`,
      );
    }
    if (await this.credit(p, result.txHash, result.payer, chain))
      return { kind: 'PAID' };
    // Não creditou: ou outro ciclo/instância já creditou ESTA cobrança (ok), ou
    // a transação já creditou OUTRA cobrança (P2002) — aí o hash não serve aqui.
    const after = await this.prisma.cryptoPayment.findUnique({
      where: { id: p.id },
    });
    if (after?.status !== CryptoPaymentStatus.PENDING) return { kind: 'PAID' };
    await this.discardSubmitted(p, hash);
    return { kind: 'INVALID', reason: 'TX_ALREADY_USED' };
  }

  /**
   * EVM, na rede DA COBRANÇA (a carteira é trocada para ela):
   *  1. recibo do hash informado → paga / não paga / aguardando confirmações;
   *  2. sem recibo → a tx ainda existe? o nonce dela já foi usado por outra?
   *     Sumida (ou nonce usado), procura a substituta ("speed up") — ver
   *     `evmMissingReceiptPlan` e `replacementScanRange`.
   */
  private async verifyEvm(
    p: CryptoPayment,
    chain: EvmChain,
    hash: string,
  ): Promise<TxCheck> {
    const rpc = this.evmRpc(chain);
    const confirmations = this.evmConfirmations(chain);
    const receipt = await jsonRpc<EvmReceipt | null>(
      rpc,
      'eth_getTransactionReceipt',
      [hash],
    );
    const head = BigInt(await jsonRpc<string>(rpc, 'eth_blockNumber', []));

    if (receipt) {
      const verdict = evmReceiptPayment(receipt, {
        chain,
        receiver: p.receiver,
        amountUnits: p.amountUnits,
        payer: p.declaredPayer!,
        fromBlock: p.fromBlock,
      });
      if (verdict.status === 'INVALID') return verdict;
      const depth = head - BigInt(receipt.blockNumber) + BigInt(1);
      return depth < confirmations
        ? 'WAIT'
        : { status: 'PAID', payer: verdict.payer, txHash: hash };
    }

    // Sem recibo. Remetente/nonce: o que foi gravado ou, se a tx apareceu
    // agora, lido dela (e gravado).
    const tx = await jsonRpc<EvmTx | null>(rpc, 'eth_getTransactionByHash', [
      hash,
    ]);
    let from = p.submittedFrom;
    let nonce = p.submittedNonce;
    if (tx && from === null) {
      if (tx.from.toLowerCase() !== p.declaredPayer)
        return { status: 'INVALID', reason: 'WRONG_SENDER' };
      from = tx.from.toLowerCase();
      nonce = Number(BigInt(tx.nonce));
      await this.prisma.cryptoPayment.updateMany({
        where: { id: p.id, submittedTxHash: hash },
        data: {
          submittedFrom: from,
          submittedNonce: nonce,
          ...(p.submittedBlock === null ? { submittedBlock: head } : {}),
        },
      });
    }

    let nonceConsumedLatest = false;
    let nonceConsumedSafe = false;
    if (from !== null && nonce !== null) {
      const account = from;
      const count = (tag: string) =>
        jsonRpc<string>(rpc, 'eth_getTransactionCount', [account, tag]).then(
          (n) => Number(BigInt(n)),
        );
      nonceConsumedLatest = (await count('latest')) > nonce;
      if (nonceConsumedLatest && !tx) {
        // Nonce usado num bloco JÁ confirmado: a outra tx (cancel ou qualquer
        // outra) não volta atrás. Nó sem esse estado histórico → não sabemos,
        // então não descarta por esta via.
        try {
          nonceConsumedSafe =
            (await count('0x' + (head - confirmations).toString(16))) > nonce;
        } catch (err) {
          this.logger.warn(
            `${chain}: nonce em bloco confirmado indisponível (${(err as Error).message}).`,
          );
        }
      }
    }

    const submittedAt = p.submittedAt ?? new Date();
    const plan = evmMissingReceiptPlan({
      txVisible: tx !== null,
      everSeen: from !== null,
      nonceConsumedLatest,
      nonceConsumedSafe,
      sinceSubmitMs: Date.now() - submittedAt.getTime(),
    });

    // A busca roda ANTES de qualquer descarte: se o dinheiro chegou por uma
    // substituta, ele é creditado em vez de o hash ser jogado fora.
    if (plan.scan) {
      const replacement = await this.findReplacement(p, chain, rpc, {
        head,
        confirmations,
        submittedAt,
      });
      if (replacement) return replacement;
    }
    return plan.drop ? 'DROP' : 'WAIT';
  }

  /**
   * Busca DIRIGIDA pela transação substituta: `eth_getLogs` do USDC filtrado
   * por remetente (a carteira provada) E destinatário (a nossa), só em blocos já
   * confirmados e num intervalo limitado. Casa só o valor exato da cobrança, e
   * pula transação que já creditou alguma cobrança; várias candidatas → a mais
   * antiga.
   */
  private async findReplacement(
    p: CryptoPayment,
    chain: EvmChain,
    rpc: string,
    at: { head: bigint; confirmations: bigint; submittedAt: Date },
  ): Promise<TxCheck | null> {
    const range = replacementScanRange({
      chain,
      head: at.head,
      confirmations: at.confirmations,
      fromBlock: p.fromBlock,
      submittedBlock: p.submittedBlock,
      submittedAt: at.submittedAt,
      now: new Date(),
    });
    if (!range) return null;

    const logs: EvmLog[] = [];
    const chunk = BigInt(EVM[chain].logChunk);
    for (let from = range.from; from <= range.to; from += chunk) {
      const end =
        from + chunk - BigInt(1) < range.to
          ? from + chunk - BigInt(1)
          : range.to;
      const page = await jsonRpc<EvmLog[]>(rpc, 'eth_getLogs', [
        {
          address: EVM[chain].usdc,
          topics: [
            TRANSFER_TOPIC,
            addressTopic(p.declaredPayer!),
            addressTopic(p.receiver),
          ],
          fromBlock: '0x' + from.toString(16),
          toBlock: '0x' + end.toString(16),
        },
      ]);
      logs.push(...(page ?? []));
    }

    const expected = {
      chain,
      receiver: p.receiver,
      payer: p.declaredPayer!,
      amountUnits: p.amountUnits,
      floorBlock: range.from,
    };
    const candidates = replacementCandidates(logs, expected);
    if (candidates.length === 0) return null;
    const used = await this.prisma.cryptoPayment.findMany({
      where: { chain, txHash: { in: candidates.map((t) => t.txHash) } },
      select: { txHash: true },
    });
    const t = matchReplacementTransfer(
      logs,
      expected,
      new Set(used.map((u) => u.txHash!)),
    );
    return t ? { status: 'PAID', payer: t.from, txHash: t.txHash } : null;
  }

  /** `finalized` já é a margem contra reorg; null = ainda não finalizou (ou não existe). */
  private async verifySolana(
    p: CryptoPayment,
    signature: string,
  ): Promise<TxCheck> {
    const tx = await jsonRpc<(SolanaTx & { blockTime?: number | null }) | null>(
      this.solanaRpc,
      'getTransaction',
      [
        signature,
        {
          encoding: 'json',
          commitment: 'finalized',
          maxSupportedTransactionVersion: 0,
        },
      ],
    );
    if (!tx) {
      const since = Date.now() - (p.submittedAt ?? new Date()).getTime();
      return since >= SOLANA_NOT_FOUND_DROP_MS ? 'DROP' : 'WAIT';
    }
    const verdict = solanaSubmittedPayment(tx, {
      reference: p.reference!,
      receiver: p.receiver,
      units: p.amountUnits,
      payer: p.declaredPayer!,
      notBeforeSec: Math.floor(p.createdAt.getTime() / 1000) - 60,
    });
    return verdict.status === 'PAID'
      ? { ...verdict, txHash: signature }
      : verdict;
  }

  /** Solta o hash (só se ainda for o mesmo) — o usuário pode pagar de novo. */
  private async discardSubmitted(
    p: CryptoPayment,
    hash: string,
  ): Promise<void> {
    await this.prisma.cryptoPayment.updateMany({
      where: {
        id: p.id,
        status: CryptoPaymentStatus.PENDING,
        submittedTxHash: hash,
      },
      data: {
        submittedTxHash: null,
        submittedAt: null,
        submittedFrom: null,
        submittedNonce: null,
        submittedBlock: null,
      },
    });
  }

  /**
   * Re-verifica as cobranças com hash informado que ainda aguardam (tx não
   * finalizada, confirmações insuficientes, presa na mempool, substituída, RPC
   * fora no "enviei", ou o usuário fechou a aba antes da resposta). Sem hash
   * pendente, nenhuma chamada de RPC.
   */
  @Interval(SWEEP_MS)
  async sweep(): Promise<void> {
    if (this.sweeping || this.receivers.size === 0) return;
    this.sweeping = true;
    try {
      const now = Date.now();
      const pending = await this.prisma.cryptoPayment.findMany({
        where: {
          status: CryptoPaymentStatus.PENDING,
          submittedTxHash: { not: null },
          OR: [
            { checkedAt: null },
            // Recentes: todo ciclo. Antigas (tx presa na mempool): espaçadas.
            { submittedAt: { gt: new Date(now - HOT_SUBMIT_MS) } },
            { checkedAt: { lt: new Date(now - COLD_RECHECK_MS) } },
          ],
        },
        orderBy: { checkedAt: { sort: 'asc', nulls: 'first' } },
        take: VERIFY_PER_SWEEP,
      });

      // Sequencial dentro de cada família (respeita o rate limit do RPC), as
      // duas em paralelo. Uma cobrança com erro não trava as outras.
      const run = async (rows: CryptoPayment[]) => {
        for (const p of rows) {
          await this.verify(p).catch((err: unknown) =>
            this.logger.warn(
              `${p.chain}: verificação da cobrança ${p.id} falhou: ${(err as Error).message}`,
            ),
          );
        }
      };
      await Promise.all([
        run(pending.filter((p) => p.chain === Chain.SOLANA)),
        run(pending.filter((p) => p.chain !== Chain.SOLANA)),
      ]);

      // Sem hash informado dentro da janela → vence. As com hash seguem até
      // confirmar ou cair na regra de descarte (e aí vencem num ciclo seguinte).
      await this.prisma.cryptoPayment.updateMany({
        where: {
          status: CryptoPaymentStatus.PENDING,
          submittedTxHash: null,
          createdAt: { lt: new Date(Date.now() - DETECTION_WINDOW_MS) },
        },
        data: { status: CryptoPaymentStatus.EXPIRED },
      });
    } catch (err) {
      this.logger.error(`Verificação cripto falhou: ${(err as Error).message}`);
    } finally {
      this.sweeping = false;
    }
  }

  // ─── Crédito ──────────────────────────────────────────────────────────────

  /**
   * Marca a cobrança como paga e estende o PRO, numa transação só. Devolve
   * `false` quando outro ciclo/instância já creditou (sem efeito colateral).
   *
   * `paidChain` é a rede onde o pagamento caiu — a da cobrança, já que o hash
   * só é verificado nela. É ela que entra na trava `(chain, txHash)`.
   */
  async credit(
    payment: CryptoPayment,
    txHash: string,
    payer: string | null,
    paidChain: CryptoChain,
  ): Promise<boolean> {
    const now = new Date();
    let credited = false;
    try {
      credited = await this.prisma.$transaction(
        async (tx) => {
          const claimed = await tx.cryptoPayment.updateMany({
            where: { id: payment.id, status: CryptoPaymentStatus.PENDING },
            data: {
              status: CryptoPaymentStatus.CONFIRMED,
              chain: paidChain,
              txHash,
              payer,
              confirmedAt: now,
            },
          });
          if (claimed.count === 0) return false;

          const sub = await tx.subscription.findUnique({
            where: { userId: payment.userId },
          });
          if (cryptoBlockReason(sub, now)) {
            // Assinou no cartão entre abrir a cobrança e pagar. O dinheiro JÁ
            // entrou, então credita mesmo assim — mas a próxima renovação do
            // Stripe vai regravar o período. Precisa de olho humano.
            this.logger.error(
              `Cobrança cripto ${payment.id} paga com cartão ativo (user ${payment.userId}) — revisar.`,
            );
          }
          const data = {
            plan: Plan.PRO,
            provider: BillingProvider.CRYPTO,
            status: SubscriptionStatus.ACTIVE,
            currentPeriodEnd: nextCryptoPeriodEnd(sub, payment.periodDays, now),
            // Pré-pago não renova: para a UI isso é "acaba em <data>".
            cancelAtPeriodEnd: true,
            canceledAt: null,
            providerSubscriptionId: null,
          };
          // `providerCustomerId` fica intocado: se voltar para o cartão, o
          // Checkout reaproveita o cliente do Stripe.
          await tx.subscription.upsert({
            where: { userId: payment.userId },
            create: { userId: payment.userId, ...data },
            update: data,
          });
          return true;
          // Serializable: duas verificações podem creditar o MESMO usuário em
          // paralelo; sem isso as duas leem o período antigo e uma soma de 30
          // dias se perde. No conflito o Postgres aborta uma delas (P2034), que
          // propaga, e o próximo ciclo refaz — o crédito é idempotente.
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        this.logger.warn(
          `Transação ${txHash} já creditou outra cobrança — ${payment.id} continua pendente.`,
        );
        return false;
      }
      throw err;
    }
    if (!credited) return false;

    this.logger.log(
      `Cobrança cripto ${payment.id} paga (${paidChain} ${txHash}) → PRO para ${payment.userId}`,
    );
    this.events.emit(PLAN_CHANGED_EVENT, {
      userId: payment.userId,
    } satisfies PlanChangedEvent);

    // Livro-caixa (página de pagamentos do admin). Nunca lança.
    await this.ledger.recordCryptoPayment({
      userId: payment.userId,
      amountUnits: payment.amountUnits,
      chain: paidChain,
      txHash,
      payer,
      paidAt: now,
    });

    // Mesma regra do cartão; `accrueForInvoice` nunca lança.
    await this.affiliates.accrueForInvoice({
      referredUserId: payment.userId,
      providerInvoiceId: `crypto:${paidChain}:${txHash}`,
      paidAmountCents: unitsToCents(payment.amountUnits),
      currency: 'usd',
    });
    return true;
  }
}
