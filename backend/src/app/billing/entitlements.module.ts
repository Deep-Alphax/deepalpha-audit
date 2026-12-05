import { Global, Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { CommonModule } from '../../common/common.module';
import { EntitlementsService } from './entitlements.service';
import { PlanGuard } from './guards/plan.guard';

/**
 * Gate de plano, SEPARADO do billing de propósito: feed, carteiras, KOLs,
 * socket e alertas precisam perguntar "é PRO?", e nenhum deles deve arrastar o
 * cliente do Stripe (nem o `AffiliatesModule`) só para isso. Depende apenas do
 * Prisma.
 *
 * `@Global` (2026-11-24): o `JwtAuthGuard` pergunta o acesso (cargo Elixir
 * Alpha) e é usado por referência de classe em TODO controller — sem global,
 * cada módulo teria que importar este só para o guard resolver.
 */
@Global()
@Module({
  imports: [PrismaModule, CommonModule],
  providers: [EntitlementsService, PlanGuard],
  exports: [EntitlementsService, PlanGuard],
})
export class EntitlementsModule {}
