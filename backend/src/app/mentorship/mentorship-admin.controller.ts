import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';

import { R2StorageService } from './storage/r2-storage.service';
import {
  acceptedExtensions,
  planUpload,
  UPLOAD_MAX_BYTES,
} from './storage/upload-rules';

import { RawResponse } from '../../common/decorators/raw-response.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AdminGuard } from '../auth/guards/admin.guard';
import { MentorshipAdminService } from './mentorship-admin.service';
import {
  CreateCategoryDto,
  CreateLessonDto,
  CreateMaterialDto,
  CreateModuleDto,
  CreateUploadDto,
  ReorderDto,
  UpdateCategoryDto,
  UpdateLessonDto,
  UpdateMaterialDto,
  UpdateModuleDto,
} from './dto/mentorship.dto';

/**
 * Conteúdo da mentoria — SÓ ADMIN (`JwtAuthGuard` + `AdminGuard`, mesmo padrão
 * de `kol-admin.controller.ts`). O que muda aqui aparece para todo usuário.
 */
@ApiTags('Mentorship')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, AdminGuard)
@RawResponse()
@Controller('api/v1/mentorship/admin')
export class MentorshipAdminController {
  constructor(
    private readonly admin: MentorshipAdminService,
    private readonly storage: R2StorageService,
  ) {}

  @Get('stats')
  @ApiOperation({
    summary: 'Uso da mentoria: aprendizes, conclusões por módulo e por aula',
  })
  stats() {
    return this.admin.getStats();
  }

  // ── Upload (Cloudflare R2) ──────────────────────────────────────────────

  @Get('uploads/config')
  @ApiOperation({
    summary: 'Upload ligado? Limites e extensões aceitas por tipo',
  })
  uploadsConfig() {
    return {
      enabled: this.storage.enabled,
      limits: UPLOAD_MAX_BYTES,
      accept: {
        cover: acceptedExtensions('cover'),
        material: acceptedExtensions('material'),
      },
    };
  }

  @Post('uploads')
  // Admin só, mas cada chamada emite uma credencial de escrita no bucket:
  // um teto evita que um token de admin vazado vire fábrica de URLs.
  @Throttle({ short: { limit: 30, ttl: 60_000 } })
  @ApiOperation({
    summary: 'URL assinada (5 min) para o navegador enviar o arquivo ao R2',
  })
  async createUpload(@Body() dto: CreateUploadDto) {
    if (!this.storage.enabled) {
      throw new ServiceUnavailableException(
        'File upload is not configured. Paste a link instead.',
      );
    }
    const result = planUpload(dto.kind, dto.filename, dto.size);
    if ('reason' in result) throw new BadRequestException(result.reason);
    return this.storage.presignPut(result.plan, dto.size);
  }

  @Get('categories')
  @ApiOperation({
    summary: 'Categorias com os módulos de cada uma (inclusive rascunhos)',
  })
  listCategories() {
    return this.admin.listCategories();
  }

  @Post('categories')
  @ApiOperation({ summary: 'Cria uma categoria' })
  createCategory(@Body() dto: CreateCategoryDto) {
    return this.admin.createCategory(dto);
  }

  // Antes de `categories/:id`: o Nest casa as rotas na ordem de declaração.
  @Patch('categories/reorder')
  @ApiOperation({ summary: 'Reordena as categorias (posição = índice)' })
  reorderCategories(@Body() dto: ReorderDto) {
    return this.admin.reorderCategories(dto);
  }

  @Patch('categories/:id')
  @ApiOperation({ summary: 'Edita uma categoria' })
  updateCategory(@Param('id') id: string, @Body() dto: UpdateCategoryDto) {
    return this.admin.updateCategory(id, dto);
  }

  @Delete('categories/:id')
  @ApiOperation({ summary: 'Apaga uma categoria VAZIA (409 se tiver módulos)' })
  deleteCategory(@Param('id') id: string) {
    return this.admin.deleteCategory(id);
  }

  @Patch('categories/:categoryId/modules/reorder')
  @ApiOperation({ summary: 'Reordena os módulos de uma categoria' })
  reorderModules(
    @Param('categoryId') categoryId: string,
    @Body() dto: ReorderDto,
  ) {
    return this.admin.reorderModules(categoryId, dto);
  }

  @Get('modules')
  @ApiOperation({ summary: 'Todas as trilhas, inclusive rascunhos' })
  listModules() {
    return this.admin.listModules();
  }

  @Get('modules/:id')
  @ApiOperation({ summary: 'Uma trilha com as aulas (para o editor)' })
  getModule(@Param('id') id: string) {
    return this.admin.getModule(id);
  }

  @Post('modules')
  @ApiOperation({ summary: 'Cria uma trilha' })
  createModule(@Body() dto: CreateModuleDto) {
    return this.admin.createModule(dto);
  }

  @Patch('modules/:id')
  @ApiOperation({ summary: 'Edita (ou move de categoria) uma trilha' })
  updateModule(@Param('id') id: string, @Body() dto: UpdateModuleDto) {
    return this.admin.updateModule(id, dto);
  }

  @Delete('modules/:id')
  @ApiOperation({ summary: 'Apaga a trilha, as aulas e o progresso (cascata)' })
  deleteModule(@Param('id') id: string) {
    return this.admin.deleteModule(id);
  }

  @Post('modules/:moduleId/lessons')
  @ApiOperation({ summary: 'Cria uma aula na trilha' })
  createLesson(
    @Param('moduleId') moduleId: string,
    @Body() dto: CreateLessonDto,
  ) {
    return this.admin.createLesson(moduleId, dto);
  }

  @Patch('modules/:moduleId/lessons/reorder')
  @ApiOperation({ summary: 'Reordena as aulas de uma trilha' })
  reorderLessons(@Param('moduleId') moduleId: string, @Body() dto: ReorderDto) {
    return this.admin.reorderLessons(moduleId, dto);
  }

  @Patch('lessons/:id')
  @ApiOperation({ summary: 'Edita uma aula' })
  updateLesson(@Param('id') id: string, @Body() dto: UpdateLessonDto) {
    return this.admin.updateLesson(id, dto);
  }

  @Delete('lessons/:id')
  @ApiOperation({ summary: 'Apaga a aula e o progresso dela (cascata)' })
  deleteLesson(@Param('id') id: string) {
    return this.admin.deleteLesson(id);
  }

  @Post('lessons/:lessonId/materials')
  @ApiOperation({ summary: 'Anexa um material à aula (URL já hospedada)' })
  createMaterial(
    @Param('lessonId') lessonId: string,
    @Body() dto: CreateMaterialDto,
  ) {
    return this.admin.createMaterial(lessonId, dto);
  }

  @Patch('materials/:id')
  @ApiOperation({ summary: 'Edita um material da aula' })
  updateMaterial(@Param('id') id: string, @Body() dto: UpdateMaterialDto) {
    return this.admin.updateMaterial(id, dto);
  }

  @Delete('materials/:id')
  @ApiOperation({ summary: 'Remove um material da aula' })
  deleteMaterial(@Param('id') id: string) {
    return this.admin.deleteMaterial(id);
  }
}
