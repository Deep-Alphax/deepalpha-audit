import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { FEED_CURSOR_RE } from '../feed-cursor';

/** Cria uma regra de monitoramento (grupo do Discord OU do Telegram). */
export class CreateMonitorDto {
  /** Origem da regra (default DISCORD). Não muda depois de criada. */
  @IsOptional()
  @IsIn(['DISCORD', 'TELEGRAM'])
  platform?: 'DISCORD' | 'TELEGRAM';

  @IsOptional()
  @IsString()
  @MaxLength(120)
  name?: string;

  // Alvo: channelId (canal) OU guildId (servidor inteiro). Ao menos um (validado no service).
  @IsOptional()
  @IsString()
  @MaxLength(64)
  channelId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  guildId?: string;

  // Regex "/corpo/flags" OU substring. VAZIO/ausente = espelha tudo.
  @IsOptional()
  @IsString()
  @MaxLength(500)
  pattern?: string;

  // Destino do repasse no Telegram. Obrigatório no Discord (validado no
  // service); opcional nas regras do Telegram.
  @IsOptional()
  @IsString()
  @MaxLength(64)
  telegramChatId?: string;

  @IsOptional()
  @IsBoolean()
  waitForBotReply?: boolean;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  // Grupo liberado para o plano FREE (default false = só PRO).
  @IsOptional()
  @IsBoolean()
  freeTier?: boolean;
}

/** Atualiza uma regra (todos os campos opcionais). */
export class UpdateMonitorDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  channelId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  guildId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  pattern?: string;

  // "" limpa o repasse (só faz sentido nas regras do Telegram).
  @IsOptional()
  @IsString()
  @MaxLength(64)
  telegramChatId?: string;

  @IsOptional()
  @IsBoolean()
  waitForBotReply?: boolean;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  // Grupo liberado para o plano FREE (default false = só PRO).
  @IsOptional()
  @IsBoolean()
  freeTier?: boolean;
}

/** Query de listagem do feed de capturas (paginada + filtros). */
export class FeedQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  channelId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  monitorId?: string;

  // Filtra por autor (snowflake do Discord) — feed do perfil de um usuário.
  @IsOptional()
  @IsString()
  @MaxLength(64)
  authorId?: string;

  // Filtra por autor via tag (identidade presente em 100% das capturas).
  @IsOptional()
  @IsString()
  @MaxLength(120)
  authorTag?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  search?: string;

  // Filtra por servidor. Antes o Radar recortava o "todas" no CLIENTE, então um
  // servidor de pouco volume aparecia vazio até o usuário rolar dezenas de páginas.
  @IsOptional()
  @IsString()
  @MaxLength(200)
  guildName?: string;

  /**
   * `false` pula o `COUNT(*)` — a rolagem infinita só precisa de `hasMore`, e a
   * contagem varre TODAS as linhas do filtro a cada página. Ausente = conta
   * (a paginação numerada do admin depende de `totalPages`).
   */
  @IsOptional()
  @Transform(({ value }) =>
    value === 'false' || value === false ? false : value === 'true' || value === true ? true : value,
  )
  @IsBoolean()
  withTotal?: boolean;

  /**
   * Cursor da página seguinte (`nextCursor` da resposta anterior). Com ele,
   * `page` é ignorado e a página custa o mesmo em qualquer profundidade.
   */
  @IsOptional()
  @IsString()
  @Matches(FEED_CURSOR_RE, { message: 'before must be a feed cursor' })
  before?: string;
}
