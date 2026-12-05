import { ConflictException, GoneException, NotFoundException } from '@nestjs/common';
import { Plan, Role } from '@prisma/client';

import type { PrismaService } from '../../prisma/prisma.service';
import type { CacheRedisService } from '../../common/services/cache-redis.service';
import type { EntitlementsService } from '../billing/entitlements.service';
import { PLAN_CHANGED_EVENT } from '../billing/plan-events';
import { AccessInvitesService } from './access-invites.service';
import { AccessRolesService } from './access-roles.service';

const invite = {
  id: 'inv1',
  code: 'ELIXIR-ABCDEFGH',
  role: Role.ELIXIR_ALPHA,
  active: true,
  expiresAt: null,
  usedCount: 0,
  maxUses: null,
};

function setup() {
  const tx = {
    $executeRaw: jest.fn().mockResolvedValue(1),
    accessInvite: { findUnique: jest.fn() },
    user: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  };
  const prisma = {
    accessInvite: { findUnique: jest.fn().mockResolvedValue(invite) },
    user: {
      findUnique: jest.fn().mockResolvedValue({ role: Role.USER }),
      findFirst: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    $queryRaw: jest.fn(),
    $transaction: jest.fn((fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
  };
  const cache = { del: jest.fn().mockResolvedValue(undefined) };
  const events = { emit: jest.fn() };
  const entitlements = {
    accessesFor: jest.fn().mockResolvedValue(new Map()),
  };
  const roles = new AccessRolesService(
    prisma as unknown as PrismaService,
    cache as unknown as CacheRedisService,
    events as never,
    entitlements as unknown as EntitlementsService,
  );
  const invites = new AccessInvitesService(prisma as unknown as PrismaService, roles);
  return { prisma, tx, cache, events, roles, invites };
}

describe('AccessInvitesService.redeem', () => {
  it('USER vira ELIXIR_ALPHA, conta o uso e invalida o acesso em cache', async () => {
    const { invites, tx, cache, events } = setup();
    await expect(invites.redeem('u1', ' elixir-abcdefgh ')).resolves.toEqual({
      role: Role.ELIXIR_ALPHA,
      changed: true,
    });
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(tx.user.updateMany).toHaveBeenCalledWith({
      where: { id: 'u1', role: Role.USER },
      data: { role: Role.ELIXIR_ALPHA },
    });
    expect(cache.del).toHaveBeenCalledWith(['entitlement:v1:u1']);
    expect(events.emit).toHaveBeenCalledWith(PLAN_CHANGED_EVENT, { userId: 'u1' });
  });

  it('código inexistente é 404 sem ir à transação', async () => {
    const { invites, prisma } = setup();
    prisma.accessInvite.findUnique.mockResolvedValue(null);
    await expect(invites.redeem('u1', 'NOPE-123')).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('ADMIN não aceita convite (seria rebaixado)', async () => {
    const { invites, prisma } = setup();
    prisma.user.findUnique.mockResolvedValue({ role: Role.ADMIN });
    await expect(invites.redeem('a1', invite.code)).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('quem já é ELIXIR_ALPHA não gasta uso', async () => {
    const { invites, prisma, events } = setup();
    prisma.user.findUnique.mockResolvedValue({ role: Role.ELIXIR_ALPHA });
    await expect(invites.redeem('e1', invite.code)).resolves.toEqual({
      role: Role.ELIXIR_ALPHA,
      changed: false,
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('último uso levado por outra conta no meio → 410 e cargo intacto', async () => {
    const { invites, tx } = setup();
    tx.$executeRaw.mockResolvedValue(0);
    tx.accessInvite.findUnique.mockResolvedValue({ ...invite, maxUses: 1, usedCount: 1 });
    await expect(invites.redeem('u1', invite.code)).rejects.toBeInstanceOf(GoneException);
    expect(tx.user.updateMany).not.toHaveBeenCalled();
  });
});

describe('AccessRolesService', () => {
  it('ninguém muda o próprio cargo', async () => {
    const { roles } = setup();
    await expect(roles.setRole('a1', 'a1', Role.USER)).rejects.toThrow(
      "You can't change your own role.",
    );
  });

  it('lote classifica, nunca toca ADMIN e só grava quem muda', async () => {
    const { roles, prisma, events } = setup();
    prisma.$queryRaw.mockResolvedValue([
      { id: 'u1', email: 'user@x.com', role: Role.USER },
      { id: 'e1', email: 'elixir@x.com', role: Role.ELIXIR_ALPHA },
      { id: 'a1', email: 'admin@x.com', role: Role.ADMIN },
    ]);
    prisma.user.updateMany.mockResolvedValue({ count: 1 });

    const result = await roles.bulkSetRole(
      ['USER@x.com', 'elixir@x.com', 'admin@x.com', 'ghost@x.com', 'user@x.com'],
      Role.ELIXIR_ALPHA,
    );

    expect(result).toEqual({
      updated: ['user@x.com'],
      unchanged: ['elixir@x.com'],
      skippedAdmins: ['admin@x.com'],
      notFound: ['ghost@x.com'],
    });
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['u1'] }, role: { not: Role.ADMIN } },
      data: { role: Role.ELIXIR_ALPHA },
    });
    expect(events.emit).toHaveBeenCalledTimes(1);
  });

  it('lote sem mudança não grava nem emite', async () => {
    const { roles, prisma, events } = setup();
    prisma.$queryRaw.mockResolvedValue([]);
    await roles.bulkSetRole(['ghost@x.com'], Role.USER);
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('linha do admin traz o plano efetivo', async () => {
    const { prisma } = setup();
    const entitlements = {
      accessesFor: jest.fn().mockResolvedValue(new Map([['u2', { plan: Plan.PRO }]])),
    };
    const roles = new AccessRolesService(
      prisma as unknown as PrismaService,
      { del: jest.fn() } as unknown as CacheRedisService,
      { emit: jest.fn() } as never,
      entitlements as unknown as EntitlementsService,
    );
    prisma.user.findFirst.mockResolvedValue({ role: Role.USER });
    prisma.user.update.mockResolvedValue({
      id: 'u2',
      email: 'u2@x.com',
      firstName: 'A',
      lastName: 'B',
      role: Role.ELIXIR_ALPHA,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      lastLoginAt: null,
    });
    await expect(roles.setRole('a1', 'u2', Role.ELIXIR_ALPHA)).resolves.toMatchObject({
      id: 'u2',
      role: Role.ELIXIR_ALPHA,
      plan: Plan.PRO,
      lastLoginAt: null,
    });
  });
});
