import { FeedPlatform } from '@prisma/client';
import type { CaptureInput } from '../../feed/feed.service';
import { escapeHtml, extractLinks, matchPattern } from '../../feed/signal-format.util';

/*
 * Mapeamento PURO (sem GramJS, sem I/O) de uma mensagem do Telegram para o
 * `CaptureInput` do feed. Isolado aqui para ser testável e para o leitor MTProto
 * só cuidar de conexão/resiliência. Tipos "-like" = o mínimo que lemos dos
 * objetos do GramJS (Api.Message / Api.Channel / Api.Chat / Api.User).
 */

/** Entidade de formatação (só nos interessa a URL escondida de `MessageEntityTextUrl`). */
export interface TgEntityLike {
  className?: string;
  url?: string;
}

export interface TgMessageLike {
  id: number;
  /** Texto CRU (legenda inclusa em mídia). Nunca o `text` do GramJS (vem com markdown). */
  message?: string | null;
  /** Post de canal broadcast (sem autor humano). */
  post?: boolean;
  entities?: TgEntityLike[] | null;
  replyTo?: {
    forumTopic?: boolean;
    replyToTopId?: number;
    replyToMsgId?: number;
  } | null;
}

export interface TgChatLike {
  /** ID "marcado" do GramJS (`-100…` p/ canais/supergrupos, `-…` p/ grupos básicos). */
  id: string;
  title?: string | null;
  username?: string | null;
}

export interface TgSenderLike {
  id: string;
  username?: string | null;
  /** Usernames colecionáveis (Fragment): usamos o 1º ativo se `username` faltar. */
  usernames?: { username: string; active?: boolean }[] | null;
  firstName?: string | null;
  lastName?: string | null;
  /** Remetente pode ser um canal (admin anônimo / "enviar como canal"). */
  title?: string | null;
}

/** Teto de URLs por mensagem (input não confiável: evita payload inflado). */
const MAX_LINKS = 50;

/** Username sem "@" (principal ou 1º colecionável ativo) — null se não houver. */
export function usernameOf(
  e: Pick<TgSenderLike, 'username' | 'usernames'> | null | undefined,
): string | null {
  const direct = e?.username?.trim().replace(/^@+/, '');
  if (direct) return direct;
  const alt = e?.usernames?.find((u) => u?.active !== false && u?.username);
  return alt?.username?.trim().replace(/^@+/, '') || null;
}

/** Nome de exibição (usuário: "Nome Sobrenome"; canal: título). */
export function displayNameOf(e: TgSenderLike | null | undefined): string | null {
  if (!e) return null;
  const name = [e.firstName, e.lastName]
    .map((s) => s?.trim())
    .filter(Boolean)
    .join(' ');
  return name || e.title?.trim() || null;
}

/** ID do tópico de fórum (supergrupo com tópicos), ou null. */
export function topicIdOf(msg: TgMessageLike): number | null {
  const r = msg.replyTo;
  if (!r?.forumTopic) return null;
  // Resposta dentro do tópico → replyToTopId; mensagem "solta" no tópico → o
  // próprio replyToMsgId é a raiz (= id do tópico).
  return r.replyToTopId ?? r.replyToMsgId ?? null;
}

/**
 * ID "nu" (positivo, sem o prefixo `-100`/`-`) — usado para comparar com a
 * allowlist, que o admin pode preencher em qualquer um dos dois formatos.
 */
export function bareChatId(id: string): string {
  const s = String(id).trim();
  if (s.startsWith('-100')) return s.slice(4);
  if (s.startsWith('-')) return s.slice(1);
  return s;
}

/**
 * Mensagem → CaptureInput (ou null se não há texto). Não confia no conteúdo:
 * o texto é guardado como texto puro (o front renderiza escapado) e só URLs
 * http(s) das entidades entram em `links`.
 */
export function toCaptureInput(
  msg: TgMessageLike,
  chat: TgChatLike,
  sender: TgSenderLike | null | undefined,
): CaptureInput | null {
  const text = (msg.message ?? '').trim();
  if (!text) return null;

  const chatId = String(chat.id);
  const chatTitle = chat.title?.trim() || chatId;
  const topicId = topicIdOf(msg);
  const channelId = topicId != null ? `tg:${chatId}:${topicId}` : `tg:${chatId}`;

  // Autor: username (casa com KolPreset.telegramHandle) → nome de exibição.
  // Post de canal sem remetente → o próprio canal (username ou título).
  let authorTag: string | null;
  let authorId: string | null;
  if (sender) {
    authorTag = usernameOf(sender) ?? displayNameOf(sender);
    authorId = String(sender.id);
  } else {
    authorTag = usernameOf(chat) ?? chatTitle;
    authorId = msg.post ? chatId : null;
  }

  const links = new Set(extractLinks(text));
  for (const e of msg.entities ?? []) {
    const url = e?.url?.trim();
    if (
      url &&
      (e.className === 'MessageEntityTextUrl' || e.className == null) &&
      /^https?:\/\//i.test(url)
    ) {
      links.add(url);
    }
  }

  return {
    platform: FeedPlatform.TELEGRAM,
    monitorId: null,
    guildName: chatTitle,
    guildId: chatId,
    guildIconUrl: null,
    channelId,
    // Título do tópico exige chamada extra (GetForumTopicsByID) → usa o do chat.
    channelName: chatTitle,
    authorTag,
    authorId,
    matchedPattern: null,
    // Campo reaproveitado como ID externo (único por chat+mensagem).
    discordMessageId: `tg:${chatId}:${msg.id}`,
    text,
    embed: null,
    links: [...links].slice(0, MAX_LINKS),
    sentToTelegram: false,
    telegramError: null,
  };
}

/** O que o leitor precisa de uma regra do admin (DiscordMonitor, platform=TELEGRAM). */
export interface TgRuleLike {
  id: string;
  /** Tópico do fórum (null = o grupo inteiro). */
  channelId: string | null;
  /** Vazio/null = espelha tudo; senão regex "/corpo/flags" ou substring. */
  pattern: string | null;
}

/**
 * Regra que captura a mensagem, com a mesma semântica do Discord: regra de
 * TÓPICO tem prioridade sobre a do grupo inteiro; sem padrão = espelha; com
 * padrão = só o que casa. null = nenhuma regra quer esta mensagem.
 */
export function pickRule<R extends TgRuleLike>(
  rules: R[],
  topicId: number | null,
  text: string,
): R | null {
  const topic = topicId != null ? String(topicId) : null;
  const ordered = [
    ...rules.filter((r) => r.channelId && r.channelId === topic),
    ...rules.filter((r) => !r.channelId),
  ];
  for (const r of ordered) {
    if (!r.pattern?.trim() || matchPattern(text, r.pattern)) return r;
  }
  return null;
}

/** HTML do repasse ao Telegram (Bot API, parse_mode HTML): tudo escapado. */
export function forwardHtml(input: Pick<CaptureInput, 'guildName' | 'authorTag' | 'text'>): string {
  const head = `<b>${escapeHtml(input.guildName ?? 'Telegram')}</b> · ${escapeHtml(input.authorTag ?? 'unknown')}`;
  // Teto da Bot API é 4096 caracteres; o cabeçalho cabe com folga em 3800.
  return `${head}\n${escapeHtml(input.text.slice(0, 3800))}`;
}
