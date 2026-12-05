import { WalletMetrics } from './gmgn-metrics';
import { logScale, maxBy, pyRound, pySum, thousands, W } from './py';
import { ManualTier, OnchainReading, RadarBase, RadarPerson, Reputation } from './radar-base';

/*
 * Nível (Super alpha até Wood), nota e risco de farm de cada pessoa do radar.
 * Porte FIEL de kol-radar/scripts/niveis.py (modelo de 04/12/2026: motion por
 * alcance ou impacto, Alpha exige motion, Super alpha só por curadoria, e só o
 * alerta de classe adversa pesa). Mudou lá, muda aqui e sobe MODEL_VERSION em
 * pipeline.ts — o teste de paridade compara as duas saídas.
 *
 * A pergunta que o nível responde é "um trader leigo pode seguir esta pessoa?",
 * não "quem lucrou mais". O risco de farm desconta o PnL, derruba a confiança
 * para copiar e trava o teto do nível.
 *
 * Diferença de forma (não de número): os motivos já saem em inglês, no texto
 * que as regras de tradução do coletor produziam a partir do português.
 */

export const LEVELS = ['Super alpha', 'Alpha', 'Diamond', 'Platinum', 'Gold', 'Silver', 'Wood'] as const;
export type Level = (typeof LEVELS)[number];
const SLOTS: Record<Level, number> = {
  'Super alpha': 12, Alpha: 27, Diamond: 38, Platinum: 32, Gold: 33, Silver: 23, Wood: 19,
};

export const WEIGHTS = {
  historico: 25, motion: 30, confianca: 15, pnl: 10, reputacao: 15, bag: 3, atividade: 2,
} as const;
export type Component = keyof typeof WEIGHTS;

const MOTION_REFERENCE = 85;
/** Os seguidores totais só contam até o que os smart followers sustentam. */
const FOLLOWERS_PER_SMART = 150;
/** Sem smart followers medidos, os seguidores contam até este teto. */
const FOLLOWERS_NO_SMART = 30_000;
/** 20 seguidores de elite com 3.500 smart followers cada: nota 100. */
const ELITE_MAX = 20 * 3.5 ** 2;
const MANUAL_REPUTATION: Record<Reputation, [number, Level | null]> = {
  respeitado: [25, null], neutro: [0, null], farmer: [-30, 'Diamond'], rugger: [-50, 'Platinum'],
};
const MIN_COVERAGE = 60;
/** Nota mínima para os níveis de cima: vaga que ninguém merece desce. */
const FLOOR: Partial<Record<Level, number>> = { 'Super alpha': 62, Alpha: 52 };
/** Não operam nas trenches (pela pesquisa): entram como perfil, não como wallet para copiar. */
const PERSONALITIES = new Set([
  'cobie', 'cl207', 'soby0x', 'cc2ventures', 'thecryptodog', 'dingalingts',
  'finnbags', 'soljakey', 'a1lon9', 'notthreadguy', 'inversebrah',
]);
/** Preços de 28/11/2026 (CoinGecko), só para converter saldo nativo em dólar. */
const SOL_USD = 70.31;
const NATIVE_USD: Record<string, number> = { sol: SOL_USD, bsc: 551.26, base: 1643.42, eth: 1643.42 };
const RISK_MEDIUM = 30;
const RISK_HIGH = 55;
const CAP_HIGH: Level = 'Diamond';

const SCALPER = /scalp|alt[íi]ssima frequ[êe]ncia|alta frequ[êe]ncia|segundos|high[- ]frequency/iu;
const DEV = new RegExp(`(?<!${W})dev(?!${W})|devscan|deployer`, 'iu');
const NW = '[^\\p{L}\\p{N}_]';
/** `\b` do Python 3 (Unicode): o `\b` do JavaScript só enxerga ASCII. */
const B0 = `(?<!${W})`;
const B1 = `(?!${W})`;
// insider: só wallet de insider de token (não "insider trading" de ações nem o site
// Business Insider); farm: não casa "farmacêutica"; rug: não casa "Rug Radio".
const ACCUSATION = new RegExp(
  'copy ?trad|quem (o )?(copia|segue)|carteiras (ligadas|laterais)|' +
    'wallets? (ligadas?|laterai?s?|lateral|paralelas?)|' +
    `vend${W}+ em cima|dump|(?<!crowdfund )(?<!business )${B0}insiders?${B1}(?! trading)|` +
    `${B0}rug(?! radio)${W}*|promo${W}+ pag|pump and dump|extrai|` +
    `bundl|${B0}farm(?:er|ers|ing|a|am|ar|ou|ando)?${B1}|golp|scam|liquidez de sa[íi]da|despej|dren|limp${W}*${NW}{0,3}o sol|` +
    'deployer|falso|engan|esvazi|conta demo|varejo no preju',
  'iu',
);

