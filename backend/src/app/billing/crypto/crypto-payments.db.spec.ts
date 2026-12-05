import {
  BillingProvider,
  Chain,
  CryptoPaymentStatus,
  PrismaClient,
} from '@prisma/client';

/*
 * Integração contra o POSTGRES REAL — o que o banco fake do
 * `crypto-payments.service.spec.ts` não prova: filtros do Prisma de verdade,
 * a trava única (chain, txHash) do schema e o isolamento Serializable sob
 * concorrência.
 *
 * Só roda com `CRYPTO_DB_IT=1` (precisa do Postgres do `docker compose` com as
 * migrations aplicadas). Cria usuários descartáveis e apaga tudo no fim.
 *
 *   CRYPTO_DB_IT=1 npx jest crypto-payments.db
 */

// Blockchain vazia: o foco aqui é o banco, não o RPC.
jest.mock('./json-rpc', () => ({
  jsonRpc: jest.fn(async (_url: string, method: string) =>
    method === 'eth_blockNumber'
      ? '0x100000'
      : method === 'eth_getLogs'
        ? []
        : null,
  ),
}));

import { CryptoPaymentsService } from './crypto-payments.service';

const run = process.env.CRYPTO_DB_IT === '1' ? describe : describe.skip;
const DAY = 24 * 60 * 60 * 1000;

