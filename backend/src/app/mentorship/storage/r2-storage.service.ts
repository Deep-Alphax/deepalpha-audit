import { Injectable, Logger } from '@nestjs/common';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

import type { UploadPlan } from './upload-rules';

/*
 * Cloudflare R2 (API compatível com S3) para os arquivos da mentoria.
 *
 * Fluxo: o admin pede um link → a API devolve uma URL de PUT ASSINADA, válida
 * por poucos minutos e presa a UM objeto, um Content-Type e um tamanho exato →
 * o navegador manda o arquivo DIRETO ao R2. O arquivo nunca passa pela VPS
 * (1 GB de RAM), e a chave do R2 nunca sai do backend.
 *
 * Sem as variáveis de ambiente o serviço fica DESLIGADO (`enabled = false`): o
 * admin continua aceitando link colado, e a rota de upload responde 503.
 */

export interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  /** Origem pública de leitura (domínio próprio ou r2.dev), sem barra final. */
  publicBaseUrl: string;
}

/** Validade da URL assinada. Curta: é só o tempo de começar o envio. */
export const PRESIGN_TTL_SECONDS = 300;

/** Lê a config do ambiente; `null` (desligado) se faltar algo ou for inválido. */
export function r2ConfigFromEnv(
  env: Record<string, string | undefined>,
): R2Config | null {
  const accountId = env.R2_ACCOUNT_ID?.trim();
  const accessKeyId = env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY?.trim();
  const bucket = env.R2_BUCKET?.trim();
  const publicBase = env.R2_PUBLIC_BASE_URL?.trim().replace(/\/+$/, '');
  if (!accountId || !accessKeyId || !secretAccessKey || !bucket || !publicBase) {
    return null;
  }
  // Id da conta vira subdomínio do endpoint: só hex, nada de injetar host.
  if (!/^[a-f0-9]{32}$/i.test(accountId)) return null;
  try {
    // A URL pública vai para o `src` das imagens: só https.
    if (new URL(publicBase).protocol !== 'https:') return null;
  } catch {
    return null;
  }
  return { accountId, accessKeyId, secretAccessKey, bucket, publicBaseUrl: publicBase };
}

export interface PresignedUpload {
  /** PUT para esta URL, com EXATAMENTE os `headers` abaixo e o arquivo no corpo. */
  uploadUrl: string;
  headers: Record<string, string>;
  /** Onde o arquivo fica disponível depois do PUT — é o que se grava no banco. */
  publicUrl: string;
  key: string;
  expiresInSec: number;
}

@Injectable()
export class R2StorageService {
  private readonly logger = new Logger(R2StorageService.name);
  private readonly config: R2Config | null;
  private readonly client: S3Client | null;

  constructor() {
    this.config = r2ConfigFromEnv(process.env);
    this.client = this.config ? createR2Client(this.config) : null;
    if (!this.config) {
      this.logger.log(
        'R2 desligado (faltam R2_* no ambiente): upload da mentoria indisponível, links colados seguem valendo.',
      );
    }
  }

  get enabled(): boolean {
    return this.client !== null;
  }

  async presignPut(plan: UploadPlan, size: number): Promise<PresignedUpload> {
    if (!this.config || !this.client) {
      throw new Error('R2 is not configured.');
    }
    return presignWith(this.client, this.config, plan, size);
  }
}

export function createR2Client(config: R2Config): S3Client {
  return new S3Client({
    region: 'auto',
    endpoint: `https://${config.accountId}.r2.cloudflarestorage.com`,
    // Path-style: a origem do upload fica fixa por conta (o front precisa dela
    // no `connect-src` da CSP), em vez de um subdomínio por bucket.
    forcePathStyle: true,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
    // Desde ~3.729 o SDK põe checksum CRC32 na URL pré-assinada por padrão; o
    // navegador não manda esse checksum e o R2 recusa. Recomendação da
    // própria Cloudflare para uploads do navegador.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
}

/**
 * Assina o PUT prendendo `content-type`, `content-length` e `cache-control`:
 * o navegador TEM de mandar esses valores, então não dá para trocar o tipo
 * (subir um .html com link de .pdf) nem passar do tamanho declarado e
 * validado — qualquer diferença vira 403 no R2.
 */
export async function presignWith(
  client: S3Client,
  config: R2Config,
  plan: UploadPlan,
  size: number,
): Promise<PresignedUpload> {
  const command = new PutObjectCommand({
    Bucket: config.bucket,
    Key: plan.key,
    ContentType: plan.contentType,
    ContentLength: size,
    CacheControl: plan.cacheControl,
  });
  const uploadUrl = await getSignedUrl(client, command, {
    expiresIn: PRESIGN_TTL_SECONDS,
    // `cache-control` fica de fora da assinatura por padrão no SigV4; aqui
    // entra junto para o objeto nascer com o cache certo.
    signableHeaders: new Set(['content-type', 'content-length', 'cache-control']),
  });
  return {
    uploadUrl,
    // Content-Length o navegador põe sozinho (é header proibido no fetch/XHR)
    // e bate com o arquivo; os outros dois o front manda como recebe aqui.
    headers: {
      'Content-Type': plan.contentType,
      'Cache-Control': plan.cacheControl,
    },
    publicUrl: `${config.publicBaseUrl}/${plan.key}`,
    key: plan.key,
    expiresInSec: PRESIGN_TTL_SECONDS,
  };
}
