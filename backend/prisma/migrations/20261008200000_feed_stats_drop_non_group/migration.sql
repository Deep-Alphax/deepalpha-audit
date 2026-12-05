-- pump.fun e FOMO não são grupos (decisão 2026-10-08): saem da árvore do
-- Radar. A partir daqui nem são contados (FeedChannelStatsService.record e a
-- reconstrução diária ignoram as plataformas); isto apaga o que já existia.
-- Os channelIds são os fixos das fontes (pump-callouts / fomo-feed).
DELETE FROM "FeedChannelStat" WHERE "channelId" IN ('pump:callouts', 'fomo:theses');