run('CryptoPaymentsService × Postgres real', () => {
  const prisma = new PrismaClient();
  const users: string[] = [];
  const accrue = jest.fn(async () => undefined);
  const svc = new CryptoPaymentsService(
    prisma as any,
    {
      get: (k: string) =>
        ({
          CRYPTO_RECEIVER_SOLANA:
            'BLNe5umxS7QGZPxvYAq3Favrs4hdeS47nThytnfFoE4u',
          CRYPTO_RECEIVER_EVM: '0x184f309b7D9f4c2430506831778173ecDAC55B84',
        })[k],
    } as any,
    { accrueForInvoice: accrue } as any,
    { emit: jest.fn() } as any,
    { recordCryptoPayment: jest.fn(async () => undefined) } as any,
  );
  svc.onModuleInit();

  async function newUser() {
    const u = await prisma.user.create({
      data: { email: `zz-crypto-it-${Date.now()}-${Math.random()}@test.local` },
    });
    users.push(u.id);
    return u.id;
  }
  const load = (id: string) =>
    prisma.cryptoPayment.findUniqueOrThrow({ where: { id } });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await prisma.$disconnect();
  });

  it('cria, reaproveita e credita com os filtros reais do Prisma', async () => {
    const u = await newUser();
    const a = await svc.create(u, Chain.BASE);
    expect((await svc.create(u, Chain.BASE)).id).toBe(a.id);

    const t0 = Date.now();
    expect(
      await svc.credit(await load(a.id), '0xit-1', '0xp', Chain.BASE),
    ).toBe(true);
    const row = await load(a.id);
    expect(row.status).toBe(CryptoPaymentStatus.CONFIRMED);
    expect(row.chain).toBe(Chain.BASE);
    expect(row.amountUnits).toBe(BigInt(100_000_000));

    const sub = await prisma.subscription.findUniqueOrThrow({
      where: { userId: u },
    });
    expect(sub.provider).toBe(BillingProvider.CRYPTO);
    expect(
      Math.abs(sub.currentPeriodEnd!.getTime() - (t0 + 30 * DAY)),
    ).toBeLessThan(10_000);
  });

  it('a trava ÚNICA do schema impede a mesma tx creditar outra cobrança', async () => {
    const u1 = await newUser();
    const u2 = await newUser();
    const a = await svc.create(u1, Chain.SOLANA);
    const b = await svc.create(u2, Chain.SOLANA);
    expect(
      await svc.credit(await load(a.id), 'sig-it-dup', 'p', Chain.SOLANA),
    ).toBe(true);
    expect(
      await svc.credit(await load(b.id), 'sig-it-dup', 'p', Chain.SOLANA),
    ).toBe(false);
    expect((await load(b.id)).status).toBe(CryptoPaymentStatus.PENDING);
    expect(
      await prisma.subscription.findUnique({ where: { userId: u2 } }),
    ).toBeNull();
  });

  it('dois créditos PARALELOS do mesmo usuário nunca perdem dias', async () => {
    // A garantia do Serializable: ou os dois entram (60 dias) ou um é abortado
    // e a cobrança dele continua PENDING para o próximo ciclo. O proibido é
    // "os dois CONFIRMED e só 30 dias" (lost update).
    for (let round = 0; round < 5; round++) {
      const u = await newUser();
      const a = await svc.create(u, Chain.SOLANA);
      const b = await svc.create(u, Chain.BASE);
      const t0 = Date.now();
      const results = await Promise.allSettled([
        svc.credit(
          await load(a.id),
          `sig-par-a-${round}-${t0}`,
          'p',
          Chain.SOLANA,
        ),
        svc.credit(await load(b.id), `0xpar-b-${round}-${t0}`, 'p', Chain.BASE),
      ]);
      const confirmed = [
        (await load(a.id)).status,
        (await load(b.id)).status,
      ].filter((s) => s === CryptoPaymentStatus.CONFIRMED).length;
      const sub = await prisma.subscription.findUniqueOrThrow({
        where: { userId: u },
      });
      const days = Math.round((sub.currentPeriodEnd!.getTime() - t0) / DAY);

      expect(days).toBe(30 * confirmed);
      // Toda falha é um conflito de serialização, nunca outro erro.
      for (const r of results) {
        if (r.status === 'rejected') {
          expect(String((r.reason as Error).message)).toMatch(
            /serializ|write conflict|deadlock|P2034/i,
          );
        }
      }
    }
  }, 60_000);

  it('a varredura marca EXPIRED só o que passou de 24h e continua PENDING', async () => {
    const u = await newUser();
    const old = await svc.create(u, Chain.SOLANA);
    const fresh = await svc.create(u, Chain.ETHEREUM);
    await prisma.cryptoPayment.update({
      where: { id: old.id },
      data: { createdAt: new Date(Date.now() - DAY - 60_000) },
    });
    await svc.sweep();
    expect((await load(old.id)).status).toBe(CryptoPaymentStatus.EXPIRED);
    expect((await load(fresh.id)).status).toBe(CryptoPaymentStatus.PENDING);
  });

  it('cobrança com hash em verificação NÃO vence, e o hash não é único (vários podem citar o mesmo)', async () => {
    const u1 = await newUser();
    const u2 = await newUser();
    const a = await svc.create(u1, Chain.SOLANA);
    const b = await svc.create(u2, Chain.SOLANA);
    const old = new Date(Date.now() - DAY - 60_000);
    for (const id of [a.id, b.id]) {
      await prisma.cryptoPayment.update({
        where: { id },
        // sem declaredPayer: a verificação não chama RPC
        data: {
          createdAt: old,
          submittedTxHash: 'sig-it-shared',
          submittedAt: new Date(),
          submittedBlock: BigInt(123),
          submittedNonce: 7,
        },
      });
    }
    await svc.sweep();
    expect((await load(a.id)).status).toBe(CryptoPaymentStatus.PENDING);
    expect((await load(b.id)).submittedBlock).toBe(BigInt(123));
  });

  it('usuário apagado leva junto as cobranças (onDelete: Cascade)', async () => {
    const u = await newUser();
    const p = await svc.create(u, Chain.SOLANA);
    await prisma.user.delete({ where: { id: u } });
    users.splice(users.indexOf(u), 1);
    expect(
      await prisma.cryptoPayment.findUnique({ where: { id: p.id } }),
    ).toBeNull();
  });
});
