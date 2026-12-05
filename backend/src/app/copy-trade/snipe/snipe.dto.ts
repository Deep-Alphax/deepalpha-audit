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
import { RULE_KINDS, SNIPE_LIMITS, SnipeRuleKind } from './snipe-config';

/*
 * DTOs do Dev Snipe. O ValidationPipe global roda com `whitelist` +
 * `forbidNonWhitelisted`: cada campo de regra é opcional AQUI (a forma depende
 * do `kind`) e `checkSnipeConfig` exige os do tipo certo. Todo número tem
 * faixa — o servidor não confia no front para limitar valor nem taxa.
 */

const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

class SnipeRuleDto {
  @IsIn(RULE_KINDS as string[])
  kind!: SnipeRuleKind;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(-99)
  @Max(SNIPE_LIMITS.maxTpPct)
  atPct?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  sellPct?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  @Max(99)
  pullbackPct?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  @Max(99)
  dropPct?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(SNIPE_LIMITS.maxDelayS)
  minS?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(SNIPE_LIMITS.maxDelayS)
  maxS?: number;
}

class SnipeSellDto {
  @IsIn(['none', 'rules'])
  mode!: 'none' | 'rules';

  @IsArray()
  @ArrayMaxSize(SNIPE_LIMITS.maxRules)
  @ValidateNested({ each: true })
  @Type(() => SnipeRuleDto)
  rules!: SnipeRuleDto[];
}

class SnipeExecutionDto {
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(SNIPE_LIMITS.minSlippageBps)
  @Max(SNIPE_LIMITS.maxSlippageBps)
  slippageBps!: number | null;

  @IsNumber({ maxDecimalPlaces: 6 })
  @Min(0)
  @Max(SNIPE_LIMITS.maxPriorityFeeSol)
  priorityFeeSol!: number;

  @IsBoolean()
  antiMev!: boolean;
}

export class SnipeConfigDto {
  @IsOptional()
  @IsIn([1])
  v?: 1;

  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(SNIPE_LIMITS.minBuySol)
  @Max(SNIPE_LIMITS.maxBuySol)
  amountSol!: number;

  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(1)
  @Max(SNIPE_LIMITS.maxTokens)
  maxTokens!: number | null;

  @ValidateNested()
  @Type(() => SnipeSellDto)
  sell!: SnipeSellDto;

  @ValidateNested()
  @Type(() => SnipeExecutionDto)
  execution!: SnipeExecutionDto;
}

export class CreateSnipeDto {
  @IsString()
  @Matches(SOLANA_ADDRESS)
  dev!: string;

  @ValidateNested()
  @Type(() => SnipeConfigDto)
  config!: SnipeConfigDto;
}

export class UpdateSnipeDto {
  @ValidateNested()
  @Type(() => SnipeConfigDto)
  config!: SnipeConfigDto;
}

export class SnipeIdParamDto {
  @IsString()
  @MaxLength(40)
  @Matches(/^[a-z0-9]+$/)
  id!: string;
}

export class ResolveDevQueryDto {
  @IsString()
  @Matches(SOLANA_ADDRESS)
  address!: string;
}

export class LaunchesQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(5)
  @Max(50)
  pageSize?: number;
}
