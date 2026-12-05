import { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import request from 'supertest';

import { IpThrottlerGuard } from '../../common/guards/ip-throttler.guard';
import { RequestOriginGuard } from '../../common/guards/request-origin.guard';
import { LeaderboardIngestController } from './leaderboard-ingest.controller';
import { LeaderboardIngestGuard } from './leaderboard-ingest.guard';
import { LeaderboardService } from './leaderboard.service';

/**
 * A rota de ingestão com os MESMOS guards globais do `app.module.ts`: o coletor
 * (servidor → servidor, sem `Origin`) passa; um site estrangeiro não; e a chave
 * decide o resto.
 */

const KEY = 'chave-de-teste';

async function makeApp(
  key: string | undefined,
): Promise<{ app: INestApplication; ingest: jest.Mock }> {
  const ingest = jest.fn(async () => ({
    id: 's1',
    takenAt: 't',
    traders: 0,
    wallets: 0,
  }));
  const mod = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({
        ignoreEnvFile: true,
        load: [() => ({ LEADERBOARD_INGEST_KEY: key })],
      }),
      ThrottlerModule.forRoot([{ name: 'short', ttl: 1000, limit: 10 }]),
    ],
    controllers: [LeaderboardIngestController],
    providers: [
      LeaderboardIngestGuard,
      { provide: LeaderboardService, useValue: { ingest } },
      { provide: APP_GUARD, useClass: IpThrottlerGuard },
      { provide: APP_GUARD, useClass: RequestOriginGuard },
    ],
  }).compile();
  const app = mod.createNestApplication();
  await app.init();
  return { app, ingest };
}

describe('POST /api/v1/leaderboard/ingest (guards globais + chave)', () => {
  let app: INestApplication | undefined;
  const saved = process.env.LEADERBOARD_INGEST_KEY;

  beforeAll(() => {
    // O ConfigService lê process.env antes do `load`: garante que não há chave real.
    delete process.env.LEADERBOARD_INGEST_KEY;
  });
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });
  afterAll(() => {
    if (saved !== undefined) process.env.LEADERBOARD_INGEST_KEY = saved;
  });

  it('servidor → servidor (sem Origin) com a chave certa: 200', async () => {
    const made = await makeApp(KEY);
    app = made.app;
    const res = await request(app.getHttpServer())
      .post('/api/v1/leaderboard/ingest')
      .set('X-Leaderboard-Key', KEY)
      .send({ version: 1 });
    expect(res.status).toBe(200);
    expect(made.ingest).toHaveBeenCalledWith({ version: 1 });
  });

  it('chave errada ou ausente: 401, sem chamar a ingestão', async () => {
    const made = await makeApp(KEY);
    app = made.app;
    const server = app.getHttpServer();
    expect(
      (await request(server).post('/api/v1/leaderboard/ingest').send({}))
        .status,
    ).toBe(401);
    expect(
      (
        await request(server)
          .post('/api/v1/leaderboard/ingest')
          .set('X-Leaderboard-Key', 'x')
          .send({})
      ).status,
    ).toBe(401);
    expect(made.ingest).not.toHaveBeenCalled();
  });

  it('sem LEADERBOARD_INGEST_KEY no ambiente: 503', async () => {
    const made = await makeApp(undefined);
    app = made.app;
    const res = await request(app.getHttpServer())
      .post('/api/v1/leaderboard/ingest')
      .set('X-Leaderboard-Key', KEY)
      .send({});
    expect(res.status).toBe(503);
  });

  it('Origin estrangeiro é barrado pelo RequestOriginGuard (403) mesmo com a chave', async () => {
    const made = await makeApp(KEY);
    app = made.app;
    const res = await request(app.getHttpServer())
      .post('/api/v1/leaderboard/ingest')
      .set('Origin', 'https://evil.example')
      .set('X-Leaderboard-Key', KEY)
      .send({});
    expect(res.status).toBe(403);
    expect(made.ingest).not.toHaveBeenCalled();
  });
});
