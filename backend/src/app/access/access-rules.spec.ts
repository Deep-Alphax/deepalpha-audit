import { Role } from '@prisma/client';

import {
  INVITE_CODE_RE,
  generateInviteCode,
  inviteBlockReason,
  normalizeEmails,
  normalizeInviteCode,
} from './access-rules';

const now = new Date('2026-11-24T12:00:00Z');
const base = {
  role: Role.ELIXIR_ALPHA,
  active: true,
  expiresAt: null,
  usedCount: 0,
  maxUses: null,
};

describe('regras do convite Elixir Alpha', () => {
  it('normaliza o código e recusa o que não pode ser código', () => {
    expect(normalizeInviteCode('  elixir-abc ')).toBe('ELIXIR-ABC');
    expect(normalizeInviteCode('ab')).toBeNull();
    expect(normalizeInviteCode('com espaço')).toBeNull();
    expect(normalizeInviteCode(42)).toBeNull();
  });

  it('aceita convite ativo sem teto nem validade', () => {
    expect(inviteBlockReason(base, now)).toBeNull();
  });

  it('inexistente, desativado ou com outro cargo responde INVALID', () => {
    expect(inviteBlockReason(null, now)).toBe('INVALID');
    expect(inviteBlockReason({ ...base, active: false }, now)).toBe('INVALID');
    // Convite nunca concede ADMIN, nem gravado direto no banco.
    expect(inviteBlockReason({ ...base, role: Role.ADMIN }, now)).toBe('INVALID');
  });

  it('vencido e esgotado', () => {
    expect(inviteBlockReason({ ...base, expiresAt: now }, now)).toBe('EXPIRED');
    expect(inviteBlockReason({ ...base, maxUses: 3, usedCount: 3 }, now)).toBe('EXHAUSTED');
    expect(inviteBlockReason({ ...base, maxUses: 3, usedCount: 2 }, now)).toBeNull();
  });

  it('código gerado segue o formato aceito no resgate', () => {
    for (let i = 0; i < 50; i++) {
      const code = generateInviteCode();
      expect(code).toMatch(/^ELIXIR-[2-9A-HJKMNP-Z]{8}$/);
      expect(INVITE_CODE_RE.test(code)).toBe(true);
    }
  });

  it('lista de e-mails: minúsculas, sem vazios e sem repetidos, na ordem', () => {
    expect(normalizeEmails([' A@x.com', 'b@x.com', 'a@X.com ', '', '  '])).toEqual([
      'a@x.com',
      'b@x.com',
    ]);
  });
});
