import { NotFoundException } from '@nestjs/common';

import { PrismaService } from '../../prisma/prisma.service';
import { MentorshipService } from './mentorship.service';

/*
 * `saveProgress` com o player mandando a posição (heartbeat) e o botão
 * "Mark as completed" mandando só `completed`. Banco em memória de UMA linha.
 */

type Row = {
  positionSec: number;
  completed: boolean;
  completedAt: Date | null;
};

function makeService(durationSec = 600) {
  let row: Row | null = null;
  const prisma = {
    mentorshipLesson: {
      findFirst: jest.fn(async ({ where }) =>
        where.id === 'l1' ? { id: 'l1', durationSec } : null,
      ),
    },
    lessonProgress: {
      findUnique: jest.fn(async () => row),
      upsert: jest.fn(async ({ create, update }) => {
        row = row ? { ...row, ...update } : { ...create };
        return { positionSec: row!.positionSec, completed: row!.completed };
      }),
    },
  };
  const service = new MentorshipService(prisma as unknown as PrismaService);
  return { service, current: () => row };
}

describe('MentorshipService.saveProgress', () => {
  it('heartbeat grava a posição e calcula a %', async () => {
    const { service } = makeService(600);
    const res = await service.saveProgress('u1', 'l1', { positionSec: 150 });
    expect(res).toMatchObject({ positionSec: 150, completed: false, percent: 25 });
  });

  it('posição além do fim fica presa na duração e conclui', async () => {
    const { service, current } = makeService(600);
    const res = await service.saveProgress('u1', 'l1', { positionSec: 9999 });
    expect(res).toMatchObject({ positionSec: 600, completed: true, percent: 100 });
    expect(current()?.completedAt).toBeInstanceOf(Date);
  });

  it('"Mark as completed" (sem posição) NÃO zera onde o aluno parou', async () => {
    const { service, current } = makeService(600);
    await service.saveProgress('u1', 'l1', { positionSec: 420 });
    await service.saveProgress('u1', 'l1', { completed: true });
    expect(current()).toMatchObject({ positionSec: 420, completed: true });
  });

  it('reassistir aula concluída (só posição) NÃO a desmarca', async () => {
    const { service, current } = makeService(600);
    await service.saveProgress('u1', 'l1', { completed: true });
    const firstDone = current()?.completedAt;
    const res = await service.saveProgress('u1', 'l1', { positionSec: 30 });
    expect(res.completed).toBe(true);
    expect(current()?.completedAt).toBe(firstDone);
  });

  it('`completed: false` explícito desfaz a conclusão', async () => {
    const { service, current } = makeService(600);
    await service.saveProgress('u1', 'l1', { completed: true });
    await service.saveProgress('u1', 'l1', { completed: false });
    expect(current()).toMatchObject({ completed: false, completedAt: null });
  });

  it('aula inexistente ou despublicada → 404', async () => {
    const { service } = makeService();
    await expect(
      service.saveProgress('u1', 'nope', { positionSec: 1 }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
