import { generateKeyPairSync, verify } from 'crypto';
import { GmgnBlockedError, GmgnScanner } from './gmgn-scan';
import { GmgnClient, GmgnError, HttpFn, signatureMessage } from './gmgn.client';
import { launchCount, walletMetrics, WalletMetrics } from './gmgn-metrics';
import { rankPeople } from './levels';
import { historyFor, MODEL_VERSION } from './pipeline';
import { pyRound, pySum } from './py';
import { applyHysteresis, avatarUrl, TierHistory } from './snapshot';
import { TierId } from '../leaderboard-snapshot';
import { RadarBase, RadarPerson, RadarWallet } from './radar-base';

const SOL1 = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
const SOL2 = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
const EVM1 = '0x' + 'ab'.repeat(20);

describe('aritmética do Python', () => {
  it('round() vai para o par no empate exato e usa o valor binário', () => {
    // valores esperados tirados do Python 3.12
    const cases: Array<[number, number, number]> = [
      [2.5, 0, 2], [3.5, 0, 4], [-2.5, 0, -2], [0.5, 0, 0], [1.5, 0, 2],
      [0.25, 1, 0.2], [0.35, 1, 0.3], [2.675, 2, 2.67], [77.65, 1, 77.7],
      [62.25, 1, 62.2], [62.75, 1, 62.8], [0.045, 2, 0.04], [1234.5, 0, 1234],
      [99.95, 1, 100], [-0.4, 0, 0], [12.345, 2, 12.35],
    ];
    for (const [x, n, want] of cases) expect([x, n, pyRound(x, n)]).toEqual([x, n, want]);
  });

  it('sum() compensa só os floats, como o CPython 3.12', () => {
    expect(pySum([1e100, 1, -1e100], (i) => i === 1)).toBe(0);
    expect(pySum([1e100, 1, -1e100])).toBe(1);
    expect(pySum(Array(10).fill(0.1))).toBe(1);
    expect(pySum([0.1, 0.2, 0.3])).toBe(0.6);
    expect(pySum([])).toBe(0);
  });
});

describe('histerese dos níveis', () => {
  const step = (h: TierHistory, day: string, tier: TierId) =>
    applyHysteresis(new Map([['Alice', tier]]), h, day).get('Alice');

  it('primeira execução publica o calculado', () => {
    const h: TierHistory = {};
    expect(step(h, '2026-11-01', 'gold')).toBe('gold');
    expect(h.alice.published).toBe('gold');
  });

  it('só muda na terceira leitura seguida', () => {
    const h: TierHistory = {};
    step(h, '2026-11-01', 'gold');
    expect(step(h, '2026-11-02', 'diamond')).toBe('gold');
    expect(step(h, '2026-11-03', 'diamond')).toBe('gold');
    expect(step(h, '2026-11-04', 'diamond')).toBe('diamond');
    expect(step(h, '2026-11-05', 'diamond')).toBe('diamond');
  });

  it('leitura diferente zera a contagem', () => {
    const h: TierHistory = {};
    step(h, '2026-11-01', 'gold');
    step(h, '2026-11-02', 'diamond');
    step(h, '2026-11-03', 'diamond');
    expect(step(h, '2026-11-04', 'platinum')).toBe('gold');
    expect(step(h, '2026-11-05', 'diamond')).toBe('gold');
    expect(step(h, '2026-11-06', 'diamond')).toBe('gold');
    expect(step(h, '2026-11-07', 'diamond')).toBe('diamond');
  });

  it('voltar ao publicado zera o candidato', () => {
    const h: TierHistory = {};
    step(h, '2026-11-01', 'gold');
    step(h, '2026-11-02', 'diamond');
    step(h, '2026-11-03', 'diamond');
    expect(step(h, '2026-11-04', 'gold')).toBe('gold');
    expect(h.alice.candidate).toBeNull();
    expect(step(h, '2026-11-05', 'diamond')).toBe('gold');
  });

  it('rodar de novo no mesmo dia não conta duas leituras', () => {
    const h: TierHistory = {};
    step(h, '2026-11-01', 'gold');
    for (let i = 0; i < 5; i++) expect(step(h, '2026-11-02', 'diamond')).toBe('gold');
    expect(h.alice.streak).toBe(1);
    expect(step(h, '2026-11-03', 'diamond')).toBe('gold');
    expect(step(h, '2026-11-04', 'diamond')).toBe('diamond');
  });

  it('mesmo dia da primeira execução refaz a primeira leitura', () => {
    const h: TierHistory = {};
    step(h, '2026-11-01', 'gold');
    expect(step(h, '2026-11-01', 'wood')).toBe('wood');
  });

  it('sobrevive a ida e volta por JSON (é o que vai para o banco)', () => {
    let h: TierHistory = {};
    step(h, '2026-11-01', 'gold');
    step(h, '2026-11-02', 'diamond');
    h = JSON.parse(JSON.stringify(h));
    step(h, '2026-11-03', 'diamond');
    expect(step(h, '2026-11-04', 'diamond')).toBe('diamond');
  });
});

