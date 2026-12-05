import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuditAction, Prisma } from '@prisma/client';
import { Keypair } from '@solana/web3.js';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../../prisma/prisma.service';
import { CacheRedisService } from '../../../common/services/cache-redis.service';
import { auditBuffer } from '../../../common/audit/audit-buffer';
import { SolanaRpc } from '../signer/solana';
import { ENVELOPE_VERSION, envelopeAad, seal, wipe } from './envelope';
import { KeyVault, keyVaultFromEnv } from './key-vault';

const BALANCE_TTL_S = 10;

export interface W1View {
  address: string;
  /** null = leitura do RPC falhou agora. */
  balanceSol: number | null;
  createdAt: string;
}

/**
 * W1 do lado da API (decisão 2026-10-20). CRIA a carteira — gera o par de
 * chaves, pede uma DEK ao KMS (`kms:GenerateDataKey`), sela a secret key e
 * zera tudo em seguida — mas NUNCA decifra: a credencial da API não tem
 * `kms:Decrypt`. Assinar é só no processo signer.
 */
@Injectable()
export class W1Service {
  private readonly logger = new Logger(W1Service.name);
  private readonly vault: KeyVault | null;
  private rpc: SolanaRpc | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: CacheRedisService,
    config: ConfigService,
  ) {
    const env = (k: string) => config.get<string>(k);
    this.vault = keyVaultFromEnv(env);
    try {
      this.rpc = SolanaRpc.fromEnv(env);
    } catch {
      this.rpc = null;
    }
  }

  get enabled(): boolean {
    return !!this.vault;
  }

  async get(userId: string): Promise<W1View | null> {
    const w = await this.prisma.getReadClient().tradingWallet.findUnique({
      where: { userId },
      select: { address: true, createdAt: true },
    });
    if (!w) return null;
    return { address: w.address, balanceSol: await this.balanceSol(w.address), createdAt: w.createdAt.toISOString() };
  }

  /** Cria a W1 se ainda não existe (idempotente, seguro contra corrida). */
  async ensure(userId: string): Promise<W1View> {
    const existing = await this.get(userId);
    if (existing) return existing;
    if (!this.vault) throw new ServiceUnavailableException('W1 is not available yet.');

    const kp = Keypair.generate();
    const id = randomUUID();
    const dk = await this.vault.generateDataKey(userId);
    try {
      const secretCiphertext = seal(kp.secretKey, dk.plaintext, envelopeAad(userId, id, ENVELOPE_VERSION));
      await this.prisma.getWriteClient().tradingWallet.create({
        data: {
          id,
          userId,
          address: kp.publicKey.toBase58(),
          secretCiphertext: new Uint8Array(secretCiphertext),
          dekCiphertext: new Uint8Array(dk.ciphertext),
          kekId: dk.kekId,
          envelopeVersion: ENVELOPE_VERSION,
        },
      });
      auditBuffer.push({ action: AuditAction.W1_CREATED, entity: 'TradingWallet', entityId: id, meta: { address: kp.publicKey.toBase58() } });
    } catch (e) {
      // Duas abas criando ao mesmo tempo: vale a que gravou primeiro.
      if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')) throw e;
    } finally {
      wipe(dk.plaintext, kp.secretKey);
    }
    return (await this.get(userId))!;
  }

  /** Saldo em SOL (cache curto). null = RPC indisponível. */
  async balanceSol(address: string, fresh = false): Promise<number | null> {
    const key = `copytrade:w1bal:${address}`;
    if (!fresh) {
      const hit = await this.cache.getJson<number>(key);
      if (hit != null) return hit;
    }
    if (!this.rpc) return null;
    try {
      const sol = Number(await this.rpc.balance(address)) / 1e9;
      await this.cache.setJson(key, sol, BALANCE_TTL_S);
      return sol;
    } catch (e: any) {
      this.logger.warn(`Saldo da W1 ${address} falhou: ${e?.message}`);
      return null;
    }
  }

  async walletOf(userId: string) {
    return this.prisma.getReadClient().tradingWallet.findUnique({ where: { userId }, select: { address: true } });
  }
}
