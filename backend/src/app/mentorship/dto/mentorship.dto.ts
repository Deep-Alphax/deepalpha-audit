import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { PartialType } from '@nestjs/swagger';
import { MentorshipAccent, MentorshipMaterialKind } from '@prisma/client';

/*
 * DTOs da mentoria.
 *
 * O ValidationPipe global roda com `whitelist` + `forbidNonWhitelisted`: campo
 * não declarado aqui é REJEITADO, não ignorado. Convenção dos PATCH: campo
 * ausente não muda nada (nenhum campo é anulável — todos têm default no banco).
 */

/** Teto de itens numa reordenação — evita payload absurdo numa transação. */
const MAX_REORDER = 500;

/**
 * URL de capa/vídeo aceita só http(s) ou caminho absoluto do próprio app
 * (`/mentorship/...`). Bloqueia `javascript:` e `data:` — a string vai direto
 * para `src`/`href` no front, então o esquema é superfície de XSS.
 */
const SAFE_URL = /^(https?:\/\/|\/)[^\s]*$/;
/**
 * Mesma regra, aceitando VAZIO: capa e vídeo são opcionais e o banco guarda
 * `""` como "sem". `@IsOptional` só pula `null`/`undefined` — sem isto, módulo
 * sem capa e aula sem vídeo eram recusados (bug visto no teste E2E, 22/11).
 */
const SAFE_URL_OR_EMPTY = /^$|^(https?:\/\/|\/)[^\s]*$/;
// Em inglês: chega ao admin pela tela (UI 100% em inglês).
const URL_MESSAGE = 'must be an http(s) URL or a path starting with "/"';

/** Slug de URL: minúsculas, dígitos e hífen. */
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Duração máxima de uma aula: 12h em segundos. Peneira erro de digitação. */
const MAX_DURATION_SEC = 43_200;

/** Categoria: a seção da tela que agrupa módulos. */
export class CreateCategoryDto {
  @IsString()
  title: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsBoolean()
  published?: boolean;
}

export class UpdateCategoryDto extends PartialType(CreateCategoryDto) {}

export class CreateModuleDto {
  /**
   * Categoria dona do módulo. No PATCH, trocar este campo MOVE o módulo (ele
   * vai para o fim da categoria nova). A existência é conferida no service.
   */
  @IsString()
  @MaxLength(40)
  categoryId: string;

  @IsString()
  @Matches(SLUG, {
    message: 'slug must contain only lowercase letters, digits and hyphens',
  })
  slug: string;

  @IsString()
  title: string;

  @IsOptional()
  @IsString()
  subtitle?: string;

  @IsOptional()
  @IsString()
  label?: string;

  @IsOptional()
  @IsString()
  @Matches(SAFE_URL_OR_EMPTY, { message: `coverUrl ${URL_MESSAGE}` })
  coverUrl?: string;

  @IsOptional()
  @IsEnum(MentorshipAccent)
  accent?: MentorshipAccent;

  @IsOptional()
  @IsBoolean()
  published?: boolean;
}

/**
 * Mesmos campos do create, todos opcionais (`slug` incluído — renomear é
 * permitido). `PartialType` reaproveita os decorators: reescrevê-los à mão
 * deixaria os dois DTOs livres para divergirem.
 */
export class UpdateModuleDto extends PartialType(CreateModuleDto) {}

export class CreateLessonDto {
  @IsString()
  title: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(999)
  episode?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_DURATION_SEC)
  durationSec?: number;

  @IsOptional()
  @IsString()
  @Matches(SAFE_URL_OR_EMPTY, { message: `coverUrl ${URL_MESSAGE}` })
  coverUrl?: string;

  @IsOptional()
  @IsString()
  @Matches(SAFE_URL_OR_EMPTY, { message: `videoUrl ${URL_MESSAGE}` })
  videoUrl?: string;

  @IsOptional()
  @IsBoolean()
  published?: boolean;
}

/**
 * Mesmos campos do create, todos opcionais. `PartialType` reaproveita os
 * decorators de validação — reescrevê-los à mão abriria espaço para os dois
 * DTOs divergirem (um limite atualizado só no create, por exemplo).
 */
export class UpdateLessonDto extends PartialType(CreateLessonDto) {}

/** Nova ordem: a posição de cada id passa a ser o índice na lista. */
export class ReorderDto {
  @IsArray()
  @ArrayMaxSize(MAX_REORDER)
  @IsString({ each: true })
  @MaxLength(40, { each: true })
  ids: string[];
}

/**
 * Progresso reportado pelo player.
 *
 * `positionSec` é conferido contra a duração real da aula NO SERVIDOR — o
 * cliente não é autoridade sobre quanto assistiu.
 */
export class ProgressDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(MAX_DURATION_SEC)
  positionSec?: number;

  @IsOptional()
  @IsBoolean()
  completed?: boolean;
}

/**
 * Teto do tamanho DECLARADO de um anexo: 2 GB, o limite do Int do Postgres.
 * O valor é informado pelo admin, não medido — ver o comentário do model.
 */
const MAX_SIZE_BYTES = 2_000_000_000;

/**
 * Anexo de uma aula. A `url` passa pelo MESMO `SAFE_URL` da capa/vídeo: ela
 * vira `href` de um link de download no front, então `javascript:` e `data:`
 * aqui seriam XSS entregue pelo admin.
 */
export class CreateMaterialDto {
  @IsString()
  title: string;

  @IsString()
  @Matches(SAFE_URL, { message: `url ${URL_MESSAGE}` })
  url: string;

  @IsOptional()
  @IsEnum(MentorshipMaterialKind)
  kind?: MentorshipMaterialKind;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(MAX_SIZE_BYTES)
  sizeBytes?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  position?: number;
}

export class UpdateMaterialDto extends PartialType(CreateMaterialDto) {}

/**
 * Pedido de upload (capa ou material). Só metadados: o arquivo vai direto do
 * navegador ao R2. Tipo e teto de tamanho são conferidos em `planUpload`, e o
 * tamanho entra na ASSINATURA — o PUT com outro tamanho é recusado pelo R2.
 */
export class CreateUploadDto {
  @IsIn(['cover', 'material'])
  kind: 'cover' | 'material';

  @IsString()
  filename: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_SIZE_BYTES)
  size: number;
}
