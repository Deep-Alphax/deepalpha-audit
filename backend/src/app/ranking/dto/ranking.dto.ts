import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsDate,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { PartialType } from '@nestjs/swagger';

/*
 * DTOs do Deep Ranking. O ValidationPipe global roda com `whitelist` +
 * `forbidNonWhitelisted`: campo não declarado é rejeitado.
 */

/** Posições premiadas no máximo — a tabela de prêmios é por posição. */
const MAX_PRIZES = 100;
/** Teto por prêmio (USD) — peneira erro de digitação (um zero a mais). */
const MAX_PRIZE_USD = 1_000_000;

export class RankingStandingsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(100_000)
  offset?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;

  /** Busca por nome/handle ("@usuário"). */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  q?: string;
}

export class CreateRankingSeasonDto {
  @IsString()
  @MinLength(1)
  @MaxLength(60)
  name!: string;

  @Type(() => Date)
  @IsDate()
  startsAt!: Date;

  @Type(() => Date)
  @IsDate()
  endsAt!: Date;

  /** `prizes[i]` = prêmio em USD da posição i+1. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_PRIZES)
  @IsInt({ each: true })
  @Min(0, { each: true })
  @Max(MAX_PRIZE_USD, { each: true })
  prizes?: number[];
}

export class UpdateRankingSeasonDto extends PartialType(CreateRankingSeasonDto) {}
