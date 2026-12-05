/**
 * Domínios de e-mail descartável (caixa temporária, sem dono). Recusados no
 * cadastro e na troca de e-mail: com eles dá para abrir contas grátis em série
 * sem nenhum custo, e cada conta nova ganha cota própria.
 *
 * Lista curta de propósito: só os serviços mais usados. Para acrescentar um
 * domínio, ponha em minúsculas e sem "@". Subdomínio de um domínio da lista
 * também é recusado (ex.: `x.mailinator.com`).
 */
export const DISPOSABLE_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  '10minutemail.com',
  '10minutemail.net',
  '1secmail.com',
  '1secmail.net',
  '1secmail.org',
  'discard.email',
  'dispostable.com',
  'dropmail.me',
  'emailfake.com',
  'emailondeck.com',
  'fakeinbox.com',
  'fakemail.net',
  'getnada.com',
  'grr.la',
  'guerrillamail.com',
  'guerrillamail.net',
  'guerrillamail.org',
  'guerrillamailblock.com',
  'inboxkitten.com',
  'mailcatch.com',
  'maildrop.cc',
  'mailinator.com',
  'mailnesia.com',
  'mintemail.com',
  'moakt.com',
  'mohmal.com',
  'mytemp.email',
  'nada.email',
  'sharklasers.com',
  'spamgourmet.com',
  'tempail.com',
  'temp-mail.org',
  'tempmail.com',
  'tempmailo.com',
  'tempr.email',
  'throwawaymail.com',
  'tmpmail.org',
  'trashmail.com',
  'trashmail.de',
  'yopmail.com',
  'yopmail.fr',
  'yopmail.net',
]);

/** Mensagem mostrada ao usuário (a UI é em inglês). */
export const DISPOSABLE_EMAIL_MESSAGE =
  'Temporary email addresses are not accepted. Please use a permanent email address.';

/** `true` se o domínio do e-mail (ou um domínio pai dele) está na lista. */
export function isDisposableEmail(email: string): boolean {
  const at = email.lastIndexOf('@');
  if (at === -1) return false;
  const labels = email.slice(at + 1).trim().toLowerCase().replace(/\.$/, '').split('.');
  // "a.b.mailinator.com" → testa "a.b.mailinator.com", "b.mailinator.com", "mailinator.com".
  for (let i = 0; i < labels.length - 1; i++) {
    if (DISPOSABLE_EMAIL_DOMAINS.has(labels.slice(i).join('.'))) return true;
  }
  return false;
}
