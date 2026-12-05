import {
  BillingProvider,
  Chain,
  SubscriptionStatus,
  type Plan,
} from '@prisma/client';
import bs58 from 'bs58';
import { getAddress, verifyMessage } from 'ethers';
import { isEntitled } from '../entitlement';

/*
 * Regras PURAS do pagamento em cripto. Sem Prisma, sem rede: é aqui que um
 * engano vira PRO de graça (ou dinheiro recebido sem acesso), então tudo que
 * decide precisa ser testável com um JSON na mão — ver `crypto-rules.spec.ts`.
 */

/** Redes EVM aceitas. Todas recebem no MESMO endereço (`CRYPTO_RECEIVER_EVM`). */
export const EVM_CHAINS = [
  Chain.ETHEREUM,
  Chain.BASE,
  Chain.ARBITRUM,
  Chain.OPTIMISM,
  Chain.POLYGON,
  Chain.BSC,
] as const;
export type EvmChain = (typeof EVM_CHAINS)[number];

/** Redes aceitas. Uma entrada nova aqui exige um verificador no serviço. */
export const CRYPTO_CHAINS = [Chain.SOLANA, ...EVM_CHAINS] as const;
export type CryptoChain = (typeof CRYPTO_CHAINS)[number];

export function isCryptoChain(chain: string): chain is CryptoChain {
  return (CRYPTO_CHAINS as readonly string[]).includes(chain);
}

export function isEvmChain(chain: string): chain is EvmChain {
  return (EVM_CHAINS as readonly string[]).includes(chain);
}

export interface EvmChainConfig {
  chainId: number;
  /** Contrato do USDC. */
  usdc: string;
  decimals: number;
  /** Blocos de margem antes de confiar num log (reorg). Sobrescrevível por env. */
  confirmations: number;
  /**
   * Tempo de bloco em ms, arredondado PARA BAIXO. Só serve para estimar quantos
   * blocos voltar na busca por transação substituta — subestimar faz voltar
   * blocos a mais (custa uma consulta extra), superestimar pularia o pagamento.
   */
  minBlockTimeMs: number;
  /** Blocos por `eth_getLogs` — o RPC público da Base e o da Polygon recusam 5000. */
  logChunk: number;
  /** RPC público de fallback. Em produção, prefira `EVM_RPC_<CHAIN>`. */
  defaultRpc: string;
}

/*
 * Contratos, chain id e casas decimais CONFERIDOS on-chain em 2026-09-22
 * (`symbol()`/`decimals()` via RPC). USDC nativo da Circle em todas, EXCETO a
 * BSC: lá o "USDC" é o Binance-Peg (custodiado pela Binance, 18 casas) — aceito
 * por decisão de produto.
 */
export const EVM: Record<EvmChain, EvmChainConfig> = {
  [Chain.ETHEREUM]: {
    chainId: 1,
    usdc: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    decimals: 6,
    confirmations: 12,
    minBlockTimeMs: 12_000,
    logChunk: 5_000,
    defaultRpc: 'https://ethereum-rpc.publicnode.com',
  },
  [Chain.BASE]: {
    chainId: 8453,
    usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    decimals: 6,
    confirmations: 30,
    minBlockTimeMs: 1_000,
    logChunk: 2_000,
    defaultRpc: 'https://mainnet.base.org',
  },
  [Chain.ARBITRUM]: {
    chainId: 42161,
    usdc: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
    decimals: 6,
    confirmations: 240,
    minBlockTimeMs: 250,
    logChunk: 5_000,
    defaultRpc: 'https://arb1.arbitrum.io/rpc',
  },
  [Chain.OPTIMISM]: {
    chainId: 10,
    usdc: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85',
    decimals: 6,
    confirmations: 30,
    minBlockTimeMs: 1_000,
    logChunk: 5_000,
    defaultRpc: 'https://mainnet.optimism.io',
  },
  [Chain.POLYGON]: {
    chainId: 137,
    usdc: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
    decimals: 6,
    confirmations: 64,
    minBlockTimeMs: 2_000,
    logChunk: 2_000,
    defaultRpc: 'https://polygon-bor-rpc.publicnode.com',
  },
  [Chain.BSC]: {
    chainId: 56,
    usdc: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d',
    decimals: 18,
    confirmations: 60,
    minBlockTimeMs: 450,
    logChunk: 5_000,
    defaultRpc: 'https://bsc-rpc.publicnode.com',
  },
};

