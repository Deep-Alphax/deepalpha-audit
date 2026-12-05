import { SetMetadata } from '@nestjs/common';

export const ALLOW_RESTRICTED = 'allowRestricted';

/**
 * Libera a rota (ou o controller inteiro) para a conta RESTRITA — cargo
 * ELIXIR_ALPHA sem PRO (ver `accessOf` em `billing/entitlement.ts`).
 *
 * Allowlist, não denylist, de propósito (fail-secure): o `JwtAuthGuard` recusa
 * a conta restrita em TODA rota autenticada que não tenha esta marca. Recurso
 * novo nasce fechado para ela; só entra aqui o que não custa nada para nós
 * (mentoria, planos/cobrança, afiliados, leitura de KOLs/ranking, sessão).
 */
export const AllowRestricted = () => SetMetadata(ALLOW_RESTRICTED, true);
