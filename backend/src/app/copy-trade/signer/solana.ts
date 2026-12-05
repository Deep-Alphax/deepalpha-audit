import {
  AddressLookupTableAccount,
  Connection,
  PublicKey,
  VersionedTransaction,
} from '@solana/web3.js';

/*
 * Acesso à Solana do executor: saldo, lookup tables, simulação, envio (RPC ou
 * Jito) e leitura dos fills. Sem chave aqui — quem assina é o SignerService.
 */

const JITO_SEND = 'https://mainnet.block-engine.jito.wtf/api/v1/transactions';

export interface SimResult {
  err: unknown;
  postLamports: number | null;
  logs: string[];
}

export interface Fill {
  /** Variação de SOL da carteira (lamports; negativo = gastou). Já líquida das taxas. */
  lamportsDelta: bigint;
  /** Variação do token (unidade mínima; positivo = recebeu). */
  tokenDelta: bigint;
}

export class SolanaRpc {
  constructor(
    readonly conn: Connection,
    private readonly jitoUrl: string = JITO_SEND,
  ) {}

  static fromEnv(env: (k: string) => string | undefined): SolanaRpc {
    const url =
      env('SOLANA_RPC_URL') ||
      (env('HELIUS_API_KEY') ? `https://mainnet.helius-rpc.com/?api-key=${env('HELIUS_API_KEY')}` : '');
    if (!url) throw new Error('SOLANA_RPC_URL or HELIUS_API_KEY is required');
    return new SolanaRpc(new Connection(url, { commitment: 'confirmed' }), env('JITO_SEND_URL') || JITO_SEND);
  }

  async balance(address: string): Promise<bigint> {
    return BigInt(await this.conn.getBalance(new PublicKey(address), 'confirmed'));
  }

  /** Programa dono da conta (System Program = carteira de gente); null = conta não existe. */
  async ownerOf(address: string): Promise<string | null> {
    const info = await this.conn.getAccountInfo(new PublicKey(address), 'confirmed');
    return info ? info.owner.toBase58() : null;
  }

  latestBlockhash() {
    return this.conn.getLatestBlockhash('confirmed');
  }

  /** Lookup tables lidas do NOSSO RPC (nunca do conteúdo que a API do swap manda). */
  async fetchAlts(addresses: string[]): Promise<AddressLookupTableAccount[]> {
    const out = await Promise.all(addresses.map((a) => this.conn.getAddressLookupTable(new PublicKey(a))));
    return out.map((r, i) => {
      if (!r.value) throw new Error(`alt_not_found:${addresses[i]}`);
      return r.value;
    });
  }

  async simulate(tx: VersionedTransaction, wallet: string): Promise<SimResult> {
    const r = await this.conn.simulateTransaction(tx, {
      sigVerify: false,
      replaceRecentBlockhash: false,
      commitment: 'confirmed',
      accounts: { encoding: 'base64', addresses: [wallet] },
    });
    return {
      err: r.value.err,
      postLamports: r.value.accounts?.[0]?.lamports ?? null,
      logs: r.value.logs ?? [],
    };
  }

  /**
   * Simulação lendo a carteira E uma conta de token dela (tesouraria do
   * depósito): SOL e saldo do token depois da tx. Conta de token inexistente
   * depois = saldo 0.
   */
  async simulateWithToken(
    tx: VersionedTransaction,
    wallet: string,
    tokenAccount: string,
  ): Promise<{ err: unknown; postLamports: number | null; postToken: bigint | null; logs: string[] }> {
    const r = await this.conn.simulateTransaction(tx, {
      sigVerify: false,
      replaceRecentBlockhash: false,
      commitment: 'confirmed',
      accounts: { encoding: 'base64', addresses: [wallet, tokenAccount] },
    });
    const acc = r.value.accounts?.[1];
    let postToken: bigint | null = null;
    if (acc === null) postToken = BigInt(0);
    else if (acc?.data?.[0]) postToken = tokenAmount(Buffer.from(acc.data[0], 'base64'));
    return { err: r.value.err, postLamports: r.value.accounts?.[0]?.lamports ?? null, postToken, logs: r.value.logs ?? [] };
  }

  /** Saldo (unidade mínima) de uma conta de token; conta inexistente = 0. */
  async tokenBalance(tokenAccount: string): Promise<bigint> {
    const info = await this.conn.getAccountInfo(new PublicKey(tokenAccount), 'confirmed');
    return info ? tokenAmount(info.data) : BigInt(0);
  }

  /** Envia já assinada. Anti-MEV: pelo block engine da Jito (a tx traz a gorjeta). */
  async send(tx: VersionedTransaction, viaJito: boolean): Promise<string> {
    const raw = tx.serialize();
    if (!viaJito) return this.conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 3 });
    const res = await fetch(this.jitoUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'sendTransaction',
        params: [Buffer.from(raw).toString('base64'), { encoding: 'base64' }],
      }),
      signal: AbortSignal.timeout(8_000),
    });
    const body = (await res.json()) as { result?: string; error?: { message?: string } };
    if (!res.ok || !body.result) throw new Error(`jito_send:${body.error?.message ?? res.status}`);
    return body.result;
  }

  async confirm(signature: string, blockhash: string, lastValidBlockHeight: number): Promise<void> {
    const r = await this.conn.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, 'confirmed');
    if (r.value.err) throw new Error(`tx_failed:${JSON.stringify(r.value.err)}`);
  }

  /** O que a tx confirmada fez com o SOL e com o token da carteira. */
  async fill(signature: string, wallet: string, mint: string): Promise<Fill> {
    const tx = await this.conn.getTransaction(signature, { maxSupportedTransactionVersion: 0, commitment: 'confirmed' });
    if (!tx?.meta) throw new Error('fill_not_found');
    const keys = tx.transaction.message.getAccountKeys({ accountKeysFromLookups: tx.meta.loadedAddresses });
    let idx = -1;
    for (let i = 0; i < keys.length; i++) if (keys.get(i)?.toBase58() === wallet) idx = i;
    if (idx < 0) throw new Error('fill_wallet_missing');
    const lamportsDelta = BigInt(tx.meta.postBalances[idx]) - BigInt(tx.meta.preBalances[idx]);
    const sum = (list: typeof tx.meta.preTokenBalances) =>
      (list ?? [])
        .filter((b) => b.owner === wallet && b.mint === mint)
        .reduce((s, b) => s + BigInt(b.uiTokenAmount.amount), BigInt(0));
    return { lamportsDelta, tokenDelta: sum(tx.meta.postTokenBalances) - sum(tx.meta.preTokenBalances) };
  }
}

/** Conta de token SPL: o saldo (u64) fica no byte 64 (depois de mint e dono). */
export function tokenAmount(data: Buffer): bigint {
  return data.length >= 72 ? data.readBigUInt64LE(64) : BigInt(0);
}
