import { randomUUID } from 'node:crypto';

/*
 * Regras de upload da mentoria (capas e materiais) — funções PURAS, testadas
 * sem rede.
 *
 * O tipo do arquivo é decidido pela EXTENSÃO, numa allowlist, e o servidor diz
 * qual `Content-Type` o navegador tem de mandar. Não confiamos no `file.type`
 * do navegador: no Windows um .csv chega como "application/vnd.ms-excel", um .md
 * chega vazio, e o cliente pode mandar o que quiser.
 *
 * Fora da lista de propósito:
 * - SVG e HTML: servidos do domínio público do bucket, executariam script
 *   (XSS armazenado no domínio de mídia);
 * - executáveis e qualquer coisa "genérica" (application/octet-stream).
 */

export type UploadKind = 'cover' | 'material';

const IMAGE_TYPES: Record<string, string> = {
  webp: 'image/webp',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  avif: 'image/avif',
};

const MATERIAL_TYPES: Record<string, string> = {
  ...IMAGE_TYPES,
  pdf: 'application/pdf',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  csv: 'text/csv',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  doc: 'application/msword',
  txt: 'text/plain',
  md: 'text/markdown',
  json: 'application/json',
  zip: 'application/zip',
};

const TYPES: Record<UploadKind, Record<string, string>> = {
  cover: IMAGE_TYPES,
  material: MATERIAL_TYPES,
};

const MB = 1024 * 1024;

/**
 * Tetos por tipo. Capa: imagem de card, 5 MB sobra (o ideal é webp < 300 KB).
 * Material: PDF/planilha de aula; 50 MB cobre e-book com imagem sem deixar o
 * bucket virar depósito de vídeo (vídeo é YouTube/Vimeo).
 */
export const UPLOAD_MAX_BYTES: Record<UploadKind, number> = {
  cover: 5 * MB,
  material: 50 * MB,
};

/** Extensões aceitas, para o front montar o `accept` do seletor. */
export function acceptedExtensions(kind: UploadKind): string[] {
  return Object.keys(TYPES[kind]);
}

/**
 * Nome seguro para a chave do objeto: sem caminho, sem acento, minúsculo,
 * só `[a-z0-9.-]`. O nome original ajuda a reconhecer o arquivo no bucket; o
 * id aleatório da pasta é que garante unicidade.
 */
export function safeFileName(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? '';
  const cleaned = base
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  const dot = cleaned.lastIndexOf('.');
  const ext = dot > 0 ? cleaned.slice(dot) : '';
  const stem = (dot > 0 ? cleaned.slice(0, dot) : cleaned)
    .slice(0, 80)
    .replace(/-+$/, '');
  return `${stem || 'file'}${ext}`;
}

export function extensionOf(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

export interface UploadPlan {
  key: string;
  contentType: string;
  /** Chave única por upload → o objeto nunca muda → cache imutável de 1 ano. */
  cacheControl: string;
}

export type PlanResult =
  | { ok: true; plan: UploadPlan }
  | { ok: false; reason: string };

export function planUpload(
  kind: UploadKind,
  filename: string,
  size: number,
  now: Date = new Date(),
  id: string = randomUUID(),
): PlanResult {
  const ext = extensionOf(filename);
  const contentType = TYPES[kind][ext];
  if (!contentType) {
    return {
      ok: false,
      reason: `File type not allowed. Use: ${acceptedExtensions(kind).join(', ')}.`,
    };
  }
  if (!Number.isInteger(size) || size <= 0) {
    return { ok: false, reason: 'The file is empty.' };
  }
  const max = UPLOAD_MAX_BYTES[kind];
  if (size > max) {
    return {
      ok: false,
      reason: `File too large. The limit is ${Math.round(max / MB)} MB.`,
    };
  }

  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const folder = kind === 'cover' ? 'covers' : 'materials';
  return {
    ok: true,
    plan: {
      key: `mentorship/${folder}/${yyyy}/${mm}/${id}/${safeFileName(filename)}`,
      contentType,
      cacheControl: 'public, max-age=31536000, immutable',
    },
  };
}
