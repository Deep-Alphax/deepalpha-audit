import { DLN_CHAIN_ID, DepositAsset, SOLANA_USDT_MINT } from './onramp.assets';

/*
 * deBridge DLN (https://dln.debridge.finance) — leva o USDT da tesouraria na
 * Solana até a moeda/rede escolhida, ENTREGUE direto no endereço do usuário
 * pelo solver. Doc conferida em 2026-10-22 (docs.debridge.com):
 *  - `GET /v1.0/dln/order/create-tx`: com origem Solana, `tx.data` é uma
 *    VersionedTransaction serializada em hex (com prefixo 0x); sem autoridade
 *    e destinatário, só a estimativa (sem tx).
 *  - `GET /v1.0/dln/order/{id}/status` → `{ orderId, status }`.
 *  - Taxa fixa de 0,015 SOL por ordem saindo da Solana (paga pela tesouraria)
 *    + 0,04% do valor.
 * Classe simples (sem Nest): o signer, que é outro processo, também usa.
 */

const BASE = 'https://dln.debridge.finance/v1.0';
const TIMEOUT_MS = 10_000;

/** Programa de origem do DLN na Solana (docs: deployed contracts). */
export const DLN_SOURCE_PROGRAM = 'src5qyZHqTqecJV4aY6Cb6zDZLMDzrDKKezs22MPHr4';

export interface DlnQuote {
  /** Unidade mínima da moeda de destino (recomendado, já com taxas e margem do solver). */
  outRaw: string;
  decimals: number | null;
  /** Segundos estimados até a entrega. */
  etaSeconds: number | null;
}

export interface DlnTx extends DlnQuote {
  orderId: string;
  /** Bytes da VersionedTransaction a assinar. */
  tx: Buffer;
  /** Taxa fixa em lamports (só informativo; a simulação confere o gasto real). */
  fixFeeLamports: bigint | null;
}

export class DebridgeClient {
  constructor(private readonly accessToken?: string) {}

  /** Estimativa (sem tx): quanto chega no destino por `usdtMicros`. */
  async quote(asset: DepositAsset, usdtMicros: bigint): Promise<DlnQuote> {
    const body = await this.get('/dln/order/create-tx', this.params(asset, usdtMicros));
    return toQuote(body);
  }

  /** Tx da ordem saindo da tesouraria, entregando em `recipient`. */
  async createTx(asset: DepositAsset, usdtMicros: bigint, treasury: string, recipient: string): Promise<DlnTx> {
    const body = await this.get('/dln/order/create-tx', {
      ...this.params(asset, usdtMicros),
      dstChainTokenOutRecipient: recipient,
      senderAddress: treasury,
      srcChainOrderAuthorityAddress: treasury,
      // Cancelada, a ordem devolve o USDT para a tesouraria (não para o usuário).
      srcAllowedCancelBeneficiary: treasury,
      // Autoridade no destino tem que ser alguém que controla carteira lá: o próprio usuário.
      dstChainOrderAuthorityAddress: recipient,
    });
    const data = (body as any)?.tx?.data;
    const orderId = (body as any)?.orderId;
    if (typeof data !== 'string' || !/^(0x)?[0-9a-fA-F]+$/.test(data)) throw new Error('debridge_no_tx');
    if (typeof orderId !== 'string' || !orderId) throw new Error('debridge_no_order_id');
    const fix = (body as any)?.fixFee;
    return {
      ...toQuote(body),
      orderId,
      tx: Buffer.from(data.replace(/^0x/, ''), 'hex'),
      fixFeeLamports: typeof fix === 'string' && /^\d+$/.test(fix) ? BigInt(fix) : null,
    };
  }

  async status(orderId: string): Promise<string | null> {
    const body = await this.get(`/dln/order/${encodeURIComponent(orderId)}/status`, {});
    const s = (body as any)?.status;
    return typeof s === 'string' ? s : null;
  }

  private params(asset: DepositAsset, usdtMicros: bigint): Record<string, string> {
    return {
      srcChainId: String(DLN_CHAIN_ID.SOLANA),
      srcChainTokenIn: SOLANA_USDT_MINT,
      srcChainTokenInAmount: usdtMicros.toString(),
      dstChainId: String(DLN_CHAIN_ID[asset.chain]),
      dstChainTokenOut: asset.token,
      dstChainTokenOutAmount: 'auto',
      prependOperatingExpenses: 'false',
    };
  }

  private async get(path: string, q: Record<string, string>): Promise<unknown> {
    const qs = new URLSearchParams(this.accessToken ? { ...q, accesstoken: this.accessToken } : q);
    const res = await fetch(`${BASE}${path}?${qs}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    const body: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const msg = (body as any)?.errorMessage ?? (body as any)?.message ?? `HTTP ${res.status}`;
      throw new Error(`debridge_${res.status}:${String(msg).slice(0, 160)}`);
    }
    return body;
  }
}

function toQuote(body: unknown): DlnQuote {
  const out = (body as any)?.estimation?.dstChainTokenOut ?? (body as any)?.dstChainTokenOut;
  const raw = out?.recommendedAmount ?? out?.amount;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) throw new Error('debridge_no_estimate');
  const dec = Number(out?.decimals);
  const eta = Number((body as any)?.order?.approximateFulfillmentDelay);
  return {
    outRaw: raw,
    decimals: Number.isInteger(dec) ? dec : null,
    etaSeconds: Number.isFinite(eta) && eta > 0 ? eta : null,
  };
}
