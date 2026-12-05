import { STEP_UP_MAX_ATTEMPTS, StepUp, StepUpOp, StepUpStore } from './step-up';

function memStore(): StepUpStore & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    getJson: async <T>(k: string) => (data.has(k) ? (data.get(k) as T) : null),
    setJson: async (k, v) => void data.set(k, v),
    del: async (k) => void data.delete(k),
  };
}

const op: StepUpOp = { kind: 'withdraw', address: 'Dest111', lamports: '1500000000' };

describe('StepUp', () => {
  it('código vale uma vez, para a operação exata', async () => {
    const s = new StepUp(memStore());
    const code = await s.issue('u1', op);
    await expect(s.consume('u1', op, code)).resolves.toBeUndefined();
    await expect(s.consume('u1', op, code)).rejects.toThrow(/expired/);
  });

  it('mudar endereço, valor, finalidade ou usuário invalida o código', async () => {
    const s = new StepUp(memStore());
    const code = await s.issue('u1', op);
    await expect(s.consume('u1', { ...op, address: 'Attacker' }, code)).rejects.toThrow();
    await expect(s.consume('u1', { ...op, lamports: '9999999999' }, code)).rejects.toThrow();
    await expect(s.consume('u1', { ...op, kind: 'address' }, code)).rejects.toThrow();
    await expect(s.consume('u2', op, code)).rejects.toThrow();
    // o original continua válido
    await expect(s.consume('u1', op, code)).resolves.toBeUndefined();
  });

  it('esgota tentativas e apaga o código', async () => {
    const s = new StepUp(memStore());
    const code = await s.issue('u1', op);
    for (let i = 1; i < STEP_UP_MAX_ATTEMPTS; i++) {
      await expect(s.consume('u1', op, '000000')).rejects.toThrow(/Incorrect/);
    }
    await expect(s.consume('u1', op, '000000')).rejects.toThrow(/Too many/);
    await expect(s.consume('u1', op, code)).rejects.toThrow(/expired/);
  });

  it('um código por minuto e só o hash fica guardado', async () => {
    const store = memStore();
    const s = new StepUp(store);
    const code = await s.issue('u1', op);
    await expect(s.issue('u1', op)).rejects.toThrow(/1 minute/);
    expect(JSON.stringify([...store.data.values()])).not.toContain(code);
  });
});
