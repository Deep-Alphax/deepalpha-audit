import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  CreateCategoryDto,
  CreateLessonDto,
  CreateMaterialDto,
  CreateModuleDto,
  ReorderDto,
  UpdateCategoryDto,
  UpdateLessonDto,
  UpdateMaterialDto,
  UpdateModuleDto,
} from './dto/mentorship.dto';

/** Código do Postgres para violação de UNIQUE (aqui: `slug`). */
const UNIQUE_VIOLATION = 'P2002';
/** Violação de FK: apagar categoria que ganhou módulo no meio do caminho. */
const FK_VIOLATION = 'P2003';

/** Ordem de leitura dos módulos: seção (categoria) primeiro, depois a posição nela. */
const MODULE_ORDER: Prisma.MentorshipModuleOrderByWithRelationInput[] = [
  { category: { position: 'asc' } },
  { category: { createdAt: 'asc' } },
  { position: 'asc' },
  { createdAt: 'asc' },
];

/**
 * CRUD do conteúdo da mentoria — SÓ ADMIN. O que muda aqui muda a tela de todo
 * mundo, então fica separado de `MentorshipService`, que é a leitura do usuário.
 *
 * A ordenação é `position` inteira, atribuída pelo índice na lista enviada. Não
 * usamos "position = max+1" no create porque a tela de admin arrasta e solta: a
 * ordem final vem inteira numa chamada só, dentro de uma transação.
 */
@Injectable()
export class MentorshipAdminService {
  constructor(private readonly prisma: PrismaService) {}

  // ── Categorias ──────────────────────────────────────────────────────────

  /**
   * Árvore do admin: categorias, cada uma com os módulos dela e a contagem de
   * aulas. Inclui rascunhos. Um `findMany` com `include` (o Prisma resolve uma
   * consulta por nível, não uma por categoria): sem N+1.
   */
  async listCategories() {
    const categories = await this.prisma.mentorshipCategory.findMany({
      orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
      include: {
        modules: {
          orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
          include: { _count: { select: { lessons: true } } },
        },
      },
    });
    return categories.map(({ modules, ...c }) => ({
      ...c,
      modules: modules.map(({ _count, ...m }) => ({
        ...m,
        lessonCount: _count.lessons,
      })),
    }));
  }

  async createCategory(dto: CreateCategoryDto) {
    const last = await this.prisma.mentorshipCategory.findFirst({
      orderBy: { position: 'desc' },
      select: { position: true },
    });
    const category = await this.prisma.mentorshipCategory.create({
      data: { ...dto, position: (last?.position ?? -1) + 1 },
    });
    return { ...category, modules: [] };
  }

  async updateCategory(id: string, dto: UpdateCategoryDto) {
    await this.assertCategoryExists(id);
    return this.prisma.mentorshipCategory.update({ where: { id }, data: dto });
  }

