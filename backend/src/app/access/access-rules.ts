import { randomInt } from 'node:crypto';
import { Role } from '@prisma/client';

/**
 * Regras do cargo Elixir Alpha e dos convites (decisão 2026-11-24). Funções
 * PURAS, testáveis sem banco — é a regra que troca o cargo de alguém.
 */

/** Mesmo formato do cupom: A–Z, 0–9 e "-", 3 a 32. */
export const INVITE_CODE_RE = /^[A-Z0-9-]{3,32}$/;
export const INVITE_MAX_USES = 100_000;
export const INVITE_NOTE_MAX = 200;
/** Teto do lote de e-mails por chamada (cabe num `ANY($1)` sem drama). */
export const BULK_ROLE_MAX = 1000;

/** Cargos que o lote pode aplicar. ADMIN em lote nunca: um colar errado daria o painel a mil contas. */
export const BULK_ROLES = [Role.USER, Role.ELIXIR_ALPHA] as const;
export type BulkRole = (typeof BULK_ROLES)[number];

export const INVITE_MESSAGES = {
  INVALID: 'Invalid invite code.',
  EXPIRED: 'This invite has expired.',
  EXHAUSTED: 'This invite has reached its limit.',
  ADMIN: "Admin accounts can't accept invites.",
} as const;

/** Código normalizado ou `null` (aí nem vai ao banco). */
export function normalizeInviteCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const code = raw.trim().toUpperCase();
  return INVITE_CODE_RE.test(code) ? code : null;
}

export interface InviteSnapshot {
  role: Role;
  active: boolean;
  expiresAt: Date | null;
  usedCount: number;
  maxUses: number | null;
}

/**
 * Por que o convite não aceita uso agora, ou `null`. Desativado responde como
 * inexistente. Convite com cargo diferente de ELIXIR_ALPHA também — convite
 * NUNCA concede ADMIN, nem que alguém grave isso direto no banco.
 */
export function inviteBlockReason(
  invite: InviteSnapshot | null,
  now: Date,
): 'INVALID' | 'EXPIRED' | 'EXHAUSTED' | null {
  if (!invite || !invite.active || invite.role !== Role.ELIXIR_ALPHA) {
    return 'INVALID';
  }
  if (invite.expiresAt && invite.expiresAt <= now) return 'EXPIRED';
  if (invite.maxUses !== null && invite.usedCount >= invite.maxUses) {
    return 'EXHAUSTED';
  }
  return null;
}

/** Sem 0/O/1/I/L: o código é lido e digitado por gente. */
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

/** `ELIXIR-XXXXXXXX` — 31^8 ≈ 8,5·10^11 combinações (CSPRNG). */
export function generateInviteCode(): string {
  let suffix = '';
  for (let i = 0; i < 8; i++) suffix += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return `ELIXIR-${suffix}`;
}

/**
 * Lista de e-mails colada pelo admin → minúsculas, sem espaços, sem repetidos,
 * na ordem em que vieram. Inválido não é descartado aqui: volta em `notFound`,
 * para o admin ver o que não casou.
 */
export function normalizeEmails(raw: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const e of raw) {
    const email = e.trim().toLowerCase();
    if (email) seen.add(email);
  }
  return [...seen];
}
