import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { createHash, randomBytes } from 'crypto';
import { Prisma } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import { EntitlementsService } from '../billing/entitlements.service';
import KOL_PROFILES from './data/kol-profiles.json';
import {
  CreateKolCustomDto,
  CreateKolPresetDto,
  ImportKolBackupDto,
  KolAccessValue,
  KolPresetQueryDto,
  KolQueryDto,
  UpdateKolOverrideDto,
  UpdateKolPresetDto,
} from './dto/kol.dto';
import {
  FarmRisk,
  KolProfile,
  KolProfileSummary,
  profileSummary,
  sanitizeKolProfile,
} from './kol-profile';
import type { WalletChain } from './wallet-chain';

/** Emitido quando o preset GLOBAL muda (o Tracker re-espelha carteiras/handles). */
export const KOL_PRESET_CHANGED_EVENT = 'kol.preset.changed';

/** Handle normalizado: sem "@", sem discriminator "#1234", minúsculo. */
export const normalizeHandle = (h: string | null | undefined): string =>
  (h ?? '')
    .trim()
    .replace(/^@+/, '')
    .replace(/#\d{1,4}$/, '')
    .toLowerCase();

/**
 * Níveis ("Level") do KOL — espelho de `KOL_TIERS` no frontend
 * (`src/lib/walletReader/types.ts`). Os `id` e as faixas TÊM que bater com os de
 * lá: o filtro por tier chega como lista de `id` e as contagens da rail são
 * calculadas aqui (agregação é do backend).
 */
const TIERS = [
  // Bronze foi fundido no Wood (2026-09-28): o nível mais baixo cobre 0–25.
  { id: 'wood', min: 0, max: 25 },
  { id: 'silver', min: 26, max: 37 },
  { id: 'gold', min: 38, max: 50 },
  { id: 'platinum', min: 51, max: 62 },
  { id: 'diamond', min: 63, max: 75 },
  { id: 'alpha', min: 76, max: 87 },
  { id: 'super-alpha', min: 88, max: 100 },
] as const;

/** Piso do nível `alpha` — recorte rápido "Alpha e acima" da rail. */
const ALPHA_MIN = TIERS.find((t) => t.id === 'alpha')!.min;

export const tierOf = (score: number) =>
  TIERS.find((t) => score >= t.min && score <= t.max)?.id ?? TIERS[0].id;

const DEFAULT_LIMIT = 60;

/**
 * Colunas da LISTAGEM do preset: tudo, menos `avatar` e `profile`.
 *
 * As duas são as pesadas — a foto é uma data URL de até ~300 KB e o perfil um
 * JSON de alguns KB. A listagem lê o preset INTEIRO a cada página (o merge com
 * o override e as facetas são em memória), então trazê-las era carregar todas
 * as fotos do índice por requisição numa VPS pequena. As fotos da página são
 * buscadas depois, só para os KOLs que vão ser devolvidos.
 */
const PRESET_LIST_SELECT = {
  id: true,
  name: true,
  wallets: true,
  squads: true,
  relevance: true,
  types: true,
  twitter: true,
  notes: true,
  farmRisk: true,
  pnl30d: true,
  winRate: true,
  researched: true,
  medals: true,
  access: true,
} satisfies Prisma.KolPresetSelect;

/** Igual, com a foto — a tela de admin é paginada no banco (60 por vez). */
const PRESET_ADMIN_LIST_SELECT = {
  ...PRESET_LIST_SELECT,
  telegramHandle: true,
  discordHandle: true,
  fomoHandle: true,
  avatar: true,
  deletedAt: true,
} satisfies Prisma.KolPresetSelect;

/** Risco de farm para filtro/contagem: sem perfil = "sem leitura". */
const riskOf = (st: { farmRisk: FarmRisk | null }): FarmRisk => st.farmRisk ?? 'unrated';

/**
 * Atualizações simultâneas no import de backup. Baixo de propósito: cada uma
 * ocupa uma conexão do pool (duas idas com a auditoria), e o import não pode
 * tirar conexões do resto da API numa VPS pequena.
 */
const IMPORT_UPDATE_CONCURRENCY = 4;

/**
 * Tetos por conta nas edições do índice. Sem eles, uma conta grátis enchia o
 * banco pelo import (5.000 linhas por chamada, sem limite de chamadas) e cada
 * listagem carregava todas as fotos da conta na memória de uma VPS de 1 GB.
 * Mudam por variável de ambiente.
 */
const envInt = (name: string, fallback: number): number => {
  const n = parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const maxOverrides = () => envInt('KOL_MAX_OVERRIDES_PER_ACCOUNT', 3000);
const maxCustomKols = () => envInt('KOL_MAX_CUSTOM_PER_ACCOUNT', 500);
const maxOwnAvatars = () => envInt('KOL_MAX_AVATARS_PER_ACCOUNT', 50);

const accountLimit = (message: string) =>
  new BadRequestException({ code: 'ACCOUNT_LIMIT', message });

/**
 * Colunas do override para a LISTAGEM: tudo menos `avatar` (até 400 KB por
 * linha). As fotos da conta são buscadas só para a página devolvida.
 */
const OVERRIDE_LIST_SELECT = {
  kolId: true,
  name: true,
  relevance: true,
  types: true,
  squads: true,
  twitter: true,
  notes: true,
  walletsAdded: true,
  walletsRemoved: true,
  dismissedSidewallets: true,
  isCustom: true,
  deleted: true,
} satisfies Prisma.KolUserOverrideSelect;

/** Roda `fn` sobre `items` com no máximo `limit` em voo; rejeita no 1º erro. */
export async function forEachLimit<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<unknown>,
): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** Lista "a,b,c" → Set. Vazio/ausente = faceta não filtra. */
const asSet = (v?: string): Set<string> =>
  new Set((v ?? '').split(',').map((x) => x.trim()).filter(Boolean));

export interface WalletRef {
  name: string;
  address: string;
  /** Rede (`WALLET_CHAINS`); ausente em carteira antiga. */
  chain?: WalletChain;
}

/** Um KOL do preset global — o que TODO usuário enxerga. */
export interface KolPresetView extends KolProfileSummary {
  id: string;
  name: string;
  wallets: WalletRef[];
  squads: string[];
  relevance: number;
  types: string[];
  twitter: string;
  /** Handles nos grupos de call (Tracker) — normalizados, sem "@". */
  telegramHandle: string;
  discordHandle: string;
  fomoHandle: string;
  notes: string;
  avatar: string | null;
  /** Quem vê: PRO (padrão) ou FREE (liberado por inteiro). */
  access: KolAccessValue;
}

/** O que UM usuário mudou em UM KOL. `null` = herda o campo do preset. */
export interface KolOverrideView {
  kolId: string;
  name: string | null;
  relevance: number | null;
  types: string[] | null;
  /** Squads da CONTA (nomes). `null` = o usuário não marcou nenhum. */
  squads: string[] | null;
  twitter: string | null;
  notes: string | null;
  avatar: string | null;
  walletsAdded: WalletRef[] | null;
  walletsRemoved: string[] | null;
  dismissedSidewallets: string[] | null;
  isCustom: boolean;
  deleted: boolean;
  updatedAt: number;
}

/**
 * Patch do override — só valores escalares, nunca operações do Prisma
 * (`{ set: … }`). Por isso serve tanto ao `create` quanto ao `update` do upsert.
 */
type OverridePatch = Partial<{
  name: string | null;
  relevance: number | null;
  twitter: string | null;
  notes: string | null;
  avatar: string | null;
  deleted: boolean;
  types: Prisma.InputJsonValue | Prisma.NullTypes.DbNull;
  squads: Prisma.InputJsonValue | Prisma.NullTypes.DbNull;
  walletsAdded: Prisma.InputJsonValue | Prisma.NullTypes.DbNull;
  walletsRemoved: Prisma.InputJsonValue | Prisma.NullTypes.DbNull;
  dismissedSidewallets: Prisma.InputJsonValue | Prisma.NullTypes.DbNull;
}>;

/** Estado EFETIVO de um KOL (preset + override), já mesclado no servidor. */
export interface KolStateView {
  id: string;
  name: string;
  wallets: WalletRef[];
  walletCount: number;
  /** Squads EFETIVOS: os do preset + os da conta, sem repetir. */
  squads: string[];
  /**
   * Só os da CONTA — o subconjunto de `squads` que este usuário pode tirar.
   * Os do preset são globais e só o ADMIN mexe neles.
   */
  ownSquads: string[];
  seedRelevance: number;
  isCustom: boolean;
  relevance: number;
  types: string[];
  twitter: string;
  notes: string;
  avatar: string | null;
  dismissedSidewallets: string[];
  /** Resumo do perfil de dados (card). `farmRisk: null` = KOL sem perfil. */
  farmRisk: FarmRisk | null;
  pnl30d: number | null;
  winRate: number | null;
  researched: boolean;
  medals: string[];
  /** Acesso do KOL (custom da conta = FREE). */
  access: KolAccessValue;
  /**
   * `true` = KOL do PRO visto por quem não é PRO: o item é um CARD COM
   * CADEADO — id opaco, sem nome, foto, números nem carteiras.
   */
  locked: boolean;
  /** Só no `getOne`: o perfil completo (sem `walletStats` para o FREE). */
  profile?: KolProfile | null;
  /** `true` quando `wallets` veio vazia (KOL do PRO para quem não é PRO). */
  walletsLocked?: boolean;
}

/**
 * Item da LISTA: o estado efetivo sem a lista de carteiras.
 *
 * O card só mostra `walletCount`; carregar os endereços de 60 KOLs para exibir
 * um número era metade do payload. Quem precisa das carteiras é o modal, e ele
 * busca o KOL por `GET /kols/:kolId`.
 */
export type KolListItem = Omit<KolStateView, 'wallets'> & { walletsLocked: boolean };

/** Uma página do índice + tudo que a rail precisa, numa chamada. */
export interface KolIndexPage {
  items: KolListItem[];
  total: number;
  counts: {
    byTier: Record<string, number>;
    byType: Record<string, number>;
    bySquad: Record<string, number>;
    byRisk: Record<string, number>;
  };
  viewCounts: Record<string, number>;
  /** Todo squad visível ao usuário — preset + conta —, ordenado. */
  squads: string[];
  /**
   * `true` para quem não é PRO: os KOLs do PRO vêm com cadeado (upsell na UI).
   * Por item, `walletsLocked`/`locked` dizem o que está aberto.
   */
  walletsLocked: boolean;
}

/** Linha da lista de admin: o preset sem os endereços, só a contagem. */
export type KolPresetListItem = Omit<KolPresetView, 'wallets'> & {
  walletCount: number;
  deletedAt: number | null;
};

/** Tudo que a tela de KOLs precisa, em UMA chamada. */
export interface KolIndexView {
  preset: KolPresetView[];
  overrides: KolOverrideView[];
}

interface SeedProfile {
  id: string;
  name: string;
  wallets: WalletRef[];
  squads?: string[];
  seedRelevance?: number;
}

/**
 * KOL Index em duas camadas.
 *
 * - `KolPreset` é global e só ADMIN escreve: é o "preset" que todo usuário vê.
 * - `KolUserOverride` é da conta: o usuário comum edita o KOL só para ele.
 *
 * O merge (preset + override) é feito no CLIENTE, não aqui: a tela já compunha
 * estado efetivo a partir de base + override, e mandar as duas camadas separadas
 * deixa o front distinguir "herdado" de "editado por mim" (para exibir o que foi
 * alterado e permitir voltar ao preset).
 */
@Injectable()
export class KolIndexService implements OnModuleInit {
  private readonly logger = new Logger(KolIndexService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly entitlements: EntitlementsService,
    // Opcional: os specs montam o serviço sem o EventEmitter (nada escuta lá).
    @Optional() private readonly events?: EventEmitter2,
  ) {}

  /** Avisa o Tracker: carteiras/handles do preset podem ter mudado. */
  private presetChanged(): void {
    this.events?.emit(KOL_PRESET_CHANGED_EVENT);
  }

  /**
   * FREE vê o índice de KOLs, mas NÃO as carteiras (decisão de produto: é o que
   * o PRO compra). A regra vale nas duas direções:
   *  - leitura: endereços somem do modal, do backup e da busca (buscar por
   *    endereço viraria oráculo de "de quem é esta carteira");
   *  - escrita: campos de carteira são IGNORADOS. O modal manda a lista efetiva
   *    no Salvar — para o FREE ela chega vazia, e sem esta trava viraria
   *    "removeu todas as carteiras do preset" gravado na conta dele.
   */
  private async canSeeWallets(userId: string): Promise<boolean> {
    return (await this.entitlements.limitsFor(userId)).kolWallets;
  }

  /**
   * Acesso por KOL (decisão 2026-11-30): quem é PRO (ou ADMIN) vê tudo; quem
   * não é vê por inteiro só os KOLs marcados FREE e os que ele mesmo criou.
   * O resto vira card com cadeado (`lockedState`) — nada que identifique o KOL
   * sai do servidor, nem o id (o id do seed é o nome).
   */
  private static isOpen(st: { access: KolAccessValue }, full: boolean): boolean {
    return full || st.access === 'FREE';
  }

  private static lockedState(st: KolStateView): KolStateView {
    return {
      id: `locked-${createHash('sha256').update(st.id).digest('hex').slice(0, 12)}`,
      name: 'PRO KOL',
      wallets: [],
      walletCount: 0,
      squads: [],
      ownSquads: [],
      seedRelevance: st.relevance,
      isCustom: false,
      // o nível fica: é o selo do card e o chamariz do PRO
      relevance: st.relevance,
      types: [],
      twitter: '',
      notes: '',
      avatar: null,
      dismissedSidewallets: [],
      farmRisk: null,
      pnl30d: null,
      winRate: null,
      researched: false,
      medals: [],
      access: 'PRO',
      locked: true,
    };
  }

  private static planRequired(): ForbiddenException {
    return new ForbiddenException({
      code: 'PLAN_REQUIRED',
      requiredPlan: 'PRO',
      message: 'This KOL is available on the PRO plan.',
    });
  }

  /** Tira do patch tudo que é carteira (FREE). Muta e devolve o mesmo objeto. */
  private stripWalletFields<
    T extends {
      wallets?: unknown;
      walletsAdded?: unknown;
      walletsRemoved?: unknown;
      dismissedSidewallets?: unknown;
    },
  >(dto: T): T {
    delete dto.wallets;
    delete dto.walletsAdded;
    delete dto.walletsRemoved;
    delete dto.dismissedSidewallets;
    return dto;
  }

  /** Seed do preset a partir do JSON (1×, só se a tabela estiver vazia). */
  async onModuleInit(): Promise<void> {
    try {
      const count = await this.prisma.getReadClient().kolPreset.count();
      if (count > 0) return;
      const rows = KOL_PROFILES as unknown as SeedProfile[];
      if (!rows?.length) return;
      await this.prisma.getWriteClient().kolPreset.createMany({
        data: rows.map((p) => ({
          id: p.id,
          name: p.name,
          wallets: (p.wallets ?? []) as unknown as Prisma.InputJsonValue,
          squads: p.squads ?? [],
          relevance: p.seedRelevance ?? 20,
        })),
        skipDuplicates: true,
      });
      this.logger.log(`Seed de ${rows.length} KOLs no preset.`);
    } catch (e: any) {
      this.logger.warn(`Falha no seed do preset de KOLs: ${e?.message}`);
    }
  }

  // ── Leitura ────────────────────────────────────────────────────────────────

  /**
   * UMA página do índice, já mesclada, filtrada, contada e ordenada no servidor.
   *
   * O merge `preset + override` e as facetas rodam aqui porque mandar o índice
   * inteiro para o cliente filtrar não escala: eram 73 KB com 276 KOLs, linear
   * daí em diante, a cada carregamento e por usuário.
   */
  async getIndex(userId: string, q: KolQueryDto = {}): Promise<KolIndexPage> {
    const { states, filtered, counts, viewCounts, walletsVisible } =
      await this.filteredStates(userId, q);
    this.sortStates(filtered, q.sort);

    const offset = q.offset ?? 0;
    const limit = q.limit ?? DEFAULT_LIMIT;
    const page = filtered.slice(offset, offset + limit);

    // Fotos SÓ da página: `filteredStates` leu o preset sem `avatar`. A regra é
    // a do merge — a foto da conta vence, `""` quer dizer "limpei a do preset".
    const openIds = page.filter((st) => !st.locked).map((st) => st.id);
    const presetIds = page.filter((st) => !st.isCustom && !st.locked).map((st) => st.id);
    const db = this.prisma.getReadClient();
    const [avatarRows, ownAvatarRows] = await Promise.all([
      presetIds.length
        ? db.kolPreset.findMany({
            where: { id: { in: presetIds } },
            select: { id: true, avatar: true },
          })
        : Promise.resolve<{ id: string; avatar: string | null }[]>([]),
      openIds.length
        ? db.kolUserOverride.findMany({
            where: { userId, kolId: { in: openIds }, avatar: { not: null } },
            select: { kolId: true, avatar: true },
          })
        : Promise.resolve<{ kolId: string; avatar: string | null }[]>([]),
    ]);
    const presetAvatar = new Map<string, string | null>(avatarRows.map((r) => [r.id, r.avatar]));
    const ownAvatar = new Map<string, string | null>(
      ownAvatarRows.map((r) => [r.kolId, r.avatar]),
    );

    return {
      items: page.map(({ wallets: _w, ...rest }) => {
        if (rest.locked) return { ...rest, walletsLocked: true };
        const own = ownAvatar.get(rest.id);
        return {
          ...rest,
          avatar: own === '' ? null : (own ?? presetAvatar.get(rest.id) ?? null),
          walletsLocked: !KolIndexService.isOpen(rest, walletsVisible),
        };
      }),
      total: filtered.length,
      counts,
      viewCounts,
      // A faceta lista TODO squad que o usuário enxerga — os do preset e os
      // que ele mesmo criou —, senão um squad só dele não apareceria na rail.
      squads: Array.from(new Set(states.flatMap((st) => st.squads))).sort((a, b) =>
        a.localeCompare(b),
      ),
      walletsLocked: !walletsVisible,
    };
  }

  /**
   * Estados efetivos (preset + override) do usuário e o RECORTE dos filtros
   * da tela — base da listagem paginada e do export, que precisam concordar
   * sobre "quais KOLs estão filtrados".
   */
  private async filteredStates(userId: string, q: KolQueryDto) {
    const db = this.prisma.getReadClient();
    const [preset, overrides, scanned, walletsVisible] = await Promise.all([
      db.kolPreset.findMany({ where: { deletedAt: null }, select: PRESET_LIST_SELECT }),
      db.kolUserOverride.findMany({ where: { userId }, select: OVERRIDE_LIST_SELECT }),
      // Só "quais KOLs já têm scan": uma linha por KOL, pelo índice de
      // `kolId`. O `findMany` anterior trazia UMA LINHA POR CARTEIRA
      // escaneada, a cada clique de filtro — crescia com cada scan.
      db.$queryRaw<{ kolId: string }[]>`SELECT DISTINCT "kolId" FROM "WalletScan"`,
      this.canSeeWallets(userId),
    ]);

    const overrideBy = new Map(overrides.map((o) => [o.kolId, o]));
    const hidden = new Set(overrides.filter((o) => o.deleted).map((o) => o.kolId));
    const scannedIds = new Set(scanned.map((r) => r.kolId));

    const states: KolStateView[] = [];
    for (const p of preset) {
      if (hidden.has(p.id)) continue;
      // Sem a foto do preset aqui (ver `PRESET_LIST_SELECT`): `getIndex` a busca
      // só para a página. O export não leva foto, então não precisa dela.
      const o = overrideBy.get(p.id);
      states.push(this.mergeState(p.id, { ...p, avatar: null }, o && { ...o, avatar: null }));
    }
    for (const o of overrides) {
      if (o.isCustom && !o.deleted) {
        states.push(this.mergeState(o.kolId, null, { ...o, avatar: null }));
      }
    }
    // Quem não é PRO: KOL do PRO vira card com cadeado ANTES de filtrar e
    // contar — facetas e busca não podem vazar nada do que está fechado.
    const lockedIds = new Set<string>();
    if (!walletsVisible) {
      for (let i = 0; i < states.length; i++) {
        if (KolIndexService.isOpen(states[i], false)) continue;
        lockedIds.add(states[i].id);
        states[i] = KolIndexService.lockedState(states[i]);
      }
    }

    // 1) recorte rápido + busca — a base das contagens de faceta.
    const term = (q.search ?? '').trim().toLowerCase();
    const inView = (st: KolStateView): boolean => {
      // card com cadeado só aparece na lista geral e em "Alpha e acima" (o
      // nível é a única coisa que ele mostra)
      if (st.locked && q.view && q.view !== 'all' && q.view !== 'alphaUp') return false;
      switch (q.view) {
        case 'unclassified':
          return st.types.length === 0;
        case 'alphaUp':
          // "Alpha e acima" = a partir do nível `alpha` (ver TIERS).
          return st.relevance >= ALPHA_MIN;
        case 'researched':
          return st.researched;
        case 'noTwitter':
          return !st.twitter;
        case 'pendingScan':
          return !scannedIds.has(st.id);
        default:
          return true;
      }
    };
    const base = states.filter((st) => {
      if (!inView(st)) return false;
      if (!term) return true;
      // Busca não acha KOL fechado (casar o nome revelaria quem é).
      if (st.locked) return false;
      // Endereço só entra onde a carteira é visível: casar por endereço de KOL
      // fechado viraria oráculo de "de quem é esta carteira".
      const hay = (
        KolIndexService.isOpen(st, walletsVisible)
          ? st.name + ' ' + st.wallets.map((w) => `${w.name} ${w.address}`).join(' ')
          : st.name
      ).toLowerCase();
      return hay.includes(term);
    });

    const counts = {
      byTier: {} as Record<string, number>,
      byType: {} as Record<string, number>,
      bySquad: {} as Record<string, number>,
      byRisk: {} as Record<string, number>,
    };
    const bump = (m: Record<string, number>, k: string) => (m[k] = (m[k] ?? 0) + 1);
    for (const st of base) {
      bump(counts.byTier, tierOf(st.relevance));
      st.types.forEach((t) => bump(counts.byType, t));
      st.squads.forEach((x) => bump(counts.bySquad, x));
      if (!st.locked) bump(counts.byRisk, riskOf(st));
    }

    const open = states.filter((st) => !st.locked);
    const viewCounts: Record<string, number> = {
      all: states.length,
      unclassified: open.filter((st) => st.types.length === 0).length,
      alphaUp: states.filter((st) => st.relevance >= ALPHA_MIN).length,
      researched: open.filter((st) => st.researched).length,
      noTwitter: open.filter((st) => !st.twitter).length,
      pendingScan: open.filter((st) => !scannedIds.has(st.id)).length,
    };

    // 2) facetas marcadas.
    const tiers = asSet(q.tiers);
    const types = asSet(q.types);
    const squadsF = asSet(q.squads);
    const risksF = asSet(q.risks);
    const filtered = base.filter((st) => {
      // risco, tipo e squad são dados do KOL: o card fechado não entra
      if (st.locked && (risksF.size || types.size || squadsF.size)) return false;
      if (risksF.size && !risksF.has(riskOf(st))) return false;
      if (tiers.size && !tiers.has(tierOf(st.relevance))) return false;
      if (types.size && !st.types.some((t) => types.has(t))) return false;
      if (squadsF.size && !st.squads.some((x) => squadsF.has(x))) return false;
      return true;
    });

    return { states, filtered, counts, viewCounts, walletsVisible, overrideBy, lockedIds };
  }

  /** Ordenação da listagem (muta e devolve o mesmo array). */
  private sortStates(filtered: KolStateView[], sort: KolQueryDto['sort']): KolStateView[] {
    const rank = (st: KolStateView) => TIERS.findIndex((t) => t.id === tierOf(st.relevance));
    switch (sort) {
      case 'name':
        filtered.sort((a, b) => a.name.localeCompare(b.name));
        break;
      case 'wallets':
        filtered.sort((a, b) => b.walletCount - a.walletCount);
        break;
      case 'tier':
        filtered.sort((a, b) => rank(b) - rank(a) || b.relevance - a.relevance);
        break;
      // Maior primeiro; quem não tem o número (sem perfil) vai para o fim.
      case 'pnl':
        filtered.sort((a, b) => (b.pnl30d ?? -Infinity) - (a.pnl30d ?? -Infinity));
        break;
      case 'winRate':
        filtered.sort((a, b) => (b.winRate ?? -1) - (a.winRate ?? -1));
        break;
      default:
        filtered.sort((a, b) => b.relevance - a.relevance);
    }
    return filtered;
  }

  /** Estado EFETIVO de UM KOL — o modal abre por aqui. */
  async getOne(userId: string, kolId: string): Promise<KolStateView> {
    const db = this.prisma.getReadClient();
    const [preset, override, walletsVisible] = await Promise.all([
      db.kolPreset.findFirst({ where: { id: kolId, deletedAt: null } }),
      db.kolUserOverride.findUnique({ where: { userId_kolId: { userId, kolId } } }),
      this.canSeeWallets(userId),
    ]);
    if (!preset && !override) throw new NotFoundException('KOL not found');
    const state = this.mergeState(kolId, preset, override);
    // Fechado (KOL do PRO para quem não é PRO) = 403; aberto = tudo, carteiras
    // e estatísticas por carteira inclusive.
    if (!KolIndexService.isOpen(state, walletsVisible)) throw KolIndexService.planRequired();
    return { ...state, profile: this.asProfile(preset?.profile ?? null), walletsLocked: false };
  }

  /**
   * Merge campo a campo: o override vence, `null` herda. Só o `avatar` tem um
   * terceiro estado — `""` quer dizer "o usuário limpou a foto do preset".
   */
  private mergeState(
    kolId: string,
    p: {
      name: string;
      wallets: Prisma.JsonValue;
      squads: string[];
      relevance: number;
      types: string[];
      twitter: string;
      notes: string;
      avatar: string | null;
      farmRisk: string | null;
      pnl30d: number | null;
      winRate: number | null;
      researched: boolean;
      medals: string[];
      access?: string;
    } | null,
    o: {
      name: string | null;
      relevance: number | null;
      types: Prisma.JsonValue | null;
      squads: Prisma.JsonValue | null;
      twitter: string | null;
      notes: string | null;
      avatar: string | null;
      walletsAdded: Prisma.JsonValue | null;
      walletsRemoved: Prisma.JsonValue | null;
      dismissedSidewallets: Prisma.JsonValue | null;
      isCustom: boolean;
    } | null | undefined,
  ): KolStateView {
    const presetWallets = this.asWalletArray(p?.wallets ?? null) ?? [];
    const removed = new Set(this.asStringArray(o?.walletsRemoved ?? null) ?? []);
    const wallets = presetWallets
      .filter((w) => !removed.has(w.address))
      .concat(this.asWalletArray(o?.walletsAdded ?? null) ?? []);

    // Squad do preset e squad da conta são a MESMA coisa para quem lê: o
    // efetivo é a união, sem repetir e sem deixar de marcar qual veio da conta
    // (só esse o usuário pode tirar). Dedup case-insensitive porque "Lair" e
    // "lair" viram duas facetas na rail e o usuário lê como uma.
    const ownSquads = this.asStringArray(o?.squads ?? null) ?? [];
    const squads: string[] = [];
    const seenSquad = new Set<string>();
    for (const name of [...(p?.squads ?? []), ...ownSquads]) {
      const key = name.trim().toLowerCase();
      if (!key || seenSquad.has(key)) continue;
      seenSquad.add(key);
      squads.push(name.trim());
    }

    return {
      id: kolId,
      name: o?.name?.trim() || p?.name || 'Sem nome',
      wallets,
      walletCount: wallets.length,
      squads,
      ownSquads,
      seedRelevance: p?.relevance ?? 20,
      isCustom: !p,
      relevance: o?.relevance ?? p?.relevance ?? 20,
      types: this.asStringArray(o?.types ?? null) ?? p?.types ?? [],
      twitter: o?.twitter ?? p?.twitter ?? '',
      notes: o?.notes ?? p?.notes ?? '',
      avatar: o?.avatar === '' ? null : (o?.avatar ?? p?.avatar ?? null),
      dismissedSidewallets: this.asStringArray(o?.dismissedSidewallets ?? null) ?? [],
      // O perfil é só do preset: não tem camada de conta (KOL custom fica sem).
      ...this.summaryOf(p),
      // KOL criado pelo próprio usuário é dele: sempre aberto.
      access: p ? ((p.access as KolAccessValue | undefined) ?? 'PRO') : 'FREE',
      locked: false,
    };
  }

  // ── Override do usuário ────────────────────────────────────────────────────

  /** Cria/atualiza o override do usuário para um KOL. */
  async upsertOverride(
    userId: string,
    kolId: string,
    dto: UpdateKolOverrideDto,
  ): Promise<KolOverrideView> {
    // Só aceita KOL que exista no preset ou que já seja custom DESTE usuário —
    // sem isso, qualquer id inventado viraria linha no banco.
    const [known, walletsVisible, access] = await Promise.all([
      this.isKnownKol(userId, kolId),
      this.canSeeWallets(userId),
      this.presetAccess(kolId),
    ]);
    if (!known) throw new NotFoundException('KOL not found');
    // KOL do PRO: quem não é PRO nem enxerga, então também não edita.
    if (!walletsVisible && access === 'PRO') throw KolIndexService.planRequired();
    // KOL criado na conta (fora do preset) segue a regra antiga: sem carteiras
    // para quem não é PRO. No KOL liberado (FREE) a carteira é aberta.
    if (!walletsVisible && access === null) this.stripWalletFields(dto);

    const data = this.overrideData(dto);
    await this.assertRoomFor(userId, kolId, data.avatar);

    // `wallets` chega como a lista EFETIVA desejada; o diff contra o preset é
    // responsabilidade daqui — o cliente não precisa conhecer a camada base.
    if (dto.wallets) {
      const preset = await this.prisma
        .getReadClient()
        .kolPreset.findUnique({ where: { id: kolId }, select: { wallets: true } });
      const base = this.asWalletArray(preset?.wallets ?? null) ?? [];
      const wanted = dto.wallets;
      // Mesma carteira = mesmo endereço E mesma rede. Trocar a rede de uma
      // carteira do preset vira "remove a do preset + adiciona a da conta" —
      // comparando só o endereço, a rede escolhida pelo usuário se perderia.
      const same = (a: WalletRef, b: WalletRef) =>
        a.address === b.address && (a.chain ?? null) === (b.chain ?? null);
      data.walletsRemoved = base
        .filter((b) => !wanted.some((w) => same(w, b)))
        .map((b) => b.address) as unknown as Prisma.InputJsonValue;
      data.walletsAdded = wanted.filter(
        (w) => !base.some((b) => same(w, b)),
      ) as unknown as Prisma.InputJsonValue;
    }
    const row = await this.prisma.getWriteClient().kolUserOverride.upsert({
      where: { userId_kolId: { userId, kolId } },
      create: { userId, kolId, ...data },
      update: data,
    });
    return this.toOverrideView(row);
  }

  /** Descarta as edições do usuário — o KOL volta ao preset. */
  async deleteOverride(userId: string, kolId: string): Promise<{ ok: true }> {
    await this.prisma
      .getWriteClient()
      .kolUserOverride.deleteMany({ where: { userId, kolId } });
    return { ok: true };
  }

  /** Cria um KOL que existe só na conta do usuário. */
  async createCustom(
    userId: string,
    dto: CreateKolCustomDto,
  ): Promise<KolOverrideView> {
    const kolId = `custom-${randomBytes(6).toString('hex')}`;
    const db = this.prisma.getReadClient();
    const [walletsVisible, customs, total] = await Promise.all([
      this.canSeeWallets(userId),
      db.kolUserOverride.count({ where: { userId, isCustom: true } }),
      db.kolUserOverride.count({ where: { userId } }),
    ]);
    if (customs >= maxCustomKols()) {
      throw accountLimit(`You can create up to ${maxCustomKols()} KOLs of your own.`);
    }
    if (total >= maxOverrides()) {
      throw accountLimit(`Your account reached the limit of ${maxOverrides()} edited KOLs.`);
    }
    const wallet = walletsVisible ? dto.wallet : undefined;
    const row = await this.prisma.getWriteClient().kolUserOverride.create({
      data: {
        userId,
        kolId,
        isCustom: true,
        name: dto.name,
        relevance: 20,
        types: [] as unknown as Prisma.InputJsonValue,
        walletsAdded: (wallet ? [wallet] : []) as unknown as Prisma.InputJsonValue,
      },
    });
    return this.toOverrideView(row);
  }

  /** Apaga TODAS as edições da conta — os KOLs voltam ao preset puro. */
  async resetAll(userId: string): Promise<{ ok: true }> {
    // Os squads da conta vivem DENTRO do override, então apagar os overrides
    // já os leva junto — não sobrou tabela separada para limpar.
    await this.prisma.getWriteClient().kolUserOverride.deleteMany({ where: { userId } });
    return { ok: true };
  }

  /**
   * Restaura um backup NA CONTA, numa chamada só (o front não dispara N
   * requests). Um `kolId` desconhecido entra como KOL custom — é como um KOL
   * criado pelo usuário chega no arquivo.
   *
   * Backups ANTIGOS (anteriores à unificação squad/grupo) trazem `groups`
   * [{id,name}] e `fnfGroups` com ids; aqui os ids viram nomes de squad pela
   * tabela do próprio arquivo, então nada do que o usuário marcou se perde.
   */
  async importBackup(
    userId: string,
    dto: ImportKolBackupDto,
  ): Promise<{ imported: number; skipped: number }> {
    // 1) Backup antigo: id do grupo no arquivo → nome do squad.
    const legacyNames = new Map((dto.groups ?? []).map((g) => [g.id, g.name]));

    const db = this.prisma.getWriteClient();
    // Só os ids do ARQUIVO: ler o preset inteiro por import cresceria com o
    // catálogo, e o front manda o backup em lotes (várias chamadas).
    const kolIds = [...new Set((dto.overrides ?? []).map((o) => o.kolId))];
    if (kolIds.length === 0) return { imported: 0, skipped: 0 };
    const [presetRows, ownRows, walletsVisible] = await Promise.all([
      db.kolPreset.findMany({ where: { id: { in: kolIds } }, select: { id: true, access: true } }),
      db.kolUserOverride.findMany({
        where: { userId, kolId: { in: kolIds } },
        select: { kolId: true },
      }),
      this.canSeeWallets(userId),
    ]);
    const presetIds = new Set(presetRows.map((p) => p.id));
    // sem `access` conta como PRO (o padrão): nada abre por falta de dado
    const proIds = new Set(presetRows.filter((p) => p.access !== 'FREE').map((p) => p.id));
    const existing = new Set(ownRows.map((r) => r.kolId));

    // O mesmo kolId repetido no arquivo: vale a ÚLTIMA ocorrência, campo a
    // campo (é o que o upsert em sequência fazia).
    const byKol = new Map<string, OverridePatch>();
    const skippedIds = new Set<string>();
    for (const { kolId, fnfGroups, ifMissing, ...patch } of dto.overrides ?? []) {
      // KOL inteiro (lista `kols` do export) que a conta JÁ enxerga: nada a
      // fazer — gravar viraria edição congelando o preset.
      if (ifMissing && (presetIds.has(kolId) || existing.has(kolId))) {
        skippedIds.add(kolId);
        continue;
      }
      // Quem não é PRO não grava edição em KOL do PRO (nem o enxerga).
      if (!walletsVisible && proIds.has(kolId)) {
        skippedIds.add(kolId);
        continue;
      }
      if (!walletsVisible && !presetIds.has(kolId)) this.stripWalletFields(patch);
      // `squads` do arquivo novo vence; `fnfGroups` só entra traduzido, e um id
      // sem nome conhecido é descartado (era ponteiro para grupo de outra conta).
      if (patch.squads === undefined && fnfGroups) {
        patch.squads = fnfGroups
          .map((g) => legacyNames.get(g))
          .filter((n): n is string => Boolean(n));
      }
      byKol.set(kolId, { ...byKol.get(kolId), ...this.overrideData(patch) });
    }

    // Antes: um upsert por KOL em sequência — com a auditoria, duas idas ao
    // banco por linha, e um backup de 2 mil KOLs levava segundos. Agora os
    // NOVOS entram num `createMany` só e os existentes são atualizados com
    // concorrência limitada (não esgota o pool de conexões).
    //
    // `skipDuplicates`: se outra requisição criar o mesmo KOL entre a leitura e
    // a escrita, a linha dela fica (import concorrente da mesma conta — raro).
    // Trade-off da auditoria: os criados viram UM registro CREATE_MANY com a
    // contagem, em vez de um CREATE por KOL; as atualizações seguem com diff.
    const creates: Prisma.KolUserOverrideCreateManyInput[] = [];
    const updates: { kolId: string; data: OverridePatch }[] = [];
    for (const [kolId, data] of byKol) {
      if (existing.has(kolId)) {
        if (Object.keys(data).length) updates.push({ kolId, data });
      } else {
        creates.push({ userId, kolId, isCustom: !presetIds.has(kolId), ...data });
      }
    }

    await this.assertImportFits(userId, creates, byKol);

    if (creates.length) {
      await db.kolUserOverride.createMany({ data: creates, skipDuplicates: true });
    }
    await forEachLimit(updates, IMPORT_UPDATE_CONCURRENCY, ({ kolId, data }) =>
      db.kolUserOverride.update({ where: { userId_kolId: { userId, kolId } }, data }),
    );
    const imported = byKol.size;
    for (const id of byKol.keys()) skippedIds.delete(id);

    return { imported, skipped: skippedIds.size };
  }

  // ── Squads da conta ────────────────────────────────────────────────────────

  /**
   * Reescreve os squads DA CONTA em todos os KOLs, aplicando `next` a cada
   * lista. Devolve quantos KOLs mudaram.
   *
   * Filtra em memória: o volume por conta é pequeno e um filtro sobre coluna
   * Json no Prisma exigiria `{ not: DbNull }`, que não cobre "não é array".
   * Só os squads da conta são tocados — os do preset são globais e um usuário
   * não pode renomear nem apagar o squad de todo mundo por aqui.
   */
  private async rewriteOwnSquads(
    userId: string,
    next: (squads: string[]) => string[],
  ): Promise<{ updated: number }> {
    const db = this.prisma.getWriteClient();
    const rows = await db.kolUserOverride.findMany({
      where: { userId },
      select: { id: true, squads: true },
    });

    const changes = rows
      .map((r) => ({ id: r.id, squads: this.asStringArray(r.squads) ?? [] }))
      .map((r) => ({ id: r.id, squads: r.squads, wanted: next(r.squads) }))
      .filter((r) => r.wanted.join('\u0000') !== r.squads.join('\u0000'));

    await Promise.all(
      changes.map((r) =>
        db.kolUserOverride.update({
          where: { id: r.id },
          data: { squads: r.wanted as unknown as Prisma.InputJsonValue },
        }),
      ),
    );
    return { updated: changes.length };
  }

  /** Renomeia um squad da conta em todos os KOLs dela. */
  async renameSquad(userId: string, from: string, to: string): Promise<{ updated: number }> {
    const target = to.trim();
    if (!target) throw new NotFoundException('Invalid squad name');
    const key = from.trim().toLowerCase();
    return this.rewriteOwnSquads(userId, (squads) => {
      if (!squads.some((s) => s.trim().toLowerCase() === key)) return squads;
      // Dedup: renomear "Lair" para um nome que o KOL já tem não pode duplicar.
      const out: string[] = [];
      const seen = new Set<string>();
      for (const s of squads) {
        const name = s.trim().toLowerCase() === key ? target : s;
        const k = name.trim().toLowerCase();
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(name);
      }
      return out;
    });
  }

  /** Tira um squad da conta de todos os KOLs dela. */
  async deleteSquad(userId: string, name: string): Promise<{ updated: number }> {
    const key = name.trim().toLowerCase();
    return this.rewriteOwnSquads(userId, (squads) =>
      squads.filter((s) => s.trim().toLowerCase() !== key),
    );
  }

  /**
   * Backup da CONTA, no recorte da tela (mesmos filtros da listagem; sem
   * filtro = tudo da conta). Duas partes:
   *  - `kols`: os KOLs que o PRÓPRIO usuário criou, inteiros (com as carteiras
   *    dele) — é o que o import recria numa conta que não os tem;
   *  - `overrides`: as EDIÇÕES da conta nos KOLs do recorte — é o que o
   *    "Import backup" restaura.
   *
   * O índice da casa NÃO vai no arquivo. Antes `kols` levava todo KOL do
   * recorte com as carteiras, e uma conta PRO baixava o índice inteiro numa
   * requisição. Quem precisa das carteiras do índice para levar a um terminal
   * usa a seleção (`selectionWallets`), que tem teto por pedido e por dia.
   */
  async exportBackup(
    userId: string,
    q: KolQueryDto = {},
  ): Promise<{
    version: 1;
    exportedAt: string;
    kols: Array<Record<string, unknown>>;
    overrides: Record<string, unknown>;
    customIds: string[];
  }> {
    const db = this.prisma.getReadClient();
    const [{ states, filtered, walletsVisible, lockedIds }, allRows] = await Promise.all([
      this.filteredStates(userId, q),
      db.kolUserOverride.findMany({ where: { userId } }),
    ]);
    // KOLs com carteira aberta para esta conta (PRO: todos; senão os liberados).
    const openIds = new Set(
      states.filter((st) => KolIndexService.isOpen(st, walletsVisible)).map((st) => st.id),
    );
    // Card com cadeado não vai para o arquivo.
    const visible = filtered.filter((st) => !st.locked);
    this.sortStates(visible, q.sort);
    const inCut = new Set(visible.map((st) => st.id));
    // Ocultos ("deleted") não aparecem na listagem, mas a edição de ocultar é
    // da conta: sem filtro, o backup completo continua levando-os.
    const unfiltered = !q.search && (!q.view || q.view === 'all') && !q.tiers && !q.types && !q.squads;
    const rows = allRows.filter(
      (r) => !lockedIds.has(r.kolId) && (inCut.has(r.kolId) || (unfiltered && r.deleted)),
    );

    const kols = visible.filter((st) => st.isCustom).map((st) => ({
      id: st.id,
      name: st.name,
      relevance: st.relevance,
      tier: tierOf(st.relevance),
      types: st.types,
      squads: st.squads,
      twitter: st.twitter,
      notes: st.notes,
      // KOL da própria conta: as carteiras são dele (custom é sempre aberto).
      wallets: KolIndexService.isOpen(st, walletsVisible) ? st.wallets : [],
      walletCount: st.walletCount,
      isCustom: st.isCustom,
    }));

    const overrides: Record<string, unknown> = {};
    for (const r of rows) {
      const { kolId, name, relevance, types, squads, twitter, notes, avatar } = r;
      overrides[kolId] = {
        name,
        relevance,
        types,
        squads,
        twitter,
        notes,
        avatar,
        // Carteiras só dos KOLs abertos para a conta (o import segue a mesma regra).
        ...(openIds.has(kolId) && {
          walletsAdded: r.walletsAdded,
          walletsRemoved: r.walletsRemoved,
          dismissedSidewallets: r.dismissedSidewallets,
        }),
        deleted: r.deleted,
      };
    }
    return {
      version: 1,
      exportedAt: new Date().toISOString(),
      kols,
      overrides,
      customIds: rows.filter((r) => r.isCustom).map((r) => r.kolId),
    };
  }

  /**
   * Carteiras do recorte da tela, para "selecionar tudo do filtro" e levar a
   * um terminal. Só KOLs abertos para a conta (PRO: todos; senão os liberados
   * e os da própria conta). O teto por pedido e por dia é do controller.
   */
  async selectionWallets(
    userId: string,
    q: KolQueryDto = {},
  ): Promise<{
    kols: Array<{ id: string; name: string; squads: string[]; wallets: WalletRef[] }>;
    walletCount: number;
  }> {
    const { filtered, walletsVisible } = await this.filteredStates(userId, q);
    const open = filtered.filter(
      (st) => !st.locked && KolIndexService.isOpen(st, walletsVisible) && st.wallets.length > 0,
    );
    this.sortStates(open, q.sort);
    const kols = open.map((st) => ({
      id: st.id,
      name: st.name,
      squads: st.squads,
      wallets: st.wallets,
    }));
    const walletCount = new Set(kols.flatMap((k) => k.wallets.map((w) => w.address))).size;
    return { kols, walletCount };
  }

  /** Teto da conta antes de gravar UMA edição: KOLs editados e fotos próprias. */
  private async assertRoomFor(
    userId: string,
    kolId: string,
    avatar: string | null | undefined,
  ): Promise<void> {
    const db = this.prisma.getReadClient();
    const existing = await db.kolUserOverride.findUnique({
      where: { userId_kolId: { userId, kolId } },
      select: { avatar: true },
    });
    if (!existing && (await db.kolUserOverride.count({ where: { userId } })) >= maxOverrides()) {
      throw accountLimit(`Your account reached the limit of ${maxOverrides()} edited KOLs.`);
    }
    if (avatar && !existing?.avatar) {
      // `not: ''` também deixa o NULL de fora (semântica do SQL).
      const withAvatar = await db.kolUserOverride.count({
        where: { userId, avatar: { not: '' } },
      });
      if (withAvatar >= maxOwnAvatars()) {
        throw accountLimit(`You can set your own photo on up to ${maxOwnAvatars()} KOLs.`);
      }
    }
  }

  /** Teto da conta antes de gravar um import: o arquivo inteiro cabe ou nada entra. */
  private async assertImportFits(
    userId: string,
    creates: Prisma.KolUserOverrideCreateManyInput[],
    byKol: Map<string, OverridePatch>,
  ): Promise<void> {
    const db = this.prisma.getReadClient();
    const [total, customs, avatarRows] = await Promise.all([
      db.kolUserOverride.count({ where: { userId } }),
      db.kolUserOverride.count({ where: { userId, isCustom: true } }),
      db.kolUserOverride.findMany({
        where: { userId, avatar: { not: '' } },
        select: { kolId: true },
      }),
    ]);
    if (total + creates.length > maxOverrides()) {
      throw accountLimit(
        `This backup would take your account past ${maxOverrides()} edited KOLs.`,
      );
    }
    if (customs + creates.filter((c) => c.isCustom).length > maxCustomKols()) {
      throw accountLimit(
        `This backup would take your account past ${maxCustomKols()} KOLs of your own.`,
      );
    }
    const avatars = new Set(avatarRows.map((r) => r.kolId));
    for (const [kolId, data] of byKol) {
      if (data.avatar === undefined) continue;
      if (data.avatar) avatars.add(kolId);
      else avatars.delete(kolId);
    }
    if (avatars.size > maxOwnAvatars()) {
      throw accountLimit(
        `This backup has photos on ${avatars.size} KOLs; the limit is ${maxOwnAvatars()}.`,
      );
    }
  }

  // ── Preset (ADMIN) ─────────────────────────────────────────────────────────

  /**
   * Preset paginado e buscado NO BANCO, incluindo os excluídos (a tela de admin
   * mostra os dois). Antes devolvia a tabela inteira — 77 KB e crescendo.
   *
   * A busca por NOME usa `ILIKE`, que é o que o índice GIN/`gin_trgm_ops` de
   * `KolPreset.name` acelera. Endereço mora numa coluna JSON e não tem índice:
   * por isso só entra na busca quando o termo tem cara de endereço, via um
   * pré-filtro de ids — assim uma busca por nome não paga a varredura do JSON.
   */
  async listPreset(
    q: KolPresetQueryDto = {},
  ): Promise<{ items: KolPresetListItem[]; total: number }> {
    const db = this.prisma.getReadClient();
    const term = (q.search ?? '').trim();

    let where: Prisma.KolPresetWhereInput = q.access ? { access: q.access } : {};
    if (term) {
      const or: Prisma.KolPresetWhereInput[] = [
        { name: { contains: term, mode: 'insensitive' } },
        { squads: { has: term } },
      ];
      // Base58 e longo o bastante = provável endereço on-chain.
      if (/^[1-9A-HJ-NP-Za-km-z]{24,}$/.test(term)) {
        const hits = await db.$queryRaw<Array<{ id: string }>>(
          Prisma.sql`SELECT id FROM "KolPreset" WHERE wallets::text ILIKE ${'%' + term + '%'} LIMIT 500`,
        );
        if (hits.length) or.push({ id: { in: hits.map((h) => h.id) } });
      }
      where = { ...where, OR: or };
    }

    const [rows, total] = await Promise.all([
      db.kolPreset.findMany({
        where,
        // Sem `profile`: a linha do admin só precisa do resumo.
        select: PRESET_ADMIN_LIST_SELECT,
        orderBy: [{ relevance: 'desc' }, { name: 'asc' }],
        skip: q.offset ?? 0,
        take: q.limit ?? DEFAULT_LIMIT,
      }),
      db.kolPreset.count({ where }),
    ]);

    return {
      // Sem a lista de carteiras: a linha só mostra a contagem. Quem precisa dos
      // endereços é o editor, e ele busca por `GET /admin/kols/:id`.
      items: rows.map((r) => {
        const { wallets: _w, ...view } = this.toPresetView(r);
        return {
          ...view,
          walletCount: this.asWalletArray(r.wallets)?.length ?? 0,
          deletedAt: r.deletedAt ? r.deletedAt.getTime() : null,
        };
      }),
      total,
    };
  }

  /** Um KOL do preset, COM as carteiras — o editor do admin abre por aqui. */
  async getPreset(
    id: string,
  ): Promise<KolPresetView & { profile: KolProfile | null; deletedAt: number | null }> {
    const row = await this.prisma.getReadClient().kolPreset.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('KOL not found in the preset');
    return {
      ...this.toPresetView(row),
      profile: this.asProfile(row.profile),
      deletedAt: row.deletedAt ? row.deletedAt.getTime() : null,
    };
  }

  async createPreset(dto: CreateKolPresetDto): Promise<KolPresetView> {
    const row = await this.prisma.getWriteClient().kolPreset.create({
      data: {
        id: randomBytes(5).toString('hex'),
        name: dto.name,
        wallets: (dto.wallets ?? []) as unknown as Prisma.InputJsonValue,
        squads: dto.squads ?? [],
        relevance: dto.relevance ?? 20,
        types: dto.types ?? [],
        twitter: dto.twitter ?? '',
        telegramHandle: normalizeHandle(dto.telegramHandle),
        discordHandle: normalizeHandle(dto.discordHandle),
        fomoHandle: normalizeHandle(dto.fomoHandle),
        notes: dto.notes ?? '',
        avatar: dto.avatar ?? null,
        access: dto.access ?? 'PRO',
        ...this.profileData(dto.profile),
      },
    });
    this.presetChanged();
    return this.toPresetView(row);
  }

  async updatePreset(id: string, dto: UpdateKolPresetDto): Promise<KolPresetView> {
    const data: Prisma.KolPresetUpdateInput = {};
    if (dto.name !== undefined) data.name = dto.name ?? '';
    if (dto.wallets !== undefined) {
      data.wallets = dto.wallets as unknown as Prisma.InputJsonValue;
    }
    if (dto.squads !== undefined) data.squads = dto.squads;
    if (dto.relevance !== undefined) data.relevance = dto.relevance ?? 20;
    if (dto.types !== undefined) data.types = dto.types ?? [];
    if (dto.twitter !== undefined) data.twitter = dto.twitter ?? '';
    if (dto.telegramHandle !== undefined) {
      data.telegramHandle = normalizeHandle(dto.telegramHandle);
    }
    if (dto.discordHandle !== undefined) {
      data.discordHandle = normalizeHandle(dto.discordHandle);
    }
    if (dto.fomoHandle !== undefined) {
      data.fomoHandle = normalizeHandle(dto.fomoHandle);
    }
    if (dto.notes !== undefined) data.notes = dto.notes ?? '';
    // `avatar: null` no preset significa "sem avatar" (não há camada acima).
    if (dto.avatar !== undefined) data.avatar = dto.avatar;
    if (dto.access !== undefined) data.access = dto.access;
    // Ausente = não mexe (a tela de admin não envia o perfil ao editar o
    // resto); `null` = apaga o perfil e zera o resumo do card.
    if (dto.profile !== undefined) Object.assign(data, this.profileData(dto.profile));

    try {
      const row = await this.prisma
        .getWriteClient()
        .kolPreset.update({ where: { id }, data });
      this.presetChanged();
      return this.toPresetView(row);
    } catch {
      throw new NotFoundException('KOL not found in the preset');
    }
  }

  /** Exclusão SOFT — overrides e scans referenciam o id sem FK. */
  async removePreset(id: string): Promise<{ ok: true }> {
    const { count } = await this.prisma
      .getWriteClient()
      .kolPreset.updateMany({ where: { id, deletedAt: null }, data: { deletedAt: new Date() } });
    if (!count) throw new NotFoundException('KOL not found in the preset');
    this.presetChanged();
    return { ok: true };
  }

  async restorePreset(id: string): Promise<{ ok: true }> {
    const { count } = await this.prisma
      .getWriteClient()
      .kolPreset.updateMany({ where: { id }, data: { deletedAt: null } });
    if (!count) throw new NotFoundException('KOL not found in the preset');
    this.presetChanged();
    return { ok: true };
  }

  // ── Helpers ────────────────────────────────────────────────────────────────

  /** Acesso do KOL do preset; null = não é do preset (custom ou inexistente). */
  private async presetAccess(kolId: string): Promise<KolAccessValue | null> {
    const row = await this.prisma
      .getReadClient()
      .kolPreset.findFirst({ where: { id: kolId, deletedAt: null }, select: { access: true } });
    return row ? ((row.access as KolAccessValue | undefined) ?? 'PRO') : null;
  }

  /** O id existe no preset OU já é um custom deste usuário? */
  private async isKnownKol(userId: string, kolId: string): Promise<boolean> {
    const db = this.prisma.getReadClient();
    const [preset, own] = await Promise.all([
      db.kolPreset.count({ where: { id: kolId, deletedAt: null } }),
      db.kolUserOverride.count({ where: { userId, kolId } }),
    ]);
    return preset > 0 || own > 0;
  }

  /**
   * Monta o `data` do upsert respeitando a convenção do PATCH: chave ausente
   * (`undefined`) não entra; `null` vira NULL no banco (volta a herdar).
   */
  private overrideData(dto: UpdateKolOverrideDto): OverridePatch {
    const data: OverridePatch = {};
    if (dto.name !== undefined) data.name = dto.name;
    if (dto.relevance !== undefined) data.relevance = dto.relevance;
    if (dto.twitter !== undefined) data.twitter = dto.twitter;
    if (dto.notes !== undefined) data.notes = dto.notes;
    if (dto.avatar !== undefined) data.avatar = dto.avatar;
    if (dto.deleted !== undefined) data.deleted = dto.deleted;
    if (dto.types !== undefined) data.types = this.json(dto.types);
    if (dto.squads !== undefined) data.squads = this.json(dto.squads);
    if (dto.walletsAdded !== undefined) data.walletsAdded = this.json(dto.walletsAdded);
    if (dto.walletsRemoved !== undefined) data.walletsRemoved = this.json(dto.walletsRemoved);
    if (dto.dismissedSidewallets !== undefined) {
      data.dismissedSidewallets = this.json(dto.dismissedSidewallets);
    }
    return data;
  }

  /**
   * Colunas do perfil para gravar: o JSON saneado + o resumo do card derivado
   * dele (nunca vem à parte do cliente). `undefined` = nada a gravar.
   */
  private profileData(
    input: Record<string, unknown> | null | undefined,
  ): Partial<{
    profile: Prisma.InputJsonValue | Prisma.NullTypes.DbNull;
    farmRisk: string | null;
    pnl30d: number | null;
    winRate: number | null;
    researched: boolean;
    medals: string[];
  }> {
    if (input === undefined) return {};
    const profile = sanitizeKolProfile(input);
    return {
      profile: profile === null ? Prisma.DbNull : (profile as unknown as Prisma.InputJsonValue),
      ...profileSummary(profile),
    };
  }

  /** O JSON gravado já passou pelo saneador — só confere a forma mínima. */
  private asProfile(v: Prisma.JsonValue | null | undefined): KolProfile | null {
    return v && typeof v === 'object' && !Array.isArray(v) && (v as { v?: unknown }).v === 1
      ? (v as unknown as KolProfile)
      : null;
  }

  /** Resumo do card a partir das colunas do preset (KOL custom: tudo vazio). */
  private summaryOf(
    p: {
      farmRisk?: string | null;
      pnl30d?: number | null;
      winRate?: number | null;
      researched?: boolean;
      medals?: string[];
    } | null,
  ): KolProfileSummary {
    return {
      farmRisk: (p?.farmRisk as FarmRisk | null | undefined) ?? null,
      pnl30d: p?.pnl30d ?? null,
      winRate: p?.winRate ?? null,
      researched: p?.researched ?? false,
      medals: p?.medals ?? [],
    };
  }

  /** `null` em coluna Json precisa ser `DbNull` (NULL do SQL), não JSON `null`. */
  private json(v: unknown): Prisma.InputJsonValue | Prisma.NullTypes.DbNull {
    return v === null ? Prisma.DbNull : (v as Prisma.InputJsonValue);
  }

  private asStringArray(v: Prisma.JsonValue | null): string[] | null {
    return Array.isArray(v) ? (v as string[]) : null;
  }

  private asWalletArray(v: Prisma.JsonValue | null): WalletRef[] | null {
    return Array.isArray(v) ? (v as unknown as WalletRef[]) : null;
  }

  private toPresetView(r: {
    id: string;
    name: string;
    wallets: Prisma.JsonValue;
    squads: string[];
    relevance: number;
    types: string[];
    twitter: string;
    telegramHandle: string;
    discordHandle: string;
    fomoHandle: string;
    notes: string;
    avatar: string | null;
    farmRisk?: string | null;
    pnl30d?: number | null;
    winRate?: number | null;
    researched?: boolean;
    medals?: string[];
    access?: string;
  }): KolPresetView {
    return {
      id: r.id,
      name: r.name,
      wallets: this.asWalletArray(r.wallets) ?? [],
      squads: r.squads,
      relevance: r.relevance,
      types: r.types,
      twitter: r.twitter,
      telegramHandle: r.telegramHandle,
      discordHandle: r.discordHandle,
      fomoHandle: r.fomoHandle,
      notes: r.notes,
      avatar: r.avatar,
      access: (r.access as KolAccessValue | undefined) ?? 'PRO',
      ...this.summaryOf(r),
    };
  }

  private toOverrideView(r: {
    kolId: string;
    name: string | null;
    relevance: number | null;
    types: Prisma.JsonValue | null;
    squads: Prisma.JsonValue | null;
    twitter: string | null;
    notes: string | null;
    avatar: string | null;
    walletsAdded: Prisma.JsonValue | null;
    walletsRemoved: Prisma.JsonValue | null;
    dismissedSidewallets: Prisma.JsonValue | null;
    isCustom: boolean;
    deleted: boolean;
    updatedAt: Date;
  }): KolOverrideView {
    return {
      kolId: r.kolId,
      name: r.name,
      relevance: r.relevance,
      types: this.asStringArray(r.types),
      squads: this.asStringArray(r.squads),
      twitter: r.twitter,
      notes: r.notes,
      avatar: r.avatar,
      walletsAdded: this.asWalletArray(r.walletsAdded),
      walletsRemoved: this.asStringArray(r.walletsRemoved),
      dismissedSidewallets: this.asStringArray(r.dismissedSidewallets),
      isCustom: r.isCustom,
      deleted: r.deleted,
      updatedAt: r.updatedAt.getTime(),
    };
  }
}
