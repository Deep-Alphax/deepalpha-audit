import { PublicKey, TransactionInstruction } from '@solana/web3.js';

/*
 * Jupiter Swap V2 · Router (`GET /swap/v2/build`) — devolve as INSTRUÇÕES do
 * swap; quem monta, assina e envia a transação somos nós (o `/order` monta a
 * tx do lado deles e exige o `/execute` deles). Doc: developers.jup.ag/docs/swap/build
 * (conferida em 2026-10-20; a Swap API v1/Metis está descontinuada).
 *
 * As lookup tables NÃO são lidas da resposta: o signer busca cada uma no
 * nosso RPC — se a API mentir o conteúdo de uma ALT, o índice compilado
 * apontaria para contas diferentes das que a política validou.
 */

export interface JupInstruction {
  programId: string;
  accounts: Array<{ pubkey: string; isSigner: boolean; isWritable: boolean }>;
  data: string;
}

export interface JupBuild {
  inAmount: string;
  outAmount: string;
  otherAmountThreshold: string;
  computeBudgetInstructions: JupInstruction[];
  setupInstructions: JupInstruction[];
  swapInstruction: JupInstruction;
  cleanupInstruction: JupInstruction | null;
  otherInstructions: JupInstruction[];
  addressesByLookupTableAddress: Record<string, string[]> | null;
}

export interface BuildParams {
  inputMint: string;
  outputMint: string;
  /** Unidade mínima do token de entrada (lamports para SOL). */
  amount: bigint;
  taker: string;
  slippageBps: number;
  forJitoBundle: boolean;
}

const TIMEOUT_MS = 8_000;

export class JupiterClient {
  constructor(
    private readonly base: string,
    private readonly apiKey: string | undefined,
  ) {}

  async build(p: BuildParams): Promise<JupBuild> {
    const qs = new URLSearchParams({
      inputMint: p.inputMint,
      outputMint: p.outputMint,
      amount: p.amount.toString(),
      taker: p.taker,
      slippageBps: String(p.slippageBps),
      wrapAndUnwrapSol: 'true',
      forJitoBundle: String(p.forJitoBundle),
      transactionVersion: '0',
    });
    const res = await fetch(`${this.base.replace(/\/$/, '')}/build?${qs}`, {
      headers: this.apiKey ? { 'x-api-key': this.apiKey } : {},
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`jupiter_build_${res.status}`);
    const body = (await res.json()) as Partial<JupBuild> & { errorCode?: string };
    if (body.errorCode) throw new Error(`jupiter_${body.errorCode}`);
    if (!body.swapInstruction || !body.outAmount) throw new Error('jupiter_bad_response');
    return {
      inAmount: body.inAmount ?? '0',
      outAmount: body.outAmount,
      otherAmountThreshold: body.otherAmountThreshold ?? '0',
      computeBudgetInstructions: body.computeBudgetInstructions ?? [],
      setupInstructions: body.setupInstructions ?? [],
      swapInstruction: body.swapInstruction,
      cleanupInstruction: body.cleanupInstruction ?? null,
      otherInstructions: body.otherInstructions ?? [],
      addressesByLookupTableAddress: body.addressesByLookupTableAddress ?? null,
    };
  }
}

export function toInstruction(ix: JupInstruction): TransactionInstruction {
  return new TransactionInstruction({
    programId: new PublicKey(ix.programId),
    keys: ix.accounts.map((a) => ({ pubkey: new PublicKey(a.pubkey), isSigner: a.isSigner, isWritable: a.isWritable })),
    data: Buffer.from(ix.data, 'base64'),
  });
}
