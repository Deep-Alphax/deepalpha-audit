import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { AdminGuard } from '../../auth/guards/admin.guard';
import { RawResponse } from '../../../common/decorators/raw-response.decorator';
import { TelegramReaderService } from './telegram-reader.service';

/**
 * Leitor MTProto do Telegram — status e grupos da conta (para o admin criar
 * regras em /admin/feed). SÓ ADMIN (JwtAuthGuard + AdminGuard).
 */
@ApiTags('Tracker')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, AdminGuard)
@Controller('api/v1/tracker/admin/telegram')
export class TelegramAdminController {
  constructor(private readonly reader: TelegramReaderService) {}

  @Get('status')
  @ApiOperation({
    summary: 'Status do leitor do Telegram (conectado, conta, nº de chats)',
  })
  status() {
    return this.reader.getStatus();
  }

  @Get('chats')
  @RawResponse()
  @ApiOperation({ summary: 'Grupos/canais em que a conta do leitor está' })
  chats() {
    return this.reader.listChats();
  }
}