/** USDC por rede: mint na Solana, contrato nas EVM. */
export const USDC: Record<CryptoChain, string> = {
  [Chain.SOLANA]: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  ...(Object.fromEntries(EVM_CHAINS.map((c) => [c, EVM[c].usdc])) as Record<
    EvmChain,
    string
  >),
};

/**
 * Casas do valor GUARDADO (`amountUnits` = micro-USDC em qualquer rede). A
 * conversão para as casas do token da rede (18 na BSC) só acontece na hora de
 * comparar com a transferência — ver `toTokenUnits`.
 */
export const USDC_DECIMALS = 6;

/** micro-USDC → unidades do token na rede (BSC: × 10¹²). */
export function toTokenUnits(microUnits: bigint, chain: EvmChain): bigint {
  return microUnits * BigInt(10) ** BigInt(EVM[chain].decimals - USDC_DECIMALS);
}

/**
 * Preço do PRO pré-pago: EXATAMENTE 100 USDC por 30 dias (espelha o plano do
 * cartão). Nem a mais, nem a menos — a verificação compara por igualdade.
 *
 * Só vale para cobranças NOVAS: cada cobrança grava o próprio `amountUnits` e a
 * verificação compara com o valor GRAVADO, nunca com esta constante. Cobrança
 * aberta antes de uma troca de preço continua sendo paga pelo valor antigo.
 * (Subiu de 50 para 100 em 2026-10: o mínimo do on-ramp Pix é US$ 100.)
 */
export const PRO_PRICE_UNITS = BigInt(100_000_000);
export const PRO_PERIOD_DAYS = 30;

/** Prazo exibido ao usuário para pagar. */
export const DISPLAY_TTL_MS = 60 * 60 * 1000;
/**
 * Por quanto tempo uma cobrança SEM hash informado continua PENDING (e aceita
 * receber o hash). Maior que o prazo exibido de propósito: quem paga atrasado
 * não pode ficar sem ter onde informar a transação.
 */
export const DETECTION_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Topic0 do evento ERC-20 `Transfer(address,address,uint256)`. */
export const TRANSFER_TOPIC =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

/** 50000000 → "50", 50012345 → "50.012345". Sem float: dinheiro não arredonda. */
export function unitsToDecimal(units: bigint): string {
  const base = BigInt(10) ** BigInt(USDC_DECIMALS);
  const whole = units / base;
  const frac = (units % base).toString().padStart(USDC_DECIMALS, '0');
  const trimmed = frac.replace(/0+$/, '');
  return trimmed ? `${whole}.${trimmed}` : `${whole}`;
}

/** Unidades de USDC → centavos de dólar (trunca frações de centavo). */
export function unitsToCents(units: bigint): number {
  return Number(units / BigInt(10) ** BigInt(USDC_DECIMALS - 2));
}

/** O que as regras precisam da assinatura atual — não a linha inteira. */
export interface SubscriptionSnapshot {
  plan: Plan;
  status: SubscriptionStatus;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  provider: BillingProvider;
}

/** Pré-pago (USDC ou Pix): não renova, e o Stripe não pode regravar por cima. */
export function isPrepaidProvider(provider: BillingProvider): boolean {
  return provider === BillingProvider.CRYPTO || provider === BillingProvider.PIX;
}

/**
 * Motivo para NÃO abrir cobrança em cripto, ou `null` se pode.
 *
 * Cartão ativo e renovando bloqueia: a tabela tem UMA assinatura por usuário, e
 * a próxima renovação do Stripe regravaria o período por cima do pré-pago. Com
 * o cartão já cancelado (acaba no fim do período) é permitido — os dias entram
 * DEPOIS do fim do cartão (ver `nextCryptoPeriodEnd`).
 */
export function cryptoBlockReason(
  sub: SubscriptionSnapshot | null,
  now: Date,
): 'CARD_SUBSCRIPTION_ACTIVE' | null {
  if (!sub) return null;
  if (
    sub.provider === BillingProvider.STRIPE &&
    isEntitled(sub, now) &&
    !sub.cancelAtPeriodEnd
  ) {
    return 'CARD_SUBSCRIPTION_ACTIVE';
  }
  return null;
}