/**
 * Os alertas da pesquisa que contam no modelo: só os de classe adversa (registro ou
 * processo legal, relato de terceiro, alegação pública). Nota, fato e divulgação
 * pesam zero. A classe vem marcada na base, na ordem dos alertas.
 */
const adverseAlerts = (p: RadarPerson): string[] =>
  (p.dd?.alerts || []).filter((_, i) => p.dd!.adverse[i]);

/** Soma das métricas da GMGN de todas as wallets da pessoa (`resumo_gmgn`). */
export interface GmgnSummary {
  wallets: number;
  tokens: number;
  winrate: number | null;
  pnl30: number;
  pnlAll: number;
  suspicious: boolean;
  x5: number;
  holdMedianS: number | null;
  soldReceivedPct: number | null;
  top1Pct: number | null;
  created: number;
  wash: boolean;
  bagUsd: number;
  main: WalletMetrics;
}

export interface Assessment {
  person: RadarPerson;
  /** Métricas de cada wallet da pessoa, na ordem de `person.wallets`. */
  walletMetrics: Array<WalletMetrics | null>;
  g: GmgnSummary | null;
  farm: number;
  farmReasons: string[];
  pace: number;
  paceReasons: string[];
  riskBand: 'high' | 'medium' | 'low';
  /** Notas cruas por componente, na ordem em que o modelo as monta. */
  components: Partial<Record<Component, number>>;
  coverage: number;
  /** round(nota, 1) */
  score: number;
  cap: Level | null;
  personality: boolean;
  level: Level | null;
  manualLevel: boolean;
  /** Ordem dentro do nível: nota + bônus de motion. */
  order: number;
}

/** Nota inteira de um componente (`round(v)`), como vai para a foto. */
export const componentScore = (v: number): number => pyRound(v);

export function summarize(ms: Array<WalletMetrics | null>): GmgnSummary | null {
  const gs = ms.filter((m): m is WalletMetrics => !!m);
  if (!gs.length) return null;
  const valid = gs.filter((g) => !g.suspiciousPnl);
  // somas de inteiros são exatas; as de float seguem o sum() do Python
  let tokens = 0, sold = 0, x5 = 0, pnl30 = 0, pnlAll = 0, recv = 0;
  for (const g of gs) {
    tokens += g.tokens || 0;
    sold += g.soldUsd || 0;
    x5 += g.x5 || 0;
    recv += (g.soldReceivedPct || 0) * (g.soldUsd || 0);
  }
  // `winrate or 0` vira int 0 quando a taxa é zero: o produto é int e soma sem compensação
  const wins = pySum(
    gs.map((g) => (g.tokens || 0) * (g.winrate || 0)),
    (i) => !gs[i].winrate,
  );
  const bag = pySum(gs.map((g) => (g.nativeBalance || 0) * NATIVE_USD[g.chain]));
  for (const g of valid) {
    pnl30 += g.pnl30;
    pnlAll += g.pnlAll;
  }
  const main = maxBy(gs, (g) => g.buys + g.sells)!;
  const withHold = gs.filter((g) => g.holdMedianS !== null);
  const best = maxBy(valid, (g) => g.pnl30);
  return {
    wallets: gs.length,
    tokens,
    winrate: tokens ? wins / tokens : null,
    pnl30,
    pnlAll,
    suspicious: gs.some((g) => g.suspiciousPnl),
    x5,
    holdMedianS: withHold.length ? maxBy(withHold, (g) => g.closedPositions)!.holdMedianS : null,
    soldReceivedPct: sold > 1000 ? pyRound(recv / sold) : null,
    top1Pct: best && best.pnl30 > 0 ? best.top1Pct : null,
    created: Math.max(...gs.map((g) => g.created)),
    wash: gs.some((g) => g.tags.includes('wash_trader')),
    bagUsd: bag,
    main,
  };
}

