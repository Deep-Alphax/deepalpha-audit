import { Prisma, type CapturedMessage } from '@prisma/client';

/**
 * O que o Radar mostra de uma captura, e nada além disso.
 *
 * A linha do banco guarda a origem exata de cada mensagem espelhada: os ids do
 * servidor, da mensagem e do autor no Discord, o monitor, a regra que casou e o
 * estado do repasse ao Telegram. Com servidor + canal + mensagem qualquer um
 * monta o link da mensagem original, e o dono do grupo descobre de onde o
 * espelho lê. Por isso esses campos não saem para o usuário: só o ADMIN recebe
 * a linha inteira (tela de capturas do admin, que mostra o repasse).
 *
 * Lista, detalhe, favoritos e socket usam ESTE recorte. Campo novo na tela
 * entra aqui, num lugar só, para as quatro saídas não divergirem.
 */
export const FEED_PUBLIC_SELECT = {
  id: true,
  guildName: true,
  // Fica: o front filtra o feed por canal e põe a captura nova na lista do
  // canal certo (a árvore de grupos já entrega o mesmo id). Sozinho, sem o id
  // do servidor e o da mensagem, não monta link nenhum.
  channelId: true,
  channelName: true,
  authorTag: true,
  text: true,
  // Sai tratado: ver `publicEmbed`.
  embed: true,
  links: true,
  createdAt: true,
} satisfies Prisma.CapturedMessageSelect;

type PublicRow = Prisma.CapturedMessageGetPayload<{ select: typeof FEED_PUBLIC_SELECT }>;

/** Captura como o Radar a recebe (REST e socket). */
export type PublicCapture = Omit<PublicRow, 'embed'> & { embed: Prisma.JsonValue | null };

const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.length > 0 ? v : undefined;
const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

/** Tira as chaves `undefined` (o JSON fica só com o que existe). */
function compact<T extends Record<string, unknown>>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** Imagem/vídeo/miniatura do embed: só endereço e tamanho. */
function asset(raw: unknown): Prisma.JsonObject | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const a = raw as Record<string, unknown>;
  const out = compact({
    url: str(a.url),
    // O front prefere a `proxyURL` (host do Discord liberado na CSP). Embeds
    // gravados no formato da API trazem `proxy_url`: vira o mesmo campo.
    proxyURL: str(a.proxyURL) ?? str(a.proxy_url),
    width: num(a.width),
    height: num(a.height),
  });
  return out.url || out.proxyURL ? (out as Prisma.JsonObject) : undefined;
}

/**
 * Embeds tratados: só o que o card usa para mostrar mídia (tipo, url, título,
 * imagem, vídeo e miniatura). Autor, rodapé, campos e descrição do embed cru
 * ficam de fora.
 */
export function publicEmbed(raw: Prisma.JsonValue | null | undefined): Prisma.JsonValue | null {
  if (!Array.isArray(raw)) return null;
  const out: Prisma.JsonObject[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const e = item as Record<string, unknown>;
    out.push(
      compact({
        type: str(e.type),
        url: str(e.url),
        title: str(e.title),
        image: asset(e.image),
        video: asset(e.video),
        thumbnail: asset(e.thumbnail),
      }) as Prisma.JsonObject,
    );
  }
  return out.length ? out : null;
}

/**
 * Linha (inteira ou já recortada pelo `FEED_PUBLIC_SELECT`) → captura pública.
 * Copia campo a campo de propósito: um campo novo no modelo não vaza sozinho.
 */
export function toPublicCapture(row: PublicRow | CapturedMessage): PublicCapture {
  return {
    id: row.id,
    guildName: row.guildName,
    channelId: row.channelId,
    channelName: row.channelName,
    authorTag: row.authorTag,
    text: row.text,
    embed: publicEmbed(row.embed),
    links: row.links,
    createdAt: row.createdAt,
  };
}
