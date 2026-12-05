import { ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import { MentorshipAdminService } from './mentorship-admin.service';

/*
 * Regras do nível Categoria → Módulo. Banco em memória mínimo: só as tabelas e
 * os filtros que o serviço usa nestes caminhos.
 */

type Category = { id: string; title: string; position: number };
type Module = { id: string; categoryId: string; slug: string; position: number };

function makeService() {
  const db = {
    categories: [] as Category[],
    modules: [] as Module[],
  };

  const byWhere = (m: Module, where: Record<string, any> = {}) =>
    (where.categoryId === undefined || m.categoryId === where.categoryId) &&
    (where.id?.in === undefined || where.id.in.includes(m.id));

  const lastByPosition = <T extends { position: number }>(rows: T[]) =>
    [...rows].sort((a, b) => b.position - a.position)[0] ?? null;

  const prisma = {
    mentorshipCategory: {
      findUnique: jest.fn(async ({ where }) =>
        db.categories.find((c) => c.id === where.id) ?? null,
      ),
      findFirst: jest.fn(async () => lastByPosition(db.categories)),
      findMany: jest.fn(async ({ where }) =>
        db.categories.filter((c) => where.id.in.includes(c.id)),
      ),
      create: jest.fn(async ({ data }) => {
        const row = { id: `c${db.categories.length + 1}`, ...data };
        db.categories.push(row);
        return row;
      }),
      update: jest.fn(async ({ where, data }) => {
        const row = db.categories.find((c) => c.id === where.id)!;
        Object.assign(row, data);
        return row;
      }),
      delete: jest.fn(async ({ where }) => {
        // Imita a FK `Restrict`: módulo apontando para a categoria → P2003.
        if (db.modules.some((m) => m.categoryId === where.id)) {
          throw new Prisma.PrismaClientKnownRequestError('fk', {
            code: 'P2003',
            clientVersion: 'test',
          });
        }
        db.categories = db.categories.filter((c) => c.id !== where.id);
      }),
    },
    mentorshipModule: {
      findUnique: jest.fn(async ({ where }) =>
        db.modules.find((m) => m.id === where.id) ?? null,
      ),
      findFirst: jest.fn(async ({ where }) =>
        lastByPosition(db.modules.filter((m) => byWhere(m, where))),
      ),
      findMany: jest.fn(async ({ where }) =>
        db.modules.filter((m) => byWhere(m, where)),
      ),
      count: jest.fn(
        async ({ where }) => db.modules.filter((m) => byWhere(m, where)).length,
      ),
      create: jest.fn(async ({ data }) => {
        const row = { id: `m${db.modules.length + 1}`, ...data };
        db.modules.push(row);
        return row;
      }),
      update: jest.fn(async ({ where, data }) => {
        const row = db.modules.find((m) => m.id === where.id)!;
        Object.assign(row, data);
        return row;
      }),
    },
    $transaction: jest.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
  };

  const service = new MentorshipAdminService(
    prisma as unknown as PrismaService,
  );
  return { service, db, prisma };
}

describe('MentorshipAdminService — episódio segue a ordem', () => {
  type Lesson = {
    id: string;
    moduleId: string;
    position: number;
    episode: number;
    createdAt: Date;
  };

  function makeLessonsService(rows: Omit<Lesson, 'createdAt'>[]) {
    let lessons: Lesson[] = rows.map((r, i) => ({
      ...r,
      createdAt: new Date(2026, 0, 1, 0, 0, i),
    }));
    const prisma = {
      mentorshipModule: {
        findUnique: jest.fn(async () => ({ id: 'm1' })),
      },
      mentorshipLesson: {
        findUnique: jest.fn(
          async ({ where }) => lessons.find((l) => l.id === where.id) ?? null,
        ),
        findUniqueOrThrow: jest.fn(
          async ({ where }) => lessons.find((l) => l.id === where.id)!,
        ),
        findFirst: jest.fn(
          async () =>
            [...lessons].sort((a, b) => b.position - a.position)[0] ?? null,
        ),
        findMany: jest.fn(async ({ where }) =>
          lessons
            .filter((l) => l.moduleId === where.moduleId)
            .filter((l) => !where.id?.in || where.id.in.includes(l.id))
            .sort(
              (a, b) =>
                a.position - b.position ||
                a.createdAt.getTime() - b.createdAt.getTime(),
            ),
        ),
        create: jest.fn(async ({ data }) => {
          const row = {
            id: 'new',
            episode: data.episode ?? 99,
            createdAt: new Date(2027, 0, 1),
            ...data,
          };
          lessons.push(row);
          return row;
        }),
        update: jest.fn(async ({ where, data }) => {
          const row = lessons.find((l) => l.id === where.id)!;
          Object.assign(row, data);
          return row;
        }),
        delete: jest.fn(async ({ where }) => {
          lessons = lessons.filter((l) => l.id !== where.id);
        }),
      },
      $transaction: jest.fn(async (ops: Promise<unknown>[]) =>
        Promise.all(ops),
      ),
    };
    const service = new MentorshipAdminService(
      prisma as unknown as PrismaService,
    );
    const episodes = () =>
      Object.fromEntries(
        [...lessons]
          .sort((a, b) => a.position - b.position)
          .map((l) => [l.id, l.episode]),
      );
    return { service, episodes };
  }

  const three = () => [
    { id: 'a', moduleId: 'm1', position: 0, episode: 1 },
    { id: 'b', moduleId: 'm1', position: 1, episode: 2 },
    { id: 'c', moduleId: 'm1', position: 2, episode: 3 },
  ];

  it('reordenar renumera: quem vai para o topo vira EP 01', async () => {
    const { service, episodes } = makeLessonsService(three());
    await service.reorderLessons('m1', { ids: ['c', 'a', 'b'] });
    expect(episodes()).toEqual({ c: 1, a: 2, b: 3 });
  });

  it('apagar fecha o buraco (sem "01, 03")', async () => {
    const { service, episodes } = makeLessonsService(three());
    await service.deleteLesson('b');
    expect(episodes()).toEqual({ a: 1, c: 2 });
  });

  it('aula nova ganha o próximo episódio, ignorando o número enviado', async () => {
    const { service } = makeLessonsService(three());
    const created = await service.createLesson('m1', {
      title: 'Nova',
      episode: 42,
    });
    expect(created).toMatchObject({ position: 3, episode: 4 });
  });
});

describe('MentorshipAdminService — categorias', () => {
  it('cria módulo no fim da PRÓPRIA categoria', async () => {
    const { service, db } = makeService();
    db.categories.push(
      { id: 'a', title: 'A', position: 0 },
      { id: 'b', title: 'B', position: 1 },
    );
    db.modules.push({ id: 'x', categoryId: 'a', slug: 'x', position: 7 });

    const created = await service.createModule({
      categoryId: 'b',
      slug: 'novo',
      title: 'Novo',
    });

    // A posição 7 da categoria "a" não conta para a "b".
    expect(created).toMatchObject({ categoryId: 'b', position: 0 });
  });

  it('recusa módulo em categoria inexistente', async () => {
    const { service } = makeService();
    await expect(
      service.createModule({ categoryId: 'nope', slug: 's', title: 'T' }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('mover de categoria põe o módulo no fim da categoria nova', async () => {
    const { service, db } = makeService();
    db.categories.push(
      { id: 'a', title: 'A', position: 0 },
      { id: 'b', title: 'B', position: 1 },
    );
    db.modules.push(
      { id: 'm1', categoryId: 'a', slug: 'm1', position: 0 },
      { id: 'm2', categoryId: 'b', slug: 'm2', position: 0 },
      { id: 'm3', categoryId: 'b', slug: 'm3', position: 1 },
    );

    const moved = await service.updateModule('m1', { categoryId: 'b' });

    expect(moved).toMatchObject({ categoryId: 'b', position: 2 });
  });

  it('editar sem trocar a categoria mantém a posição', async () => {
    const { service, db } = makeService();
    db.categories.push({ id: 'a', title: 'A', position: 0 });
    db.modules.push({ id: 'm1', categoryId: 'a', slug: 'm1', position: 3 });

    const saved = await service.updateModule('m1', {
      categoryId: 'a',
      title: 'Outro',
    });

    expect(saved).toMatchObject({ position: 3, title: 'Outro' });
  });

  it('não apaga categoria com módulos (409) e não toca no banco', async () => {
    const { service, db, prisma } = makeService();
    db.categories.push({ id: 'a', title: 'A', position: 0 });
    db.modules.push({ id: 'm1', categoryId: 'a', slug: 'm1', position: 0 });

    await expect(service.deleteCategory('a')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(prisma.mentorshipCategory.delete).not.toHaveBeenCalled();
    expect(db.categories).toHaveLength(1);
  });

  it('corrida: FK Restrict no delete vira 409, não 500', async () => {
    const { service, db, prisma } = makeService();
    db.categories.push({ id: 'a', title: 'A', position: 0 });
    // A contagem diz "vazia", mas um módulo entra antes do delete.
    prisma.mentorshipModule.count.mockImplementationOnce(async () => {
      db.modules.push({ id: 'm1', categoryId: 'a', slug: 'm1', position: 0 });
      return 0;
    });

    await expect(service.deleteCategory('a')).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('apaga categoria vazia', async () => {
    const { service, db } = makeService();
    db.categories.push({ id: 'a', title: 'A', position: 0 });

    await expect(service.deleteCategory('a')).resolves.toEqual({
      deleted: true,
    });
    expect(db.categories).toHaveLength(0);
  });

  it('reordenar módulos ignora ids de OUTRA categoria', async () => {
    const { service, db } = makeService();
    db.categories.push(
      { id: 'a', title: 'A', position: 0 },
      { id: 'b', title: 'B', position: 1 },
    );
    db.modules.push(
      { id: 'm1', categoryId: 'a', slug: 'm1', position: 0 },
      { id: 'm2', categoryId: 'a', slug: 'm2', position: 1 },
      { id: 'intruso', categoryId: 'b', slug: 'i', position: 5 },
    );

    const res = await service.reorderModules('a', {
      ids: ['m2', 'intruso', 'm1'],
    });

    expect(res).toEqual({ reordered: 2 });
    const pos = Object.fromEntries(db.modules.map((m) => [m.id, m.position]));
    expect(pos).toEqual({ m2: 0, m1: 1, intruso: 5 });
  });

  it('nova categoria nasce no fim e já com lista de módulos vazia', async () => {
    const { service, db } = makeService();
    db.categories.push({ id: 'a', title: 'A', position: 4 });

    const created = await service.createCategory({ title: 'Trading' });

    expect(created).toMatchObject({ title: 'Trading', position: 5, modules: [] });
  });
});
