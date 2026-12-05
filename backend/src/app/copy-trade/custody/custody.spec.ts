import { randomBytes } from 'crypto';
import { ENVELOPE_VERSION, envelopeAad, open, seal, wipe } from './envelope';
import { LocalKeyVault, keyVaultFromEnv } from './key-vault';

describe('envelope (AES-256-GCM)', () => {
  const dek = randomBytes(32);
  const secret = randomBytes(64);
  const aad = envelopeAad('u1', 'w1');

  it('cifra e decifra', () => {
    const blob = seal(secret, dek, aad);
    expect(blob.length).toBe(12 + 16 + 64);
    expect(blob.includes(secret)).toBe(false);
    expect(open(blob, dek, aad).equals(secret)).toBe(true);
  });

  it('IV novo a cada selagem', () => {
    expect(seal(secret, dek, aad).equals(seal(secret, dek, aad))).toBe(false);
  });

  it('AAD de outra carteira/usuário/versão não abre', () => {
    const blob = seal(secret, dek, aad);
    expect(() => open(blob, dek, envelopeAad('u2', 'w1'))).toThrow();
    expect(() => open(blob, dek, envelopeAad('u1', 'w2'))).toThrow();
    expect(() => open(blob, dek, envelopeAad('u1', 'w1', ENVELOPE_VERSION + 1))).toThrow();
  });

  it('DEK errada ou blob adulterado não abre', () => {
    const blob = seal(secret, dek, aad);
    expect(() => open(blob, randomBytes(32), aad)).toThrow();
    const tampered = Buffer.from(blob);
    tampered[tampered.length - 1] ^= 1;
    expect(() => open(tampered, dek, aad)).toThrow();
    expect(() => open(blob.subarray(0, 20), dek, aad)).toThrow();
  });

  it('DEK precisa ter 32 bytes', () => {
    expect(() => seal(secret, randomBytes(16), aad)).toThrow();
  });

  it('wipe zera o buffer', () => {
    const b = Buffer.from([1, 2, 3]);
    wipe(b, null);
    expect([...b]).toEqual([0, 0, 0]);
  });
});

describe('LocalKeyVault', () => {
  const vault = new LocalKeyVault(randomBytes(32));

  it('gera DEK e a decifra só no contexto do mesmo usuário', async () => {
    const dk = await vault.generateDataKey('u1');
    expect(dk.plaintext).toHaveLength(32);
    expect((await vault.decryptDataKey(dk.ciphertext, 'u1')).equals(dk.plaintext)).toBe(true);
    await expect(vault.decryptDataKey(dk.ciphertext, 'u2')).rejects.toThrow();
  });

  it('KEK precisa ter 32 bytes', () => {
    expect(() => new LocalKeyVault(randomBytes(8))).toThrow();
  });
});

describe('keyVaultFromEnv', () => {
  const env = (vars: Record<string, string>) => (k: string) => vars[k];

  it('sem configuração: W1 desligada', () => {
    expect(keyVaultFromEnv(env({}))).toBeNull();
  });

  it('local é recusado em produção', () => {
    expect(() =>
      keyVaultFromEnv(env({ W1_KEY_VAULT: 'local', NODE_ENV: 'production', W1_LOCAL_KEK: '00'.repeat(32) })),
    ).toThrow(/not allowed in production/);
  });

  it('aws exige a chave do KMS', () => {
    expect(() => keyVaultFromEnv(env({ W1_KEY_VAULT: 'aws' }))).toThrow(/W1_KMS_KEY_ID/);
    expect(keyVaultFromEnv(env({ W1_KEY_VAULT: 'aws', W1_KMS_KEY_ID: 'alias/w1', AWS_REGION: 'us-east-1' }))?.kekId).toBe(
      'alias/w1',
    );
  });
});
