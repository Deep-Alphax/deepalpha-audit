import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { CacheRedisService } from '../../../common/services/cache-redis.service';
import { PrismaService } from '../../../prisma/prisma.service';
import { LeaderboardService } from '../leaderboard.service';
import { walletMetrics } from './gmgn-metrics';
import { DEFAULT_GMGN_RPS, GmgnBlockedError, GmgnScanner } from './gmgn-scan';
import { GmgnClient } from './gmgn.client';
import { historyFor, memoMetrics, MODEL_VERSION, runModel } from './pipeline';
import { loadRadarBase } from './radar-base';

/*
 * Coletor diário do Leaderboard, DENTRO da API (substitui o script em Python
 * que rodaria num servidor à parte). Uma vez por dia, 06:00 UTC:
 *   1. base     lê a base do radar (arquivo versionado, ver radar-base.ts)
 *   2. gmgn     relê todas as wallets na GMGN
 *   3-6.        métricas → níveis → histerese → foto (pipeline.ts)
 *   7. publica  grava a foto pelo MESMO caminho da rota de ingestão
 *               (`LeaderboardService.ingest`, com o saneador do contrato)
 *
 * Travas:
 *  - Só roda com LEADERBOARD_COLLECTOR_ENABLED=true (o admin pode disparar à mão).
 *  - Uma execução por vez entre instâncias (lock no Redis).
 *  - GMGN falhou em mais de 20% das wallets → não publica nada; o site segue
 *    com a foto anterior, com a data dela.
 *  - Nunca escreve no índice de KOLs, no Tracker nem nos webhooks.
 *
 * Desempenho: ~1.900 wallets, ~1 por segundo no plano da GMGN (≈25 min), em
 * segundo plano. A leitura fica em memória, já enxugada (poucos MB).
 */

const LOCK_KEY = 'leaderboard:collector';
const LOCK_TTL_S = 2 * 60 * 60;
const STATE_ID = 'default';
const MAX_FAILURE_RATE = 0.2;
const MAX_SNAPSHOT_BYTES = 5 * 1024 * 1024;

export type CollectorStatus = 'ok' | 'gmgn_failed' | 'config' | 'base_invalid' | 'too_large' | 'error';

export interface CollectorRunResult {
  status: CollectorStatus;
  message: string;
}

@Injectable()
export class LeaderboardCollectorService implements OnModuleDestroy {
  private readonly logger = new Logger(LeaderboardCollectorService.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly cache: CacheRedisService,
    private readonly leaderboard: LeaderboardService,
  ) {}

  /**
   * Deploy/restart no meio da coleta: solta o lock. Sem isto ele ficava preso no
   * Redis até o TTL (2 h) e o "Run now" não fazia nada.
   */
  async onModuleDestroy(): Promise<void> {
    if (this.running) await this.cache.unlock(LOCK_KEY).catch(() => undefined);
  }

  private get enabled(): boolean {
    return this.config.get<string>('LEADERBOARD_COLLECTOR_ENABLED') === 'true';
  }

  @Cron('0 6 * * *', { name: 'leaderboard-collector', timeZone: 'UTC' })
  async daily(): Promise<void> {
    if (!this.enabled) return;
    await this.run('cron');
  }

  /** Dispara em segundo plano (admin). `false` = já está rodando aqui. */
  trigger(): boolean {
    if (this.running) return false;
    void this.run('admin');
    return true;
  }

  async status() {
    const s = await this.prisma.getReadClient().leaderboardCollectorState.findUnique({
      where: { id: STATE_ID },
      select: { lastRunAt: true, lastStatus: true, lastMessage: true, lastDurationMs: true },
    });
    return {
      enabled: this.enabled,
      configured: !!this.apiKey() && !!(this.config.get<string>('GMGN_PRIVATE_KEY') ?? '').trim(),
      running: this.running,
      lastRunAt: s?.lastRunAt?.toISOString() ?? null,
      lastStatus: (s?.lastStatus as CollectorStatus | null) ?? null,
      lastMessage: s?.lastMessage ?? null,
      lastDurationMs: s?.lastDurationMs ?? null,
    };
  }

  private apiKey(): string {
    return (this.config.get<string>('GMGN_API_KEY') ?? '').trim();
  }

  async run(trigger: 'cron' | 'admin'): Promise<CollectorRunResult | null> {
    if (this.running) return null;
    const owner = randomUUID();
    if (!(await this.cache.tryLock(LOCK_KEY, LOCK_TTL_S, owner))) {
      this.logger.log('Coletor: outra instância já está rodando.');
      return null;
    }
    this.running = true;
    const t0 = Date.now();
    let result: CollectorRunResult;
    try {
      result = await this.collect(trigger, t0);
    } catch (e: any) {
      result = { status: 'error', message: String(e?.message ?? e).slice(0, 500) };
      this.logger.error(`Coletor: falhou: ${result.message}`);
    } finally {
      this.running = false;
      await this.cache.unlock(LOCK_KEY).catch(() => undefined);
    }
    await this.saveStatus(result, Date.now() - t0).catch((e) =>
      this.logger.warn(`Coletor: status não gravado: ${e?.message ?? e}`),
    );
    return result;
  }

