import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/*
 * Query das leituras do Leaderboard. O ValidationPipe global roda com
 * `whitelist` + `forbidNonWhitelisted`: parâmetro não declarado é rejeitado.
 * `tier`, `chain` e `risk` aceitam lista separada por vírgula.
 */

export const TRADER_SORTS = [
  'rank',
  'score',
  'pnlAll',
  'pnl30',
  'winRate',
  'smart',
] as const;
export type TraderSort = (typeof TRADER_SORTS)[number];

export const WALLET_SORTS = ['pnl30', 'pnlAll', 'winRate'] as const;
export type WalletSort = (typeof WALLET_SORTS)[number];

export const MAX_PAGE = 100;
export const DEFAULT_PAGE = 25;

class LeaderboardPageQueryDto {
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
  @Max(MAX_PAGE)
  limit?: number;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  tier?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  chain?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  search?: string;
}

export class LeaderboardTradersQueryDto extends LeaderboardPageQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  risk?: string;

  /** `true` = só quem tem par no índice de KOLs. */
  @IsOptional()
  @IsIn(['true', 'false'])
  inIndex?: string;

  @IsOptional()
  @IsIn(TRADER_SORTS)
  sort?: TraderSort;
}

export class LeaderboardWalletsQueryDto extends LeaderboardPageQueryDto {
  @IsOptional()
  @IsIn(WALLET_SORTS)
  sort?: WalletSort;
}
