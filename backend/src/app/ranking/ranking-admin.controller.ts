import { Body, Controller, Delete, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RawResponse } from '../../common/decorators/raw-response.decorator';
import { AdminGuard } from '../auth/guards/admin.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CreateRankingSeasonDto, UpdateRankingSeasonDto } from './dto/ranking.dto';
import { RankingAdminService } from './ranking-admin.service';

/** Temporadas do Deep Ranking — SÓ ADMIN (mesmo padrão da mentoria). */
@ApiTags('Ranking')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, AdminGuard)
@RawResponse()
@Controller('api/v1/ranking/admin')
export class RankingAdminController {
  constructor(private readonly admin: RankingAdminService) {}

  @Get('seasons')
  @ApiOperation({ summary: 'Todas as temporadas' })
  list() {
    return this.admin.list();
  }

  @Post('seasons')
  @ApiOperation({ summary: 'Cria uma temporada (sem sobrepor outra)' })
  create(@Body() dto: CreateRankingSeasonDto) {
    return this.admin.create(dto);
  }

  @Patch('seasons/:id')
  @ApiOperation({ summary: 'Edita uma temporada' })
  update(@Param('id') id: string, @Body() dto: UpdateRankingSeasonDto) {
    return this.admin.update(id, dto);
  }

  @Delete('seasons/:id')
  @ApiOperation({ summary: 'Apaga a temporada e a classificação (cascata)' })
  remove(@Param('id') id: string) {
    return this.admin.remove(id);
  }
}