describe('regra nova muda a histerese', () => {
  const tiers: TierHistory = {
    alice: { published: 'gold', candidate: null, streak: 0, day: '2026-12-01', before: null },
  };

  it('histórico gravado pela regra atual continua valendo', () => {
    expect(historyFor({ model: MODEL_VERSION, tiers })).toBe(tiers);
  });

  it('histórico de outra regra, ou no formato antigo, recomeça do zero', () => {
    expect(historyFor({ model: MODEL_VERSION - 1, tiers })).toEqual({});
    // formato antigo: o mapa direto, mesmo com um handle chamado "model"
    expect(historyFor({ ...tiers, model: tiers.alice })).toEqual({});
    expect(historyFor(null)).toEqual({});
    expect(historyFor({})).toEqual({});
  });
});

describe('tokens criados: lançamento de verdade', () => {
  it('sem lista lida, fica o contador da GMGN', () => {
    expect(launchCount(115)).toBe(115);
  });

  it('lista inteira: vale a contagem dela (NFT não é lançamento)', () => {
    expect(launchCount(115, [60, 0])).toBe(0);
    expect(launchCount(40, [40, 25])).toBe(25);
  });

  it('lista cortada em 100: maioria lançamento mantém o contador; minoria vale a contagem', () => {
    expect(launchCount(2300, [100, 97])).toBe(2300);
    expect(launchCount(180, [100, 12])).toBe(12);
  });

  it('entra na métrica da wallet', () => {
    const r = {
      sol: {
        profits: { buy: 3, sell: 1 },
        stats: { common: { created_token_count: 115 }, pnl_stat: {} },
        holdings: { list: [] },
      },
    };
    expect(walletMetrics(r)?.created).toBe(115);
    expect(walletMetrics(r, { sol: [60, 2] })?.created).toBe(2);
  });
});