/**
 * Novo fim de período após um pagamento confirmado. Empilha: se ainda há acesso
 * pago, os dias entram a partir do fim atual; senão, a partir de agora. Quem
 * renova adiantado não perde os dias que faltavam.
 */
export function nextCryptoPeriodEnd(
  sub: SubscriptionSnapshot | null,
  periodDays: number,
  now: Date,
): Date {
  const start =
    sub &&
    isEntitled(sub, now) &&
    sub.currentPeriodEnd &&
    sub.currentPeriodEnd > now
      ? sub.currentPeriodEnd
      : now;
  return new Date(start.getTime() + periodDays * 24 * 60 * 60 * 1000);
}

/**
 * `true` quando um evento do Stripe deve ser IGNORADO porque o acesso atual
 * vem de pré-pago em cripto. Caso real: o cartão foi cancelado, o usuário pagou
 * em cripto, e o `customer.subscription.deleted` chega no fim do período do
 * cartão — sem esta trava ele marcaria CANCELED por cima dos dias pagos.
 *
 * Evento que CONCEDE (nova assinatura de cartão) passa: é o usuário assinando
 * de novo, e o Stripe volta a ser a fonte.
 *
 * Vale também para o cupom de PRO grátis (2026-11-09): um checkout de cartão
 * que falha durante o cupom manda `incomplete`, que gravaria INCOMPLETE por
 * cima dos dias grátis. O cupom NÃO entra em `isPrepaidProvider` de propósito:
 * aquela função também bloqueia abrir o checkout, e quem está no cupom precisa
 * poder assinar (assinou → o cartão vira a fonte e os dias grátis restantes se
 * perdem; a tela avisa).
 */
export function stripeEventShadowedByCrypto(
  existing: SubscriptionSnapshot | null,
  incoming: SubscriptionStatus,
  now: Date,
): boolean {
  if (
    !existing ||
    !(isPrepaidProvider(existing.provider) ||
      existing.provider === BillingProvider.COUPON)
  ) {
    return false;
  }
  if (!isEntitled(existing, now)) return false;
  return (
    incoming !== SubscriptionStatus.ACTIVE &&
    incoming !== SubscriptionStatus.TRIALING
  );
}

// ─── Solana ─────────────────────────────────────────────────────────────────

interface SolanaTokenBalance {
  accountIndex: number;
  mint: string;
  owner?: string;
  uiTokenAmount: { amount: string };
}

/** Subconjunto de `getTransaction` (encoding `json`) que a verificação lê. */
export interface SolanaTx {
  transaction: { message: { accountKeys: string[] } };
  meta: {
    err: unknown;
    loadedAddresses?: { writable?: string[]; readonly?: string[] };
    preTokenBalances?: SolanaTokenBalance[];
    postTokenBalances?: SolanaTokenBalance[];
  } | null;
}

/**
 * Lê o efeito da transação na nossa carteira. Devolve o pagador e quanto de
 * USDC entrou, ou `null` quando ela não tem nada a ver com esta cobrança.
 *
 * Travas:
 *  1. a transação não falhou (`meta.err` nulo);
 *  2. a `reference` está entre as contas — é o que liga a tx a ESTA cobrança
 *     (a assinatura é pública; sem a reference, qualquer um citaria a alheia);
 *  3. o saldo de USDC (mint oficial) da carteira de destino SUBIU. Mede o
 *     efeito, não a instrução: um programa intermediário ou um mint falso com o
 *     mesmo nome não passam. O valor exato é conferido por quem chama.
 */
export function solanaPayment(
  tx: SolanaTx | null,
  expected: { reference: string; receiver: string },
): { payer: string | null; received: bigint } | null {
  if (!tx?.meta || tx.meta.err !== null) return null;

  const keys = [
    ...tx.transaction.message.accountKeys,
    ...(tx.meta.loadedAddresses?.writable ?? []),
    ...(tx.meta.loadedAddresses?.readonly ?? []),
  ];
  if (!keys.includes(expected.reference)) return null;

  const mint = USDC[Chain.SOLANA];
  const sum = (balances: SolanaTokenBalance[] | undefined) =>
    (balances ?? [])
      .filter((b) => b.mint === mint && b.owner === expected.receiver)
      .reduce((acc, b) => acc + BigInt(b.uiTokenAmount.amount), BigInt(0));

  const received =
    sum(tx.meta.postTokenBalances) - sum(tx.meta.preTokenBalances);
  if (received <= BigInt(0)) return null;

  return { payer: keys[0] ?? null, received };
}