  private async collect(trigger: string, t0: number): Promise<CollectorRunResult> {
    const log = (step: string, msg: string) => this.logger.log(`${step.padEnd(9)} | ${msg}`);
    log('início', `disparo ${trigger}`);

    const apiKey = this.apiKey();
    const privateKey = (this.config.get<string>('GMGN_PRIVATE_KEY') ?? '').trim();
    if (!apiKey || !privateKey) {
      const faltam = [!apiKey && 'GMGN_API_KEY', !privateKey && 'GMGN_PRIVATE_KEY'].filter(Boolean);
      log('config', `variável de ambiente faltando: ${faltam.join(', ')}`);
      return { status: 'config', message: `Missing env: ${faltam.join(', ')}` };
    }
    let client: GmgnClient;
    try {
      client = new GmgnClient(apiKey, privateKey);
    } catch {
      // nunca loga o valor da chave
      log('config', 'GMGN_PRIVATE_KEY não é uma chave PEM válida (Ed25519 ou RSA)');
      return { status: 'config', message: 'GMGN_PRIVATE_KEY is not a valid PEM key' };
    }

    // 1. base
    let base;
    try {
      base = await loadRadarBase();
    } catch (e: any) {
      log('base', String(e?.message ?? e));
      return { status: 'base_invalid', message: 'Radar base missing or invalid' };
    }
    log('base', `${base.people.length} pessoas | ${base.wallets.length} wallets | onchain ${Object.keys(base.onchain).length}`);

    // 2. GMGN
    const t = Date.now();
    // Teto de requisições/s (LEADERBOARD_GMGN_RPS): acima do plano, a GMGN bane o IP.
    const rps = Number(this.config.get<string>('LEADERBOARD_GMGN_RPS')) || DEFAULT_GMGN_RPS;
    let scan;
    try {
      scan = await new GmgnScanner(client, (m) => log('gmgn', m), undefined, undefined, rps).scan(base.wallets);
    } catch (e) {
      if (!(e instanceof GmgnBlockedError)) throw e;
      log('gmgn', `FALHOU: ${e.message}. Nada publicado.`);
      return { status: 'gmgn_failed', message: e.message };
    }
    const total = base.wallets.length;
    const failed = scan.failures.size;
    log(
      'gmgn',
      `ativas ${scan.active} | lidas ${scan.read} | falhas ${failed} de ${total} | ${Math.round((Date.now() - t) / 1000)}s` +
        (scan.errors[0] ? ` | primeiro erro: ${scan.errors[0]}` : ''),
    );
    if (!(total > 0 && failed / total <= MAX_FAILURE_RATE)) {
      log('gmgn', `FALHOU: ${failed} de ${total} wallets sem leitura (limite 20%). Nada publicado.`);
      return {
        status: 'gmgn_failed',
        message: `${failed} of ${total} wallets unread` + (scan.errors[0] ? `: ${scan.errors[0]}` : ''),
      };
    }

    // 3-6. métricas, níveis, histerese, foto
    const metricsOf = memoMetrics((a) => {
      const r = scan.readings.get(a);
      return r ? walletMetrics(r, base.launches[a]) : null;
    });
    const state = await this.prisma.getReadClient().leaderboardCollectorState.findUnique({
      where: { id: STATE_ID },
      select: { tierHistory: true },
    });
    const previous = historyFor(state?.tierHistory);
    const out = runModel(base, metricsOf, previous, new Date());
    log('níveis', `${out.ranked} na divisão | ` + Object.entries(out.tiers).map(([k, v]) => `${k} ${v}`).join(' · '));
    log('histerese', `${out.firstRun ? 'primeira execução, publica o calculado' : `histórico ${Object.keys(out.history).length}`} | nível segurado em ${out.held}`);

    const bytes = Buffer.byteLength(JSON.stringify(out.snapshot));
    log('foto', `${out.snapshot.traders.length} traders | ${out.snapshot.wallets.length} wallets | ${Math.round(bytes / 1024)} KB`);
    if (bytes > MAX_SNAPSHOT_BYTES) {
      log('foto', 'FALHOU: foto acima de 5 MB. Nada publicado.');
      return { status: 'too_large', message: `Snapshot is ${Math.round(bytes / 1024)} KB (max 5 MB)` };
    }

    // 7. publica pelo mesmo caminho da ingestão (saneia, grava, recarrega o cache)
    const saved = await this.leaderboard.ingest(out.snapshot);
    const stored = { model: MODEL_VERSION, tiers: out.history } as unknown as Prisma.InputJsonValue;
    // histórico só depois de publicar: falha antes disto não conta a leitura
    await this.prisma.getWriteClient().leaderboardCollectorState.upsert({
      where: { id: STATE_ID },
      create: { id: STATE_ID, tierHistory: stored },
      update: { tierHistory: stored },
    });
    log('fim', `ok em ${Math.round((Date.now() - t0) / 1000)}s`);
    return {
      status: 'ok',
      message: `${saved.traders} traders, ${saved.wallets} wallets (${failed} wallets unread)`,
    };
  }

  private async saveStatus(r: CollectorRunResult, ms: number): Promise<void> {
    const data = {
      lastRunAt: new Date(),
      lastStatus: r.status,
      lastMessage: r.message.slice(0, 500),
      lastDurationMs: ms,
    };
    await this.prisma.getWriteClient().leaderboardCollectorState.upsert({
      where: { id: STATE_ID },
      create: { id: STATE_ID, ...data },
      update: data,
    });
  }
}
