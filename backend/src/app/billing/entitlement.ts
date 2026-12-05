import { Plan, Role, SubscriptionStatus } from '@prisma/client';

/**
 * Decide o plano efetivo a partir da assinatura. Função PURA e sem Prisma de
 * propósito: é a regra que libera ou barra recurso pago, então precisa ser
 * testável sem banco e sem mock.
 *
 * Duas travas explícitas:
 *  - só ACTIVE e TRIALING concedem. PAST_DUE **não** concede: se a cobrança
 *    falhou, o acesso para. (Se um dia quiserem período de tolerância, ele entra
 *    aqui de forma visível, não escondido num status do provedor.)
 *  - `currentPeriodEnd` no passado derruba o acesso mesmo com status ACTIVE.
 *    Isso é o que evita PRO vitalício quando um webhook de cancelamento se
 *    perde — o banco nunca fica "esperando" um evento que pode não chegar.
 */

/** Só o que a decisão precisa — não é a linha inteira do Prisma. */
export interface EntitlementInput {
  plan: Plan;
  status: SubscriptionStatus;
  currentPeriodEnd: Date | null;
}

const GRANTING: ReadonlySet<SubscriptionStatus> = new Set([
  SubscriptionStatus.ACTIVE,
  SubscriptionStatus.TRIALING,
]);

/** `true` quando a assinatura concede o plano dela agora. */
export function isEntitled(
  subscription: EntitlementInput | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!subscription) return false;
  if (!GRANTING.has(subscription.status)) return false;
  // Sem data de fim ainda (assinatura recém-criada que já veio ACTIVE do
  // provedor) não bloqueia — quem bloqueia é uma data JÁ vencida.
  if (subscription.currentPeriodEnd && subscription.currentPeriodEnd <= now) {
    return false;
  }
  return true;
}

/** Plano efetivo. FREE é o piso: nunca depende de haver linha no banco. */
export function effectivePlan(
  subscription: EntitlementInput | null | undefined,
  now: Date = new Date(),
): Plan {
  return isEntitled(subscription, now) ? subscription!.plan : Plan.FREE;
}

/** Ordem dos planos, para "exige PRO" aceitar qualquer plano igual ou acima. */
const RANK: Record<Plan, number> = {
  [Plan.FREE]: 0,
  [Plan.PRO]: 1,
};

/** `true` quando `plan` satisfaz a exigência de `required`. */
export function satisfies(plan: Plan, required: Plan): boolean {
  return RANK[plan] >= RANK[required];
}

/**
 * O que a conta pode usar agora. Também PURA (papel + assinatura → acesso).
 *
 *  - `plan`: ADMIN conta como PRO; os outros, pela assinatura.
 *  - `restricted`: ELIXIR_ALPHA sem PRO. O `JwtAuthGuard` recusa toda rota fora
 *    da allowlist (`@AllowRestricted`). Assinou PRO → deixa de ser restrito.
 *  - `mentorship`: PRO (inclui ADMIN) ou ELIXIR_ALPHA. FREE comum não tem.
 */
export interface Access {
  role: Role;
  plan: Plan;
  restricted: boolean;
  mentorship: boolean;
}

export function accessOf(
  role: Role,
  subscription: EntitlementInput | null | undefined,
  now: Date = new Date(),
): Access {
  const plan = role === Role.ADMIN ? Plan.PRO : effectivePlan(subscription, now);
  const pro = plan === Plan.PRO;
  return {
    role,
    plan,
    restricted: role === Role.ELIXIR_ALPHA && !pro,
    mentorship: pro || role === Role.ELIXIR_ALPHA,
  };
}
