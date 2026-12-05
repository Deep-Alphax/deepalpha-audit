import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { AuditAdminController, AuditController } from './audit.controller';
import { AuditService } from './audit.service';

/**
 * Log de auditoria: registro de páginas, consulta do admin e retenção.
 * A captura das ALTERAÇÕES não passa por aqui — é a extensão do Prisma
 * (common/audit/audit-extension.ts), que cobre toda gravação do sistema.
 */
@Module({
  imports: [PrismaModule],
  controllers: [AuditController, AuditAdminController],
  providers: [AuditService],
})
export class AuditModule {}
