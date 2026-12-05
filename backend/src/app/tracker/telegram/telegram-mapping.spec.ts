import { FeedPlatform } from '@prisma/client';
import { authorKeyOf } from '../../feed/feed.service';
import {
  bareChatId,
  forwardHtml,
  pickRule,
  toCaptureInput,
  type TgChatLike,
} from './telegram-mapping';

const chat: TgChatLike = { id: '-1001234567890', title: 'Alpha Calls', username: 'alphacalls' };

describe('toCaptureInput (Telegram → feed)', () => {
  it('usa o username (sem @) como autor e monta ids tg:', () => {
    const out = toCaptureInput(
      { id: 42, message: 'CA: So11111111111111111111111111111111111111112' },
      chat,
      { id: '777', username: '@KolGuy', firstName: 'Kol', lastName: 'Guy' },
    )!;
    expect(out.platform).toBe(FeedPlatform.TELEGRAM);
    expect(out.authorTag).toBe('KolGuy');
    expect(authorKeyOf(out.authorTag)).toBe('kolguy');
    expect(out.authorId).toBe('777');
    expect(out.guildId).toBe('-1001234567890');
    expect(out.guildName).toBe('Alpha Calls');
    expect(out.guildIconUrl).toBeNull();
    expect(out.channelId).toBe('tg:-1001234567890');
    expect(out.channelName).toBe('Alpha Calls');
    expect(out.discordMessageId).toBe('tg:-1001234567890:42');
    expect(out.monitorId).toBeNull();
    expect(out.sentToTelegram).toBe(false);
  });

  it('sem username → nome de exibição (ou username colecionável ativo)', () => {
    expect(
      toCaptureInput({ id: 1, message: 'gm' }, chat, {
        id: '9',
        firstName: 'Ana',
        lastName: 'Lima',
      })!.authorTag,
    ).toBe('Ana Lima');
    expect(
      toCaptureInput({ id: 1, message: 'gm' }, chat, {
        id: '9',
        usernames: [
          { username: 'old', active: false },
          { username: 'fragname', active: true },
        ],
        firstName: 'X',
      })!.authorTag,
    ).toBe('fragname');
  });

  it('tópico de fórum entra no channelId', () => {
    const inTopic = toCaptureInput(
      { id: 10, message: 'x', replyTo: { forumTopic: true, replyToMsgId: 9, replyToTopId: 5 } },
      chat,
      { id: '1', username: 'a' },
    )!;
    expect(inTopic.channelId).toBe('tg:-1001234567890:5');
    const topicRoot = toCaptureInput(
      { id: 11, message: 'x', replyTo: { forumTopic: true, replyToMsgId: 5 } },
      chat,
      { id: '1', username: 'a' },
    )!;
    expect(topicRoot.channelId).toBe('tg:-1001234567890:5');
    // Resposta comum (não fórum) não vira tópico.
    const reply = toCaptureInput(
      { id: 12, message: 'x', replyTo: { replyToMsgId: 3 } },
      chat,
      { id: '1', username: 'a' },
    )!;
    expect(reply.channelId).toBe('tg:-1001234567890');
  });

  it('post de canal sem remetente → autor é o canal', () => {
    const out = toCaptureInput({ id: 3, message: 'new call', post: true }, chat, null)!;
    expect(out.authorTag).toBe('alphacalls');
    expect(out.authorId).toBe('-1001234567890');
    const noUser = toCaptureInput(
      { id: 3, message: 'new call', post: true },
      { id: '-1009', title: 'Canal X' },
      null,
    )!;
    expect(noUser.authorTag).toBe('Canal X');
  });

  it('junta URLs do texto + entidades TextUrl (só http/https), sem duplicar', () => {
    const out = toCaptureInput(
      {
        id: 5,
        message: 'chart https://dexscreener.com/solana/abc and here',
        entities: [
          { className: 'MessageEntityTextUrl', url: 'https://pump.fun/coin/XYZ' },
          { className: 'MessageEntityTextUrl', url: 'https://dexscreener.com/solana/abc' },
          { className: 'MessageEntityTextUrl', url: 'javascript:alert(1)' },
          { className: 'MessageEntityBold' },
        ],
      },
      chat,
      { id: '1', username: 'a' },
    )!;
    expect(out.links.sort()).toEqual(
      ['https://dexscreener.com/solana/abc', 'https://pump.fun/coin/XYZ'].sort(),
    );
  });

  it('texto vazio/só espaços → null (pula)', () => {
    expect(toCaptureInput({ id: 1, message: '' }, chat, null)).toBeNull();
    expect(toCaptureInput({ id: 1, message: '   \n' }, chat, null)).toBeNull();
    expect(toCaptureInput({ id: 1 }, chat, null)).toBeNull();
  });
});

describe('pickRule (regras do admin)', () => {
  const rule = (id: string, channelId: string | null, pattern: string | null) => ({ id, channelId, pattern });

  it('sem padrão espelha tudo; com padrão só o que casa', () => {
    expect(pickRule([rule('a', null, null)], null, 'qualquer coisa')?.id).toBe('a');
    expect(pickRule([rule('a', null, '/0x[0-9a-f]{40}/i')], null, 'sem contrato')).toBeNull();
    expect(pickRule([rule('a', null, 'pump')], null, 'nova call PUMP aqui')?.id).toBe('a');
  });

  it('regra do tópico vence a do grupo inteiro; tópico de outra regra não casa', () => {
    const rules = [rule('grupo', null, null), rule('topico', '7', null)];
    expect(pickRule(rules, 7, 'x')?.id).toBe('topico');
    expect(pickRule(rules, 9, 'x')?.id).toBe('grupo');
    expect(pickRule([rule('topico', '7', null)], 9, 'x')).toBeNull();
  });

  it('cai para a regra do grupo quando o padrão do tópico não casa', () => {
    const rules = [rule('grupo', null, null), rule('topico', '7', 'nunca')];
    expect(pickRule(rules, 7, 'x')?.id).toBe('grupo');
  });
});

describe('forwardHtml', () => {
  it('escapa tudo (o texto do grupo é não confiável)', () => {
    const html = forwardHtml({ guildName: 'A<b>', authorTag: 'x&y', text: '<script>1</script>' });
    expect(html).toContain('<b>A&lt;b&gt;</b>');
    expect(html).toContain('x&amp;y');
    expect(html).not.toContain('<script>');
  });
});
