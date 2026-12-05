import { BadRequestException } from '@nestjs/common';
import { MonitorsService, TG_CHAT_ID, TG_TOPIC_ID } from './monitors.service';

/**
 * Regras de monitoramento por plataforma (Discord × Telegram): o alvo e o
 * repasse obrigatórios mudam conforme a origem. Prisma/eventos em stub — o
 * que se trava aqui é a validação antes de gravar.
 */
function make() {
  const created: any[] = [];
  const client = {
    discordMonitor: {
      create: jest.fn(async ({ data }: any) => {
        created.push(data);
        return { id: 'm1', ...data };
      }),
    },
  };
  const service = new MonitorsService(
    { getReadClient: () => client, getWriteClient: () => client } as any,
    { emit: jest.fn() } as any,
  );
  return { service, created };
}

describe('MonitorsService — regras por plataforma', () => {
  it('ids do Telegram: grupo marcado/nu e tópico numérico', () => {
    expect(TG_CHAT_ID.test('-1001234567890')).toBe(true);
    expect(TG_CHAT_ID.test('1234567890')).toBe(true);
    expect(TG_CHAT_ID.test('abc')).toBe(false);
    expect(TG_TOPIC_ID.test('7')).toBe(true);
    expect(TG_TOPIC_ID.test('x7')).toBe(false);
  });

  it('Telegram: grupo obrigatório, repasse opcional', async () => {
    const { service, created } = make();
    await expect(service.create({ platform: 'TELEGRAM' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.create({ platform: 'TELEGRAM', guildId: '-1001234567890', channelId: 'abc' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await service.create({ platform: 'TELEGRAM', guildId: '-1001234567890', channelId: '7' });
    expect(created[0]).toMatchObject({
      platform: 'TELEGRAM',
      guildId: '-1001234567890',
      channelId: '7',
      telegramChatId: null,
    });
  });

  it('Discord: continua exigindo alvo e destino no Telegram', async () => {
    const { service, created } = make();
    await expect(service.create({ channelId: '123' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.create({ telegramChatId: '-100' })).rejects.toBeInstanceOf(BadRequestException);
    await service.create({ channelId: '123', telegramChatId: '-100' });
    expect(created[0]).toMatchObject({ platform: 'DISCORD', channelId: '123', telegramChatId: '-100' });
  });
});
