import * as crypto from 'crypto';

/**
 * Regras de sessão compartilhadas entre o REST (`JwtStrategy`), o refresh
 * (`AuthService.refreshToken`) e o socket (`EventsGateway`). Antes cada um tinha
 * a sua versão — e o socket só conferia a assinatura do token, então uma conta
 * desativada, excluída ou com a senha trocada continuava recebendo eventos.
 */

/**
 * Sessões de um usuário foram encerradas. O gateway escuta e derruba os
 * sockets abertos (o `AuthService` não importa o gateway: vai pelo EventEmitter).
 *  - com `accessTokenHash`: só os sockets abertos com AQUELE token (logout de
 *    um aparelho não derruba os outros);
 *  - sem: todos os sockets da conta (troca de senha, desativação, exclusão).
 */
export const SESSIONS_REVOKED_EVENT = 'auth.sessions.revoked';

export type SessionsRevokedReason = 'logout' | 'password' | 'deactivated' | 'deleted';

export interface SessionsRevokedEvent {
  userId: string;
  reason: SessionsRevokedReason;
  accessTokenHash?: string;
}

/** Margem para diferença de relógio entre a emissão do token e a gravação. */
export const SESSION_CLOCK_SKEW_MS = 2000;

/** O que a regra precisa saber do usuário. */
export interface SessionUserState {
  isActive: boolean;
  deletedAt: Date | null;
  passwordChangedAt: Date | null;
}

/**
 * Por que a sessão não vale, ou `null` se vale.
 *  - `inactive`: conta inexistente, desativada ou excluída;
 *  - `revoked`: token emitido ANTES da última troca de senha (ou da
 *    desativação, que grava `passwordChangedAt` pelo mesmo motivo).
 * `iat` em segundos, como vem no JWT.
 */
export function sessionRejection(
  user: SessionUserState | null | undefined,
  iat: unknown,
): 'inactive' | 'revoked' | null {
  if (!user || !user.isActive || user.deletedAt) return 'inactive';
  if (
    user.passwordChangedAt &&
    typeof iat === 'number' &&
    iat * 1000 < user.passwordChangedAt.getTime() - SESSION_CLOCK_SKEW_MS
  ) {
    return 'revoked';
  }
  return null;
}

/** sha256 do token — é como ele vai para cache e evento, nunca em claro. */
export function tokenHash(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}
