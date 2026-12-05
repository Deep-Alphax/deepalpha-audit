import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/*
 * Tripwire da allowlist do cargo Elixir Alpha. Cada `@AllowRestricted()` abre
 * uma rota para a conta que NÃO paga — se ela custar (RPC, API paga, fila), o
 * custo vem sem receita. Este teste falha quando alguém adiciona ou remove uma
 * marca, para a mudança ser revisada de propósito (e esta lista, atualizada).
 */
const EXPECTED: Record<string, number> = {
  'access/access.controller.ts': 1,
  'affiliates/affiliates.controller.ts': 1,
  'audit/audit.controller.ts': 1, // só o POST page-view
  'auth/auth.controller.ts': 1,
  'billing/billing.controller.ts': 1,
  'billing/coupons/coupons.controller.ts': 1, // só o controller do usuário (resgate)
  'billing/crypto/crypto-payments.controller.ts': 1,
  'billing/pix/pix-payments.controller.ts': 1,
  'leaderboard/leaderboard.controller.ts': 1, // só leitura da foto em memória
  'mentorship/mentorship.controller.ts': 1,
  'ranking/ranking.controller.ts': 1,
  'wallet-reader/kol-index.controller.ts': 1, // índice + edições da conta (só banco)
};

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

describe('allowlist da conta restrita (@AllowRestricted)', () => {
  it('bate exatamente com a lista revisada', () => {
    const root = join(__dirname, '..');
    const found: Record<string, number> = {};
    for (const file of walk(root)) {
      if (!file.endsWith('.ts') || file.endsWith('.spec.ts')) continue;
      const count = (readFileSync(file, 'utf8').match(/@AllowRestricted\(\)/g) ?? []).length;
      if (count > 0) found[relative(root, file).split('\\').join('/')] = count;
    }
    expect(found).toEqual(EXPECTED);
  });
});
