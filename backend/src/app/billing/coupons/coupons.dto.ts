import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsISO8601,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

import {
  COUPON_CODE_RE,
  COUPON_MAX_DAYS,
  COUPON_MAX_REDEMPTIONS,
  COUPON_NOTE_MAX,
} from './coupon-rules';

/*
 * DTOs dos cupons. Contrato espelhado em `frontend/src/lib/api/coupons.ts`.
 *
 * Nos campos opcionais do PATCH, AUSENTE e NULL são coisas diferentes:
 * ausente = não mexe; null = apaga (sem validade / sem nota). `@IsOptional`
 * deixa os dois passarem; quem distingue é o serviço (`!== undefined`).
 */

/** Resgate. Leniente na entrada: o serviço normaliza (trim + maiúsculas). */
export class RedeemCouponDto {
  @ApiProperty({ example: 'LAUNCH30' })
  @IsString()
  @MaxLength(64)
  code: string;
}

const upper = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim().toUpperCase() : value;

export class CreateCouponDto {
  @ApiProperty({ example: 'LAUNCH30', description: 'A–Z, 0–9 e "-", 3 a 32' })
  @Transform(upper)
  @IsString()
  @Matches(COUPON_CODE_RE, {
    message: 'Code must be 3–32 characters: letters, numbers or "-".',
  })
  code: string;

  @ApiProperty({ example: 30, minimum: 1, maximum: COUPON_MAX_DAYS })
  @IsInt()
  @Min(1)
  @Max(COUPON_MAX_DAYS)
  days: number;

  @ApiProperty({ example: 100, minimum: 1, maximum: COUPON_MAX_REDEMPTIONS })
  @IsInt()
  @Min(1)
  @Max(COUPON_MAX_REDEMPTIONS)
  maxRedemptions: number;

  @ApiPropertyOptional({ nullable: true, description: 'ISO; precisa estar no futuro' })
  @IsOptional()
  @IsISO8601({ strict: true })
  expiresAt?: string | null;

  @ApiPropertyOptional({ nullable: true, maxLength: COUPON_NOTE_MAX })
  @IsOptional()
  @IsString()
  @MaxLength(COUPON_NOTE_MAX)
  note?: string | null;
}

export class UpdateCouponDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  active?: boolean;

  @ApiPropertyOptional({ minimum: 1, maximum: COUPON_MAX_REDEMPTIONS })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(COUPON_MAX_REDEMPTIONS)
  maxRedemptions?: number;

  @ApiPropertyOptional({ nullable: true, description: 'ISO; null = sem validade' })
  @IsOptional()
  @IsISO8601({ strict: true })
  expiresAt?: string | null;

  @ApiPropertyOptional({ nullable: true, maxLength: COUPON_NOTE_MAX })
  @IsOptional()
  @IsString()
  @MaxLength(COUPON_NOTE_MAX)
  note?: string | null;
}
