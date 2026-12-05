import {
  createR2Client,
  presignWith,
  r2ConfigFromEnv,
  type R2Config,
} from './r2-storage.service';
import {
  extensionOf,
  planUpload,
  safeFileName,
  UPLOAD_MAX_BYTES,
} from './upload-rules';

const NOW = new Date(Date.UTC(2026, 10, 22));
const ID = '11111111-2222-3333-4444-555555555555';

describe('planUpload', () => {
  it('capa em webp: chave por tipo/ano/mês/id e cache imutável', () => {
    const r = planUpload('cover', 'Capa Módulo 1.WEBP', 120_000, NOW, ID);
    expect(r).toEqual({
      ok: true,
      plan: {
        key: `mentorship/covers/2026/11/${ID}/capa-modulo-1.webp`,
        contentType: 'image/webp',
        cacheControl: 'public, max-age=31536000, immutable',
      },
    });
  });

  it('o tipo vem da EXTENSÃO, não do que o navegador diz', () => {
    const r = planUpload('material', 'planilha.csv', 10, NOW, ID);
    expect(r.ok && r.plan.contentType).toBe('text/csv');
  });

  it.each([
    ['cover', 'logo.svg'], // SVG executa script no domínio do bucket
    ['material', 'pagina.html'],
    ['material', 'setup.exe'],
    ['cover', 'guia.pdf'], // PDF não é capa
    ['material', 'sem-extensao'],
  ] as const)('recusa %s %s', (kind, name) => {
    const r = planUpload(kind, name, 100, NOW, ID);
    expect(r.ok).toBe(false);
  });

  it('respeita o teto por tipo', () => {
    expect(planUpload('cover', 'a.png', UPLOAD_MAX_BYTES.cover, NOW, ID).ok).toBe(true);
    const big = planUpload('cover', 'a.png', UPLOAD_MAX_BYTES.cover + 1, NOW, ID);
    expect(big).toEqual({ ok: false, reason: 'File too large. The limit is 5 MB.' });
  });

  it('recusa arquivo vazio ou tamanho não inteiro', () => {
    expect(planUpload('material', 'a.pdf', 0, NOW, ID).ok).toBe(false);
    expect(planUpload('material', 'a.pdf', 1.5, NOW, ID).ok).toBe(false);
  });
});

describe('safeFileName', () => {
  it('tira caminho, acento e caractere estranho', () => {
    expect(safeFileName('C:\\Users\\x\\Relatório Final (v2).PDF')).toBe(
      'relatorio-final-v2.pdf',
    );
    expect(safeFileName('../../etc/passwd')).toBe('passwd');
    expect(safeFileName('...')).toBe('file');
  });

  it('extensionOf ignora caminho e caixa', () => {
    expect(extensionOf('/a/b/Guia.PDF')).toBe('pdf');
    expect(extensionOf('.env')).toBe('');
  });
});

describe('r2ConfigFromEnv', () => {
  const full = {
    R2_ACCOUNT_ID: 'a'.repeat(32),
    R2_ACCESS_KEY_ID: 'key',
    R2_SECRET_ACCESS_KEY: 'secret',
    R2_BUCKET: 'deepalpha-mentorship',
    R2_PUBLIC_BASE_URL: 'https://media.deepalpha.fun/',
  };

  it('completo → config, sem barra final na URL pública', () => {
    expect(r2ConfigFromEnv(full)?.publicBaseUrl).toBe('https://media.deepalpha.fun');
  });

  it.each([
    ['falta o bucket', { ...full, R2_BUCKET: '' }],
    ['URL pública sem https', { ...full, R2_PUBLIC_BASE_URL: 'http://media.x' }],
    ['account id que não é hex de 32', { ...full, R2_ACCOUNT_ID: 'evil.com/x' }],
  ])('desligado quando %s', (_label, env) => {
    expect(r2ConfigFromEnv(env)).toBeNull();
  });
});

describe('presignWith (assinatura local, sem rede)', () => {
  const config: R2Config = {
    accountId: 'a'.repeat(32),
    accessKeyId: 'AKIAEXAMPLE',
    secretAccessKey: 'secret',
    bucket: 'deepalpha-mentorship',
    publicBaseUrl: 'https://media.deepalpha.fun',
  };

  it('prende tipo, tamanho e cache na assinatura e não põe checksum', async () => {
    const plan = planUpload('material', 'guia.pdf', 2048, NOW, ID);
    if ('reason' in plan) throw new Error(plan.reason);

    const res = await presignWith(createR2Client(config), config, plan.plan, 2048);
    const url = new URL(res.uploadUrl);

    expect(url.origin).toBe(`https://${'a'.repeat(32)}.r2.cloudflarestorage.com`);
    expect(url.pathname).toBe(`/deepalpha-mentorship/${plan.plan.key}`);
    expect(url.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(url.searchParams.get('X-Amz-SignedHeaders')?.split(';').sort()).toEqual([
      'cache-control',
      'content-length',
      'content-type',
      'host',
    ]);
    // Checksum na URL quebraria o PUT do navegador no R2.
    expect([...url.searchParams.keys()].some((k) => /checksum/i.test(k))).toBe(false);

    expect(res.headers).toEqual({
      'Content-Type': 'application/pdf',
      'Cache-Control': 'public, max-age=31536000, immutable',
    });
    expect(res.publicUrl).toBe(`https://media.deepalpha.fun/${plan.plan.key}`);
  });
});
