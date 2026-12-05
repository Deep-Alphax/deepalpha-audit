/*
 * `videoUrl` (digitado no admin) → URL de embed.
 *
 * ALLOWLIST, não normalização: só YouTube e Vimeo viram embed, e qualquer outra
 * coisa devolve `null` para a tela mostrar "vídeo indisponível". O campo é livre
 * no admin e vai para o `src` de um `<iframe>`; aceitar host arbitrário seria
 * embutir página de terceiro dentro do app (e o `frame-src` do `proxy.ts` lista
 * exatamente estes hosts, então qualquer outro seria bloqueado pelo browser de
 * todo jeito — melhor falhar aqui, com mensagem, do que num frame vazio).
 */

export type VideoProvider = "youtube" | "vimeo";

export interface VideoEmbed {
  provider: VideoProvider;
  /** URL pronta para o `src` do iframe. */
  src: string;
}

/** Id de vídeo do YouTube: 11 caracteres de um alfabeto url-safe. */
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;
/** Id do Vimeo: só dígitos. */
const VIMEO_ID = /^\d+$/;

const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "youtu.be",
  "www.youtu.be",
  "youtube-nocookie.com",
  "www.youtube-nocookie.com",
]);

const VIMEO_HOSTS = new Set(["vimeo.com", "www.vimeo.com", "player.vimeo.com"]);

/** Primeiro segmento não vazio depois de um prefixo conhecido. */
function segments(pathname: string): string[] {
  return pathname.split("/").filter(Boolean);
}

function youtubeId(url: URL): string | null {
  // youtu.be/<id>
  if (url.hostname.endsWith("youtu.be")) {
    const [id] = segments(url.pathname);
    return id && YOUTUBE_ID.test(id) ? id : null;
  }
  // youtube.com/watch?v=<id>
  const v = url.searchParams.get("v");
  if (v && YOUTUBE_ID.test(v)) return v;
  // youtube.com/embed/<id> e /shorts/<id> e /live/<id>
  const parts = segments(url.pathname);
  if (parts.length >= 2 && ["embed", "shorts", "live"].includes(parts[0])) {
    return YOUTUBE_ID.test(parts[1]) ? parts[1] : null;
  }
  return null;
}

function vimeoId(url: URL): string | null {
  const parts = segments(url.pathname);
  // player.vimeo.com/video/<id>
  if (parts[0] === "video" && parts[1]) {
    return VIMEO_ID.test(parts[1]) ? parts[1] : null;
  }
  // vimeo.com/<id>
  const [id] = parts;
  return id && VIMEO_ID.test(id) ? id : null;
}

/**
 * Opções do embed para o player CONTROLADO (página da aula):
 * - `startSec`: retoma de onde o aluno parou (inteiro, segundos);
 * - `origin`: liga a API JS do player. No YouTube vira `enablejsapi=1` +
 *   `origin` (o player só conversa por postMessage com essa origem); no Vimeo
 *   a API já vem ligada no embed.
 */
export interface EmbedOptions {
  startSec?: number;
  origin?: string;
}

export function toVideoEmbed(
  videoUrl: string,
  opts: EmbedOptions = {},
): VideoEmbed | null {
  const raw = videoUrl?.trim();
  if (!raw) return null;

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  // Só https: `http:` num iframe seria mixed content e o browser bloquearia.
  if (url.protocol !== "https:") return null;

  const start =
    opts.startSec && opts.startSec > 0 ? Math.floor(opts.startSec) : 0;

  if (YOUTUBE_HOSTS.has(url.hostname)) {
    const id = youtubeId(url);
    if (!id) return null;
    // Embed NORMAL (youtube.com), não o `-nocookie`: sem os cookies do YouTube
    // o player não reconhece a sessão do aluno e cai muito mais na checagem
    // "Sign in to confirm you're not a bot" (30/11/2026). Trade-off aceito: o
    // YouTube pode gravar cookie ao carregar a aula.
    // `rel=0` evita sugerir vídeo de terceiro no fim da aula.
    const params = new URLSearchParams({ rel: "0" });
    if (opts.origin) {
      params.set("enablejsapi", "1");
      params.set("origin", opts.origin);
    }
    if (start) params.set("start", String(start));
    return {
      provider: "youtube",
      src: `https://www.youtube.com/embed/${id}?${params}`,
    };
  }

  if (VIMEO_HOSTS.has(url.hostname)) {
    const id = vimeoId(url);
    if (!id) return null;
    // Vimeo retoma pelo fragmento `#t=123s`.
    return {
      provider: "vimeo",
      src: `https://player.vimeo.com/video/${id}${start ? `#t=${start}s` : ""}`,
    };
  }

  return null;
}

/**
 * `2516582` → `"2.4 MB"`. Base 1024 (o que o sistema de arquivos reporta).
 *
 * `0` devolve string vazia: no banco o zero significa "tamanho desconhecido",
 * e escrever "0 B" ao lado de um PDF real seria informação errada.
 */
const UNITS = ["B", "KB", "MB", "GB"] as const;

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  // Bytes inteiros; a partir de KB, uma casa decimal (como o Figma escreve).
  const text = unit === 0 ? String(Math.round(value)) : value.toFixed(1);
  return `${text} ${UNITS[unit]}`;
}
