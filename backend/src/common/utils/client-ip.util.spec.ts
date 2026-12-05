import { getClientIp, isCloudflareIp } from './client-ip.util';

const req = (ip: string | undefined, headers: Record<string, string | string[]> = {}) =>
  ({ ip, headers }) as any;

describe('getClientIp', () => {
  const CF_EDGE = '172.70.10.20'; // dentro de 172.64.0.0/13
  const CLIENT = '201.17.30.40';

  afterEach(() => {
    delete process.env.CLOUDFLARE_IP_RANGES;
  });

  it('usa o CF-Connecting-IP quando a conexão veio da Cloudflare', () => {
    expect(getClientIp(req(CF_EDGE, { 'cf-connecting-ip': CLIENT }))).toBe(CLIENT);
  });

  it('ignora o X-Forwarded-For escrito pelo cliente', () => {
    // O furo antigo: cada valor inventado aqui virava um balde novo no limitador.
    const forged = req(CF_EDGE, {
      'cf-connecting-ip': CLIENT,
      'x-forwarded-for': '1.1.1.1, 2.2.2.2',
    });
    expect(getClientIp(forged)).toBe(CLIENT);
    expect(getClientIp(req(CLIENT, { 'x-forwarded-for': '9.9.9.9' }))).toBe(CLIENT);
  });

  it('não confia no CF-Connecting-IP de quem chega direto na VPS', () => {
    const direct = req('45.6.7.8', { 'cf-connecting-ip': '8.8.8.8' });
    expect(getClientIp(direct)).toBe('45.6.7.8');
  });

  it('cai para o req.ip quando não há cabeçalho da Cloudflare', () => {
    expect(getClientIp(req('10.0.0.5'))).toBe('10.0.0.5');
  });

  it('normaliza IPv4 dentro de endereço IPv6', () => {
    expect(getClientIp(req(`::ffff:${CF_EDGE}`, { 'cf-connecting-ip': CLIENT }))).toBe(CLIENT);
    expect(getClientIp(req('::ffff:10.0.0.5'))).toBe('10.0.0.5');
  });

  it('aceita borda IPv6 da Cloudflare', () => {
    expect(getClientIp(req('2606:4700:10::ac43:1', { 'cf-connecting-ip': '2804:14c::1' }))).toBe(
      '2804:14c::1',
    );
  });

  it('descarta CF-Connecting-IP que não é IP', () => {
    expect(getClientIp(req(CF_EDGE, { 'cf-connecting-ip': 'nao-e-ip' }))).toBe(CF_EDGE);
  });

  it('devolve vazio sem request', () => {
    expect(getClientIp(undefined)).toBe('');
  });

  it('CLOUDFLARE_IP_RANGES troca as faixas sem deploy', () => {
    expect(isCloudflareIp('100.64.0.1')).toBe(false);
    process.env.CLOUDFLARE_IP_RANGES = '100.64.0.0/10';
    expect(isCloudflareIp('100.64.0.1')).toBe(true);
    expect(isCloudflareIp(CF_EDGE)).toBe(false);
  });
});
