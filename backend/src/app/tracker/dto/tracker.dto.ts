import { Type } from 'class-transformer';
import { Chain } from '@prisma/client';
import { IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';

/*
 * Entrada do Tracker validada no boundary. O ValidationPipe global roda com
 * `whitelist` + `forbidNonWhitelisted`: parâmetro fora daqui é rejeitado.
 */

export const TRACKER_CHAINS = [Chain.SOLANA, Chain.ETHEREUM, Chain.BASE, Chain.BSC] as const;
export const TRACKER_EVENTS = ['all', 'buys', 'sells', 'calls', 'strikes'] as const;
export type TrackerEvent = (typeof TRACKER_EVENTS)[number];

export class TrackerFeedQueryDto {
  /** Cursor opaco `<ISO>|<id>` devolvido pela página anterior. */
  @IsOptional()
  @IsString()
  @MaxLength(80)
  @Matches(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\|[a-z0-9]+$/)
  cursor?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;

  @IsOptional()
  @IsIn(TRACKER_CHAINS)
  chain?: Chain;

  @IsOptional()
  @IsIn(TRACKER_EVENTS)
  event?: TrackerEvent;

  /** Valor mínimo (USD) do maior trade do card. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(100_000_000)
  minUsd?: number;

  /** Ids de KOL separados por vírgula (até 100). */
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  @Matches(/^[A-Za-z0-9_-]+(,[A-Za-z0-9_-]+){0,99}$/)
  kols?: string;

  /** Grupo de call: `DISCORD:<nome>` ou `TELEGRAM:<nome>` (Top sources → Filtrar). */
  @IsOptional()
  @IsString()
  @MaxLength(140)
  @Matches(/^(DISCORD|TELEGRAM):.{1,128}$/)
  source?: string;
}

export class TrackerSourcesQueryDto {
  @IsOptional()
  @IsIn(['7d', '15d'])
  period?: '7d' | '15d';
}

export class TrackerFollowDto {
  @IsIn(TRACKER_CHAINS)
  chain: Chain;

  @IsString()
  @Matches(/^(0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44})$/, {
    message: 'address must be a wallet address',
  })
  address: string;
}

/** `GET token/:chain/:mint` — drawer do token. O mint vai para URL de provider: só formato de endereço. */
export class TrackerTokenParamsDto {
  @IsIn(TRACKER_CHAINS)
  chain: Chain;

  @IsString()
  @Matches(/^(0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44})$/, {
    message: 'mint must be a token address',
  })
  mint: string;
}
