import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Plan, Role } from '@prisma/client';

import type { Access } from '../../billing/entitlement';
import type { EntitlementsService } from '../../billing/entitlements.service';
import { ALLOW_RESTRICTED } from '../decorators/allow-restricted.decorator';
import { JwtAuthGuard } from './jwt-auth.guard';

/*
 * A autenticação em si (passport) não é o que se testa aqui: o `canActivate`
 * do AuthGuard pai é trocado por um stub que já popula `request.user`.
 */
const parentProto = Object.getPrototypeOf(JwtAuthGuard.prototype) as {
  canActivate: (ctx: ExecutionContext) => Promise<boolean>;
};

function contextFor(user: { id: string; role: Role } | undefined, allowed: boolean) {
  class Ctrl {
    handler() {}
  }
  if (allowed) Reflect.defineMetadata(ALLOW_RESTRICTED, true, Ctrl);
  const request = { user };
  return {
    switchToHttp: () => ({ getRequest: () => request }),
    getHandler: () => Ctrl.prototype.handler,
    getClass: () => Ctrl,
  } as unknown as ExecutionContext;
}

function access(partial: Partial<Access>): Access {
  return {
    role: Role.ELIXIR_ALPHA,
    plan: Plan.FREE,
    restricted: true,
    mentorship: true,
    ...partial,
  };
}

describe('JwtAuthGuard — restrição do cargo Elixir Alpha', () => {
  let accessFor: jest.Mock;
  let guard: JwtAuthGuard;

  beforeEach(() => {
    jest.spyOn(parentProto, 'canActivate').mockResolvedValue(true);
    accessFor = jest.fn();
    guard = new JwtAuthGuard(new Reflector(), {
      accessFor,
    } as unknown as EntitlementsService);
  });

  afterEach(() => jest.restoreAllMocks());

  it('USER passa sem consultar o acesso (sem custo extra por request)', async () => {
    await expect(
      guard.canActivate(contextFor({ id: 'u1', role: Role.USER }, false)),
    ).resolves.toBe(true);
    expect(accessFor).not.toHaveBeenCalled();
  });

  it('ELIXIR_ALPHA sem PRO é recusado fora da allowlist com ACCESS_RESTRICTED', async () => {
    accessFor.mockResolvedValue(access({}));
    const err = await guard
      .canActivate(contextFor({ id: 'e1', role: Role.ELIXIR_ALPHA }, false))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      code: 'ACCESS_RESTRICTED',
    });
  });

  it('ELIXIR_ALPHA passa em rota marcada com @AllowRestricted', async () => {
    await expect(
      guard.canActivate(contextFor({ id: 'e1', role: Role.ELIXIR_ALPHA }, true)),
    ).resolves.toBe(true);
    expect(accessFor).not.toHaveBeenCalled();
  });

  it('ELIXIR_ALPHA com PRO ativo passa em qualquer rota', async () => {
    accessFor.mockResolvedValue(access({ plan: Plan.PRO, restricted: false }));
    await expect(
      guard.canActivate(contextFor({ id: 'e1', role: Role.ELIXIR_ALPHA }, false)),
    ).resolves.toBe(true);
  });

  it('falha de autenticação não chega à checagem de cargo', async () => {
    jest.spyOn(parentProto, 'canActivate').mockResolvedValue(false);
    await expect(
      guard.canActivate(contextFor({ id: 'e1', role: Role.ELIXIR_ALPHA }, false)),
    ).resolves.toBe(false);
    expect(accessFor).not.toHaveBeenCalled();
  });
});
