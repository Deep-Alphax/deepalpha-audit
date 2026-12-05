import { MetricPeriod } from '@prisma/client';

import { SourcesService } from './sources.service';

/**
 * "De onde vieram os trades" por grupo (`/analytics/discord-sources`).
 *
 * O que estes testes travam: as calls que atribuem os trades passam pelo mesmo
 * recorte por plano do Radar. O FREE só vê calls dos grupos liberados (nome e
 * desempenho de grupo pago não aparecem); o PRO segue sem recorte.
 */

function makeService(allowed: string[] | null) {
  const client = {
    trade: {
      findMany: jest.fn(async () => [
        {
          id: 't1',
          baseMint: 'Mint111',
          baseSymbol: 'TKN',
          side: 'BUY',
          blockTime: new Date(Date.UTC(2026, 11, 1)),
          baseAmount: '10',
          priceUsd: '1',
          chainType: 'SOLANA',
          wallet: { chain: 'SOLANA' },
        },
      ]),
    },
    messageCall: { findMany: jest.fn(async () => []) },
  };
  const feedAccess = { allowedMonitorIds: jest.fn(async () => allowed) };
  const service = new SourcesService(
    { getReadClient: () => client, getWriteClient: () => client } as any,
    {} as any,
    feedAccess as any,
  );
  return { service, client, feedAccess };
}

describe('SourcesService.getDiscordSourcesAnalytics: recorte por plano', () => {
  it('FREE: só calls de mensagens dos grupos liberados', async () => {
    const { service, client, feedAccess } = makeService(['mon-free']);
    await service.getDiscordSourcesAnalytics('u1', MetricPeriod.D30);

    expect(feedAccess.allowedMonitorIds).toHaveBeenCalledWith('u1');
    const where = (client.messageCall.findMany.mock.calls[0] as any)[0].where;
    expect(where.AND[0]).toEqual({ capturedMessage: { monitorId: { in: ['mon-free'] } } });
  });

  it('FREE sem grupo liberado: filtro vazio, nenhuma call casa', async () => {
    const { service, client } = makeService([]);
    await service.getDiscordSourcesAnalytics('u1', MetricPeriod.D30);

    const where = (client.messageCall.findMany.mock.calls[0] as any)[0].where;
    expect(where.AND[0]).toEqual({ capturedMessage: { monitorId: { in: [] } } });
  });

  it('PRO: sem recorte (como antes)', async () => {
    const { service, client } = makeService(null);
    await service.getDiscordSourcesAnalytics('u1', MetricPeriod.D30);

    const where = (client.messageCall.findMany.mock.calls[0] as any)[0].where;
    expect(where.AND[0]).toEqual({});
  });
});
