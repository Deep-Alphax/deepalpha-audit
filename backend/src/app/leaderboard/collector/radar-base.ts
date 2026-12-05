import { readFile } from 'fs/promises';
import { join } from 'path';
import { LaunchLists } from './gmgn-metrics';

/*
 * Base do radar que o coletor relê todo dia (pessoas, wallets, reputação dada
 * à mão e leitura on-chain). Gerada por `scripts/leaderboard-radar-base.js` a
 * partir de uma rodada da pesquisa; só traz os campos que o modelo usa.
 *
 * Lida do disco só durante a coleta (não fica em memória): a VPS tem 1 GB.
 */

export type Reputation = 'respeitado' | 'neutro' | 'farmer' | 'rugger';
/** Nomes do modelo (minúsculos); `TIER_ID` traduz para o id do contrato. */
export type ManualTier = 'super alpha' | 'alpha' | 'diamond' | 'platinum' | 'gold' | 'silver' | 'wood';

export interface RadarWalletRef {
  address: string;
  /** SOLANA | EVM | outra rede marcada na pesquisa */
  net: string;
  tags: string[];
  pnlUsd: number | null;
}

export interface RadarPerson {
  handle: string;
  oldHandle: string | null;
  name: string;
  photoUrl: string | null;
  origins: string[];
  tags: string[];
  smartFollowers: number | null;
  followers: number | null;
  followedBy: number | null;
  /** A lista dos seguidores de maior peso (smart followers) desta pessoa foi lida. */
  smartList: boolean;
  /** Smart followers de cada seguidor de elite (1.000 ou mais) dessa lista. */
  eliteFollowers: number[];
  /** Grande nome do mercado que entra como perfil, mesmo sem wallet. */
  bigName: boolean;
  /** Motion fixado à mão pela curadoria (0 a 100); null = vale a conta do modelo. */
  manualMotion: number | null;
  xValidated: string | null;
  verified: boolean;
  kolscan: {
    pnl30dSol: number | null;
    trades30d: number | null;
    wins30d: number | null;
    rank30d: number | null;
    rank7d: number | null;
  } | null;
  /** Contratos apagados do X; null = pessoa sem esse levantamento. */
  deletedCas: number | null;
  dd: {
    base: string | null;
    style: string;
    alerts: string[];
    /** Na ordem de `alerts`: o alerta é de classe adversa (só esses pesam no modelo). */
    adverse: boolean[];
    weakClaims: number;
    history: number;
  } | null;
  wallets: RadarWalletRef[];
}

export interface RadarWallet {
  address: string;
  net: string;
  /** Veio do ranking de PnL da BSC: só é lida na BSC. */
  bscRanked: boolean;
}

/** Leitura por RPC. Campo AUSENTE (undefined) = não lido; o modelo distingue. */
export interface OnchainReading {
  sol?: number;
  tx30d?: number;
  txEstimated: boolean;
  fullHistory: boolean;
}

export interface RadarBase {
  version: 2;
  people: RadarPerson[];
  wallets: RadarWallet[];
  reputation: Array<{ handle: string; reputation: Reputation | null; manualTier: ManualTier | null }>;
  onchain: Record<string, OnchainReading>;
  /** Lista de tokens criados já lida de cada wallet: separa lançamento de NFT. */
  launches: Record<string, LaunchLists>;
}

export const RADAR_BASE_FILE = join(__dirname, 'data', 'radar-base.json');

export async function loadRadarBase(file = RADAR_BASE_FILE): Promise<RadarBase> {
  const raw = JSON.parse(await readFile(file, 'utf8')) as RadarBase;
  // versão 2 = base com os campos da regra de 04/12/2026 (alertas por classe, lista de
  // smart followers, lançamentos). Base antiga com o modelo novo daria nível errado.
  if (raw?.version !== 2 || !Array.isArray(raw.people) || !Array.isArray(raw.wallets)) {
    throw new Error(`Base do radar inválida em ${file}`);
  }
  raw.reputation ??= [];
  raw.onchain ??= {};
  raw.launches ??= {};
  return raw;
}
