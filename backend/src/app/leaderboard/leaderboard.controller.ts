import { Controller, Get, Query, Request, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RawResponse } from '../../common/decorators/raw-response.decorator';
import { AllowRestricted } from '../auth/decorators/allow-restricted.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import {
  LeaderboardTradersQueryDto,
  LeaderboardWalletsQueryDto,
} from './dto/leaderboard.dto';
import { LeaderboardService } from './leaderboard.service';

/**
 * Leaderboard — leitura para qualquer usuário logado, como o índice de KOLs.
 * Endereços seguem a regra do índice: só quem tem `kolWallets` (PRO) recebe.
 *
 * `@RawResponse`: `null` carrega significado (sem base de 7 dias, sem par no
 * índice) e o interceptor de compressão o removeria.
 */
@ApiTags('Leaderboard')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@RawResponse()
// Liberado para a conta restrita: só lê a foto em memória.
@AllowRestricted()
@Controller('api/v1/leaderboard')
export class LeaderboardController {
  constructor(private readonly leaderboard: LeaderboardService) {}

  @Get()
  @ApiOperation({
    summary: 'Data da foto, contagem por nível e se as wallets estão travadas',
  })
  overview(@Request() req) {
    return this.leaderboard.overview(req.user.id);
  }

  @Get('traders')
  @ApiOperation({ summary: 'Traders da foto: filtro, ordem e página' })
  traders(@Request() req, @Query() q: LeaderboardTradersQueryDto) {
    return this.leaderboard.traders(req.user.id, q);
  }

  @Get('wallets')
  @ApiOperation({
    summary: 'Wallets da foto (travado para quem não vê carteiras)',
  })
  wallets(@Request() req, @Query() q: LeaderboardWalletsQueryDto) {
    return this.leaderboard.wallets(req.user.id, q);
  }
}
