-- AlterTable
ALTER TABLE "DiscordMonitor" ADD COLUMN     "platform" "FeedPlatform" NOT NULL DEFAULT 'DISCORD',
ALTER COLUMN "telegramChatId" DROP NOT NULL;

-- CreateIndex
CREATE INDEX "DiscordMonitor_platform_isActive_idx" ON "DiscordMonitor"("platform", "isActive");