/** Texto do tempo de posição, como o radar escreve (`tempo`), já em inglês. */
function holdText(sec: number): string {
  if (sec < 120) return `${pyRound(sec)} seconds`;
  return `${pyRound(sec / 60)} minutes`; // só chega aqui com hold < 600
}

/** `4.284` → `4,284` em qualquer número do texto (pós-processamento da tradução). */
const fixThousands = (s: string): string => s.replace(/(?<=\d)\.(?=\d{3}\b)/g, ',');

interface Readings {
  read: OnchainReading[];
  tx: number | null;
}

function farmRisk(p: RadarPerson, g: GmgnSummary | null, tx: number | null) {
  const k = p.kolscan;
  const dd = p.dd;
  let farm = 0, pace = 0;
  const mf: string[] = [];
  const mr: string[] = [];

  // --- ritmo: estilo que um leigo não consegue copiar
  const tokens = Math.max(k?.trades30d || 0, g?.tokens || 0);
  const winRate = k?.trades30d ? (k.wins30d ?? 0) / k.trades30d : g?.winrate ?? null;
  if (tokens >= 3000) {
    pace += 45;
    mr.push(`Traded ${thousands(tokens)} tokens in 30 days, more than 100 a day`);
  } else if (tokens >= 1500) {
    pace += 35;
    mr.push(`Traded ${thousands(tokens)} tokens in 30 days, more than 50 a day`);
  } else if (tokens >= 500) {
    pace += 15;
    mr.push(`Traded ${thousands(tokens)} tokens in 30 days`);
  }
  if (tokens >= 500 && winRate !== null && winRate < 0.45) {
    pace += 10;
    mr.push(`Wins ${pyRound(winRate * 100)}% of trades: profits from volume, not from picking`);
  }
  const hold = g?.holdMedianS ?? null;
  if (hold !== null && hold < 60) {
    pace += 30;
    mr.push(`Median hold of ${pyRound(hold)} seconds: copiers cannot get in and out in time`);
  } else if (hold !== null && hold < 600) {
    pace += 15;
    mr.push(`Median hold of ${holdText(hold)}`);
  }
  // na pesquisa feita pelo X o ritmo já vem da GMGN; a palavra solta no texto não conta
  const onlyX = !!dd?.base && !dd.base.includes('web');
  if (!onlyX && SCALPER.test(dd?.style || '')) {
    pace += 20;
    mr.push('Described in research as a high-frequency scalper');
  }
  if (tx !== null && tx >= 30_000) {
    pace += 10;
    mr.push('Copy-trade bots surround the wallet: manual copiers get in after them');
  }

  // --- farm (estrutural): lucrar em cima de quem segue
  if (g?.wash) {
    farm += 35;
    mf.push(
      'GMGN applies its automated wash-trading label to a tracked wallet, so volume and profit may be overstated. ' +
        "The label is GMGN's and was not independently verified",
    );
  }
  const vr = g?.soldReceivedPct ?? null;
  if (vr !== null && vr >= 25) {
    farm += 30;
    mf.push(`${vr}% of the tokens sold in 30 days arrived by transfer from another wallet, so the tracked wallets show only part of the activity`);
  } else if (vr !== null && vr >= 10) {
    farm += 15;
    mf.push(`${vr}% of the tokens sold in 30 days arrived by transfer from another wallet, so the tracked wallets show only part of the activity`);
  }
  const created = g?.created || 0;
  if (created >= 1000) {
    // fábrica de tokens: sozinho já é risco alto
    farm += 55;
    mf.push(`${thousands(created)} tokens were created from the tracked wallets (GMGN data). Copiers may end up buying tokens launched by the same wallets`);
  } else if (created >= 100) {
    farm += 30;
    mf.push(`${thousands(created)} tokens were created from the tracked wallets (GMGN data). Copiers may end up buying tokens launched by the same wallets`);
  } else if (created >= 20) {
    farm += 15;
    mf.push(`${thousands(created)} tokens were created from the tracked wallets (GMGN data)`);
  }
  const tags = allTags(p);
  const devs = [...tags].filter((t) => DEV.test(t)).sort();
  if (devs.length && created < 20) {
    farm += 15;
    mf.push(`Labelled as a token creator (${devs.slice(0, 3).join(', ')})`);
  }
  const nSol = p.wallets.filter((w) => w.net === 'SOLANA').length;
  if (nSol >= 8) {
    farm += 15;
    mf.push(`${nSol} Solana wallets are linked to this profile, so a single wallet shows only part of the activity`);
  } else if (nSol >= 5) {
    farm += 10;
    mf.push(`${nSol} Solana wallets are linked to this profile, so a single wallet shows only part of the activity`);
  }
  const deleted = p.deletedCas || 0;
  if (deleted >= 100) {
    farm += 20;
    mf.push(`${deleted} posts with token contract addresses were later deleted from X`);
  } else if (deleted >= 20) {
    farm += 10;
    mf.push(`${deleted} posts with token contract addresses were later deleted from X`);
  }
  const acc = adverseAlerts(p).filter((a) => ACCUSATION.test(a));
  if (acc.length) {
    farm += Math.min(30, 12 * acc.length);
    mf.push('Third-party reports, public allegations or legal matters on record (see Alerts)');
  }
  return {
    farm: Math.min(100, farm),
    farmReasons: mf.map(fixThousands),
    pace: Math.min(100, pace),
    paceReasons: mr.map(fixThousands),
  };
}

