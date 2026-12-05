import {
  appliedChanges,
  createdChanges,
  deletedChanges,
  diffRecords,
  isAudited,
  isSensitiveField,
  recordId,
  REDACTED,
  sanitizePath,
  toJsonValue,
} from './audit-rules';

describe('isAudited', () => {
  it('tabelas de pessoas entram; caches e ingestão em volume não', () => {
    expect(isAudited('User')).toBe(true);
    expect(isAudited('Subscription')).toBe(true);
    expect(isAudited('DiscordMonitor')).toBe(true);
    expect(isAudited('AuditLog')).toBe(false); // recursivo
    expect(isAudited('CapturedMessage')).toBe(false);
    expect(isAudited('TokenCandle')).toBe(false);
    expect(isAudited('Notification')).toBe(false);
    expect(isAudited(undefined)).toBe(false);
  });
});

describe('isSensitiveField (lista exata)', () => {
  it('esconde senha, avatar e credenciais de push', () => {
    for (const f of [
      'password',
      'avatarData',
      'endpoint',
      'p256dh',
      'auth',
      'refreshToken',
    ]) {
      expect(isSensitiveField(f)).toBe(true);
    }
  });

  it('NÃO esconde dado de auditoria que só parece sensível', () => {
    for (const f of [
      'txHash',
      'tradesHash',
      'authorId',
      'authorTag',
      'referralCode',
      'tokensAnalyzed',
      'passwordChangedAt',
    ]) {
      expect(isSensitiveField(f)).toBe(false);
    }
  });
});

describe('toJsonValue', () => {
  it('BigInt, Date, bytes e Decimal viram JSON legível', () => {
    expect(toJsonValue(BigInt(50_014_635))).toBe('50014635');
    expect(toJsonValue(new Date('2026-09-22T12:00:00Z'))).toBe(
      '2026-09-22T12:00:00.000Z',
    );
    expect(toJsonValue(new Uint8Array(10))).toBe('[10 bytes]');
    expect(toJsonValue(undefined)).toBeNull();
  });

  it('esconde campos sensíveis também dentro de objetos (JSON, where)', () => {
    expect(toJsonValue({ user: { password: 'x', email: 'a@b' } })).toEqual({
      user: { password: REDACTED, email: 'a@b' },
    });
  });
});

describe('diffRecords', () => {
  const before = {
    id: 'u1',
    firstName: 'Ana',
    email: 'a@b',
    updatedAt: new Date(1),
    password: 'h1',
  };

  it('só os campos que mudaram, com antigo e novo', () => {
    expect(diffRecords(before, { ...before, firstName: 'Bia' })).toEqual({
      firstName: { old: 'Ana', new: 'Bia' },
    });
  });

  it('string vazia e null são mudanças reais (e aparecem como tal)', () => {
    expect(diffRecords({ id: '1', name: 'X' }, { id: '1', name: '' })).toEqual({
      name: { old: 'X', new: '' },
    });
    expect(
      diffRecords({ id: '1', name: null }, { id: '1', name: 'Y' }),
    ).toEqual({
      name: { old: null, new: 'Y' },
    });
  });

  it('só campo técnico mudou (updatedAt) → nada a registrar', () => {
    expect(
      diffRecords(before, { ...before, updatedAt: new Date(2) }),
    ).toBeNull();
  });

  it('senha mudou: registra QUE mudou, nunca o valor', () => {
    expect(diffRecords(before, { ...before, password: 'h2' })).toEqual({
      password: { old: REDACTED, new: REDACTED },
    });
  });

  it('campo ausente de um dos lados (select estreito) não vira "apagado"', () => {
    expect(diffRecords(before, { id: 'u1', firstName: 'Ana' })).toBeNull();
  });

  it('BigInt e Date comparados pelo valor', () => {
    expect(
      diffRecords(
        { id: '1', n: BigInt(5), d: new Date(1) },
        { id: '1', n: BigInt(5), d: new Date(1) },
      ),
    ).toBeNull();
    expect(
      diffRecords({ id: '1', n: BigInt(5) }, { id: '1', n: BigInt(6) }),
    ).toEqual({
      n: { old: '5', new: '6' },
    });
  });

  it('sem antes ou sem depois → null', () => {
    expect(diffRecords(null, before)).toBeNull();
    expect(diffRecords(before, null)).toBeNull();
  });
});

describe('createdChanges / deletedChanges', () => {
  it('CREATE: tudo de null para o valor; sensível escondido; técnico fora', () => {
    expect(
      createdChanges({
        id: 'u1',
        email: 'a@b',
        password: 'h',
        updatedAt: new Date(1),
      }),
    ).toEqual({
      id: { old: null, new: 'u1' },
      email: { old: null, new: 'a@b' },
      password: { old: null, new: REDACTED },
    });
  });

  it('DELETE: tudo do valor para null', () => {
    expect(deletedChanges({ id: 'm1', name: 'Grupo' })).toEqual({
      id: { old: 'm1', new: null },
      name: { old: 'Grupo', new: null },
    });
  });
});

describe('appliedChanges (updateMany)', () => {
  it('o "depois" é o dado aplicado; { set } é desembrulhado', () => {
    expect(
      appliedChanges(
        { id: '1', status: 'PENDING', n: 1 },
        { status: 'CONFIRMED', n: { set: 2 } },
      ),
    ).toEqual({
      status: { old: 'PENDING', new: 'CONFIRMED' },
      n: { old: 1, new: 2 },
    });
  });

  it('operação atômica fica registrada como veio', () => {
    expect(appliedChanges({ id: '1', n: 1 }, { n: { increment: 1 } })).toEqual({
      n: { old: 1, new: { increment: 1 } },
    });
  });
});

describe('recordId / sanitizePath', () => {
  it('id, ou userId quando a chave é o usuário', () => {
    expect(recordId({ id: 'x' })).toBe('x');
    expect(recordId({ id: BigInt(7) })).toBe('7');
    expect(recordId({ userId: 'u1' })).toBe('u1');
    expect(recordId({})).toBeNull();
  });

  it('caminho SEM query string nem fragmento (podem carregar tokens)', () => {
    expect(sanitizePath('/reset-password?token=segredo#x')).toBe(
      '/reset-password',
    );
    expect(sanitizePath('/radar')).toBe('/radar');
    expect(sanitizePath('')).toBeNull();
    expect(sanitizePath('/' + 'a'.repeat(900))!.length).toBe(500);
  });
});