/**
 * Resultado da verificação de UMA transação informada pelo front. `detail` vai
 * só para o log (ex.: quanto veio num valor errado — caso de suporte).
 */
export type TxVerdict =
  | { status: 'PAID'; payer: string }
  | { status: 'INVALID'; reason: string; detail?: string };

/**
 * Verifica a assinatura Solana que o front informou para esta cobrança.
 * `tx` null (ainda não finalizada / não existe) é decidido no serviço — aqui só
 * entra transação encontrada.
 *
 * Além das travas de `solanaPayment` (sucesso, `reference`, USDC entrou na
 * nossa carteira), exige:
 *  - valor EXATO (`units`): a mais ou a menos é recusado — e logado, porque o
 *    dinheiro entrou e vira caso de suporte;
 *  - `blockTime` depois de a cobrança existir (margem para relógio);
 *  - o pagador (fee payer = quem assinou) é a carteira conectada informada.
 */
export function solanaSubmittedPayment(
  tx: (SolanaTx & { blockTime?: number | null }) | null,
  expected: {
    reference: string;
    receiver: string;
    units: bigint;
    payer: string;
    notBeforeSec: number;
  },
): TxVerdict {
  if (!tx?.meta) return { status: 'INVALID', reason: 'TX_NOT_FOUND' };
  if (tx.meta.err !== null) return { status: 'INVALID', reason: 'TX_FAILED' };
  if (tx.blockTime == null || tx.blockTime < expected.notBeforeSec)
    return { status: 'INVALID', reason: 'TX_TOO_OLD' };
  const paid = solanaPayment(tx, expected);
  if (!paid) return { status: 'INVALID', reason: 'NOT_THIS_PAYMENT' };
  if (paid.received !== expected.units) {
    return {
      status: 'INVALID',
      reason: 'WRONG_AMOUNT',
      detail: `recebido ${unitsToDecimal(paid.received)} USDC, esperado ${unitsToDecimal(expected.units)}`,
    };
  }
  if (paid.payer !== expected.payer)
    return { status: 'INVALID', reason: 'WRONG_SENDER' };
  return { status: 'PAID', payer: paid.payer };
}

/**
 * Valida e normaliza o hash que o front devolveu da carteira. Lança `Error` com
 * mensagem para o usuário quando inválido.
 *  - EVM: `0x` + 64 hex → guardado em minúsculo (como o RPC o devolve);
 *  - Solana: assinatura base58 de exatamente 64 bytes, guardada como veio.
 */
export function normalizeTxHash(chain: CryptoChain, raw: string): string {
  const input = (raw ?? '').trim();
  if (isEvmChain(chain)) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(input))
      throw new Error('Invalid transaction hash.');
    return input.toLowerCase();
  }
  let bytes: Uint8Array;
  try {
    bytes = bs58.decode(input);
  } catch {
    throw new Error('Invalid transaction signature.');
  }
  if (bytes.length !== 64) throw new Error('Invalid transaction signature.');
  return input;
}

/**
 * Valida e normaliza a carteira conectada que o front diz ter pago. Lança
 * `Error` com mensagem para o usuário quando inválida.
 *  - EVM: `getAddress` (aceita minúsculo; se vier misto, confere o checksum) →
 *    guardada em minúsculo, que é como o log do `Transfer` a traz;
 *  - Solana: base58 de exatamente 32 bytes, guardada como veio (case-sensitive).
 */
export function normalizePayerAddress(chain: CryptoChain, raw: string): string {
  const input = (raw ?? '').trim();
  if (!input) throw new Error('Enter the wallet address you paid from.');
  if (isEvmChain(chain)) {
    try {
      return getAddress(input).toLowerCase();
    } catch {
      throw new Error(
        'Invalid EVM address (0x followed by 40 hex characters).',
      );
    }
  }
  let bytes: Uint8Array;
  try {
    bytes = bs58.decode(input);
  } catch {
    throw new Error('Invalid Solana address.');
  }
  if (bytes.length !== 32) throw new Error('Invalid Solana address.');
  return input;
}

// ─── EVM ────────────────────────────────────────────────────────────────────

