import { Controller, Get, Param, Post, Query, Request, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Plan } from '@prisma/client';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PlanGuard } from '../billing/guards/plan.guard';
import { RequiresPlan } from '../billing/decorators/requires-plan.decorator';
import { WalletReaderService } from './wallet-reader.service';
import { KolQuotaService } from './kol-quota.service';

/**
 * Wallet Reader — varredura de sidewallets/copytraders (JWT).
 *
 * Controller inteiro é PRO: todo scan é sobre as carteiras de um KOL, e as
 * carteiras são justamente o que o FREE não vê (ver `KolIndexService`).
 * As leituras gastam a cota por conta, como as do índice (`KolQuotaService`).
 */
@ApiTags('Wallet Reader')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PlanGuard)
@RequiresPlan(Plan.PRO)
@Controller('api/v1/wallet-reader')
export class WalletReaderController {
  constructor(
    private readonly service: WalletReaderService,
    private readonly quota: KolQuotaService,
  ) {}

  @Get('scans')
  @ApiOperation({
    summary: 'RESUMO de todos os scans (sem as evidências) — para a listagem',
  })
  async scans(@Request() req) {
    await this.quota.consume(req.user, 'reads');
    return this.service.getScanSummaries();
  }

  @Get('scans/:kolId')
  @ApiOperation({
    summary: 'Varreduras de um KOL (uma por carteira já varrida), com evidências',
  })
  async scansOf(@Request() req, @Param('kolId') kolId: string) {
    await this.quota.consume(req.user, 'reads');
    await this.quota.consume(req.user, 'scanDetails');
    return this.service.getScansOf(kolId);
  }

  @Post('scan/:kolId')
  @ApiOperation({
    summary:
      'Pede a varredura de UMA carteira do KOL (`?wallet=`; sem ela, a ' +
      'primeira). Responde na hora: devolve o scan em cache se ainda vale, ' +
      'senão enfileira (status "queued") e o resultado chega por socket em ' +
      '`scan:update`. `?force=1` ignora o cache.',
  })
  async scan(
    @Request() req,
    @Param('kolId') kolId: string,
    @Query('wallet') wallet?: string,
    @Query('force') force?: string,
  ) {
    await this.quota.consume(req.user, 'reads');
    await this.quota.consume(req.user, 'scanRequests');
    return this.service.requestScan(kolId, wallet, force === '1' || force === 'true');
  }
}
