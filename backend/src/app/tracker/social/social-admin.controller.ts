import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { AdminGuard } from '../../auth/guards/admin.guard';
import { RawResponse } from '../../../common/decorators/raw-response.decorator';
import { PumpCalloutsService } from './pump-callouts.service';
import { FomoFeedService } from './fomo-feed.service';

/** Status das fontes sociais do Tracker (pump.fun, FOMO). SÓ ADMIN. */
@ApiTags('Tracker')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, AdminGuard)
@RawResponse()
@Controller('api/v1/tracker/admin/social')
export class SocialAdminController {
  constructor(
    private readonly pump: PumpCalloutsService,
    private readonly fomo: FomoFeedService,
  ) {}

  @Get('status')
  @ApiOperation({ summary: 'Callouts da pump.fun e feed do FOMO (ligado, ritmo, contagens)' })
  status() {
    return { pump: this.pump.getStatus(), fomo: this.fomo.getStatus() };
  }
}
