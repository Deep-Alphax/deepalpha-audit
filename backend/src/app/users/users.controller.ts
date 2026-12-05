import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Req,
  Res,
  NotFoundException,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
} from '@nestjs/swagger';
import { UsersService } from './users.service';
import { SetRoleDto } from './dto/set-role.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AdminGuard } from '../auth/guards/admin.guard';
import { AccessRolesService } from '../access/access-roles.service';

/**
 * Endpoints de usuário. Por ora só serve o avatar re-hospedado (público — a foto
 * de perfil não é secreta; é o que apareceria num `<img>`). Escopado por id (cuid,
 * não enumerável na prática).
 */
@ApiTags('Users')
@Controller('api/v1/users')
export class UsersController {
  constructor(
    private readonly users: UsersService,
    private readonly roles: AccessRolesService,
  ) {}

  @Get(':id/avatar')
  @ApiOperation({
    summary: 'Avatar re-hospedado do usuário (imagem webp). Público.',
  })
  @ApiResponse({ status: 200, description: 'Imagem do avatar' })
  @ApiResponse({ status: 404, description: 'Usuário sem avatar armazenado' })
  async avatar(@Param('id') id: string, @Res() res: Response): Promise<void> {
    const avatar = await this.users.getAvatar(id);
    if (!avatar) throw new NotFoundException('Avatar not found');

    res.setHeader('Content-Type', avatar.mime);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.setHeader('Content-Length', String(avatar.data.length));
    res.end(avatar.data);
  }

  @Post('set-role')
  @UseGuards(JwtAuthGuard, AdminGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Define a role de um usuário pelo email (ADMIN)' })
  @ApiResponse({
    status: 200,
    description: 'Usuário atualizado (id, email, role)',
  })
  @ApiResponse({ status: 404, description: 'User not found' })
  setRole(@Req() req: Request & { user: { id: string } }, @Body() dto: SetRoleDto) {
    // Pelo `AccessRolesService`: invalida o acesso em cache e troca a sala do
    // socket na hora (antes, o cargo novo levava até 30 s para valer).
    return this.roles.setRoleByEmail(req.user.id, dto.email, dto.role);
  }
}
