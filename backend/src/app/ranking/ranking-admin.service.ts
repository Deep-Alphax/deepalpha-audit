import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateRankingSeasonDto, UpdateRankingSeasonDto } from './dto/ranking.dto';
import { overlaps } from './ranking.rules';
import { RankingService } from './ranking.service';

/** Duração máxima de uma temporada — peneira data digitada errado. */
const MAX_SEASON_MS = 366 * 24 * 60 * 60 * 1000;

/**
 * Temporadas do Deep Ranking — SÓ ADMIN. Uma temporada por vez: períodos não
 * se sobrepõem (cada call pertence a no máximo uma classificação).
 */
@Injectable()
export class RankingAdminService {
  private readonly logger = new Logger(RankingAdminService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ranking: RankingService,
  ) {}

  async list() {
    const seasons = await this.prisma.getReadClient().rankingSeason.findMany({
      orderBy: { startsAt: 'desc' },
      include: { _count: { select: { standings: true } } },
    });
    return seasons.map(({ _count, ...s }) => ({ ...s, kols: _count.standings }));
  }

  async create(dto: CreateRankingSeasonDto) {
    const data = { name: dto.name.trim(), startsAt: dto.startsAt, endsAt: dto.endsAt, prizes: dto.prizes ?? [] };
    await this.validate(data);
    const season = await this.prisma.getWriteClient().rankingSeason.create({ data });
    this.recomputeLater(season);
    return season;
  }

  async update(id: string, dto: UpdateRankingSeasonDto) {
    const current = await this.prisma.getReadClient().rankingSeason.findUnique({ where: { id } });
    if (!current) throw new NotFoundException('Season not found');
    const next = {
      name: dto.name?.trim() ?? current.name,
      startsAt: dto.startsAt ?? current.startsAt,
      endsAt: dto.endsAt ?? current.endsAt,
      prizes: dto.prizes ?? current.prizes,
    };
    await this.validate(next, id);
    const season = await this.prisma.getWriteClient().rankingSeason.update({ where: { id }, data: next });
    // Mudou o período: as calls que contam mudaram — recalcula na hora.
    if (+next.startsAt !== +current.startsAt || +next.endsAt !== +current.endsAt) {
      this.recomputeLater(season);
    }
    return season;
  }

  async remove(id: string) {
    await this.prisma
      .getWriteClient()
      .rankingSeason.delete({ where: { id } })
      .catch(() => {
        throw new NotFoundException('Season not found');
      });
    return { ok: true };
  }

  private async validate(
    s: { name: string; startsAt: Date; endsAt: Date },
    selfId?: string,
  ): Promise<void> {
    if (!s.name) throw new BadRequestException('Name is required');
    if (s.endsAt <= s.startsAt) throw new BadRequestException('The season must end after it starts');
    if (s.endsAt.getTime() - s.startsAt.getTime() > MAX_SEASON_MS) {
      throw new BadRequestException('A season can last at most one year');
    }
    const others = await this.prisma.getReadClient().rankingSeason.findMany({
      where: selfId ? { id: { not: selfId } } : {},
      select: { name: true, startsAt: true, endsAt: true },
    });
    const clash = others.find((o) => overlaps(o, s));
    if (clash) throw new BadRequestException(`Overlaps with "${clash.name}"`);
  }

  /** Fora da requisição: o admin não espera o recálculo (pode levar segundos). */
  private recomputeLater(season: { id: string; startsAt: Date; endsAt: Date }): void {
    if (season.startsAt > new Date()) return;
    void this.ranking
      .recompute(season)
      .catch((e) => this.logger.warn(`Recálculo da temporada ${season.id}: ${e?.message}`));
  }
}