const allTags = (p: RadarPerson): Set<string> =>
  new Set([...p.tags, ...p.wallets.flatMap((w) => w.tags)]);

interface Ctx {
  reputation: Reputation | null;
}

function assess(
  p: RadarPerson,
  walletMetrics: Array<WalletMetrics | null>,
  onchain: Record<string, OnchainReading>,
  ctx: Ctx,
): Assessment {
  const comp: Partial<Record<Component, number>> = {};
  const read = p.wallets
    .filter((w) => w.net === 'SOLANA')
    .map((w) => onchain[w.address])
    .filter((c): c is OnchainReading => !!c && c.sol !== undefined);
  const withTx = read.filter((c) => c.tx30d !== undefined && (c.txEstimated || c.fullHistory));
  const k = p.kolscan;
  const dd = p.dd;
  const g = summarize(walletMetrics);
  const smart = p.smartFollowers;
  const followers = p.followers;
  let tx: number | null = null;
  if (withTx.length) {
    tx = 0;
    for (const c of withTx) tx += Math.min(c.tx30d as number, 100_000);
  }

  const risk = farmRisk(p, g, tx);
  const riskBand = risk.farm >= RISK_HIGH ? 'high' : risk.farm >= RISK_MEDIUM ? 'medium' : 'low';

  let frPnl = 0;
  for (const w of p.wallets) frPnl += w.pnlUsd || 0;
  const ksPnl = (k?.pnl30dSol || 0) * SOL_USD;
  const pnl = g ? g.pnl30 : Math.max(frPnl, ksPnl);
  let bagUsd: number | null = null;
  if (g) bagUsd = pyRound(g.bagUsd);
  else if (read.length) {
    const sols = read.map((c) => c.sol as number);
    const sol = pySum(sols, (i) => Number.isInteger(sols[i]));
    bagUsd = pyRound(pyRound(sol, 1) * SOL_USD);
  }
  const life = g ? g.pnlAll : null;
  const tags = allTags(p);

  // Cada componente guarda se é `int` no Python: muda a soma da nota (ver pySum).
  const ints: Partial<Record<Component, boolean>> = {};
  const set = (c: Component, v: number, isInt: boolean) => {
    comp[c] = v;
    ints[c] = isInt;
  };
  /** `max(0, min(100, x))` do Python, com o tipo do resultado. */
  const clamp = (v: number, isInt: boolean): [number, boolean] => {
    const [a, ai] = v < 100 ? [v, isInt] : [100, true];
    return a > 0 ? [a, ai] : [0, true];
  };

  // 1. Histórico de longo prazo
  let h = 15;
  let hInt = true;
  if (life !== null && life > 0) {
    h += 0.45 * logScale(life, 20_000, 10_000_000);
    hInt = false;
  } else if (life !== null && life < 0) h -= 20;
  const createdAt = g?.main.createdAt;
  if (createdAt) {
    const years = Math.max(0, (1795900000 - createdAt) / 31_536_000);
    if (years * 7.5 < 15) {
      h += years * 7.5;
      hInt = false;
    } else h += 15;
  }
  const facts = dd?.history || 0;
  if (facts) h += Math.min(dd?.base && !dd.base.includes('web') ? 9 : 15, 3 * facts);
  if (k?.rank30d || k?.rank7d) h += 8;
  if (g && g.x5 >= 3) h += 7;
  if (tags.has('smart_degen') || tags.has('High Profit 30D')) h += 5;
  set('historico', ...clamp(h, hInt));

  // 2. Motion: atrair a atenção do CT (alcance) ou mover o mercado (impacto). Vale o mais
  // forte dos dois caminhos, com um bônus pequeno do outro: trader bom sem X chega lá pelo
  // impacto, e nome grande no CT não perde por falta de dado de impacto.
  const reach: Array<[number, number]> = [];
  let countedFollowers = followers;
  if (followers && smart !== null) countedFollowers = Math.min(followers, smart * FOLLOWERS_PER_SMART);
  else if (followers) countedFollowers = Math.min(followers, FOLLOWERS_NO_SMART);
  // Com a lista dos seguidores de maior peso, cada seguidor de elite (1.000+ smart
  // followers) vale (smart dele / 1.000)². Sem a lista, fica a conta antiga.
  const hasList = p.smartList;
  if (smart !== null) reach.push([hasList ? (p.followedBy ? 0.5 : 0.6) : 0.65, logScale(smart, 10, 3000)]);
  if (hasList) {
    const points = pySum(p.eliteFollowers.map((s) => (s / 1000) * (s / 1000)));
    reach.push([0.3, points ? logScale(points, 1, ELITE_MAX) : 0]);
  }
  if (p.followedBy) reach.push([hasList ? 0.1 : 0.25, logScale(p.followedBy, 1, 100)]);
  if (countedFollowers) reach.push([0.1, logScale(countedFollowers, 2000, 1_000_000)]);
  const reachScore = reach.length
    ? pySum(reach.map(([a, b]) => a * b)) / pySum(reach.map(([a]) => a))
    : null;

  let impact = 0;
  let hasImpact = false;
  if (g && g.x5) {
    impact += 0.35 * logScale(g.x5, 1, 30);
    hasImpact = true;
  }
  const isPublic =
    p.origins.some((o) => o === 'kolscan' || o === 'kolscan brasil') ||
    ['KOL', 'KOLSCAN', 'kol'].some((t) => tags.has(t));
  if (isPublic) {
    impact += 15;
    hasImpact = true;
  }
  if (k?.rank30d || k?.rank7d) {
    impact += 10;
    hasImpact = true;
  }
  if (tx !== null && tx >= 30_000) {
    impact += 10;
    hasImpact = true;
  }
  if ((bagUsd || 0) >= 10_000) {
    impact += 0.15 * logScale(bagUsd, 10_000, 5_000_000);
    hasImpact = true;
  }
  const impactScore = hasImpact ? Math.min(100, impact) : null;

  if (reachScore !== null && impactScore !== null) {
    set('motion', Math.min(100, Math.max(reachScore, impactScore) + 0.2 * Math.min(reachScore, impactScore)), false);
  } else if (reachScore !== null) set('motion', reachScore, false);
  else if (impactScore !== null) set('motion', impactScore, false);
  // A medida acima é de trader do CT: para nome muito grande ela erra para baixo,
  // e a curadoria pode fixar o motion à mão.
  if (p.manualMotion !== null) set('motion', p.manualMotion, false);

  // 3. Confiança para copiar
  // sem nenhuma operação lida (nem GMGN nem kolscan) não dá para dizer que é seguro copiar
  const noReading = !g && !(k?.trades30d || 0);
  if (noReading && (read.length || k)) set('confianca', 50, true);
  else if (read.length || k || g) {
    const conf = 100 - risk.farm - 0.5 * risk.pace;
    set('confianca', conf > 0 ? conf : 0, !(conf > 0));
  }

  // 4. Resultado recente: no bear market pesa pouco e não pune quem tem histórico
  if (g && g.suspicious) set('pnl', 10, true);
  else if (pnl > 0) set('pnl', logScale(pnl, 2000, 300_000) * (1 - (0.6 * risk.farm) / 100), false);
  else if (life !== null && life > 0) set('pnl', 35, true);
  else if (p.wallets.length) set('pnl', 15, true);

  // 5. Reputação
  if (smart !== null || dd || p.deletedCas !== null) {
    let r = 60;
    if (p.verified) r += 5;
    if (p.xValidated === 'nao') r -= 5;
    const alerts = adverseAlerts(p).length;
    if (alerts) r -= Math.min(45, 11 * alerts);
    const weak = dd?.weakClaims || 0;
    // alegação isolada, sem evidência: pesa pouco e não trava o nível
    if (weak) r -= Math.min(12, 4 * weak);
    const deleted = p.deletedCas || 0;
    if (deleted >= 5) r -= deleted >= 100 ? 25 : deleted >= 20 ? 15 : 8;
    if (ctx.reputation) r += MANUAL_REPUTATION[ctx.reputation][0];
    set('reputacao', Math.max(0, Math.min(100, r)), true);
  }

  if (bagUsd !== null) set('bag', logScale(bagUsd, 50, 200_000), false);
  const turnover = Math.max(k?.trades30d || 0, g?.tokens || 0);
  if (turnover) set('atividade', logScale(turnover, 5, 300), false);

  // Travas: só o que protege o leigo. Vale a mais baixa.
  const caps: Level[] = [];
  // grande nome que entra sem wallet também é personalidade
  const personality = PERSONALITIES.has(p.handle.toLowerCase()) || p.bigName;
  if (risk.farm >= RISK_HIGH) caps.push(CAP_HIGH);
  if (ctx.reputation !== 'respeitado') {
    // a ficha de A não pesa em B: ser citado no alerta de outra pessoa vale zero
    const accusations = adverseAlerts(p).filter((a) => ACCUSATION.test(a)).length;
    if (accusations >= 1) caps.push('Diamond');
  }
  if (ctx.reputation && MANUAL_REPUTATION[ctx.reputation][1]) caps.push(MANUAL_REPUTATION[ctx.reputation][1]!);
  if (g?.wash) caps.push('Alpha');
  if (comp.confianca !== undefined && comp.confianca < 50) caps.push('Alpha');
  // Alpha exige motion. Sem dado nenhum de motion não trava: falta de dado (sem X e
  // sem impacto lido) não é motion baixo.
  if (comp.motion !== undefined && comp.motion < 50) caps.push('Diamond');
  if (personality) caps.push('Alpha');
  if (noReading && !personality) caps.push('Diamond');
  if (g && !(g.pnl30 || 0) && !(g.winrate || 0)) caps.push('Alpha');
  if (life !== null && life < 0) caps.push('Diamond');
  if (g && g.suspicious) caps.push('Diamond');
  const cap = caps.length ? maxBy(caps, (c) => LEVELS.indexOf(c))! : null;

  const keys = Object.keys(comp) as Component[];
  let weight = 0;
  for (const c of keys) weight += WEIGHTS[c];
  const total = pySum(
    keys.map((c) => WEIGHTS[c] * comp[c]!),
    (i) => !!ints[keys[i]],
  );
  const score = weight ? total / weight : 0;

  return {
    person: p,
    walletMetrics,
    g,
    ...risk,
    riskBand,
    components: comp,
    coverage: weight,
    score: pyRound(score, 1),
    cap,
    personality,
    level: null,
    manualLevel: false,
    order: 0,
  };
}

