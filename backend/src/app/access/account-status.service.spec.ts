import { BadRequestException, NotFoundException } from '@nestjs/common';

import { AccountStatusService } from './account-status.service';

/**
 * Desativar/reativar conta (ADMIN). O que estes testes travam:
 *  - desativar grava isActive=false E passwordChangedAt (mata access e refresh
 *    antigos) e avisa o gateway para derrubar os sockets;
 *  - reativar não ressuscita sessão antiga nem emite evento;
 *  - ninguém desativa a si mesmo nem um ADMIN direto.
 */
function make(user: Record<string, unknown> | null) {
  const updates: any[] = [];
  const prisma: any = {
    user: {
      findFirst: jest.fn(async () => user),
      update: jest.fn(async (args: any) => {
        updates.push(args);
        return {};
      }),
    },
  };
  const events: any = { emit: jest.fn() };
  return { service: new AccountStatusService(prisma, events), updates, events };
}

const target = { id: 'u2', email: 'b@c.com', role: 'USER', isActive: true };

describe('AccountStatusService', () => {
  it('desativa: isActive=false, passwordChangedAt e evento de derrubar sessões', async () => {
    const { service, updates, events } = make(target);
    const out = await service.setActive('admin', 'u2', false);
    expect(out.active).toBe(false);
    expect(updates[0].data.isActive).toBe(false);
    expect(updates[0].data.passwordChangedAt).toBeInstanceOf(Date);
    expect(events.emit).toHaveBeenCalledWith('auth.sessions.revoked', { userId: 'u2', reason: 'deactivated' });
  });

  it('reativa sem mexer na data da senha e sem evento', async () => {
    const { service, updates, events } = make({ ...target, isActive: false });
    await service.setActive('admin', 'u2', true);
    expect(updates[0].data).toEqual({ isActive: true });
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('a própria conta: 400', async () => {
    const { service } = make(target);
    await expect(service.setActive('u2', 'u2', false)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('conta ADMIN não é desativada direto: 400', async () => {
    const { service, updates } = make({ ...target, role: 'ADMIN' });
    await expect(service.setActive('admin', 'u2', false)).rejects.toBeInstanceOf(BadRequestException);
    expect(updates).toHaveLength(0);
  });

  it('usuário inexistente ou excluído: 404', async () => {
    const { service } = make(null);
    await expect(service.setActive('admin', 'u9', false)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('já no estado pedido: não grava nada', async () => {
    const { service, updates, events } = make(target);
    await service.setActive('admin', 'u2', true);
    expect(updates).toHaveLength(0);
    expect(events.emit).not.toHaveBeenCalled();
  });
});