/*
 * Prova de posse da carteira (EVM). O hash de uma transação é público: qualquer
 * um vê as transferências do preço do PRO para o nosso endereço. Como o valor é
 * sempre o mesmo, nada na transação a liga a UMA cobrança — sem prova, bastaria
 * citar o hash de outra pessoa na própria cobrança para levar o PRO dela. A
 * assinatura desta mensagem pela carteira que enviou é essa prova: só o dono
 * da carteira consegue assinar. (Na Solana a `reference` cumpre esse papel.)
 */

/**
 * Mensagem que a carteira assina (EIP-191 `personal_sign`). Determinística a
 * partir da cobrança — o front a recebe pronta na view. Não leva a carteira:
 * quem assina É a carteira.
 */
export function ownershipMessage(
  paymentId: string,
  chain: CryptoChain,
): string {
  return `DeepAlpha — confirm USDC payment\nPayment: ${paymentId}\nNetwork: ${chain}`;
}

/** Valor mágico do EIP-1271 (`isValidSignature(bytes32,bytes)`). */
export const EIP1271_MAGIC = '0x1626ba7e';

/** Formato da assinatura: hex com `0x`. EIP-1271 (Safe, passkeys) pode ser longa. */
export function normalizeSignature(raw: string | undefined): string {
  const input = (raw ?? '').trim();
  if (!/^0x([0-9a-fA-F]{2}){1,2048}$/.test(input))
    throw new Error('Wallet signature is required.');
  return input.toLowerCase();
}

/**
 * Carteira comum (EOA): `true` se `signature` é de `payer` sobre `message`.
 * Assinatura malformada → `false` (quem chama tenta o EIP-1271).
 */
export function isEoaSignature(
  message: string,
  signature: string,
  payer: string,
): boolean {
  try {
    return (
      verifyMessage(message, signature).toLowerCase() === payer.toLowerCase()
    );
  } catch {
    return false;
  }
}

/** Retorno de `isValidSignature` (bytes4 alinhado à esquerda em 32 bytes) → válido? */
export function isEip1271Magic(result: string | null | undefined): boolean {
  return (result ?? '').toLowerCase().startsWith(EIP1271_MAGIC);
}

/** Log cru de `eth_getLogs`. */
export interface EvmLog {
  address: string;
  topics: string[];
  data: string;
  transactionHash: string;
  blockNumber: string;
  removed?: boolean;
}

export interface EvmTransfer {
  chain: EvmChain;
  from: string;
  to: string;
  /** Em unidades do token NA REDE (18 casas na BSC). */
  value: bigint;
  txHash: string;
  blockNumber: bigint;
}

/** `0x…address` → topic de 32 bytes (filtro do `eth_getLogs`). */
export function addressTopic(address: string): string {
  return '0x' + address.toLowerCase().replace(/^0x/, '').padStart(64, '0');
}

/**
 * Decodifica um `Transfer` do USDC daquela rede. Qualquer outra coisa → `null`
 * (contrato diferente, evento diferente, log removido por reorg).
 */
export function decodeUsdcTransfer(
  log: EvmLog,
  chain: EvmChain,
): EvmTransfer | null {
  if (log.removed) return null;
  if (log.address.toLowerCase() !== EVM[chain].usdc.toLowerCase()) return null;
  if (log.topics.length !== 3 || log.topics[0] !== TRANSFER_TOPIC) return null;
  return {
    chain,
    from: '0x' + log.topics[1].slice(26).toLowerCase(),
    to: '0x' + log.topics[2].slice(26).toLowerCase(),
    value: BigInt(log.data),
    txHash: log.transactionHash.toLowerCase(),
    blockNumber: BigInt(log.blockNumber),
  };
}

/** Subconjunto de `eth_getTransactionReceipt` que a verificação lê. */
export interface EvmReceipt {
  /** `0x1` sucesso, `0x0` revertida. */
  status: string;
  blockNumber: string;
  logs: EvmLog[];
}

/**
 * Verifica o recibo da transação que o front informou para esta cobrança. Só a
 * rede da cobrança é consultada: o front troca a carteira para ela antes de
 * pagar (pagamento em outra rede EVM não é reconhecido automaticamente).
 * Confirmações são conferidas no serviço, que sabe o bloco atual.
 *
 * Travas, todas obrigatórias:
 *  1. a transação não reverteu;
 *  2. há um `Transfer` do USDC OFICIAL da rede para a nossa carteira;
 *  3. saído da carteira conectada — a que PROVOU a posse assinando a mensagem
 *     da cobrança (é isso que liga a transação a esta cobrança);
 *  4. com o valor EXATO da cobrança (`amountUnits`): a mais ou a menos é
 *     recusado e logado;
 *  5. não anterior ao bloco de quando a cobrança nasceu (se conhecido).
 */
