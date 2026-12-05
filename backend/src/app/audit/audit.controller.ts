import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { AuditAction } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AdminGuard } from '../auth/guards/admin.guard';
import { RawResponse } from '../../common/decorators/raw-response.decorator';
import { AuditService } from './audit.service';
import { AllowRestricted } from '../auth/decorators/allow-restricted.decorator';

export class PageViewDto {
  /** Caminho da página ("/radar"). A query string é descartada no serviço. */
  @IsString()
  @MaxLength(2000)
  @Matches(/^\//, { message: 'path must start with /' })
  path!: string;
}

export class AuditLogQueryDto {
  @IsOptional() @IsEnum(AuditAction) action?: AuditAction;
  @IsOptional() @IsString() @MaxLength(200) actor?: string;
  @IsOptional() @IsString() @MaxLength(64) entity?: string;
  @IsOptional() @IsString() @MaxLength(100) entityId?: string;
  @IsOptional() @IsISO8601() from?: string;
  @IsOptional() @IsISO8601() to?: string;
  @IsOptional() @Matches(/^\d{1,19}$/) cursor?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}

/** Registro de visualização de página — qualquer usuário logado. */
@UseGuards(JwtAuthGuard)
@Controller('api/v1/audit')
export class AuditController {
  constructor(private readonly audit: AuditService) {}

  /**
   * O front chama a cada troca de página. Limite próprio (60/min) além do
   * global: navegar rápido é normal; um script martelando não é.
   */
  @AllowRestricted()
  @Post('page-view')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Throttle({ long: { limit: 60, ttl: 60_000 } })
  pageView(@Body() dto: PageViewDto): void {
    this.audit.recordPageView(dto.path);
  }
}

/**
 * Consulta do log — só ADMIN. Somente leitura: não existe rota para editar ou
 * apagar registro de auditoria (só a retenção automática remove).
 *
 * `@RawResponse`: o interceptor global remove `null` e `""` das respostas — no
 * log isso apagaria justamente o "valor antigo vazio" de uma alteração.
 */
@UseGuards(JwtAuthGuard, AdminGuard)
@RawResponse()
@Controller('api/v1/admin/audit-logs')
export class AuditAdminController {
  constructor(private readonly audit: AuditService) {}

  @Get()
  list(@Query() query: AuditLogQueryDto) {
    return this.audit.list(query);
  }

  @Get('entities')
  entities() {
    return this.audit.entities();
  }
}
