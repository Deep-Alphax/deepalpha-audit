import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { Plan, Role, SubscriptionStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CacheRedisService } from '../../common/services/cache-redis.service';
import { accessOf, satisfies, type Access } from './entitlement';
import { limitsFor, type PlanLimits } from './plan-limits';
import { PLAN_CHANGED_EVENT, type PlanChangedEvent } from './plan-events';

/**
 * Validade do cache do plano. Curto de propósito: é o atraso máximo para o que
 * NÃO emite `PLAN_CHANGED_EVENT` (papel alterado direto no banco) e para a
 * corrida leitura-antiga-grava-depois-da-invalidação.
 */
const ENTITLEMENT_TTL_S = 30;

export const entitlementCacheKey = (userId: string) => `entitlement:v1:${userId}`;

interface EntitlementRow {
  role: Role;
  subscription: {
    plan: Plan;
    status: SubscriptionStatus;
    currentPeriodEnd: Date | null;
  } | null;
}

/** No Redis a data vira string ISO — `effectivePlan` compara `Date`. */
type CachedEntitlementRow = Omit<EntitlementRow, 'subscription'> & {
  subscription: (Omit<NonNullable<EntitlementRow['subscription']>, 'currentPeriodEnd'> & {
    currentPeriodEnd: string | null;
  }) | null;
};

function fromCache(c: CachedEntitlementRow): EntitlementRow {
  return {
    role: c.role,
    subscription: c.subscription && {
      ...c.subscription,
      currentPeriodEnd: c.subscription.currentPeriodEnd
        ? new Date(c.subscription.currentPeriodEnd)
        : null,
    },
  };
}

/**
 * Fonte única de "este usuário tem PRO?". Todo gate de recurso pago passa por
 * aqui — nunca leia `subscription.status` solto num serviço, senão a regra de
 * expiração (ver `entitlement.ts`) fica duplicada e diverge.
 *
 * O plano NÃO é campo do usuário: é derivado da assinatura a cada consulta. Uma
 * leitura a mais por request em troca de nunca haver `user.plan` desatualizado
 * em relação à cobrança real.
 */
@Injectable()
export class EntitlementsService {
  private readonly logger = new Logger(EntitlementsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: CacheRedisService,
  ) {}

  /**
   * Plano efetivo agora. FREE quando não há assinatura viva.
   *
   * ADMIN conta como PRO (decisão de produto): quem opera o painel precisa ver
   * o produto inteiro — feed de todos os grupos, carteiras dos KOLs — sem ter
   * que assinar. Papel e assinatura saem na MESMA query (um round-trip só).
   *
   * Cache: o Radar sozinho dispara ~8 requisições ao abrir e cada uma
   * perguntava o plano ao banco. O Redis guarda a LINHA (papel + assinatura),
   * não o plano: a regra de expiração continua rodando com o relógio de agora,
   * então um `currentPeriodEnd` vencido derruba o acesso no mesmo instante,
   * com ou sem cache. Mudança de assinatura apaga a chave (`PLAN_CHANGED_EVENT`);
   * o TTL curto cobre o que não passa por lá (ex.: promoção a ADMIN no banco).
   */
  async planFor(userId: string): Promise<Plan> {
    return (await this.accessFor(userId)).plan;
  }

  /**
   * Acesso completo (plano + cargo Elixir Alpha), da MESMA linha em cache que o
   * plano — perguntar os dois não custa query a mais. Usuário inexistente sai
   * como FREE comum e não restrito: quem barra conta inexistente é o JWT.
   */
  async accessFor(userId: string): Promise<Access> {
    const row = await this.entitlementRow(userId);
    if (!row) return accessOf(Role.USER, null);
    return accessOf(row.role, row.subscription);
  }

  private async entitlementRow(userId: string): Promise<EntitlementRow | null> {
    const key = entitlementCacheKey(userId);
    const cached = await this.cache.getJson<CachedEntitlementRow>(key);
    if (cached) return fromCache(cached);

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        role: true,
        subscription: {
          select: { plan: true, status: true, currentPeriodEnd: true },
        },
      },
    });
    // Usuário inexistente não vai para o cache (id inventado encheria o Redis).
    if (user) await this.cache.setJson(key, user, ENTITLEMENT_TTL_S);
    return user;
  }

  /** Assinatura regravada (cartão ou cripto) → o próximo pedido relê o banco. */
  @OnEvent(PLAN_CHANGED_EVENT)
  async onPlanChanged({ userId }: PlanChangedEvent): Promise<void> {
    try {
      await this.cache.del(entitlementCacheKey(userId));
    } catch (err) {
      // Listener async que rejeita derruba o processo.
      this.logger.warn(`Falha ao invalidar plano de ${userId}: ${(err as Error).message}`);
    }
  }

  /**
   * Plano de VÁRIOS usuários numa query só — para caminhos em lote (disparo de
   * alertas de uma captura), onde `planFor` em loop seria N+1. Mesma regra:
   * ADMIN = PRO; senão, a assinatura decide. Id desconhecido não entra no mapa.
   */
  async plansFor(userIds: string[]): Promise<Map<string, Plan>> {
    if (userIds.length === 0) return new Map();
    const users = await this.prisma.user.findMany({
      where: { id: { in: userIds } },
      select: {
        id: true,
        role: true,
        subscription: {
          select: { plan: true, status: true, currentPeriodEnd: true },
        },
      },
    });
    return new Map(
      users.map((u) => [u.id, accessOf(u.role, u.subscription).plan]),
    );
  }

  /** `accessFor` em lote (uma query) — mesmo uso do `plansFor`. */
  async accessesFor(userIds: string[]): Promise<Map<string, Access>> {
    if (userIds.length === 0) return new Map();
    const users = await this.prisma.user.findMany({
      where: { id: { in: userIds } },
      select: {
        id: true,
        role: true,
        subscription: {
          select: { plan: true, status: true, currentPeriodEnd: true },
        },
      },
    });
    return new Map(users.map((u) => [u.id, accessOf(u.role, u.subscription)]));
  }

  /** Limites do plano efetivo (ver `plan-limits.ts`). */
  async limitsFor(userId: string): Promise<PlanLimits> {
    return limitsFor(await this.planFor(userId));
  }

  /** Atalho para os gates que só distinguem FREE de PRO. */
  async isPro(userId: string): Promise<boolean> {
    return this.hasPlan(userId, Plan.PRO);
  }

  /** `true` se o usuário atende (ou supera) o plano exigido. */
  async hasPlan(userId: string, required: Plan): Promise<boolean> {
    return satisfies(await this.planFor(userId), required);
  }
}
