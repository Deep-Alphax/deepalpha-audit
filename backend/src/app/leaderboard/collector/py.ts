/*
 * Aritmética com a mesma semântica do Python, para o porte do modelo do radar
 * (kol-radar/scripts/niveis.py) dar os MESMOS números que o original.
 *
 * O `round()` do Python arredonda o valor binário exato e, em empate exato,
 * vai para o par (round(2.5) = 2). `Math.round` vai sempre para cima. Como a
 * nota e as vagas de cada nível passam por `round`, a diferença mudaria nível.
 */

/** `round(x, n)` do Python (meio para o par, sobre o valor binário exato). */
export function pyRound(x: number, n = 0): number {
  if (!Number.isFinite(x) || Math.abs(x) >= 1e21) return x;
  const neg = x < 0;
  // toFixed(100) dá a expansão decimal EXATA do double (até 1e21).
  const s = Math.abs(x).toFixed(100);
  const [int, frac] = s.split('.');
  const kept = frac.slice(0, n);
  const rest = frac.slice(n);
  const head = rest[0];
  const tail = rest.slice(1);
  let up: boolean;
  if (head > '5') up = true;
  else if (head < '5') up = false;
  else if (/[1-9]/.test(tail)) up = true;
  else {
    // empate exato: vai para o par
    const last = n > 0 ? kept[n - 1] : int[int.length - 1];
    up = Number(last) % 2 === 1;
  }
  let v = Number(n > 0 ? `${int}.${kept}` : int);
  if (up) v = Number((v + 10 ** -n).toFixed(n));
  const out = neg ? -v : v;
  return out === 0 ? 0 : out; // sem -0
}

/**
 * `sum()` do CPython 3.12: inteiros somam exato até o 1º float; daí em diante os
 * floats somam com compensação (Neumaier) e os inteiros somam direto. Muda o
 * último dígito em relação à soma ingênua — e o último dígito chega à foto.
 * `isInt(i)` diz se o i-ésimo item é `int` no Python.
 */
export function pySum(xs: number[], isInt: (i: number) => boolean = () => false): number {
  let i = 0;
  let acc = 0;
  for (; i < xs.length && isInt(i); i++) acc += xs[i];
  if (i === xs.length) return acc;
  let f = acc + xs[i++];
  let c = 0;
  for (; i < xs.length; i++) {
    const x = xs[i];
    if (isInt(i)) {
      f += x;
      continue;
    }
    const t = f + x;
    c += Math.abs(f) >= Math.abs(x) ? f - t + x : x - t + f;
    f = t;
  }
  if (c && Number.isFinite(c)) f += c;
  return f;
}

/** `int(round(v))` com o separador de milhar do texto do radar (vírgula, em inglês). */
export function thousands(v: number): string {
  const n = pyRound(v);
  const sign = n < 0 ? '-' : '';
  return sign + String(Math.abs(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** `statistics.median` de uma lista ORDENADA. */
export function median(sorted: number[]): number {
  const m = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2;
}

/** 0 a 100 em escala logarítmica: cada ordem de grandeza vale o mesmo. */
export function logScale(v: number | null | undefined, min: number, max: number): number {
  if (!v || v <= 0) return 0;
  const x = (Math.log10(v) - Math.log10(min)) / (Math.log10(max) - Math.log10(min));
  return Math.max(0, Math.min(1, x)) * 100;
}

/** `float(x or 0)` tolerante (a GMGN manda números como string). */
export function toFloat(v: unknown): number {
  if (v === null || v === undefined || v === '' || v === false) return 0;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** `max(xs, key=f)` do Python: em empate fica o PRIMEIRO. */
export function maxBy<T>(xs: T[], key: (x: T) => number): T | undefined {
  let best: T | undefined;
  let bestK = -Infinity;
  for (const x of xs) {
    const k = key(x);
    if (best === undefined || k > bestK) {
      best = x;
      bestK = k;
    }
  }
  return best;
}

/** Fatia por ponto de código (o `s[:n]` do Python), não por unidade UTF-16. */
export const sliceCodePoints = (s: string, n: number): string => Array.from(s).slice(0, n).join('');

/** `\w` do Python 3 (Unicode), para as regex portadas. */
export const W = '[\\p{L}\\p{N}_]';
