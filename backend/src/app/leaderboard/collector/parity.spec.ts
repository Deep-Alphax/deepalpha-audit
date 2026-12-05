import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { ChainReading, GMGN_CHAINS, walletMetrics, WalletReadings } from './gmgn-metrics';
import { memoMetrics, runModel } from './pipeline';
import { loadRadarBase } from './radar-base';

/*
 * Paridade com o coletor original em Python (kol-radar). Opcional: só roda com
 *   LEADERBOARD_PARITY_GMGN = pasta de cache da GMGN do radar (profits/stats/holdings)
 *   LEADERBOARD_PARITY_JSON = foto gerada pelo Python com o MESMO cache:
 *     RADAR_DADOS=<dados> GMGN_CACHE=<cache> python -I scripts/coletor_diario.py \
 *       --dry-run --sem-gmgn --saida py.json
 *   (Python 3.12 ou mais novo: o `sum()` mudou na 3.12 e o último dígito chega à foto.)
 * `<dados>` é a MESMA pasta que gerou a base (`scripts/leaderboard-radar-base.js`).
 * Use sempre que o Bernardo mudar o modelo (niveis.py) ou a base.
 */
const CACHE = process.env.LEADERBOARD_PARITY_GMGN;
const REF = process.env.LEADERBOARD_PARITY_JSON;
const run = CACHE && REF && existsSync(CACHE) && existsSync(REF) ? describe : describe.skip;

function readCache(dir: string, address: string): WalletReadings {
  const out: WalletReadings = {};
  const read = (step: string, chain: string) => {
    const f = join(dir, step, `${chain}_${address}.json`);
    if (!existsSync(f)) return null;
    try {
      return JSON.parse(readFileSync(f, 'utf8'));
    } catch {
      return null;
    }
  };
  for (const chain of GMGN_CHAINS) {
    const r: ChainReading = {
      profits: read('profits', chain),
      stats: read('stats', chain),
      holdings: read('holdings', chain),
    };
    if (r.profits) out[chain] = r;
  }
  return out;
}

run('paridade com o coletor em Python', () => {
  it('mesma foto (fora o horário)', async () => {
    const base = await loadRadarBase();
    const ref = JSON.parse(readFileSync(REF!, 'utf8'));
    const metricsOf = memoMetrics((a) => walletMetrics(readCache(CACHE!, a), base.launches[a]));
    const out = runModel(base, metricsOf, {}, new Date(ref.takenAt));

    expect(out.snapshot.traders.length).toBe(ref.traders.length);
    expect(out.snapshot.wallets.length).toBe(ref.wallets.length);
    // primeiro trader diferente, com o campo, para o diff ficar legível
    for (let i = 0; i < ref.traders.length; i++) {
      expect({ i, ...out.snapshot.traders[i] }).toEqual({ i, ...ref.traders[i] });
    }
    for (let i = 0; i < ref.wallets.length; i++) {
      expect({ i, ...out.snapshot.wallets[i] }).toEqual({ i, ...ref.wallets[i] });
    }
  }, 120_000);
});
