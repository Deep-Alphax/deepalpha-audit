import { BlockList, isIP } from 'net';
import { Logger } from '@nestjs/common';
import type { Request as ExpressRequest } from 'express';

/**
 * Faixas da Cloudflare, publicadas em https://www.cloudflare.com/ips
 * (conferidas em 2026-12-04). Mudam raramente; se mudarem, dá para trocar
 * sem deploy pela variável `CLOUDFLARE_IP_RANGES` (lista separada por vírgula).
 */
const CLOUDFLARE_RANGES = [
  '173.245.48.0/20',
  '103.21.244.0/22',
  '103.22.200.0/22',
  '103.31.4.0/22',
  '141.101.64.0/18',
  '108.162.192.0/18',
  '190.93.240.0/20',
  '188.114.96.0/20',
  '197.234.240.0/22',
  '198.41.128.0/17',
  '162.158.0.0/15',
  '104.16.0.0/13',
  '104.24.0.0/14',
  '172.64.0.0/13',
  '131.0.72.0/22',
  '2400:cb00::/32',
  '2606:4700::/32',
  '2803:f800::/32',
  '2405:b500::/32',
  '2405:8100::/32',
  '2a06:98c0::/29',
  '2c0f:f248::/32',
];

const logger = new Logger('ClientIp');

let cloudflare: BlockList | null = null;
let cloudflareSource: string | undefined;

function cloudflareList(): BlockList {
  // Lido na primeira chamada (e de novo se a variável mudar), não no import:
  // o ConfigModule carrega o .env depois que este arquivo já foi importado.
  const fromEnv = process.env.CLOUDFLARE_IP_RANGES;
  if (cloudflare && cloudflareSource === fromEnv) return cloudflare;
  const ranges = fromEnv
    ? fromEnv.split(',').map((r) => r.trim()).filter(Boolean)
    : CLOUDFLARE_RANGES;
  const list = new BlockList();
  for (const range of ranges) {
    const [net, bits] = range.split('/');
    const family = isIP(net);
    if (!family || !bits) continue;
    list.addSubnet(net, Number(bits), family === 6 ? 'ipv6' : 'ipv4');
  }
  cloudflare = list;
  cloudflareSource = fromEnv;
  return list;
}

/** `::ffff:1.2.3.4` (IPv4 dentro de socket IPv6) vira `1.2.3.4`. */
function normalizeIp(raw: string | undefined | null): string {
  const ip = String(raw ?? '').trim();
  return ip.toLowerCase().startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;
}

export function isCloudflareIp(raw: string | undefined | null): boolean {
  const ip = normalizeIp(raw);
  const family = isIP(ip);
  if (!family) return false;
  return cloudflareList().check(ip, family === 6 ? 'ipv6' : 'ipv4');
}

function header(req: ExpressRequest, name: string): string {
  const v = req.headers?.[name];
  return Array.isArray(v) ? String(v[0] ?? '') : String(v ?? '');
}

let lastMismatchWarn = 0;

/**
 * IP real do cliente, para limite de requisições, auditoria e antifraude.
 *
 * Caminho em produção: Cloudflare → proxy TLS na VPS → Node. Com
 * `trust proxy = 1`, o `req.ip` do Express é o endereço que o proxy da VPS
 * viu do outro lado, que é a borda da Cloudflare. Só quando esse endereço é
 * MESMO da Cloudflare dá para confiar no `CF-Connecting-IP`, porque a
 * Cloudflare sobrescreve esse cabeçalho com o IP de quem se conectou a ela.
 *
 * O que mudou: antes valia o PRIMEIRO valor do `X-Forwarded-For`, que é o
 * cliente quem escreve. Cada valor inventado ganhava um balde novo no
 * limitador, então nenhum limite por IP segurava. Quem chega direto na VPS,
 * sem passar pela Cloudflare, fica com o próprio IP (`req.ip`), que ele não
 * consegue forjar.
 *
 * Retorna `''` quando não há IP detectável, para simplificar concatenação em logs.
 */
export function getClientIp(req: ExpressRequest | undefined): string {
  if (!req) return '';
  const peer = normalizeIp((req as ExpressRequest & { ip?: string }).ip);
  const cf = normalizeIp(header(req, 'cf-connecting-ip'));

  if (cf && isIP(cf)) {
    if (isCloudflareIp(peer)) return cf;
    // Cabeçalho da Cloudflare chegando por fora dela: ou é forjado, ou a
    // topologia mudou e o `trust proxy` precisa de ajuste. Avisa no máximo
    // a cada 10 minutos para não encher o log.
    const now = Date.now();
    if (now - lastMismatchWarn > 10 * 60_000) {
      lastMismatchWarn = now;
      logger.warn(
        `CF-Connecting-IP ignorado: a conexão veio de ${peer || 'desconhecido'}, fora das faixas da Cloudflare. ` +
          'Se a API está atrás da Cloudflare, confira o trust proxy e o proxy TLS da VPS.',
      );
    }
  }
  return peer;
}
