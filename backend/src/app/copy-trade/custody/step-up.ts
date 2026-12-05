import { createHash, randomInt, timingSafeEqual } from 'crypto';

/*
 * Step-up de DINHEIRO (saque e endereço de saque) — separado do 2FA de login
 * de propósito: lá o código fica em `2fa_code:{userId}`, um por usuário, e um
 * código pedido para "login" ou "excluir conta" valeria para sacar enquanto o
 * e-mail descreve outra coisa. Aqui o código é AMARRADO à operação exata
 * (finalidade + endereço + valor): mudar qualquer um invalida o código.
 *
 * Só o hash do código fica no Redis. PURO quanto às regras; o armazenamento é
 * uma interface mínima (CacheRedisService em produção, mapa nos testes).
 */

export const STEP_UP_TTL_S = 10 * 60;
export const STEP_UP_RATE_S = 60;
export const STEP_UP_MAX_ATTEMPTS = 5;

export interface StepUpOp {
  kind: 'withdraw' | 'address';
  address: string;
  /** Saque: lamports exatos (string, para não perder precisão). */
  lamports?: string;
}

export interface StepUpStore {
  getJson<T>(key: string): Promise<T | null>;
  setJson<T>(key: string, value: T, ttlSeconds: number): Promise<void>;
  del(key: string): Promise<void>;
}

interface Pending {
  hash: string;
  attempts: number;
}

const digest = (s: string) => createHash('sha256').update(s).digest('hex');

export function opKey(userId: string, op: StepUpOp): string {
  return `stepup:${userId}:${digest(`${op.kind}|${op.address}|${op.lamports ?? ''}`)}`;
}

export class StepUp {
  constructor(private readonly store: StepUpStore) {}

  /** Gera o código da operação (1 por minuto por usuário). Devolve-o para o e-mail. */
  async issue(userId: string, op: StepUpOp): Promise<string> {
    const rate = `stepup_rate:${userId}`;
    if (await this.store.getJson<boolean>(rate)) throw new StepUpError('Wait 1 minute before requesting a new code.');
    const code = String(randomInt(100000, 1000000));
    await this.store.setJson<Pending>(opKey(userId, op), { hash: digest(code), attempts: 0 }, STEP_UP_TTL_S);
    await this.store.setJson(rate, true, STEP_UP_RATE_S);
    return code;
  }

  /** Confere e CONSOME. Lança se errado, vencido, de outra operação ou com tentativas esgotadas. */
  async consume(userId: string, op: StepUpOp, code: string): Promise<void> {
    const key = opKey(userId, op);
    const p = await this.store.getJson<Pending>(key);
    if (!p) throw new StepUpError('Incorrect or expired code.');
    const given = Buffer.from(digest(String(code ?? '').trim()), 'hex');
    const ok = timingSafeEqual(given, Buffer.from(p.hash, 'hex'));
    if (!ok) {
      const attempts = p.attempts + 1;
      if (attempts >= STEP_UP_MAX_ATTEMPTS) {
        await this.store.del(key);
        throw new StepUpError('Too many incorrect attempts. Request a new code.');
      }
      await this.store.setJson<Pending>(key, { ...p, attempts }, STEP_UP_TTL_S);
      throw new StepUpError('Incorrect or expired code.');
    }
    await this.store.del(key);
  }
}

export class StepUpError extends Error {}
