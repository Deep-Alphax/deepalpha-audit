import { isDisposableEmail } from './disposable-email-domains';
import { SESSION_CLOCK_SKEW_MS, sessionRejection, tokenHash } from './session-rules';

/**
 * Regra única de sessão (REST, refresh e socket). O que estes testes travam:
 * conta inativa/excluída cai; token anterior à troca de senha (ou à
 * desativação) cai; a margem de relógio não derruba quem acabou de logar.
 */
describe('sessionRejection', () => {
  const ok = { isActive: true, deletedAt: null, passwordChangedAt: null };
  const iatNow = () => Math.floor(Date.now() / 1000);

  it('conta ativa, sem troca de senha: vale', () => {
    expect(sessionRejection(ok, iatNow())).toBeNull();
  });

  it('sem usuário, desativada ou excluída: inactive', () => {
    expect(sessionRejection(null, iatNow())).toBe('inactive');
    expect(sessionRejection({ ...ok, isActive: false }, iatNow())).toBe('inactive');
    expect(sessionRejection({ ...ok, deletedAt: new Date() }, iatNow())).toBe('inactive');
  });

  it('token emitido antes da troca de senha: revoked', () => {
    const changed = new Date();
    const iat = Math.floor((changed.getTime() - SESSION_CLOCK_SKEW_MS - 5000) / 1000);
    expect(sessionRejection({ ...ok, passwordChangedAt: changed }, iat)).toBe('revoked');
  });

  it('token emitido junto com a troca (dentro da margem): vale', () => {
    const changed = new Date();
    expect(sessionRejection({ ...ok, passwordChangedAt: changed }, Math.floor(changed.getTime() / 1000))).toBeNull();
  });

  it('tokenHash é sha256 em hex e não devolve o token', () => {
    const h = tokenHash('abc');
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).not.toContain('abc');
  });
});

describe('isDisposableEmail', () => {
  it.each([
    ['a@mailinator.com', true],
    ['a@x.mailinator.com', true],
    ['a@YOPMAIL.com', true],
    ['a@mailinator.com.', true],
    ['a@gmail.com', false],
    ['a@notmailinator.com', false],
    ['sem-arroba', false],
  ])('%s → %s', (email, expected) => {
    expect(isDisposableEmail(email)).toBe(expected);
  });
});