  /**
   * Só apaga categoria VAZIA. Com módulos, 409: o admin move ou apaga os
   * módulos antes. A FK é `Restrict`, então até uma corrida (módulo criado
   * entre a contagem e o delete) termina em 409, nunca em cascata.
   */
  async deleteCategory(id: string) {
    await this.assertCategoryExists(id);
    const modules = await this.prisma.mentorshipModule.count({
      where: { categoryId: id },
    });
    if (modules > 0) throw this.categoryNotEmpty(modules);
    try {
      await this.prisma.mentorshipCategory.delete({ where: { id } });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === FK_VIOLATION
      ) {
        throw this.categoryNotEmpty();
      }
      throw error;
    }
    return { deleted: true };
  }

  /** Reordena as seções. Mesma regra (e transação) do `reorderModules`. */
  async reorderCategories({ ids }: ReorderDto) {
    const known = await this.prisma.mentorshipCategory.findMany({
      where: { id: { in: ids } },
      select: { id: true },
    });
    const valid = new Set(known.map((c) => c.id));
    const ordered = ids.filter((id) => valid.has(id));

    await this.prisma.$transaction(
      ordered.map((id, position) =>
        this.prisma.mentorshipCategory.update({
          where: { id },
          data: { position },
        }),
      ),
    );
    return { reordered: ordered.length };
  }

  // ── Módulos ─────────────────────────────────────────────────────────────

  /** Trilhas com a contagem de aulas — inclui rascunhos (só o admin vê). */
  async listModules() {
    const modules = await this.prisma.mentorshipModule.findMany({
      orderBy: MODULE_ORDER,
      include: { _count: { select: { lessons: true } } },
    });
    return modules.map(({ _count, ...m }) => ({
      ...m,
      lessonCount: _count.lessons,
    }));
  }

  /** Uma trilha com as aulas — é o que o editor do admin abre. */
  async getModule(id: string) {
    const module = await this.prisma.mentorshipModule.findUnique({
      where: { id },
      include: {
        lessons: {
          orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
          // O editor do admin gerencia os anexos junto da aula, então
          // eles vêm no MESMO GET (JOIN) — não numa rota por aula.
          include: {
            materials: {
              orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
            },
          },
        },
      },
    });
    if (!module) throw new NotFoundException('Track not found.');
    return module;
  }

  async createModule(dto: CreateModuleDto) {
    await this.assertCategoryExists(dto.categoryId);
    // Nasce no fim da categoria; a ordem definitiva vem do `reorderModules`.
    const position = await this.nextModulePosition(dto.categoryId);
    try {
      return await this.prisma.mentorshipModule.create({
        data: { ...dto, position },
      });
    } catch (error) {
      throw this.translateSlugConflict(error, dto.slug);
    }
  }

  async updateModule(id: string, dto: UpdateModuleDto) {
    const current = await this.prisma.mentorshipModule.findUnique({
      where: { id },
      select: { categoryId: true },
    });
    if (!current) throw new NotFoundException('Track not found.');

    // Trocar de categoria = mover: o módulo entra no FIM da categoria nova, em
    // vez de herdar uma posição que lá já pode estar ocupada.
    const data: Prisma.MentorshipModuleUncheckedUpdateInput = { ...dto };
    if (dto.categoryId && dto.categoryId !== current.categoryId) {
      await this.assertCategoryExists(dto.categoryId);
      data.position = await this.nextModulePosition(dto.categoryId);
    }

    try {
      return await this.prisma.mentorshipModule.update({
        where: { id },
        data,
      });
    } catch (error) {
      throw this.translateSlugConflict(error, dto.slug);
    }
  }

  /**
   * Apaga a trilha e, por cascata, as aulas e o progresso delas. É destrutivo
   * de propósito: diferente do preset de KOLs, nada externo referencia estes
   * ids sem FK, então não há linha órfã a preservar.
   */
  async deleteModule(id: string) {
    await this.assertModuleExists(id);
    await this.prisma.mentorshipModule.delete({ where: { id } });
    return { deleted: true };
  }

  async createLesson(moduleId: string, dto: CreateLessonDto) {
    await this.assertModuleExists(moduleId);
    const last = await this.prisma.mentorshipLesson.findFirst({
      where: { moduleId },
      orderBy: { position: 'desc' },
      select: { position: true },
    });
    const created = await this.prisma.mentorshipLesson.create({
      data: { ...dto, moduleId, position: (last?.position ?? -1) + 1 },
    });
    // Episódio segue a ORDEM (decisão de 2026-11-22): o número que o admin
    // mandou, se mandou, é ignorado em favor da posição real na esteira.
    await this.renumberEpisodes(moduleId);
    return this.prisma.mentorshipLesson.findUniqueOrThrow({
      where: { id: created.id },
    });
  }

  async updateLesson(id: string, dto: UpdateLessonDto) {
    await this.assertLessonExists(id);
    return this.prisma.mentorshipLesson.update({ where: { id }, data: dto });
  }

  async deleteLesson(id: string) {
    const lesson = await this.prisma.mentorshipLesson.findUnique({
      where: { id },
      select: { moduleId: true },
    });
    if (!lesson) throw new NotFoundException('Lesson not found.');
    await this.prisma.mentorshipLesson.delete({ where: { id } });
    // Fecha o buraco: sem isso, apagar o EP 02 deixaria a esteira "01, 03".
    await this.renumberEpisodes(lesson.moduleId);
    return { deleted: true };
  }

  /**
   * Episódio = posição + 1, na ordem atual da trilha. Uma transação com um
   * UPDATE por aula: trilha tem dezenas de aulas, não milhares, e reescrever
   * só as que mudaram mantém a operação idempotente.
   */
  private async renumberEpisodes(moduleId: string) {
    const lessons = await this.prisma.mentorshipLesson.findMany({
      where: { moduleId },
      orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
      select: { id: true, position: true, episode: true },
    });
    const updates = lessons
      .map((l, i) => ({ ...l, next: i + 1, nextPosition: i }))
      .filter((l) => l.episode !== l.next || l.position !== l.nextPosition)
      .map((l) =>
        this.prisma.mentorshipLesson.update({
          where: { id: l.id },
          data: { episode: l.next, position: l.nextPosition },
        }),
      );
    if (updates.length) await this.prisma.$transaction(updates);
  }

  /**
   * Reordena as trilhas DENTRO de uma categoria: a posição de cada id vira o
   * índice na lista.
   *
   * Numa transação porque uma ordem parcialmente aplicada é pior que nenhuma —
   * a tela ficaria com duas trilhas na mesma posição até alguém arrastar de
   * novo. Ids desconhecidos (ou de outra categoria) são ignorados em vez de
   * derrubar a chamada: a lista do admin pode estar um passo atrás de uma
   * exclusão feita em outra aba.
   */
  async reorderModules(categoryId: string, { ids }: ReorderDto) {
    await this.assertCategoryExists(categoryId);
    const known = await this.prisma.mentorshipModule.findMany({
      // Filtro por categoria: reordenar não pode puxar módulo de outra seção.
      where: { id: { in: ids }, categoryId },
      select: { id: true },
    });
    const valid = new Set(known.map((m) => m.id));
    const ordered = ids.filter((id) => valid.has(id));

    await this.prisma.$transaction(
      ordered.map((id, position) =>
        this.prisma.mentorshipModule.update({
          where: { id },
          data: { position },
        }),
      ),
    );
    return { reordered: ordered.length };
  }

  /** Reordena as aulas DENTRO de uma trilha. Mesma regra do `reorderModules`. */
  async reorderLessons(moduleId: string, { ids }: ReorderDto) {
    await this.assertModuleExists(moduleId);
    const known = await this.prisma.mentorshipLesson.findMany({
      // O filtro por `moduleId` é o que impede mover para cá a aula de outra
      // trilha só mandando o id dela no corpo.
      where: { id: { in: ids }, moduleId },
      select: { id: true },
    });
    const valid = new Set(known.map((l) => l.id));
    const ordered = ids.filter((id) => valid.has(id));

    await this.prisma.$transaction(
      ordered.map((id, position) =>
        this.prisma.mentorshipLesson.update({
          where: { id },
          // Episódio acompanha a ordem: mover o EP 05 para o topo o torna EP 01.
          data: { position, episode: position + 1 },
        }),
      ),
    );
    // Aula que ficou de fora da lista (admin defasado, aula criada em outra
    // aba) pode colidir com as posições recém-gravadas: a renumeração fecha
    // isso. Quando tudo já bate, ela só lê e não grava nada.
    await this.renumberEpisodes(moduleId);
    return { reordered: ordered.length };
  }

  // ── Métricas ────────────────────────────────────────────────────────────

  /**
   * Uso da mentoria para a tela de admin: o que está sendo feito, por módulo e
   * por aula.
   *
   * QUATRO queries fixas, nenhuma por linha. As três agregações são SQL cru
   * porque `COUNT(DISTINCT ...)` e `FILTER (WHERE ...)` não existem no
   * `groupBy` do Prisma — fazer isso no JS exigiria carregar a tabela inteira
   * de progresso na memória, que é exatamente o que cresce com a base.
   *
   * Sem parâmetro de usuário em nenhuma delas (as datas são literais do SQL),
   * então não há superfície de injeção.
   */
  async getStats() {
    const modules = await this.prisma.mentorshipModule.findMany({
      orderBy: MODULE_ORDER,
      include: {
        lessons: { orderBy: [{ position: 'asc' }, { createdAt: 'asc' }] },
      },
    });

    const [totalsRow] = await this.prisma.$queryRaw<
      {
        learners: bigint;
        started: bigint;
        completed: bigint;
        active30d: bigint;
      }[]
    >`
      SELECT COUNT(DISTINCT "userId")                                        AS learners,
             COUNT(*)                                                          AS started,
             COUNT(*) FILTER (WHERE completed)                                 AS completed,
             COUNT(DISTINCT "userId") FILTER (
               WHERE "updatedAt" >= NOW() - INTERVAL '30 days'
             )                                                                 AS active30d
      FROM "LessonProgress"
    `;

    const perModule = await this.prisma.$queryRaw<
      { moduleId: string; learners: bigint; completions: bigint }[]
    >`
      SELECT l."moduleId"                        AS "moduleId",
             COUNT(DISTINCT p."userId")          AS learners,
             COUNT(*) FILTER (WHERE p.completed)  AS completions
      FROM "LessonProgress" p
      JOIN "MentorshipLesson" l ON l.id = p."lessonId"
      GROUP BY l."moduleId"
    `;

    const perLesson = await this.prisma.$queryRaw<
      { lessonId: string; started: bigint; completed: bigint }[]
    >`
      SELECT "lessonId"                        AS "lessonId",
             COUNT(*)                            AS started,
             COUNT(*) FILTER (WHERE completed)   AS completed
      FROM "LessonProgress"
      GROUP BY "lessonId"
    `;

    const byModule = new Map(perModule.map((r) => [r.moduleId, r]));
    const byLesson = new Map(perLesson.map((r) => [r.lessonId, r]));
    // COUNT do Postgres chega como BigInt; JSON não serializa BigInt.
    const n = (v: bigint | undefined) => (v === undefined ? 0 : Number(v));

    return {
      totals: {
        learners: n(totalsRow?.learners),
        lessonsStarted: n(totalsRow?.started),
        lessonsCompleted: n(totalsRow?.completed),
        activeLast30d: n(totalsRow?.active30d),
      },
      modules: modules.map((m) => {
        const agg = byModule.get(m.id);
        const learners = n(agg?.learners);
        const completions = n(agg?.completions);
        // Denominador = o que ESTES alunos teriam de concluir para fechar o
        // módulo. Sem aluno ou sem aula o resultado é 0, não NaN.
        const possible = learners * m.lessons.length;
        return {
          id: m.id,
          title: m.title,
          label: m.label,
          published: m.published,
          lessonCount: m.lessons.length,
          learners,
          completions,
          completionRate:
            possible > 0 ? Math.round((completions / possible) * 100) : 0,
          lessons: m.lessons.map((l) => {
            const la = byLesson.get(l.id);
            const started = n(la?.started);
            const completed = n(la?.completed);
            return {
              id: l.id,
              title: l.title,
              episode: l.episode,
              published: l.published,
              started,
              completed,
              // Dos que ABRIRAM a aula, quantos terminaram. Responde
              // "esta aula trava o aluno?", que a contagem crua não responde.
              completionRate:
                started > 0 ? Math.round((completed / started) * 100) : 0,
            };
          }),
        };
      }),
    };
  }

  // ── Materiais da aula ───────────────────────────────────────────────────
  //
  // Sem rota de `reorder` dedicada (ao contrário de módulos e aulas): a lista
  // de anexos de uma aula tem punhado de itens, e `position` no PATCH já
  // resolve. Uma transação de reordenação aqui seria superfície sem uso.

  async createMaterial(lessonId: string, dto: CreateMaterialDto) {
    await this.assertLessonExists(lessonId);
    // Nasce no fim da lista quando o admin não diz a posição.
    const last = await this.prisma.mentorshipMaterial.findFirst({
      where: { lessonId },
      orderBy: { position: 'desc' },
      select: { position: true },
    });
    return this.prisma.mentorshipMaterial.create({
      data: {
        ...dto,
        lessonId,
        position: dto.position ?? (last?.position ?? -1) + 1,
      },
    });
  }

  async updateMaterial(id: string, dto: UpdateMaterialDto) {
    await this.assertMaterialExists(id);
    return this.prisma.mentorshipMaterial.update({ where: { id }, data: dto });
  }

  async deleteMaterial(id: string) {
    await this.assertMaterialExists(id);
    await this.prisma.mentorshipMaterial.delete({ where: { id } });
    return { ok: true };
  }

  private async assertMaterialExists(id: string) {
    const found = await this.prisma.mentorshipMaterial.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!found) throw new NotFoundException('Material not found.');
  }

  private async assertCategoryExists(id: string) {
    const found = await this.prisma.mentorshipCategory.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!found) throw new NotFoundException('Category not found.');
  }

  /** Próxima posição livre no fim de uma categoria. */
  private async nextModulePosition(categoryId: string): Promise<number> {
    const last = await this.prisma.mentorshipModule.findFirst({
      where: { categoryId },
      orderBy: { position: 'desc' },
      select: { position: true },
    });
    return (last?.position ?? -1) + 1;
  }

  private categoryNotEmpty(modules?: number) {
    const what =
      modules === undefined
        ? 'modules'
        : `${modules} ${modules === 1 ? 'module' : 'modules'}`;
    return new ConflictException(
      `This category still has ${what}. Move or delete them first.`,
    );
  }

  private async assertModuleExists(id: string) {
    const found = await this.prisma.mentorshipModule.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!found) throw new NotFoundException('Track not found.');
  }

  private async assertLessonExists(id: string) {
    const found = await this.prisma.mentorshipLesson.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!found) throw new NotFoundException('Lesson not found.');
  }

  /**
   * Slug duplicado é erro do usuário do admin, não falha interna: vira 409 com
   * texto acionável em vez do 500 genérico que o P2002 cru produziria.
   */
  private translateSlugConflict(error: unknown, slug?: string): unknown {
    const isUnique =
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === UNIQUE_VIOLATION;
    if (!isUnique) return error;
    return new ConflictException(
      `A track with the slug "${slug ?? ''}" already exists.`,
    );
  }
}
