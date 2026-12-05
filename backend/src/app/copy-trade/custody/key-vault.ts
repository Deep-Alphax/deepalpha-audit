import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';
import { DecryptCommand, GenerateDataKeyCommand, KMSClient } from '@aws-sdk/client-kms';

/*
 * KEK da W1 (decisão 2026-10-20: KMS externo). Duas capacidades SEPARADAS,
 * cada uma num processo com credencial própria:
 *
 *   API     → `generateDataKey` (kms:GenerateDataKey) — cria a W1 e cifra a
 *             chave, mas NÃO consegue decifrar depois.
 *   signer  → `decryptDataKey`  (kms:Decrypt)         — único que abre a chave.
 *
 * O `EncryptionContext` ({ purpose, userId }) amarra cada DEK ao usuário: a
 * DEK de um não decifra no contexto de outro, e cada uso aparece no CloudTrail.
 *
 * `LocalKeyVault` é só para dev/teste (KEK em env) e se recusa em produção.
 */

export interface DataKey {
  /** DEK em claro — o chamador deve zerá-la (`wipe`) logo após o uso. */
  plaintext: Buffer;
  /** DEK cifrada pela KEK (vai para o banco). */
  ciphertext: Buffer;
  kekId: string;
}

export interface KeyVault {
  readonly kekId: string;
  generateDataKey(userId: string): Promise<DataKey>;
  decryptDataKey(ciphertext: Buffer, userId: string, kekId: string): Promise<Buffer>;
}

const context = (userId: string) => ({ purpose: 'deepalpha-w1', userId });

export class AwsKmsKeyVault implements KeyVault {
  constructor(
    private readonly client: KMSClient,
    readonly kekId: string,
  ) {}

  async generateDataKey(userId: string): Promise<DataKey> {
    const out = await this.client.send(
      new GenerateDataKeyCommand({ KeyId: this.kekId, KeySpec: 'AES_256', EncryptionContext: context(userId) }),
    );
    if (!out.Plaintext || !out.CiphertextBlob) throw new Error('KMS: empty data key');
    return {
      plaintext: Buffer.from(out.Plaintext),
      ciphertext: Buffer.from(out.CiphertextBlob),
      kekId: out.KeyId ?? this.kekId,
    };
  }

  async decryptDataKey(ciphertext: Buffer, userId: string, kekId: string): Promise<Buffer> {
    const out = await this.client.send(
      new DecryptCommand({ CiphertextBlob: ciphertext, KeyId: kekId, EncryptionContext: context(userId) }),
    );
    if (!out.Plaintext) throw new Error('KMS: empty plaintext');
    return Buffer.from(out.Plaintext);
  }
}

/**
 * KEK local (32 bytes hex em `W1_LOCAL_KEK`) — dev e testes. A DEK é cifrada
 * com AES-256-GCM usando o userId como AAD (mesma amarração do contexto KMS).
 */
export class LocalKeyVault implements KeyVault {
  readonly kekId = 'local';

  constructor(private readonly kek: Buffer) {
    if (kek.length !== 32) throw new Error('W1_LOCAL_KEK must be 32 bytes (64 hex chars)');
  }

  async generateDataKey(userId: string): Promise<DataKey> {
    const plaintext = randomBytes(32);
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.kek, iv);
    c.setAAD(Buffer.from(userId));
    const ct = Buffer.concat([c.update(plaintext), c.final()]);
    return { plaintext, ciphertext: Buffer.concat([iv, c.getAuthTag(), ct]), kekId: this.kekId };
  }

  async decryptDataKey(ciphertext: Buffer, userId: string): Promise<Buffer> {
    const d = createDecipheriv('aes-256-gcm', this.kek, ciphertext.subarray(0, 12));
    d.setAAD(Buffer.from(userId));
    d.setAuthTag(ciphertext.subarray(12, 28));
    return Buffer.concat([d.update(ciphertext.subarray(28)), d.final()]);
  }
}

/**
 * Monta o cofre pelo ambiente. Sem configuração → null (a W1 fica desligada,
 * o resto do app sobe). `local` em produção é recusado: lá só KMS.
 */
export function keyVaultFromEnv(env: (k: string) => string | undefined): KeyVault | null {
  const kind = env('W1_KEY_VAULT');
  if (kind === 'aws') {
    const keyId = env('W1_KMS_KEY_ID');
    if (!keyId) throw new Error('W1_KEY_VAULT=aws requires W1_KMS_KEY_ID');
    return new AwsKmsKeyVault(new KMSClient({ region: env('AWS_REGION') }), keyId);
  }
  if (kind === 'local') {
    if (env('NODE_ENV') === 'production') throw new Error('W1_KEY_VAULT=local is not allowed in production');
    return new LocalKeyVault(Buffer.from(env('W1_LOCAL_KEK') ?? '', 'hex'));
  }
  return null;
}
