import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { Role } from '@prisma/client';

import {
  BULK_ROLE_MAX,
  BULK_ROLES,
  INVITE_CODE_RE,
  INVITE_MAX_USES,
  INVITE_NOTE_MAX,
  type BulkRole,
} from './access-rules';

/*
 * DTOs do cargo Elixir Alpha. Contrato espelhado em
 * `frontend/src/lib/api/access.ts`. Nos opcionais do PATCH, ausente = não mexe
 * e null = apaga (sem teto / sem validade / sem nota); quem distingue é o
 * serviço (`!== undefined`).
 */

// ─── Usuários (admin) ───────────────────────────────────────────────────────

export class ListUsersQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  search?: string;

  @IsOptional()
  @IsEnum(Role)
  role?: Role;

  /** Id (cuid) do último item da página anterior. */
  @IsOptional()
  @Matches(/^[a-z0-9]{10,40}$/)
  cursor?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class SetUserRoleDto {
  @ApiProperty({ enum: Role })
  @IsEnum(Role)
  role!: Role;
}

/** Desativa (`false`) ou reativa (`true`) uma conta. */
export class SetUserActiveDto {
  @ApiProperty()
  @IsBoolean()
  active!: boolean;
}

export class BulkRoleDto {
  @ApiProperty({ type: [String], maxItems: BULK_ROLE_MAX })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(BULK_ROLE_MAX)
  @IsString({ each: true })
  @MaxLength(254, { each: true })
  emails!: string[];

  @ApiProperty({ enum: BULK_ROLES })
  @IsIn(BULK_ROLES, { message: 'Bulk role must be USER or ELIXIR_ALPHA.' })
  role!: BulkRole;
}

// ─── Convites ───────────────────────────────────────────────────────────────

/** Resgate. Leniente na entrada: o serviço normaliza (trim + maiúsculas). */
export class RedeemInviteDto {
  @ApiProperty({ example: 'ELIXIR-7KQ2M9XA' })
  @IsString()
  @MaxLength(64)
  code!: string;
}

const upper = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim().toUpperCase() : value;

export class CreateInviteDto {
  @ApiPropertyOptional({ description: 'A–Z, 0–9 e "-", 3 a 32. Sem código, o servidor gera.' })
  @IsOptional()
  @Transform(upper)
  @IsString()
  @Matches(INVITE_CODE_RE, {
    message: 'Code must be 3–32 characters: letters, numbers or "-".',
  })
  code?: string;

  @ApiPropertyOptional({ nullable: true, minimum: 1, maximum: INVITE_MAX_USES })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(INVITE_MAX_USES)
  maxUses?: number | null;

  @ApiPropertyOptional({ nullable: true, description: 'ISO; precisa estar no futuro' })
  @IsOptional()
  @IsISO8601({ strict: true })
  expiresAt?: string | null;

  @ApiPropertyOptional({ nullable: true, maxLength: INVITE_NOTE_MAX })
  @IsOptional()
  @IsString()
  @MaxLength(INVITE_NOTE_MAX)
  note?: string | null;
}

export class UpdateInviteDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  active?: boolean;

  @ApiPropertyOptional({ nullable: true, minimum: 1, maximum: INVITE_MAX_USES })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(INVITE_MAX_USES)
  maxUses?: number | null;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsISO8601({ strict: true })
  expiresAt?: string | null;

  @ApiPropertyOptional({ nullable: true, maxLength: INVITE_NOTE_MAX })
  @IsOptional()
  @IsString()
  @MaxLength(INVITE_NOTE_MAX)
  note?: string | null;
}