export function evmReceiptPayment(
  receipt: EvmReceipt,
  expected: {
    chain: EvmChain;
    receiver: string;
    amountUnits: bigint;
    payer: string;
    fromBlock: bigint | null;
  },
): TxVerdict {
  if (receipt.status !== '0x1')
    return { status: 'INVALID', reason: 'TX_FAILED' };
  if (
    expected.fromBlock !== null &&
    BigInt(receipt.blockNumber) < expected.fromBlock
  )
    return { status: 'INVALID', reason: 'TX_TOO_OLD' };

  const receiver = expected.receiver.toLowerCase();
  const payer = expected.payer.toLowerCase();
  const value = toTokenUnits(expected.amountUnits, expected.chain);
  const transfers = (receipt.logs ?? [])
    .map((log) => decodeUsdcTransfer(log, expected.chain))
    .filter((t): t is EvmTransfer => t !== null && t.to === receiver);
  if (transfers.length === 0)
    return { status: 'INVALID', reason: 'NO_USDC_TRANSFER' };

  const mine = transfers.filter((t) => t.from === payer);
  if (mine.length === 0) return { status: 'INVALID', reason: 'WRONG_SENDER' };
  if (!mine.some((t) => t.value === value)) {
    return {
      status: 'INVALID',
      reason: 'WRONG_AMOUNT',
      detail: `enviado ${mine.map((t) => t.value.toString()).join('+')} (unidades do token), esperado ${value.toString()}`,
    };
  }
  return { status: 'PAID', payer };
}

// ─── EVM: transação substituída ("speed up" / "cancel") ─────────────────────
//
// A carteira devolve o hash da transação ORIGINAL. Se o usuário acelera
// ("speed up") ou reenvia, sai OUTRA transação com o mesmo remetente + nonce e
// outro hash — a original some e o dinheiro chega pela substituta. "Cancel" é
// uma substituta de valor zero para si mesmo: aí não houve pagamento.
//
// Por isso, sumida a original, o serviço procura um `Transfer` do USDC saído da
// carteira conectada (a que PROVOU a posse assinando) para a nossa, de
// exatamente o valor da cobrança, a partir de pouco antes do envio, que ainda
// não tenha creditado nenhuma cobrança.

/** Quanto antes do bloco do envio a busca pela substituta começa (relógio × bloco). */
export const REPLACEMENT_LOOKBACK_MS = 10 * 60 * 1000;
/** Teto de `eth_getLogs` por busca — o intervalo nunca cresce sem limite. */
export const REPLACEMENT_MAX_CHUNKS = 10;
/**
 * Válvula de segurança: transação que JÁ foi vista, sumiu da mempool e cujo
 * nonce nunca foi usado por outra (a carteira pode reenviar a mesma) segura a
 * cobrança por no máximo isto. Depois o hash é descartado e o usuário pode
 * pagar de novo; se a mesma tx ainda cair, é caso de suporte.
 */
export const SEEN_THEN_GONE_DROP_MS = 24 * 60 * 60 * 1000;
/** Tx nunca vista (nem na mempool): descartada depois disto. */
export const NEVER_SEEN_DROP_MS = 30 * 60 * 1000;

/** Duração → quantidade de blocos, pelo tempo de bloco MÍNIMO (erra para mais). */
export function blocksFor(ms: number, minBlockTimeMs: number): bigint {
  return BigInt(Math.ceil(Math.max(ms, 0) / minBlockTimeMs));
}

/**
 * Intervalo de blocos da busca pela substituta, ou `null` se ainda não há bloco
 * seguro para olhar. Piso: o MAIOR entre o bloco de quando a cobrança nasceu e
 * "bloco do envio − 10 min" (sem bloco do envio, estima pelo tempo desde o
 * envio). Teto: o último bloco com as confirmações exigidas, limitado a
 * `REPLACEMENT_MAX_CHUNKS × logChunk` blocos a partir do piso.
 */
