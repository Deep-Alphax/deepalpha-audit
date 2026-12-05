import { activeDecisions, execConfigFromEnv, filledDecisions, isSimulated, modeFor } from './execution-config';

const env = (vars: Record<string, string>) => (k: string) => vars[k];

describe('execution config', () => {
  it('padrão é off com tetos conservadores', () => {
    const c = execConfigFromEnv(env({}));
    expect(c.mode).toBe('off');
    expect(c.globalMaxBuySol).toBe(1);
    expect(c.maxDailySolPerUser).toBe(5);
  });

  it('valor inválido não abre o modo nem zera teto', () => {
    const c = execConfigFromEnv(env({ COPY_EXECUTION_MODE: 'LIVE!', COPY_GLOBAL_MAX_BUY_SOL: '-3' }));
    expect(c.mode).toBe('off');
    expect(c.globalMaxBuySol).toBe(1);
  });

  it('live só para a allowlist; o resto fica em shadow', () => {
    const c = execConfigFromEnv(env({ COPY_EXECUTION_MODE: 'live', COPY_LIVE_USER_IDS: ' u1, u2 ' }));
    expect(modeFor(c, 'u1')).toBe('live');
    expect(modeFor(c, 'u3')).toBe('shadow');
    expect(modeFor(execConfigFromEnv(env({ COPY_EXECUTION_MODE: 'live', COPY_LIVE_USER_IDS: '*' })), 'u3')).toBe('live');
    expect(modeFor(execConfigFromEnv(env({ COPY_EXECUTION_MODE: 'shadow', COPY_LIVE_USER_IDS: '*' })), 'u1')).toBe('shadow');
  });
});

describe('shadow × live separados', () => {
  it('live usa só o que é real; shadow e off, só o simulado', () => {
    expect(isSimulated('live')).toBe(false);
    expect(isSimulated('shadow')).toBe(true);
    expect(isSimulated('off')).toBe(true);
    expect(filledDecisions('live')).toEqual(['COPIED']);
    expect(filledDecisions('shadow')).toEqual(['SHADOW']);
    expect(activeDecisions('live')).toEqual(['PENDING', 'EXECUTING', 'COPIED']);
  });
});
