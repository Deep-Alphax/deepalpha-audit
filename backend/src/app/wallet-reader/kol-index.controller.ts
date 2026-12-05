import {
  Body,
  Controller,
  Delete,
  Get,
  Logger,
  Param,
  Patch,
  Post,
  Query,
  Request,
  UnprocessableEntityException,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';

import { RawResponse } from '../../common/decorators/raw-response.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { KolIndexService } from './kol-index.service';
import { KolQuotaService, walletsPerSelection } from './kol-quota.service';
import {
  CreateKolCustomDto,
  ImportKolBackupDto,
  KolQueryDto,
  RenameKolSquadDto,
  UpdateKolOverrideDto,
} from './dto/kol.dto';
import { AllowRestricted } from '../auth/decorators/allow-restricted.decorator';

/**
 * KOL Index do usuário logado: lê o preset global + as edições da PRÓPRIA conta
 * e escreve só nessas edições. Toda rota é escopada por `req.user.id` — nenhuma
 * delas alcança o preset (isso é `/wallet-reader/admin/*`, sob AdminGuard).
 *
 * Liberado inteiro para a conta restrita (Elixir Alpha), como para o FREE:
 * leitura e edições da própria conta só tocam o banco. O scan de carteira, que
 * custa, fica no `WalletReaderController` (PRO).
 *
 * Toda leitura gasta a cota POR CONTA (`KolQuotaService`): por minuto em todas
 * as rotas, por dia nas fichas e nas carteiras da seleção.
 */
@ApiTags('Wallet Reader')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@RawResponse()
@AllowRestricted()
@Controller('api/v1/wallet-reader')
export class KolIndexController {
  private readonly logger = new Logger(KolIndexController.name);

  constructor(
    private readonly kols: KolIndexService,
    private readonly quota: KolQuotaService,
  ) {}

  @Get('kols')
  @ApiOperation({
    summary:
      'UMA página do índice, já mesclada (preset + override), filtrada, ' +
      'contada e ordenada no servidor.',
  })
  async index(@Request() req, @Query() q: KolQueryDto) {
    await this.quota.consume(req.user, 'reads');
    return this.kols.getIndex(req.user.id, q);
  }

  // Declarado ANTES de `kols/:kolId`: o Nest casa por ordem, e sem isso
  // "backup" seria lido como um id de KOL.
  @Get('kols/backup')
  @ApiOperation({ summary: 'Backup da conta: KOLs criados por ela e as edições dela' })
  async backup(@Request() req, @Query() q: KolQueryDto) {
    await this.quota.consume(req.user, 'reads');
    return this.kols.exportBackup(req.user.id, q);
  }

  // Também ANTES de `kols/:kolId`, pelo mesmo motivo.
  @Get('kols/wallets')
  @ApiOperation({
    summary:
      'Carteiras do recorte da tela ("selecionar tudo do filtro"), com teto por ' +
      'pedido e por dia por conta',
  })
  @ApiResponse({ status: 422, description: 'O recorte passa do teto por pedido' })
  @ApiResponse({ status: 429, description: 'A conta passou do teto do dia' })
  async selection(@Request() req, @Query() q: KolQueryDto) {
    await this.quota.consume(req.user, 'reads');
    const sel = await this.kols.selectionWallets(req.user.id, q);
    const max = walletsPerSelection();
    if (sel.walletCount > max) {
      throw new UnprocessableEntityException({
        code: 'SELECTION_TOO_LARGE',
        limit: max,
        walletCount: sel.walletCount,
        message: `These filters have ${sel.walletCount} wallets. A selection takes up to ${max}; narrow the filters.`,
      });
    }
    await this.quota.consume(req.user, 'wallets', sel.walletCount);
    // Rastro de quem levou o quê: se uma lista do índice aparecer fora,
    // dá para cruzar com as seleções do dia.
    this.logger.log(
      `Seleção de carteiras: conta ${req.user.id}, ${sel.walletCount} carteiras de ${sel.kols.length} KOLs`,
    );
    return sel;
  }

  @Get('kols/:kolId')
  @ApiOperation({ summary: 'Estado efetivo de UM KOL (preset + override)' })
  async one(@Request() req, @Param('kolId') kolId: string) {
    await this.quota.consume(req.user, 'reads');
    await this.quota.consume(req.user, 'profiles');
    return this.kols.getOne(req.user.id, kolId);
  }

  @Post('kols')
  @Throttle({ short: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: 'Cria um KOL que existe só na conta do usuário' })
  createCustom(@Request() req, @Body() dto: CreateKolCustomDto) {
    return this.kols.createCustom(req.user.id, dto);
  }

  @Post('kols/import')
  @Throttle({ short: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Restaura um backup na conta (uma chamada)' })
  import(@Request() req, @Body() dto: ImportKolBackupDto) {
    return this.kols.importBackup(req.user.id, dto);
  }

  @Delete('kols')
  @ApiOperation({ summary: 'Apaga TODAS as edições da conta (volta ao preset)' })
  resetAll(@Request() req) {
    return this.kols.resetAll(req.user.id);
  }

  @Patch('kols/:kolId')
  @ApiOperation({ summary: 'Salva as edições do usuário sobre um KOL' })
  @ApiResponse({ status: 404, description: 'KOL fora do preset e da conta' })
  patch(@Request() req, @Param('kolId') kolId: string, @Body() dto: UpdateKolOverrideDto) {
    return this.kols.upsertOverride(req.user.id, kolId, dto);
  }

  @Delete('kols/:kolId')
  @ApiOperation({ summary: 'Descarta as edições do usuário — volta ao preset' })
  reset(@Request() req, @Param('kolId') kolId: string) {
    return this.kols.deleteOverride(req.user.id, kolId);
  }

  // ── Squads da conta ────────────────────────────────────────────────────────
  //
  // Squad não é entidade: é um NOME na lista do override. Não existe rota de
  // criação — marcar um KOL num squad é um PATCH nele. Sobram as duas operações
  // que varrem a conta inteira e que o cliente não faria numa requisição só.
  //
  // Declaradas DEPOIS de `kols/*`: são caminhos distintos, mas manter os blocos
  // separados evita que uma rota nova de `kols/:kolId` capture "squads".

  @Patch('squads')
  @ApiOperation({ summary: 'Renomeia um squad da conta em todos os KOLs dela' })
  renameSquad(@Request() req, @Body() dto: RenameKolSquadDto) {
    return this.kols.renameSquad(req.user.id, dto.from, dto.to);
  }

  @Delete('squads/:name')
  @ApiOperation({ summary: 'Tira um squad da conta de todos os KOLs dela' })
  deleteSquad(@Request() req, @Param('name') name: string) {
    return this.kols.deleteSquad(req.user.id, name);
  }
}
