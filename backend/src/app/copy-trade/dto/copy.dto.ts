import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { LIMITS } from '../engine/copy-config';

/*
 * DTOs do copy (drawer "Configurar copy"). O ValidationPipe global roda com
 * `whitelist` + `forbidNonWhitelisted`. Todo número tem faixa: o servidor não
 * confia no front para limitar valor, slippage ou taxa.
 */

const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

class BuyDto {
  @IsIn(['match', 'fixed', 'percent'])
  mode!: 'match' | 'fixed' | 'percent';

  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(LIMITS.minBuySol)
  @Max(LIMITS.maxBuySol)
  amountSol!: number;

  @IsInt()
  @Min(1)
  @Max(100)
  percent!: number;
}

class TargetDto {
  @IsIn(['profit', 'loss'])
  kind!: 'profit' | 'loss';

  /** Lucro: +1…+10000 · perda: −1…−99. */
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(-99)
  @Max(10_000)
  atPct!: number;

  @IsInt()
  @Min(1)
  @Max(100)
  sellPct!: number;
}

class SellDto {
  @IsIn(['follow', 'targets', 'none'])
  mode!: 'follow' | 'targets' | 'none';

  @IsArray()
  @ArrayMaxSize(LIMITS.maxTargets)
  @ValidateNested({ each: true })
  @Type(() => TargetDto)
  targets!: TargetDto[];
}

class ProtectionDto {
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(0)
  @Max(100)
  minDeepScore!: number | null;

  @IsBoolean()
  skipIfDevSold!: boolean;

  @ValidateIf((_, v) => v !== null)
  @IsNumber()
  @Min(1)
  @Max(100)
  maxBundlePct!: number | null;

  @ValidateIf((_, v) => v !== null)
  @IsNumber()
  @Min(1)
  @Max(100)
  pauseOnLossPct24h!: number | null;
}

class FiltersDto {
  @ValidateIf((_, v) => v !== null)
  @IsNumber()
  @Min(0)
  @Max(1e12)
  mcMinUsd!: number | null;

  @ValidateIf((_, v) => v !== null)
  @IsNumber()
  @Min(0)
  @Max(1e12)
  mcMaxUsd!: number | null;

  @ValidateIf((_, v) => v !== null)
  @IsNumber()
  @Min(0)
  @Max(1e12)
  liqMinUsd!: number | null;

  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(1)
  @Max(100)
  maxBuysPerDay!: number | null;

  @IsBoolean()
  oncePerToken!: boolean;
}

class ExecutionDto {
  @IsNumber({ maxDecimalPlaces: 6 })
  @Min(0)
  @Max(LIMITS.maxPriorityFeeSol)
  priorityFeeSol!: number;

  @IsBoolean()
  antiMev!: boolean;

  @IsInt()
  @Min(LIMITS.minSlippageBps)
  @Max(LIMITS.maxSlippageBps)
  slippageBps!: number;
}

export class CopyConfigDto {
  @IsIn([1])
  v!: 1;

  @ValidateNested()
  @Type(() => BuyDto)
  buy!: BuyDto;

  @ValidateNested()
  @Type(() => SellDto)
  sell!: SellDto;

  @ValidateNested()
  @Type(() => ProtectionDto)
  protection!: ProtectionDto;

  @ValidateNested()
  @Type(() => FiltersDto)
  filters!: FiltersDto;

  @ValidateNested()
  @Type(() => ExecutionDto)
  execution!: ExecutionDto;
}

export class CreateCopyDto {
  /** KOL do índice (card "Copiar @kol")… */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  @Matches(/^[A-Za-z0-9_.:-]+$/)
  kolId?: string;

  /** …ou endereço colado ("Criar copy"), resolvido para o KOL dono. */
  @IsOptional()
  @IsString()
  @Matches(SOLANA_ADDRESS)
  address?: string;

  @ValidateNested()
  @Type(() => CopyConfigDto)
  config!: CopyConfigDto;
}

export class UpdateCopyDto {
  @ValidateNested()
  @Type(() => CopyConfigDto)
  config!: CopyConfigDto;
}

export class CopyIdParamDto {
  @IsString()
  @MaxLength(40)
  @Matches(/^[a-z0-9]+$/)
  copyId!: string;
}

export class ResolveAddressQueryDto {
  @IsString()
  @Matches(SOLANA_ADDRESS)
  address!: string;
}

export class CopyFeedQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(5)
  @Max(50)
  pageSize?: number;
}

// ───────────────────────────── Saque ─────────────────────────────

export class WithdrawalAddressDto {
  @IsString()
  @Matches(SOLANA_ADDRESS)
  address!: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  label?: string;
}

export class ConfirmWithdrawalAddressDto extends WithdrawalAddressDto {
  @IsString()
  @Matches(/^\d{6}$/)
  code!: string;
}

export class WithdrawDto {
  @IsString()
  @Matches(SOLANA_ADDRESS)
  address!: string;

  /** Em SOL, até 9 casas (lamport). */
  @IsNumber({ maxDecimalPlaces: 9 })
  @Min(0.001)
  @Max(100_000)
  amountSol!: number;
}

export class ConfirmWithdrawDto extends WithdrawDto {
  @IsString()
  @Matches(/^\d{6}$/)
  code!: string;
}
