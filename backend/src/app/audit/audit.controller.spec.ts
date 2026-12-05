import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AuditLogQueryDto, PageViewDto } from './audit.controller';

const errors = async <T extends object>(cls: new () => T, body: object) =>
  (await validate(plainToInstance(cls, body))).length;

describe('PageViewDto', () => {
  it('aceita caminho do app', async () => {
    expect(await errors(PageViewDto, { path: '/radar' })).toBe(0);
  });

  it.each([
    ['sem barra inicial (URL externa)', { path: 'https://evil.com' }],
    ['vazio', { path: '' }],
    ['não-string', { path: 123 }],
    ['gigante', { path: '/' + 'a'.repeat(3000) }],
  ])('recusa %s', async (_l, body) => {
    expect(await errors(PageViewDto, body)).toBeGreaterThan(0);
  });
});

describe('AuditLogQueryDto', () => {
  it('aceita filtros válidos (limit vem como string da query)', async () => {
    expect(
      await errors(AuditLogQueryDto, {
        action: 'UPDATE',
        actor: 'a@b.com',
        entity: 'User',
        from: '2026-09-01T00:00:00Z',
        cursor: '12345',
        limit: '50',
      }),
    ).toBe(0);
  });

  it.each([
    ['ação inexistente', { action: 'HACK' }],
    ['cursor não numérico (injeção)', { cursor: '1 OR 1=1' }],
    ['limit acima de 100', { limit: '500' }],
    ['limit zero', { limit: '0' }],
    ['data inválida', { from: 'ontem' }],
  ])('recusa %s', async (_l, body) => {
    expect(await errors(AuditLogQueryDto, body)).toBeGreaterThan(0);
  });
});