export function replacementScanRange(p: {
  chain: EvmChain;
  head: bigint;
  confirmations: bigint;
  fromBlock: bigint | null;
  submittedBlock: bigint | null;
  submittedAt: Date;
  now: Date;
}): { from: bigint; to: bigint } | null {
  const zero = BigInt(0);
  const { minBlockTimeMs, logChunk } = EVM[p.chain];
  const back = blocksFor(REPLACEMENT_LOOKBACK_MS, minBlockTimeMs);
  const anchor =
    p.submittedBlock ??
    p.head -
      blocksFor(p.now.getTime() - p.submittedAt.getTime(), minBlockTimeMs);
  let from = anchor > back ? anchor - back : zero;
  if (p.fromBlock !== null && p.fromBlock > from) from = p.fromBlock;

  const safe = p.head - p.confirmations;
  const cap =
    from + BigInt(logChunk) * BigInt(REPLACEMENT_MAX_CHUNKS) - BigInt(1);
  const to = cap < safe ? cap : safe;
  return from > to ? null : { from, to };
}

/**
 * A transferência substituta que paga esta cobrança, ou `null`. `eth_getLogs`
 * só devolve logs de transações que DERAM CERTO (revertida não emite evento),
 * então o sucesso já vem implícito. Travas: USDC oficial da rede, da carteira
 * provada, para a nossa, valor EXATO, não anterior ao piso, e hash que ainda
 * não creditou cobrança nenhuma (`credited`). Várias candidatas → a mais antiga.
 */
export function matchReplacementTransfer(
  logs: EvmLog[],
  expected: {
    chain: EvmChain;
    receiver: string;
    payer: string;
    amountUnits: bigint;
    floorBlock: bigint;
  },
  credited: ReadonlySet<string> = new Set(),
): EvmTransfer | null {
  const candidates = replacementCandidates(logs, expected).filter(
    (t) => !credited.has(t.txHash),
  );
  return candidates[0] ?? null;
}

/** Todas as transferências que pagariam a cobrança, da mais antiga à mais nova. */
export function replacementCandidates(
  logs: EvmLog[],
  expected: {
    chain: EvmChain;
    receiver: string;
    payer: string;
    amountUnits: bigint;
    floorBlock: bigint;
  },
): EvmTransfer[] {
  const value = toTokenUnits(expected.amountUnits, expected.chain);
  const receiver = expected.receiver.toLowerCase();
  const payer = expected.payer.toLowerCase();
  return logs
    .map((log) => decodeUsdcTransfer(log, expected.chain))
    .filter(
      (t): t is EvmTransfer =>
        t !== null &&
        t.to === receiver &&
        t.from === payer &&
        t.value === value &&
        t.blockNumber >= expected.floorBlock,
    )
    .sort((a, b) =>
      a.blockNumber < b.blockNumber
        ? -1
        : a.blockNumber > b.blockNumber
          ? 1
          : 0,
    );
}

/**
 * Hash original SEM recibo: o que fazer. Nunca descarta enquanto a transação
 * está visível (na mempool, ex.: gas baixo na Ethereum — pode cair horas depois).
 *
 *  - `scan`: procurar substituta — a original sumiu, ou o nonce dela já foi
 *    usado por outra transação;
 *  - `drop` (só vale se a busca NÃO achou nada): a original sumiu E (o nonce foi
 *    usado por outra tx já confirmada — cancel ou outra transação; OU nunca foi
 *    vista e passaram 30 min; OU foi vista, sumiu e passou a válvula de 24h).
 */
export function evmMissingReceiptPlan(p: {
  txVisible: boolean;
  /** Já vimos a tx alguma vez (sabemos remetente + nonce). */
  everSeen: boolean;
  /** Nonce usado por outra tx no bloco mais recente. */
  nonceConsumedLatest: boolean;
  /** Nonce usado por outra tx num bloco já com as confirmações exigidas. */
  nonceConsumedSafe: boolean;
  sinceSubmitMs: number;
}): { scan: boolean; drop: boolean } {
  const scan = !p.txVisible || p.nonceConsumedLatest;
  if (p.txVisible) return { scan, drop: false };
  const drop =
    p.nonceConsumedSafe ||
    (!p.everSeen && p.sinceSubmitMs >= NEVER_SEEN_DROP_MS) ||
    (p.everSeen && p.sinceSubmitMs >= SEEN_THEN_GONE_DROP_MS);
  return { scan, drop };
}
