/*
 * Sondagem da conta DEDICADA da pump.fun (callouts em tempo real do Tracker).
 *
 *   pnpm pump:probe                  → login + mostra o formato das notificações
 *   pnpm pump:probe -- --follow <W>  → também tenta seguir a carteira <W>
 *
 * Sem PUMP_ACCOUNT_SECRET no ambiente, gera uma carteira NOVA (sem fundos) e
 * grava a chave em backend/.env.local (fora do git). Essa carteira só serve
 * para login na pump.fun: nunca coloque dinheiro nela.
 *
 * O que vai para a tela: status HTTP, chaves e TIPOS dos objetos — nunca o
 * token de sessão, a chave privada ou o conteúdo das notificações.
 */
import { appendFileSync } from 'fs';
import { join } from 'path';
import bs58 from 'bs58';
import nacl from 'tweetnacl';

const API = 'https://frontend-api-v3.pump.fun';
const HEADERS = { 'User-Agent': 'Mozilla/5.0', Origin: 'https://pump.fun', Accept: 'application/json' };

function keypair(): nacl.SignKeyPair {
  const secret = process.env.PUMP_ACCOUNT_SECRET?.trim();
  if (secret) return nacl.sign.keyPair.fromSecretKey(bs58.decode(secret));
  const kp = nacl.sign.keyPair();
  appendFileSync(
    join(__dirname, '..', '.env.local'),
    `\n# Conta dedicada da pump.fun (Tracker). Só login — NUNCA coloque fundos.\nPUMP_ACCOUNT_SECRET=${bs58.encode(kp.secretKey)}\n`,
  );
  console.log('Carteira nova gerada e salva em backend/.env.local (PUMP_ACCOUNT_SECRET).');
  return kp;
}

/** Forma de um valor sem o conteúdo: chaves e tipos (1 nível). */
function shape(v: unknown): unknown {
  if (Array.isArray(v)) return [`array(${v.length})`, v.length ? shape(v[0]) : null];
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, x]) => [
        k,
        Array.isArray(x) ? `array(${x.length})` : x === null ? 'null' : typeof x,
      ]),
    );
  }
  return typeof v;
}

async function main(): Promise<void> {
  const kp = keypair();
  const address = bs58.encode(kp.publicKey);
  console.log(`Carteira da conta: ${address}`);

  const timestamp = Date.now();
  const message = `Sign in to pump.fun: ${timestamp}`;
  const signature = bs58.encode(nacl.sign.detached(new TextEncoder().encode(message), kp.secretKey));
  const login = await fetch(`${API}/auth/login`, {
    method: 'POST',
    headers: { ...HEADERS, 'Content-Type': 'application/json' },
    body: JSON.stringify({ address, signature, timestamp }),
  });
  const cookie = login.headers.get('set-cookie') ?? '';
  const token = /auth_token=([^;]+)/.exec(cookie)?.[1];
  console.log(`POST /auth/login → ${login.status} (token de sessão: ${token ? 'recebido' : 'NÃO recebido'})`);
  if (!token) {
    console.log('Resposta do login (forma):', shape(await login.json().catch(() => null)));
    return;
  }
  const auth = { ...HEADERS, Cookie: `auth_token=${token}`, Authorization: `Bearer ${token}` };

  const get = async (path: string) => {
    const r = await fetch(`${API}${path}`, { headers: auth });
    const body = await r.json().catch(() => null);
    console.log(`GET ${path} → ${r.status}`, JSON.stringify(shape(body)));
    return body;
  };

  await get('/auth/my-profile');
  const notes: any = await get('/notifications?limit=20&offset=0');
  const list: any[] = Array.isArray(notes) ? notes : (notes?.notifications ?? notes?.data ?? []);
  const types = new Map<string, number>();
  for (const n of list) {
    const t = String(n?.type ?? n?.notificationType ?? n?.kind ?? '?');
    types.set(t, (types.get(t) ?? 0) + 1);
  }
  console.log('Tipos de notificação:', Object.fromEntries(types));
  const callout = list.find((n) => JSON.stringify(n ?? {}).toLowerCase().includes('callout'));
  if (callout) console.log('Forma de uma notificação de callout:', JSON.stringify(shape(callout)));
  await get(`/following/${address}`);

  const i = process.argv.indexOf('--follow');
  if (i > 0 && process.argv[i + 1]) {
    const target = process.argv[i + 1];
    const r = await fetch(`${API}/following/${encodeURIComponent(target)}`, { method: 'POST', headers: auth });
    console.log(`POST /following/${target.slice(0, 6)}… → ${r.status}`, JSON.stringify(shape(await r.json().catch(() => null))));
  }
}

main().catch((e) => {
  console.error('Falhou:', e?.message ?? e);
  process.exit(1);
});