const LEVEL_BY_NAME: Record<ManualTier, Level> = {
  'super alpha': 'Super alpha', alpha: 'Alpha', diamond: 'Diamond', platinum: 'Platinum',
  gold: 'Gold', silver: 'Silver', wood: 'Wood',
};

/**
 * Nota, nível e risco de cada pessoa (`calcular`). `metricsOf` devolve as
 * métricas da GMGN de um endereço (null = sem leitura). Devolve as avaliações
 * na ordem final (nível, depois ordem dentro do nível) e quantas entraram na divisão.
 */
export function rankPeople(
  base: RadarBase,
  metricsOf: (address: string) => WalletMetrics | null,
): { assessments: Assessment[]; ranked: number } {
  const people = base.people;
  const reputation = new Map<string, Reputation>();
  const manualTiers = new Map<string, Level>();
  for (const r of base.reputation) {
    if (r.reputation) reputation.set(r.handle, r.reputation);
    if (r.manualTier) manualTiers.set(r.handle, LEVEL_BY_NAME[r.manualTier]);
  }
  const all = people.map((p) => {
    const h = p.handle.toLowerCase();
    const old = (p.oldHandle || '').toLowerCase();
    return assess(
      p,
      p.wallets.map((w) => metricsOf(w.address)),
      base.onchain,
      { reputation: reputation.get(h) || reputation.get(old) || null },
    );
  });

  // Preenche as vagas de cima para baixo. Quem tem teto não ocupa vaga acima dele.
  let rest = all
    .filter((a) => a.coverage >= MIN_COVERAGE && a.person.wallets.length)
    .sort((a, b) => b.score - a.score);
  const total = rest.length;
  const totalRef = LEVELS.reduce((s, l) => s + SLOTS[l], 0);
  const floorCount = Object.keys(FLOOR).length;
  let baseRest = 0;
  let refRest = 0;
  // Super alpha é o topo da pirâmide do CT: só por curadoria (nível manual). O modelo
  // vai até Alpha, e as vagas de cima passam para Alpha.
  const superSlots = pyRound((total * SLOTS['Super alpha']) / totalRef);
  LEVELS.forEach((name, i) => {
    if (name === 'Super alpha') return;
    let slots: number;
    if (FLOOR[name] !== undefined) {
      slots = pyRound((total * SLOTS[name]) / totalRef) + (name === 'Alpha' ? superSlots : 0);
    } else {
      // depois dos níveis com nota mínima, o resto se divide na proporção dos de baixo
      if (i === floorCount) {
        baseRest = rest.length;
        refRest = LEVELS.filter((l) => FLOOR[l] === undefined).reduce((s, l) => s + SLOTS[l], 0);
      }
      slots = i === LEVELS.length - 1 ? rest.length : pyRound((baseRest * SLOTS[name]) / refRest);
    }
    const stay: Assessment[] = [];
    for (const a of rest) {
      const can = (!a.cap || LEVELS.indexOf(a.cap) <= i) && a.score >= (FLOOR[name] ?? 0);
      if (slots > 0 && can) {
        a.level = name;
        slots -= 1;
      } else stay.push(a);
    }
    rest = stay;
  });

  const motionScore = (a: Assessment): number =>
    a.components.motion !== undefined ? componentScore(a.components.motion) : 0;
  // Piso: nome grande, respeitado, não fica abaixo de Alpha por sinal on-chain.
  for (const a of all) {
    const h = a.person.handle.toLowerCase();
    const old = (a.person.oldHandle || '').toLowerCase();
    const rep = reputation.get(h) || reputation.get(old) || null;
    if (
      a.level &&
      rep === 'respeitado' &&
      motionScore(a) >= MOTION_REFERENCE &&
      LEVELS.indexOf(a.level) > LEVELS.indexOf('Alpha')
    ) {
      a.level = 'Alpha';
    }
  }
  // Nível definido à mão pelo Bernardo: vale sobre o modelo, para cima ou para baixo.
  for (const a of all) {
    const fixed =
      manualTiers.get(a.person.handle.toLowerCase()) ||
      manualTiers.get((a.person.oldHandle || '').toLowerCase());
    // grande nome entra sem wallet, então o modelo não lhe dá nível: o da curadoria vale assim mesmo
    a.manualLevel = !!(fixed && (a.level || a.person.bigName));
    if (a.manualLevel) a.level = fixed!;
  }
  // Ordem dentro do nível: a nota com um bônus de motion.
  for (const a of all) a.order = pyRound(a.score + 0.25 * motionScore(a), 1);
  const idx = (a: Assessment) => (a.level ? LEVELS.indexOf(a.level) : 99);
  all.sort((a, b) => idx(a) - idx(b) || b.order - a.order);
  return { assessments: all, ranked: total };
}
