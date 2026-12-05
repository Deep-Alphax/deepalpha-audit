import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import type { CopyTradeSort } from '../copy-trade.rules';

/*
 * DTOs do Copy Trade. O ValidationPipe global roda com `whitelist` +
 * `forbidNonWhitelisted`: campo não declarado é rejeitado.
 */

export const COPY_TRADE_SORTS: CopyTradeSort[] = ['pnl', 'hit', 'today'];

export class CopyTradeListQueryDto {
  /** pnl = resultado 30d · hit = maior acerto (amostra mínima) · today = 24h. */
  @IsOptional()
  @IsIn(COPY_TRADE_SORTS)
  sort?: CopyTradeSort;

  /** Busca por nome/handle ("@usuário"). */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  q?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(10_000)
  offset?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(48)
  limit?: number;
}

/**
 * Id do preset. O admin gera hex, mas os ids do seed antigo não seguem esse
 * formato — o padrão é permissivo de propósito (só barra/espaço/curinga fora).
 */
export class CopyTradeKolParamDto {
  @IsString()
  @MaxLength(64)
  @Matches(/^[A-Za-z0-9_.:-]+$/)
  kolId!: string;
}