describe('regra de nível (04/12/2026)', () => {
  const ADDR = (i: number) => `So${'abcdefghijkmnopqrstuvwxyz'[i]}`.padEnd(44, 'A');
  const person = (i: number, over: Partial<RadarPerson> = {}): RadarPerson => ({
    handle: `trader${i}`, oldHandle: null, name: `Trader ${i}`, photoUrl: null, origins: ['kolscan'], tags: [],
    smartFollowers: 900, followers: 80_000, followedBy: null, smartList: false, eliteFollowers: [],
    bigName: false, manualMotion: null, xValidated: 'sim', verified: false,
    kolscan: { pnl30dSol: 100, trades30d: 60, wins30d: 40, rank30d: 10, rank7d: null },
    deletedCas: 0, dd: { base: 'web', style: '', alerts: [], adverse: [], weakClaims: 0, history: 3 },
    wallets: [{ address: ADDR(i), net: 'SOLANA', tags: [], pnlUsd: null }],
    ...over,
  });
  const metrics: WalletMetrics = {
    chain: 'sol', buys: 60, sells: 60, tokens: 60, winrate: 0.6, x5: 4, pnl30: 40_000, pnlAll: 900_000,
    holdMedianS: 7200, closedPositions: 30, top1Pct: 20, soldReceivedPct: 0, soldUsd: 100_000, created: 0,
    nativeBalance: 50, tags: [], createdAt: 1_700_000_000, suspiciousPnl: false,
  };
  const rank = (people: RadarPerson[], reputation: RadarBase['reputation'] = []) => {
    const base: RadarBase = { version: 2, people, wallets: [], reputation, onchain: {}, launches: {} };
    const out = rankPeople(base, () => metrics).assessments;
    return (h: string) => out.find((a) => a.person.handle === h)!;
  };

  it('Super alpha só por curadoria: o modelo vai até Alpha e as vagas de cima passam para Alpha', () => {
    const people = Array.from({ length: 20 }, (_, i) => person(i));
    const base: RadarBase = {
      version: 2, people, wallets: [], onchain: {}, launches: {},
      reputation: [{ handle: 'trader19', reputation: null, manualTier: 'super alpha' }],
    };
    const out = rankPeople(base, () => metrics).assessments;
    const at = (l: string) => out.filter((a) => a.level === l).map((a) => a.person.handle);
    expect(at('Super alpha')).toEqual(['trader19']);
    expect(out.find((a) => a.person.handle === 'trader19')!.manualLevel).toBe(true);
    // 20 pessoas: 3 vagas de Alpha + 1 que era de Super alpha
    expect(at('Alpha')).toHaveLength(4);
  });

  it('só o alerta de classe adversa pesa na reputação e trava o nível', () => {
    const alerts = ['Fonte X relata dump em cima de seguidores (https://x.test/a)'];
    const dd = (adverse: boolean) => ({ base: 'web', style: '', alerts, adverse: [adverse], weakClaims: 0, history: 3 });
    const of = rank([person(0, { dd: dd(true) }), person(1, { dd: dd(false) })]);
    expect(of('trader0').cap).toBe('Diamond');
    expect(of('trader1').cap).toBeNull();
    expect(of('trader0').components.reputacao).toBe(of('trader1').components.reputacao! - 11);
  });

  it('ser citado no alerta de outra pessoa não pesa', () => {
    const dd = { base: 'web', style: '', alerts: ['Nota: operou junto com @trader1'], adverse: [false], weakClaims: 0, history: 3 };
    const of = rank([person(0, { dd }), person(1)]);
    expect(of('trader1').components.reputacao).toBe(60);
  });

  it('motion baixo trava em Diamond; sem dado de motion não trava', () => {
    const quiet = { origins: [], kolscan: null, smartFollowers: 5, followers: 500 };
    const of = rank([
      person(0, quiet),
      person(1, { ...quiet, smartFollowers: null, followers: null }),
    ]);
    const low = rankPeople(
      { version: 2, people: [person(0, quiet)], wallets: [], reputation: [], onchain: {}, launches: {} },
      () => ({ ...metrics, x5: 0, nativeBalance: 1 }),
    ).assessments[0];
    expect(low.components.motion).toBeLessThan(50);
    expect(low.cap).toBe('Diamond');
    // com impacto lido (5x e bag) o motion sai do impacto, mesmo com pouco alcance
    expect(of('trader0').components.motion).toBeGreaterThan(0);
    const none = rankPeople(
      { version: 2, people: [person(1, { ...quiet, smartFollowers: null, followers: null })], wallets: [], reputation: [], onchain: {}, launches: {} },
      () => ({ ...metrics, x5: 0, nativeBalance: 1 }),
    ).assessments[0];
    expect(none.components.motion).toBeUndefined();
    expect(none.cap).toBeNull();
  });

  it('seguidores só contam até o que os smart followers sustentam; elite pesa', () => {
    const bought = person(0, { origins: [], kolscan: null, smartFollowers: 20, followers: 900_000 });
    const real = person(1, { origins: [], kolscan: null, smartFollowers: 20, followers: 3_000 });
    const elite = person(2, {
      origins: [], kolscan: null, smartFollowers: 20, followers: 3_000, smartList: true, eliteFollowers: [3500, 3400],
    });
    const base: RadarBase = { version: 2, people: [bought, real, elite], wallets: [], reputation: [], onchain: {}, launches: {} };
    const out = rankPeople(base, () => ({ ...metrics, x5: 0, nativeBalance: 1 })).assessments;
    const m = (h: string) => out.find((a) => a.person.handle === h)!.components.motion!;
    expect(m('trader0')).toBe(m('trader1'));
    expect(m('trader2')).toBeGreaterThan(m('trader1'));
  });

  it('motion fixado à mão vale sobre a conta', () => {
    const of = rank([person(0, { manualMotion: 100 })]);
    expect(of('trader0').components.motion).toBe(100);
  });
});

describe('avatar', () => {
  it('https troca _normal por _400x400; o resto vira nulo', () => {
    expect(avatarUrl('https://pbs.twimg.com/a/x_normal.jpg')).toBe('https://pbs.twimg.com/a/x_400x400.jpg');
    expect(avatarUrl('https://pbs.twimg.com/a/x.jpg')).toBe('https://pbs.twimg.com/a/x.jpg');
    expect(avatarUrl('http://pbs.twimg.com/a/x_normal.jpg')).toBeNull();
    expect(avatarUrl(null)).toBeNull();
  });
});

