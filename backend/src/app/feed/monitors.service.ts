import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DiscordMonitor, FeedPlatform } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateMonitorDto, UpdateMonitorDto } from './dto/monitor.dto';

/** Id de chat do Telegram: marcado (-100…) ou "nu" (só dígitos). */
export const TG_CHAT_ID = /^-?\d{5,20}$/;
/** Id de tópico de fórum do Telegram. */
export const TG_TOPIC_ID = /^\d{1,12}$/;

/** Emitido após qualquer mutação em monitores → os leitores (Discord e Telegram) recarregam as regras ao vivo. */
export const MONITORS_CHANGED_EVENT = 'discord.monitors.changed';

/**
 * CRUD das regras de monitoramento (admin). Cada mutação emite
 * `discord.monitors.changed` para o `DiscordMonitorService` recarregar sem restart.
 */
@Injectable()
export class MonitorsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventEmitter2,
  ) {}

  list(): Promise<DiscordMonitor[]> {
    return this.prisma.getReadClient().discordMonitor.findMany({
      orderBy: { createdAt: 'desc' },
    });
  }

  /** Só as regras ativas DE UMA PLATAFORMA — consumidas pelo leitor dela. */
  listActive(platform: FeedPlatform = FeedPlatform.DISCORD): Promise<DiscordMonitor[]> {
    return this.prisma.getReadClient().discordMonitor.findMany({
      where: { isActive: true, platform },
    });
  }

  /**
   * Alvo + repasse válidos para a plataforma. Discord: canal OU servidor e
   * destino no Telegram obrigatório (o self-bot espelha para lá). Telegram:
   * id do grupo obrigatório (`guildId`), tópico opcional (`channelId`) e
   * repasse opcional.
   */
  private validateTarget(
    platform: FeedPlatform,
    t: { channelId: string | null; guildId: string | null; telegramChatId: string | null },
  ): void {
    if (platform === FeedPlatform.TELEGRAM) {
      if (!t.guildId || !TG_CHAT_ID.test(t.guildId)) {
        throw new BadRequestException('Provide the Telegram group id (e.g. -1001234567890)');
      }
      if (t.channelId && !TG_TOPIC_ID.test(t.channelId)) {
        throw new BadRequestException('Topic id must be a number');
      }
      return;
    }
    if (!t.channelId && !t.guildId) {
      throw new BadRequestException(
        'Provide channelId (channel) or guildId (server)',
      );
    }
    if (!t.telegramChatId) {
      throw new BadRequestException('Provide the Telegram chat to forward to');
    }
  }

  async create(dto: CreateMonitorDto): Promise<DiscordMonitor> {
    const platform = (dto.platform ?? 'DISCORD') as FeedPlatform;
    const channelId = dto.channelId?.trim() || null;
    const guildId = dto.guildId?.trim() || null;
    const telegramChatId = dto.telegramChatId?.trim() || null;
    this.validateTarget(platform, { channelId, guildId, telegramChatId });
    const monitor = await this.prisma.getWriteClient().discordMonitor.create({
      data: {
        platform,
        name: dto.name?.trim() || null,
        channelId,
        guildId,
        pattern: dto.pattern?.trim() || null, // vazio → null (espelha tudo)
        telegramChatId,
        waitForBotReply: dto.waitForBotReply ?? true,
        isActive: dto.isActive ?? true,
        freeTier: dto.freeTier ?? false,
      },
    });
    this.events.emit(MONITORS_CHANGED_EVENT);
    return monitor;
  }

  async update(id: string, dto: UpdateMonitorDto): Promise<DiscordMonitor> {
    const current = await this.getOrThrow(id);
    // Valida o estado RESULTANTE (o PATCH pode mexer em um campo só).
    const pick = (v: string | undefined, cur: string | null) =>
      v !== undefined ? v.trim() || null : cur;
    this.validateTarget(current.platform, {
      channelId: pick(dto.channelId, current.channelId),
      guildId: pick(dto.guildId, current.guildId),
      telegramChatId: pick(dto.telegramChatId, current.telegramChatId),
    });
    const monitor = await this.prisma.getWriteClient().discordMonitor.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() || null } : {}),
        ...(dto.channelId !== undefined
          ? { channelId: dto.channelId.trim() || null }
          : {}),
        ...(dto.guildId !== undefined
          ? { guildId: dto.guildId.trim() || null }
          : {}),
        ...(dto.pattern !== undefined
          ? { pattern: dto.pattern.trim() || null }
          : {}),
        ...(dto.telegramChatId !== undefined
          ? { telegramChatId: dto.telegramChatId.trim() || null }
          : {}),
        ...(dto.waitForBotReply !== undefined
          ? { waitForBotReply: dto.waitForBotReply }
          : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
        ...(dto.freeTier !== undefined ? { freeTier: dto.freeTier } : {}),
      },
    });
    this.events.emit(MONITORS_CHANGED_EVENT);
    return monitor;
  }

  async remove(id: string): Promise<{ id: string }> {
    await this.getOrThrow(id);
    await this.prisma.getWriteClient().discordMonitor.delete({ where: { id } });
    this.events.emit(MONITORS_CHANGED_EVENT);
    return { id };
  }

  private async getOrThrow(id: string): Promise<DiscordMonitor> {
    const monitor = await this.prisma
      .getReadClient()
      .discordMonitor.findUnique({ where: { id } });
    if (!monitor) throw new NotFoundException('Monitor not found');
    return monitor;
  }
}
