/**
 * Multinomial logistic regression with L2 regularization on sparse rows, trained with L-BFGS. This is a small,
 * dependency-free stand-in for scikit-learn's LogisticRegression(C=..., class_weight="balanced").
 * Objective (as in scikit-learn): 0.5*||W||^2 + C * sum_i sw_i * crossEntropy_i, with an unpenalized intercept.
 */
import type { SparseVector } from "./tfidf";

export interface LogRegModel {
  nFeatures: number;
  nClasses: number;
  /** nFeatures x nClasses, row-major */
  weights: Float64Array;
  intercept: Float64Array;
}

export interface TrainOptions {
  C: number;
  maxIter?: number;
  /** Stop when the largest gradient component, relative to the objective, is below this. */
  tol?: number;
  /** Per-row weights; defaults to 1. */
  sampleWeight?: readonly number[];
}

export function scores(m: LogRegModel, x: SparseVector, out = new Float64Array(m.nClasses)): Float64Array {
  const K = m.nClasses;
  for (let k = 0; k < K; k++) out[k] = m.intercept[k]!;
  for (let j = 0; j < x.idx.length; j++) {
    const base = x.idx[j]! * K;
    const v = x.val[j]!;
    for (let k = 0; k < K; k++) out[k]! += v * m.weights[base + k]!;
  }
  return out;
}

export function softmaxInPlace(z: Float64Array): Float64Array {
  let max = -Infinity;
  for (const v of z) if (v > max) max = v;
  let sum = 0;
  for (let k = 0; k < z.length; k++) {
    z[k] = Math.exp(z[k]! - max);
    sum += z[k]!;
  }
  for (let k = 0; k < z.length; k++) z[k]! /= sum;
  return z;
}

export const predictProba = (m: LogRegModel, x: SparseVector): Float64Array => softmaxInPlace(scores(m, x));

/** Objective value and gradient at parameter vector p = [W (F*K), b (K)]. */
function objective(p: Float64Array, X: readonly SparseVector[], y: readonly number[], F: number, K: number, C: number, sw: readonly number[], grad: Float64Array): number {
  grad.fill(0);
  let loss = 0;
  const z = new Float64Array(K);
  const boff = F * K;
  for (let i = 0; i < X.length; i++) {
    const x = X[i]!;
    for (let k = 0; k < K; k++) z[k] = p[boff + k]!;
    for (let j = 0; j < x.idx.length; j++) {
      const base = x.idx[j]! * K;
      const v = x.val[j]!;
      for (let k = 0; k < K; k++) z[k]! += v * p[base + k]!;
    }
    let max = -Infinity;
    for (let k = 0; k < K; k++) if (z[k]! > max) max = z[k]!;
    let sum = 0;
    for (let k = 0; k < K; k++) sum += Math.exp(z[k]! - max);
    const logZ = max + Math.log(sum);
    loss += C * sw[i]! * (logZ - z[y[i]!]!);
    for (let k = 0; k < K; k++) {
      const g = C * sw[i]! * (Math.exp(z[k]! - logZ) - (k === y[i] ? 1 : 0));
      grad[boff + k]! += g;
      for (let j = 0; j < x.idx.length; j++) grad[x.idx[j]! * K + k]! += g * x.val[j]!;
    }
  }
  let reg = 0;
  for (let q = 0; q < boff; q++) {
    reg += p[q]! * p[q]!;
    grad[q]! += p[q]!;
  }
  return loss + 0.5 * reg;
}

const dot = (a: Float64Array, b: Float64Array) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
};

export function trainLogReg(X: readonly SparseVector[], y: readonly number[], nFeatures: number, nClasses: number, opts: TrainOptions): LogRegModel {
  const F = nFeatures;
  const K = nClasses;
  const n = F * K + K;
  const sw = opts.sampleWeight ?? y.map(() => 1);
  const maxIter = opts.maxIter ?? 300;
  const tol = opts.tol ?? 1e-5;
  const M = 10; // L-BFGS memory

  let p = new Float64Array(n);
  let g = new Float64Array(n);
  let f = objective(p, X, y, F, K, opts.C, sw, g);
  const S: Float64Array[] = [];
  const Y: Float64Array[] = [];
  const rho: number[] = [];
  const gNew = new Float64Array(n);

  for (let iter = 0; iter < maxIter; iter++) {
    let gmax = 0;
    for (let i = 0; i < n; i++) gmax = Math.max(gmax, Math.abs(g[i]!));
    if (gmax <= tol * Math.max(1, Math.abs(f))) break;

    // two-loop recursion: d = -H g
    const q = Float64Array.from(g);
    const alpha: number[] = new Array(S.length);
    for (let i = S.length - 1; i >= 0; i--) {
      alpha[i] = rho[i]! * dot(S[i]!, q);
      for (let t = 0; t < n; t++) q[t]! -= alpha[i]! * Y[i]![t]!;
    }
    const gamma = S.length ? dot(S.at(-1)!, Y.at(-1)!) / dot(Y.at(-1)!, Y.at(-1)!) : 1 / Math.max(1e-12, Math.sqrt(dot(g, g)));
    for (let t = 0; t < n; t++) q[t]! *= gamma;
    for (let i = 0; i < S.length; i++) {
      const beta = rho[i]! * dot(Y[i]!, q);
      for (let t = 0; t < n; t++) q[t]! += S[i]![t]! * (alpha[i]! - beta);
    }
    const d = q.map((v) => -v);
    let slope = dot(g, d);
    if (slope >= 0) {
      // not a descent direction (numerical trouble): reset to steepest descent
      S.length = Y.length = rho.length = 0;
      for (let t = 0; t < n; t++) d[t] = -g[t]! / Math.max(1e-12, Math.sqrt(dot(g, g)));
      slope = dot(g, d);
    }

    // backtracking line search (Armijo)
    let step = 1;
    const pNew = new Float64Array(n);
    let fNew = f;
    let ok = false;
    for (let ls = 0; ls < 30; ls++) {
      for (let t = 0; t < n; t++) pNew[t] = p[t]! + step * d[t]!;
      fNew = objective(pNew, X, y, F, K, opts.C, sw, gNew);
      if (fNew <= f + 1e-4 * step * slope) {
        ok = true;
        break;
      }
      step *= 0.5;
    }
    if (!ok) break;

    const s = new Float64Array(n);
    const yv = new Float64Array(n);
    for (let t = 0; t < n; t++) {
      s[t] = pNew[t]! - p[t]!;
      yv[t] = gNew[t]! - g[t]!;
    }
    const sy = dot(s, yv);
    if (sy > 1e-12) {
      if (S.length === M) {
        S.shift();
        Y.shift();
        rho.shift();
      }
      S.push(s);
      Y.push(yv);
      rho.push(1 / sy);
    }
    const improvement = f - fNew;
    p = Float64Array.from(pNew);
    g = Float64Array.from(gNew);
    f = fNew;
    if (improvement >= 0 && improvement <= 1e-10 * Math.max(1, Math.abs(f))) break;
  }
  return { nFeatures: F, nClasses: K, weights: p.slice(0, F * K), intercept: p.slice(F * K) };
}