describe('cliente da GMGN', () => {
  const ok = (data: unknown) => ({ status: 200, headers: {}, body: JSON.stringify({ code: 0, data }) });

  it('mensagem assinada: query ordenada, arrays por valor', () => {
    expect(signatureMessage('/v1/x', { b: 2, a: ['z', 'y'], timestamp: 10 }, '', 10)).toBe(
      '/v1/x:a=y&a=z&b=2&timestamp=10::10', // corpo vazio entre os dois ':'
    );
  });

  it('holdings vai assinado (Ed25519) e a assinatura confere com a chave pública', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    // .env de uma linha: PEM com "\n" literal
    const pem = (privateKey.export({ type: 'pkcs8', format: 'pem' }) as string).replace(/\n/g, '\\n');
    const calls: Parameters<HttpFn>[0][] = [];
    const http: HttpFn = async (o) => {
      calls.push(o);
      return ok({ list: [] });
    };
    const c = new GmgnClient('api-key', pem, http, () => 1_700_000_000_000);
    await c.walletHoldings('sol', SOL1);
    const { path, headers } = calls[0];
    expect(headers['X-APIKEY']).toBe('api-key');
    const url = new URL(`https://x${path}`);
    const q: Record<string, string> = {};
    url.searchParams.forEach((v, k) => (q[k] = v));
    expect(q).toMatchObject({ chain: 'sol', wallet_address: SOL1, limit: '50', tx30d: 'true', hide_closed: 'false' });
    expect(q.timestamp).toBe('1700000000');
    const msg = signatureMessage(url.pathname, q, '', 1_700_000_000);
    expect(verify(null, Buffer.from(msg), publicKey, Buffer.from(headers['X-Signature'], 'base64'))).toBe(true);
  });

  it('profits e stats não assinam; erro da API vira GmgnError com limite', async () => {
    const calls: Parameters<HttpFn>[0][] = [];
    const http: HttpFn = async (o) => {
      calls.push(o);
      if (o.path.startsWith('/v1/user/wallet_stats')) {
        return {
          status: 429,
          headers: { 'x-ratelimit-reset': '1700000100' },
          body: JSON.stringify({ code: 1, error: 'RATE_LIMIT_EXCEEDED', message: 'slow down' }),
        };
      }
      return ok([]);
    };
    const c = new GmgnClient('k', null, http);
    await c.walletProfits('bsc', [EVM1]);
    expect(calls[0].method).toBe('POST');
    expect(JSON.parse(calls[0].body!)).toEqual({ chain: 'bsc', period: '30d', wallet_addresses: [EVM1] });
    expect(calls[0].headers['X-Signature']).toBeUndefined();
    const err: GmgnError = await c.walletStats('sol', SOL1).catch((e: GmgnError) => e) as GmgnError;
    expect(err).toBeInstanceOf(GmgnError);
    expect(err.rateLimited).toBe(true);
    expect(err.resetAt).toBe(1700000100);
    // sem chave privada, holdings nem sai
    await expect(c.walletHoldings('sol', SOL1)).rejects.toThrow('GMGN_PRIVATE_KEY');
  });
});

describe('leitura da GMGN (scan)', () => {
  const wallets: RadarWallet[] = [
    { address: SOL1, net: 'SOLANA', bscRanked: false },
    { address: SOL2, net: 'SOLANA', bscRanked: false },
    { address: EVM1, net: 'EVM', bscRanked: true },
  ];

  it('falha de lote e de detalhe entram nas falhas', async () => {
    const client = {
      walletProfits: async (chain: string, ws: string[]) => {
        if (chain === 'bsc') throw new GmgnError('HTTP 500', 500);
        return ws.map((w) => ({ wallet_address: w, buy: 3, sell: 1 }));
      },
      walletStats: async (_c: string, w: string) => {
        if (w === SOL2) throw new Error('timeout');
        return { common: {}, pnl_stat: {} };
      },
      walletHoldings: async () => ({ list: [] }),
    } as unknown as GmgnClient;
    const res = await new GmgnScanner(client).scan(wallets);
    expect(res.failures).toEqual(new Set([SOL2, EVM1]));
    expect(res.withError).toBe(1);
    expect(res.readings.get(SOL1)?.sol?.holdings).toEqual({ list: [] });
    // wallet do ranking da BSC não é testada em base/eth
    expect(res.readings.get(EVM1)).toBeUndefined();
  });

  it('limite da GMGN pausa e tenta de novo', async () => {
    let n = 0;
    const slept: number[] = [];
    const client = {
      walletProfits: async (_c: string, ws: string[]) => {
        if (n++ === 0) throw new GmgnError('429', 429);
        return ws.map((w) => ({ wallet_address: w, buy: 0, sell: 0 }));
      },
    } as unknown as GmgnClient;
    let clock = 0;
    const res = await new GmgnScanner(
      client,
      () => undefined,
      async (ms) => {
        slept.push(ms);
        clock += ms;
      },
      () => clock,
    ).scan([wallets[0]]);
    expect(slept).toEqual([20_000]);
    expect(res.failures.size).toBe(0);
    expect(res.active).toBe(0);
  });

  /**
   * Relógio falso: `sleep` acorda no horário em que foi pedido (agora + ms), e o
   * relógio só anda para a frente — vários `sleep` em paralelo não se somam.
   */
  const fakeClock = () => {
    const c = { t: 0, slept: [] as number[] };
    return {
      c,
      sleep: (ms: number) => {
        const target = c.t + ms;
        c.slept.push(ms);
        return Promise.resolve().then(() => {
          c.t = Math.max(c.t, target);
        });
      },
      now: () => c.t,
    };
  };

  it('teto de requisições por segundo vale para os 4 em paralelo (relógio real, 20/s)', async () => {
    const calls: number[] = [];
    const k = { c: { get t() { return Date.now(); } } };
    const many: RadarWallet[] = Array.from({ length: 6 }, (_, i) => ({
      address: `So${'abcdefghijk'[i]}`.padEnd(44, 'A'),
      net: 'SOLANA',
      bscRanked: false,
    }));
    const client = {
      walletProfits: async (_c: string, ws: string[]) => {
        calls.push(k.c.t);
        return ws.map((w) => ({ wallet_address: w, buy: 1, sell: 1 }));
      },
      walletStats: async () => {
        calls.push(k.c.t);
        return {};
      },
      walletHoldings: async () => {
        calls.push(k.c.t);
        return { list: [] };
      },
    } as unknown as GmgnClient;
    const res = await new GmgnScanner(client, () => undefined, undefined, undefined, 20).scan(many);
    expect(res.read).toBe(6);
    // 1 profits + 6×(stats+holdings) = 13 chamadas. Cada uma reserva a sua vaga
    // de 50 ms: a TAXA nunca passa do teto. (Gap a gap não dá para afirmar: sob
    // carga um timer atrasa e o seguinte sai logo depois — mas nunca adiantado.)
    expect(calls).toHaveLength(13);
    const span = Math.max(...calls) - Math.min(...calls);
    expect(span).toBeGreaterThanOrEqual(12 * 50 - 5);
  });

  it('GMGN mandando esperar mais de 5 min: interrompe na hora (não espera em silêncio)', async () => {
    const k = fakeClock();
    const logs: string[] = [];
    const client = {
      walletProfits: async () => {
        throw new GmgnError('banned', 429, 'RATE_LIMIT_BANNED', Math.floor(k.c.t / 1000) + 3600);
      },
    } as unknown as GmgnClient;
    await expect(
      new GmgnScanner(client, (m) => logs.push(m), k.sleep, k.now).scan([wallets[0]]),
    ).rejects.toBeInstanceOf(GmgnBlockedError);
    expect(k.c.slept).toEqual([]);
    expect(logs.join('\n')).toMatch(/RATE_LIMIT_BANNED.*interrompida/);
  });

  it('pausa curta da GMGN vai para o log e respeita o reset dela', async () => {
    const k = fakeClock();
    const logs: string[] = [];
    let n = 0;
    const client = {
      walletProfits: async (_c: string, ws: string[]) => {
        if (n++ === 0) throw new GmgnError('banned', 429, 'RATE_LIMIT_BANNED', Math.floor(k.c.t / 1000) + 45);
        return ws.map((w) => ({ wallet_address: w, buy: 0, sell: 0 }));
      },
    } as unknown as GmgnClient;
    await new GmgnScanner(client, (m) => logs.push(m), k.sleep, k.now).scan([wallets[0]]);
    expect(k.c.slept[0]).toBe(46_000); // reset da GMGN + 1 s de folga
    expect(logs.join('\n')).toMatch(/limite da GMGN \(RATE_LIMIT_BANNED\): pausa de 46s/);
  });
});
