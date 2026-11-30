/* Modified from Patch Trompe by the Potemkin contributors; see NOTICE and PROVENANCE.md. */
import * as THREE from 'three';
import { dilate } from './composite';
import type { ProjectedAtlasView } from './consolidate';
import { toDataUrl } from './image';

/**
 * 4-Layer Per-View Decision Gate & Multi-View Misprojection Healer (`src/core/decision-gate.ts`):
 *
 * Prevents and heals the exact geometric/semantic hallucinations that slip past pixel-coverage metrics:
 * 1. **Deterministic Structural Silhouette & Cross-Part Bleed Gate (`evaluateViewDecisionGate`)**:
 *    - Checks 3D silhouette/crease edge recall in `gen` (`depth` jumps & `normal` creases).
 *    - Tracks per-part photometric signatures across accepted views (`PartAppearanceBank`: mean Lab-like L/a/b,
 *      chroma, and high-frequency grain) to catch cross-part material bleed (e.g., high-chroma floor mosaic tiles
 *      projected onto a vertical white Carrara marble fountain wall, or bright arch stucco onto a dark cedar soffit).
 *    - Strips depth-silhouette edge bleed (`buildSilhouetteEdgeGuardMask`) and shallow oblique ceiling/soffit
 *      projections (`buildObliqueCeilingGuard`).
 * 2. **Optional VLM Pairwise Decision Judge (`runVlmViewJudge`, `composeSideBySideStrip`)**:
 *    - Sends a clean `[3D Clay/State | Generated View]` 2-panel comparison strip + part names to a fast vision judge
 *      returning structured JSON `{ decision: 'accept' | 'mask_parts' | 'retry', badParts: string[], reason }`.
 * 3. **Per-(View, Part) Multi-View Consensus Outlier Detector (`detectViewPartOutliers`)**:
 *    - Replaces winner-take-all overwrite (`1` close misaligned view beating `3` accurate views) with weighted
 *      multi-view consensus per `(view, part)`: flags surgical `{ view, part }` pairs (e.g., `(view_07, fountain basin)`)
 *      and whole-view outliers (`dropViews`) so clean views take over while preserving good regions of partially-bad views.
 * 4. **VLM Visual Critic Rubric (`runVlmVisualCritic`)**:
 *    - Evaluates rendered `[Clay | Lit 3D]` screenshot pairs to catch semantic misprojections invisible to numeric UV
 *      coverage metrics (closing the "99.9/100 numeric pass with visible floor-on-fountain error" blind spot).
 */

export interface PartAppearanceStats {
  meanL: number;
  meanRG: number;
  meanYB: number;
  meanChroma: number;
  /** Mean local pixel-to-pixel luminance+chroma texture energy (distinguishes busy zellige mosaics from smooth marble). */
  meanEdge: number;
  samples: number;
}

export type PartAppearanceBank = Map<number, PartAppearanceStats>;

export interface PartGateDiagnostic {
  partId: number;
  partName: string;
  pixels: number;
  silhouetteRecall: number;
  anchorDelta: number;
  bleedMatch: number;
  flagged: boolean;
  reason?: string;
}

export interface ViewDecisionResult {
  decision: 'accept' | 'mask_parts' | 'retry';
  /** Part indices (`gNrm.a - 1`) to withhold before `engine.paint()`. */
  badPartIds: number[];
  /** Human-readable names of withheld parts. */
  badParts: string[];
  /** Per-pixel mask (`1` = withhold from projection, `0` = keep) combining bad parts, silhouette bleed, and oblique ceilings. */
  dropMask: Uint8Array;
  /** Fraction of unknown geometry pixels withheld by the decision gate. */
  droppedShare: number;
  /** Mean 3D silhouette edge recall in `gen` (`0..1`). */
  silhouetteRecall: number;
  /** Count of background pixels flagged as unassigned RGB-disagreement silhouette bleed (InstanceRecon Sec. 3.4). */
  bleedUnassignedPixels?: number;
  /** Per-part diagnostics for logging and Critic reporting. */
  parts: PartGateDiagnostic[];
  /** Optional VLM judge verdict if enabled. */
  vlmVerdict?: VlmJudgeVerdict;
  reason: string;
}

export interface VlmJudgeVerdict {
  decision: 'accept' | 'mask_parts' | 'retry';
  badParts: string[];
  confidence: number;
  reason: string;
}

export type VlmJudgeFn = (input: {
  stripDataUrl: string;
  prompt: string;
  parts: string[];
  mode: 'per-view' | 'visual-critic';
}) => Promise<VlmJudgeVerdict>;

export interface DecisionGateOptions {
  /** Guard radius (px at 1024) stripped along far side of 3D depth silhouettes (default `4`). */
  silhouetteGuardPx?: number;
  /**
   * Max outward band width (px at 1024) on the far side of 3D silhouettes inspected for RGB-disagreement foreground
   * bleed and marked unassigned (`0` to disable, default `8`).
   */
  silhouetteBleedBandPx?: number;
  /** Minimum viewing cosine required to project onto downward-facing ceilings/soffits (`ny < -0.6`, default `0.38`). */
  ceilingMinCos?: number;
  /** Relative depth jump threshold defining a 3D silhouette edge (default `0.07`, tightened automatically in object mode). */
  depthJump?: number;
  /** Minimum absolute depth step (m) for silhouette guard (default `0.18` architectural, scaled down for small props). */
  minDepthStep?: number;
  /** Minimum 3D silhouette edge recall before a part is considered shifted/vanished (default `0.24`). */
  minSilhouetteRecall?: number;
  /** Photometric distance against `PartAppearanceBank` that triggers a cross-part bleed check (default `34`). */
  maxAnchorDelta?: number;
  /** Fraction of unknown geometry dropped above which the gate recommends `'retry'` instead of `'mask_parts'` (default `0.48`). */
  retryAboveDrop?: number;
  /** Optional VLM pairwise `[Clay/State | Gen]` decision model. */
  vlmJudge?: VlmJudgeFn;
}

/**
 * Build a deterministic depth- and part-silhouette guard mask: flags pixels sitting directly on the far side
 * (and 1-px rim on the near side) of a 3D depth jump (`|Δd| > max(minDepthStep, d * depthJump)`) OR behind a
 * nearer different semantic part (e.g. a 3–4 cm hex bolt protruding from a flange), stopping foreground features
 * from bleeding ghosts onto background surfaces.
 */
export function buildSilhouetteEdgeGuardMask(
  depth: Float32Array,
  geometry: Uint8Array,
  w: number,
  h: number,
  opts: { radiusPx?: number; depthJump?: number; minDepthStep?: number; nrm?: Float32Array } = {},
): Uint8Array {
  const radius = Math.max(0, Math.round(opts.radiusPx ?? 4));
  const jump = opts.depthJump ?? 0.07;
  const minDepthStep = opts.minDepthStep ?? 0.18;
  const partStep = Math.min(0.008, minDepthStep * 0.35);
  const samePartStep = Math.min(0.012, Math.max(0.009, minDepthStep * 0.55));
  const nrm = opts.nrm;
  const n = w * h;
  if (radius === 0) return new Uint8Array(n);

  const farEdge = new Uint8Array(n);
  const nearEdge = new Uint8Array(n);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      if (!geometry[i]) continue;
      const d0 = depth[i];
      if (!(d0 > 0)) continue;
      const thr = Math.max(minDepthStep, d0 * jump);
      const pid = nrm && nrm[4 * i + 3] >= 0.5 ? Math.round(nrm[4 * i + 3]) - 1 : -1;
      const nx0 = nrm ? nrm[4 * i] : 0, ny0 = nrm ? nrm[4 * i + 1] : 0, nz0 = nrm ? nrm[4 * i + 2] : 0;
      for (const j of [i - 1, i + 1, i - w, i + w]) {
        if (!geometry[j]) {
          nearEdge[i] = 1;
          continue;
        }
        const dj = depth[j];
        if (d0 - dj > thr) {
          farEdge[i] = 1;       // `i` is background right behind a foreground occluder `j`
        } else if (dj - d0 > thr) {
          nearEdge[i] = 1;      // `i` is foreground rim right in front of background `j`
        } else if (nrm && nrm[4 * j + 3] >= 0.5 && d0 - dj > partStep) {
          const otherPid = Math.round(nrm[4 * j + 3]) - 1;
          // Protruding foreground feature (`j` nearer than `i`): either a different semantic part
          // (bolt over flange) OR a same-part sharp normal-discontinuous rib/boss/bore-rim (`d0-dj > samePartStep` & `dot < 0.30`).
          if (pid >= 0 && otherPid !== pid) {
            farEdge[i] = 1;
          } else if (d0 - dj > samePartStep) {
            const dot = nx0 * nrm[4 * j] + ny0 * nrm[4 * j + 1] + nz0 * nrm[4 * j + 2];
            if (dot < 0.30) farEdge[i] = 1;
          }
        }
      }
    }
  }

  // Depth-respecting far-side dilation: spreads `radius` px across the background surface (e.g. flange behind a bolt)
  // without ever jumping back across the depth cliff onto the protruding foreground occluder itself.
  let guardedFar = new Uint8Array(farEdge);
  const stepTol = Math.max(0.004, partStep);
  for (let iter = 0; iter < radius; iter++) {
    const next = new Uint8Array(guardedFar);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        if (!guardedFar[i]) continue;
        const di = depth[i];
        for (const nb of [i - 1, i + 1, i - w, i + w, i - w - 1, i - w + 1, i + w - 1, i + w + 1]) {
          if (!geometry[nb] || next[nb]) continue;
          if (depth[nb] >= di - stepTol) next[nb] = 1;
        }
      }
    }
    guardedFar = next;
  }
  const guardedNear = radius >= 2 ? dilate(nearEdge, w, h, Math.min(2, Math.floor(radius / 2))) : nearEdge;
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (geometry[i] && (guardedFar[i] || guardedNear[i])) out[i] = 1;
  }
  return out;
}

export interface SilhouetteBleedOptions {
  /** Max outward band width (px) on the far side of a 3D depth/part silhouette to inspect for RGB bleed (default `8`). */
  maxBandPx?: number;
  /** Relative depth jump threshold defining a 3D occlusion silhouette (default `0.07`). */
  depthJump?: number;
  /** Minimum absolute depth step (m) for silhouette detection (default `0.18`). */
  minDepthStep?: number;
  /** Optional world-normal + part-ID buffer (`gNrm`, float4 where `w = partId + 1`). */
  nrm?: Float32Array;
  /** Minimum Euclidean RGB separation between foreground and clean background required to flag bleed (default `32`). */
  minColorSep?: number;
  /** Ratio `dFg / dBg` below which a band pixel is classified as leaked foreground color (default `0.9`). */
  matchRatio?: number;
  /** Mark a 1-px uncertain transition rim at the shifted RGB boundary as unassigned (InstanceRecon Sec. 3.4, default `true`). */
  edgeRim?: boolean;
}

/**
 * InstanceRecon-inspired unassigned RGB-disagreement silhouette border mask (Sec. 3.4):
 * Inspects a narrow outward band (`maxBandPx`) on the far (background) side of 3D depth/part occlusion silhouettes.
 * Whenever a generated view shifts a foreground silhouette outward onto a background surface, background pixels whose
 * RGB matches the nearer foreground occluder (plus a 1-px anti-aliased transition rim at the shifted RGB edge) are
 * marked **unassigned** (`1` = withhold / zero weight) so foreground halos never corrupt the background texture,
 * while clean drift-free silhouettes mark `0` interior pixels.
 */
export function buildSilhouetteBleedUnassignedMask(
  gen: Uint8ClampedArray,
  depth: Float32Array,
  geometry: Uint8Array,
  w: number,
  h: number,
  opts: SilhouetteBleedOptions = {},
): Uint8Array {
  const maxBand = Math.max(0, Math.round(opts.maxBandPx ?? 8));
  const n = w * h;
  if (maxBand === 0) return new Uint8Array(n);

  const jump = opts.depthJump ?? 0.07;
  const minDepthStep = opts.minDepthStep ?? 0.18;
  const partStep = Math.min(0.008, minDepthStep * 0.35);
  const samePartStep = Math.min(0.012, Math.max(0.009, minDepthStep * 0.55));
  const minColorSep = opts.minColorSep ?? 32;
  const matchRatio = opts.matchRatio ?? 0.9;
  const edgeRim = opts.edgeRim !== false;
  const nrm = opts.nrm;
  const stepTol = Math.max(0.004, partStep);

  const isFarSeed = new Uint8Array(n);
  const seeds: { i: number; fgIdx: number; ox: number; oy: number }[] = [];
  const offsets8: readonly [number, number][] = [
    [1, 0], [-1, 0], [0, 1], [0, -1],
    [1, 1], [1, -1], [-1, 1], [-1, -1],
  ];

  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      if (!geometry[i]) continue;
      const d0 = depth[i];
      if (!(d0 > 0)) continue;
      const thr = Math.max(minDepthStep, d0 * jump);
      const pid = nrm && nrm[4 * i + 3] >= 0.5 ? Math.round(nrm[4 * i + 3]) - 1 : -1;
      const nx0 = nrm ? nrm[4 * i] : 0, ny0 = nrm ? nrm[4 * i + 1] : 0, nz0 = nrm ? nrm[4 * i + 2] : 0;

      let fgIdx = -1, minFgD = Infinity, ox = 0, oy = 0;
      for (let k = 0; k < offsets8.length; k++) {
        const dx = offsets8[k][0], dy = offsets8[k][1];
        const j = (y + dy) * w + (x + dx);
        if (!geometry[j]) continue;
        const dj = depth[j];
        if (!(dj > 0)) continue;
        let isOcc = d0 - dj > thr;
        if (!isOcc && nrm && nrm[4 * j + 3] >= 0.5 && d0 - dj > partStep) {
          const otherPid = Math.round(nrm[4 * j + 3]) - 1;
          if (pid >= 0 && otherPid !== pid) {
            isOcc = true;
          } else if (d0 - dj > samePartStep) {
            const dot = nx0 * nrm[4 * j] + ny0 * nrm[4 * j + 1] + nz0 * nrm[4 * j + 2];
            if (dot < 0.30) isOcc = true;
          }
        }
        if (isOcc) {
          const wDir = k < 4 ? 1.0 : 0.5;
          ox -= dx * wDir;
          oy -= dy * wDir;
          if (dj < minFgD) { minFgD = dj; fgIdx = j; }
        }
      }
      if (fgIdx >= 0 && (ox !== 0 || oy !== 0)) {
        isFarSeed[i] = 1;
        seeds.push({ i, fgIdx, ox, oy });
      }
    }
  }

  const out = new Uint8Array(n);
  if (!seeds.length) return out;

  const bgSamples: number[] = [];
  for (let s = 0; s < seeds.length; s++) {
    const { i, fgIdx, ox, oy } = seeds[s];
    const len = Math.hypot(ox, oy);
    if (!(len > 1e-4)) continue;
    const ux = ox / len, uy = oy / len;
    const pxDir = -uy, pyDir = ux;

    const bx = i % w, by = (i - bx) / w;
    const bgD = depth[i];
    const bgPid = nrm && nrm[4 * i + 3] >= 0.5 ? Math.round(nrm[4 * i + 3]) - 1 : -1;
    const bgDepthTol = Math.max(minDepthStep * 0.9, bgD * jump * 0.9);

    // 1. Sample clean foreground reference color (1–3 px into the nearer occluder interior).
    const fx = fgIdx % w, fy = (fgIdx - fx) / w;
    const fgD = depth[fgIdx];
    const fgPid = nrm && nrm[4 * fgIdx + 3] >= 0.5 ? Math.round(nrm[4 * fgIdx + 3]) - 1 : -1;
    const fgDepthTol = Math.max(minDepthStep * 0.6, fgD * jump * 0.6);
    let fgR = 0, fgG = 0, fgB = 0, fgN = 0;
    for (let k = 1; k <= 3; k++) {
      const sx = Math.round(fx - ux * k), sy = Math.round(fy - uy * k);
      if (sx < 0 || sy < 0 || sx >= w || sy >= h) continue;
      const p = sy * w + sx;
      if (!geometry[p]) continue;
      if (Math.abs(depth[p] - fgD) > fgDepthTol) continue;
      if (fgPid >= 0 && nrm && nrm[4 * p + 3] >= 0.5 && Math.round(nrm[4 * p + 3]) - 1 !== fgPid) continue;
      fgR += gen[4 * p]; fgG += gen[4 * p + 1]; fgB += gen[4 * p + 2]; fgN++;
    }
    if (fgN === 0) {
      fgR = gen[4 * fgIdx]; fgG = gen[4 * fgIdx + 1]; fgB = gen[4 * fgIdx + 2]; fgN = 1;
    } else {
      fgR /= fgN; fgG /= fgN; fgB /= fgN;
    }

    // 2. Sample clean background interior reference + local texture spread just past `maxBand`.
    bgSamples.length = 0;
    let bgR = 0, bgG = 0, bgB = 0, bgN = 0;
    const collectBg = (kStart: number, kEnd: number) => {
      for (let k = kStart; k <= kEnd; k++) {
        for (let lat = -1; lat <= 1; lat++) {
          const sx = Math.round(bx + ux * k + pxDir * lat);
          const sy = Math.round(by + uy * k + pyDir * lat);
          if (sx < 0 || sy < 0 || sx >= w || sy >= h) continue;
          const p = sy * w + sx;
          if (!geometry[p] || isFarSeed[p]) continue;
          const dp = depth[p];
          if (!(dp > 0) || dp < bgD - stepTol || Math.abs(dp - bgD) > bgDepthTol) continue;
          if (bgPid >= 0 && nrm && nrm[4 * p + 3] >= 0.5 && Math.round(nrm[4 * p + 3]) - 1 !== bgPid) continue;
          const r = gen[4 * p], g = gen[4 * p + 1], b = gen[4 * p + 2];
          bgR += r; bgG += g; bgB += b; bgN++;
          bgSamples.push(r, g, b);
        }
      }
    };
    collectBg(maxBand + 1, maxBand + 3);
    if (bgN === 0) collectBg(maxBand, maxBand);
    if (bgN === 0) continue;
    bgR /= bgN; bgG /= bgN; bgB /= bgN;

    const sep = Math.hypot(fgR - bgR, fgG - bgG, fgB - bgB);
    if (sep < minColorSep) continue;

    // Local background color spread prevents false positives on textured brick/cobblestone surfaces.
    let bgSpread = 0;
    for (let m = 0; m < bgSamples.length; m += 3) {
      const d = Math.hypot(bgSamples[m] - bgR, bgSamples[m + 1] - bgG, bgSamples[m + 2] - bgB);
      if (d > bgSpread) bgSpread = d;
    }
    const minBgDiff = Math.max(18, bgSpread * 1.35, sep * 0.28);

    // 3. Walk outward along the background surface up to `maxBand` px, flagging foreground-bleed pixels
    //    plus a 1-px anti-aliased transition rim at the shifted RGB edge.
    let prevP = -1;
    let prevD = bgD;
    for (let t = 0; t <= maxBand; t += 0.75) {
      const sx = Math.round(bx + ux * t);
      const sy = Math.round(by + uy * t);
      if (sx < 0 || sy < 0 || sx >= w || sy >= h) break;
      const p = sy * w + sx;
      if (p === prevP) continue;
      if (!geometry[p]) break;
      const dp = depth[p];
      if (!(dp > 0) || dp < prevD - stepTol || Math.abs(dp - bgD) > bgDepthTol * 1.25) break;
      if (bgPid >= 0 && nrm && nrm[4 * p + 3] >= 0.5 && Math.round(nrm[4 * p + 3]) - 1 !== bgPid) break;
      prevP = p;
      prevD = dp;

      const r = gen[4 * p], g = gen[4 * p + 1], b = gen[4 * p + 2];
      const dFg = Math.hypot(r - fgR, g - fgG, b - fgB);
      const dBg = Math.hypot(r - bgR, g - bgG, b - bgB);
      const isBleed = dFg < dBg * matchRatio && dFg < Math.max(36, sep * 0.58) && dBg > minBgDiff;
      if (isBleed) {
        out[p] = 1;
        continue;
      }
      const isMixedRim = edgeRim && dFg < sep * 0.68 && dBg > minBgDiff;
      if (isMixedRim) {
        out[p] = 1;
      }
      break;
    }
  }
  return out;
}

/**
 * Build a deterministic oblique-ceiling/soffit guard mask: rejects downward-facing surfaces (`ny < -0.6`) seen at
 * shallow grazing angles (`cos < ceilingMinCos`) so courtyard arches and walls never smear onto colonnade ceilings.
 */
export function buildObliqueCeilingGuard(
  nrm: Float32Array,
  cos: Float32Array,
  geometry: Uint8Array,
  ceilingMinCos = 0.38,
): Uint8Array {
  const out = new Uint8Array(geometry.length);
  for (let i = 0; i < geometry.length; i++) {
    if (!geometry[i]) continue;
    const ny = nrm[4 * i + 1];
    if (ny < -0.6 && cos[i] < ceilingMinCos) out[i] = 1;
  }
  return out;
}

/** Compute per-part photometric & texture-energy statistics from a clean accepted view and update `PartAppearanceBank`. */
export function updatePartAppearanceBank(
  bank: PartAppearanceBank | undefined,
  rgba: Uint8ClampedArray,
  nrm: Float32Array,
  validMask: Uint8Array,
  w: number,
  h: number,
): PartAppearanceBank {
  const out: PartAppearanceBank = bank ?? new Map();
  const acc = new Map<number, { sumL: number; sumRG: number; sumYB: number; sumC: number; sumE: number; n: number }>();
  const stride = w >= 512 ? 2 : 1;

  for (let y = 1; y < h - 1; y += stride) {
    for (let x = 1; x < w - 1; x += stride) {
      const i = y * w + x;
      if (!validMask[i]) continue;
      const a = nrm[4 * i + 3];
      if (a < 0.5) continue;
      const partId = Math.round(a) - 1;
      const o = 4 * i;
      const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2];
      const l = 0.299 * r + 0.587 * g + 0.114 * b;
      const rg = r - g;
      const yb = 0.5 * (r + g) - b;
      const chroma = Math.hypot(rg, yb);

      // Local 4-neighbor gradient energy (captures high-frequency zellige tilework vs smooth marble/plaster)
      const ox = 4 * (i + 1), oy = 4 * (i + w);
      const edge =
        (Math.abs(r - rgba[ox]) + Math.abs(g - rgba[ox + 1]) + Math.abs(b - rgba[ox + 2]) +
          Math.abs(r - rgba[oy]) + Math.abs(g - rgba[oy + 1]) + Math.abs(b - rgba[oy + 2])) / 6;

      let s = acc.get(partId);
      if (!s) { s = { sumL: 0, sumRG: 0, sumYB: 0, sumC: 0, sumE: 0, n: 0 }; acc.set(partId, s); }
      s.sumL += l; s.sumRG += rg; s.sumYB += yb; s.sumC += chroma; s.sumE += edge; s.n++;
    }
  }

  for (const [partId, s] of acc) {
    if (s.n < 32) continue;
    const next: PartAppearanceStats = {
      meanL: s.sumL / s.n,
      meanRG: s.sumRG / s.n,
      meanYB: s.sumYB / s.n,
      meanChroma: s.sumC / s.n,
      meanEdge: s.sumE / s.n,
      samples: s.n,
    };
    const prev = out.get(partId);
    if (!prev || prev.samples < 32) {
      out.set(partId, next);
    } else {
      const alpha = Math.min(0.35, s.n / (prev.samples + s.n));
      out.set(partId, {
        meanL: prev.meanL * (1 - alpha) + next.meanL * alpha,
        meanRG: prev.meanRG * (1 - alpha) + next.meanRG * alpha,
        meanYB: prev.meanYB * (1 - alpha) + next.meanYB * alpha,
        meanChroma: prev.meanChroma * (1 - alpha) + next.meanChroma * alpha,
        meanEdge: prev.meanEdge * (1 - alpha) + next.meanEdge * alpha,
        samples: prev.samples + s.n,
      });
    }
  }
  return out;
}

function appearanceDistance(a: PartAppearanceStats, b: PartAppearanceStats): number {
  return Math.hypot(
    (a.meanL - b.meanL) * 0.85,
    (a.meanRG - b.meanRG) * 0.85,
    (a.meanYB - b.meanYB) * 0.85,
    (a.meanChroma - b.meanChroma) * 0.75,
    (a.meanEdge - b.meanEdge) * 1.4,
  );
}

/**
 * Compose a compact side-by-side `[Left: 3D Clay/State | Right: Generated / Lit Render]` data URL for a VLM
 * decision model or Visual Critic, using pure CPU nearest/box downsampling (works identically in Node tests & browser).
 */
export function composeSideBySideStrip(
  left: Uint8ClampedArray,
  right: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  panelSize = 384,
): { rgba: Uint8ClampedArray; width: number; height: number } {
  const pw = Math.min(srcW, panelSize);
  const ph = Math.max(1, Math.round((pw * srcH) / Math.max(1, srcW)));
  const gap = 4;
  const W = pw * 2 + gap;
  const out = new Uint8ClampedArray(W * ph * 4);
  for (let i = 0; i < out.length; i += 4) { out[i] = 24; out[i + 1] = 24; out[i + 2] = 28; out[i + 3] = 255; }

  const blit = (src: Uint8ClampedArray, dstX: number) => {
    for (let y = 0; y < ph; y++) {
      const sy = Math.min(srcH - 1, Math.floor(((y + 0.5) * srcH) / ph));
      for (let x = 0; x < pw; x++) {
        const sx = Math.min(srcW - 1, Math.floor(((x + 0.5) * srcW) / pw));
        const si = 4 * (sy * srcW + sx);
        const di = 4 * (y * W + (dstX + x));
        out[di] = src[si]; out[di + 1] = src[si + 1]; out[di + 2] = src[si + 2]; out[di + 3] = 255;
      }
    }
  };
  blit(left, 0);
  blit(right, pw + gap);
  return { rgba: out, width: W, height: ph };
}

/** Build the structured JSON rubric prompt for the VLM Per-View Decision Judge. */
export function buildViewJudgePrompt(parts: string[]): string {
  return (
    'You are a strict 3D texture projection verifier. The left half shows a 3D architectural render (with any already-painted surfaces + gray clay for unpainted surfaces). ' +
    'The right half shows the AI-edited image about to be projected onto the 3D mesh.\n' +
    `Named 3D parts in this view: ${parts.join(', ') || 'unlabelled'}.\n` +
    'Check for TWO fatal errors:\n' +
    '1. GEOMETRY/PERSPECTIVE SHIFT: Did an arch, column, doorway, roof, or fountain move, shrink, warp, or get replaced by a different structure?\n' +
    '2. CROSS-PART MATERIAL BLEED: Did one part get painted with a neighbouring surface (e.g., floor tiles painted onto a vertical marble fountain wall, or an archway painted onto a flat ceiling)?\n' +
    'Reply ONLY with strict JSON: {"decision":"accept"|"mask_parts"|"retry","badParts":["part name"],"confidence":0.0-1.0,"reason":"brief explanation"}. ' +
    'Use "mask_parts" when only 1-2 specific parts drifted; use "retry" if the overall perspective/layout shifted.'
  );
}

/** Parse a VLM Judge JSON answer safely (strips code fences, normalises decision & part names). */
export function parseVlmJudgeJson(text: string): VlmJudgeVerdict {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return { decision: 'accept', badParts: [], confidence: 0, reason: 'unparseable VLM response' };
  try {
    const obj = JSON.parse(m[0]) as Record<string, unknown>;
    const dec = obj.decision === 'retry' || obj.decision === 'mask_parts' ? obj.decision : 'accept';
    const badParts = Array.isArray(obj.badParts) ? obj.badParts.map((s) => String(s).trim()).filter(Boolean) : [];
    const confidence = typeof obj.confidence === 'number' && Number.isFinite(obj.confidence)
      ? THREE.MathUtils.clamp(obj.confidence, 0, 1)
      : 0.7;
    const reason = typeof obj.reason === 'string' ? obj.reason : '';
    return { decision: dec, badParts, confidence, reason };
  } catch {
    return { decision: 'accept', badParts: [], confidence: 0, reason: 'invalid VLM JSON' };
  }
}

/**
 * Layer 1 + Layer 2 Per-View Decision Gate: runs *before* `engine.paint()` on every generated image.
 * Combines deterministic 3D silhouette edge recall, cross-part photometric bleed detection against
 * `PartAppearanceBank`, depth-silhouette edge guarding, oblique ceiling suppression, and an optional VLM Judge.
 */
export async function evaluateViewDecisionGate(input: {
  clay: Uint8ClampedArray;
  state: Uint8ClampedArray;
  gen: Uint8ClampedArray;
  depth: Float32Array;
  nrm: Float32Array;
  cos: Float32Array;
  geometry: Uint8Array;
  unknown: Uint8Array;
  labels: string[];
  size: number;
  partBank?: PartAppearanceBank;
  opts?: DecisionGateOptions;
}): Promise<ViewDecisionResult> {
  const { state, gen, depth, nrm, cos, geometry, unknown, labels, size, partBank } = input;
  const o = input.opts ?? {};
  const depthJump = o.depthJump ?? 0.07;
  const minDepthStep = o.minDepthStep ?? 0.18;
  const minSilRecall = o.minSilhouetteRecall ?? 0.24;
  const maxAnchorDelta = o.maxAnchorDelta ?? 34;
  const retryAboveDrop = o.retryAboveDrop ?? 0.48;
  const guardPx = Math.round(((o.silhouetteGuardPx ?? 4) * size) / 1024);
  const bleedBandPx = o.silhouetteBleedBandPx === 0 ? 0 : Math.max(0, Math.round(((o.silhouetteBleedBandPx ?? 8) * size) / 1024));

  const N = size * size;
  const stride = size >= 512 ? 2 : 1;
  const gw = Math.ceil(size / stride);

  // 1. Compute gradient magnitude of `gen` (luminance + chroma) on the aligned `gw × gw` grid so 3D silhouette edge
  //    recall matches identically at any view resolution (64, 512, 1024, 2048+).
  const genGrad = new Float32Array(gw * gw);
  for (let gy = 1; gy < gw - 1; gy++) {
    const y = gy * stride;
    if (y <= 0 || y >= size - 1) continue;
    for (let gx = 1; gx < gw - 1; gx++) {
      const x = gx * stride;
      if (x <= 0 || x >= size - 1) continue;
      const i = y * size + x;
      const l = 4 * (i - stride), r = 4 * (i + stride), u = 4 * (i - size * stride), d = 4 * (i + size * stride);
      const gxVal = (Math.abs(gen[r] - gen[l]) + Math.abs(gen[r + 1] - gen[l + 1]) + Math.abs(gen[r + 2] - gen[l + 2])) / 3;
      const gyVal = (Math.abs(gen[d] - gen[u]) + Math.abs(gen[d + 1] - gen[u + 1]) + Math.abs(gen[d + 2] - gen[u + 2])) / 3;
      genGrad[gy * gw + gx] = Math.hypot(gxVal, gyVal);
    }
  }

  // 2. Per-part stats in `gen` + 3D silhouette edge recall + cross-depth-jump neighbour bleed detection.
  const perPart = new Map<number, {
    px: number;
    silTotal: number;
    silMatched: number;
    sumL: number; sumRG: number; sumYB: number; sumC: number; sumE: number;
    crossDepthSameColor: number;
    crossDepthTotal: number;
    neighborParts: Map<number, number>;
  }>();

  const getP = (id: number) => {
    let p = perPart.get(id);
    if (!p) {
      p = { px: 0, silTotal: 0, silMatched: 0, sumL: 0, sumRG: 0, sumYB: 0, sumC: 0, sumE: 0, crossDepthSameColor: 0, crossDepthTotal: 0, neighborParts: new Map() };
      perPart.set(id, p);
    }
    return p;
  };

  let totalSil = 0, totalSilMatched = 0;
  for (let gy = 2; gy < gw - 2; gy++) {
    const y = gy * stride;
    if (y < 2 || y >= size - 2) continue;
    for (let gx = 2; gx < gw - 2; gx++) {
      const x = gx * stride;
      if (x < 2 || x >= size - 2) continue;
      const i = y * size + x;
      if (!unknown[i] || !geometry[i]) continue;
      const a = nrm[4 * i + 3];
      if (a < 0.5) continue;
      const pid = Math.round(a) - 1;
      const rec = getP(pid);
      rec.px++;

      const o4 = 4 * i;
      const r = gen[o4], g = gen[o4 + 1], b = gen[o4 + 2];
      rec.sumL += 0.299 * r + 0.587 * g + 0.114 * b;
      const rg = r - g, yb = 0.5 * (r + g) - b;
      rec.sumRG += rg; rec.sumYB += yb; rec.sumC += Math.hypot(rg, yb);
      rec.sumE += genGrad[gy * gw + gx] * 0.5;

      // Check if pixel sits on a 3D depth or part-crease silhouette
      const d0 = depth[i];
      const thr = Math.max(minDepthStep, d0 * depthJump);
      const nx = nrm[4 * i], ny = nrm[4 * i + 1], nz = nrm[4 * i + 2];
      let isSil = false;
      for (const [dx, dy] of [[stride, 0], [-stride, 0], [0, stride], [0, -stride]]) {
        const j = (y + dy) * size + (x + dx);
        if (!geometry[j]) { isSil = true; continue; }
        const dj = depth[j];
        const dot = nx * nrm[4 * j] + ny * nrm[4 * j + 1] + nz * nrm[4 * j + 2];
        const otherPid = nrm[4 * j + 3] >= 0.5 ? Math.round(nrm[4 * j + 3]) - 1 : -1;
        if (Math.abs(dj - d0) > thr || (otherPid !== pid && dot < 0.72)) {
          isSil = true;
          if (otherPid >= 0 && otherPid !== pid) {
            rec.neighborParts.set(otherPid, (rec.neighborParts.get(otherPid) ?? 0) + 1);
            rec.crossDepthTotal++;
            const oj = 4 * j;
            const cDiff = (Math.abs(r - gen[oj]) + Math.abs(g - gen[oj + 1]) + Math.abs(b - gen[oj + 2])) / 3;
            if (cDiff < 14) rec.crossDepthSameColor++;
          }
        }
      }

      if (isSil) {
        rec.silTotal++;
        totalSil++;
        // Look within ±2 grid cells for a real visual edge in `gen`
        let maxG = 0;
        for (let wy = -2; wy <= 2; wy++) {
          const yy = gy + wy;
          if (yy <= 0 || yy >= gw - 1) continue;
          for (let wx = -2; wx <= 2; wx++) {
            const xx = gx + wx;
            if (xx <= 0 || xx >= gw - 1) continue;
            const gg = genGrad[yy * gw + xx];
            if (gg > maxG) maxG = gg;
          }
        }
        if (maxG >= 18) {
          rec.silMatched++;
          totalSilMatched++;
        }
      }
    }
  }

  const silhouetteRecall = totalSil > 0 ? +(totalSilMatched / totalSil).toFixed(3) : 1;
  const minPartSamples = Math.max(20, Math.round((N / (stride * stride)) * 0.004));
  const partDiags: PartGateDiagnostic[] = [];
  const badPartSet = new Set<number>();

  for (const [pid, rec] of perPart) {
    if (rec.px < minPartSamples) continue;
    const partName = labels[pid] || `part_${pid}`;
    const silRec = rec.silTotal >= 8 ? rec.silMatched / rec.silTotal : 1;
    const curStats: PartAppearanceStats = {
      meanL: rec.sumL / rec.px,
      meanRG: rec.sumRG / rec.px,
      meanYB: rec.sumYB / rec.px,
      meanChroma: rec.sumC / rec.px,
      meanEdge: rec.sumE / rec.px,
      samples: rec.px,
    };

    const anchor = partBank?.get(pid);
    const anchorDelta = anchor && anchor.samples >= 32 ? appearanceDistance(curStats, anchor) : 0;

    // Check if this part's painted appearance looks closer to a neighbouring part (e.g., floor tiles on fountain wall!)
    let bleedMatch = 0;
    let bleedNeighborName = '';
    if (anchor && anchorDelta > maxAnchorDelta && partBank) {
      for (const [nbPid] of rec.neighborParts) {
        const nbAnchor = partBank.get(nbPid);
        if (!nbAnchor || nbAnchor.samples < 32) continue;
        const distToNb = appearanceDistance(curStats, nbAnchor);
        // Only flag cross-part bleed when the two parts genuinely have different anchor materials
        const partSeparation = appearanceDistance(anchor, nbAnchor);
        if (partSeparation > 22 && distToNb < anchorDelta * 0.72) {
          const score = 1 - distToNb / Math.max(1, anchorDelta);
          if (score > bleedMatch) {
            bleedMatch = score;
            bleedNeighborName = labels[nbPid] || `part_${nbPid}`;
          }
        }
      }
    }

    const crossDepthBleedRate = rec.crossDepthTotal >= 8 ? rec.crossDepthSameColor / rec.crossDepthTotal : 0;
    let flagged = false;
    let reason: string | undefined;

    if (silRec < minSilRecall && crossDepthBleedRate > 0.55) {
      flagged = true;
      reason = `3D silhouette vanished (recall ${(100 * silRec).toFixed(0)}%, ${(100 * crossDepthBleedRate).toFixed(0)}% bleed across depth edge)`;
    } else if (bleedMatch > 0.28) {
      flagged = true;
      reason = `cross-part material bleed from "${bleedNeighborName}" (anchor Δ=${anchorDelta.toFixed(1)})`;
    } else if (anchorDelta > maxAnchorDelta * 1.9 && silRec < 0.45) {
      flagged = true;
      reason = `severe appearance + silhouette drift (anchor Δ=${anchorDelta.toFixed(1)}, recall ${(100 * silRec).toFixed(0)}%)`;
    }

    if (flagged) badPartSet.add(pid);
    partDiags.push({
      partId: pid,
      partName,
      pixels: rec.px * stride * stride,
      silhouetteRecall: +silRec.toFixed(3),
      anchorDelta: +anchorDelta.toFixed(1),
      bleedMatch: +bleedMatch.toFixed(3),
      flagged,
      ...(reason ? { reason } : {}),
    });
  }

  // 3. Optional Layer 2 VLM Pairwise Decision Judge (`[3D State | Generated]`)
  let vlmVerdict: VlmJudgeVerdict | undefined;
  if (o.vlmJudge) {
    const visibleNames = [...new Set(partDiags.map((p) => p.partName))];
    const strip = composeSideBySideStrip(state, gen, size, size, 384);
    const stripDataUrl = typeof document !== 'undefined'
      ? toDataUrl(strip.rgba, strip.width, strip.height, 'image/jpeg', 0.88)
      : `data:application/octet-stream;width=${strip.width};height=${strip.height}`;
    try {
      vlmVerdict = await o.vlmJudge({
        stripDataUrl,
        prompt: buildViewJudgePrompt(visibleNames),
        parts: visibleNames,
        mode: 'per-view',
      });
      if (vlmVerdict.decision === 'mask_parts' && vlmVerdict.confidence >= 0.5) {
        for (const bp of vlmVerdict.badParts) {
          const low = bp.toLowerCase();
          for (const d of partDiags) {
            if (d.partName.toLowerCase() === low || d.partName.toLowerCase().includes(low)) {
              badPartSet.add(d.partId);
              d.flagged = true;
              d.reason = d.reason ? `${d.reason}; VLM: ${vlmVerdict.reason}` : `VLM: ${vlmVerdict.reason}`;
            }
          }
        }
      }
    } catch {
      // Never block painting if optional VLM judge fails transiently
    }
  }

  // 4. Assemble combined pixel dropMask = badParts ∪ silhouetteEdgeGuard ∪ silhouetteBleedUnassigned ∪ obliqueCeilingGuard
  const silGuard = buildSilhouetteEdgeGuardMask(depth, geometry, size, size, { radiusPx: guardPx, depthJump, minDepthStep, nrm });
  const bleedGuard = bleedBandPx > 0
    ? buildSilhouetteBleedUnassignedMask(gen, depth, geometry, size, size, { maxBandPx: bleedBandPx, depthJump, minDepthStep, nrm })
    : null;
  const ceilGuard = buildObliqueCeilingGuard(nrm, cos, geometry, o.ceilingMinCos ?? 0.38);
  const dropMask = new Uint8Array(N);

  let unkTotal = 0, unkDropped = 0, bleedUnassignedPixels = 0;
  for (let i = 0; i < N; i++) {
    if (!geometry[i]) continue;
    const pid = nrm[4 * i + 3] >= 0.5 ? Math.round(nrm[4 * i + 3]) - 1 : -1;
    const isBleed = bleedGuard !== null && bleedGuard[i] === 1;
    if (isBleed) bleedUnassignedPixels++;
    const drop = (pid >= 0 && badPartSet.has(pid)) || silGuard[i] === 1 || isBleed || ceilGuard[i] === 1;
    if (drop) dropMask[i] = 1;
    if (unknown[i]) {
      unkTotal++;
      if (drop) unkDropped++;
    }
  }

  const droppedShare = unkTotal > 0 ? +(unkDropped / unkTotal).toFixed(4) : 0;
  const badPartIds = [...badPartSet];
  const badParts = badPartIds.map((id) => labels[id] || `part_${id}`);

  let decision: ViewDecisionResult['decision'] = 'accept';
  let reason = 'passed structural & material alignment checks';
  if (vlmVerdict?.decision === 'retry' && vlmVerdict.confidence >= 0.65) {
    decision = 'retry';
    reason = `VLM judge rejected view: ${vlmVerdict.reason}`;
  } else if (droppedShare >= retryAboveDrop || (silhouetteRecall < 0.18 && badPartIds.length >= 2)) {
    decision = 'retry';
    reason = `high misalignment (${(100 * droppedShare).toFixed(0)}% dropped, silhouette recall ${(100 * silhouetteRecall).toFixed(0)}%)`;
  } else if (badPartIds.length > 0) {
    decision = 'mask_parts';
    reason = `masked ${badPartIds.length} misaligned/bleed part(s): ${badParts.join(', ')}`;
  }

  return {
    decision,
    badPartIds,
    badParts,
    dropMask,
    droppedShare,
    silhouetteRecall,
    bleedUnassignedPixels,
    parts: partDiags,
    ...(vlmVerdict ? { vlmVerdict } : {}),
    reason,
  };
}

export interface ViewPartOutlier {
  view: number;
  part: number;
  partName: string;
  /** Weighted RGB root-mean-square residual against the multi-view consensus on this part (0..255). */
  rmse: number;
  /** Ratio against the median residual across views observing this part (`> 1.55` flags outlier). */
  ratioToMedian: number;
  /** Overlapping texels evaluated for this `(view, part)`. */
  texels: number;
}

export interface ConsensusOutlierReport {
  /** Surgical `{ view, part }` pairs to drop during consolidation / replay while keeping the view's clean parts. */
  dropViewParts: ViewPartOutlier[];
  /** Whole views that failed consensus across >= 50% of their parts or globally (`dropViews`). */
  dropViews: number[];
  /** Per-part multi-view disagreement summary (`meanRmse` across overlapping texels). */
  partConsistency: { part: number; partName: string; meanRmse: number; overlapTexels: number }[];
}

/**
 * Layer 3 Multi-View Consensus Outlier Detector:
 * Evaluates back-projected views per `(view, part)` against the robust trimmed-median RGB consensus of all
 * overlapping views — catching surgical misprojections like "view_07 painted floor tiles onto the marble fountain"
 * or "view_08 warped the upper-right parapet arches" at $0 cost so clean views replace only the offending part!
 */
export function detectViewPartOutliers(
  projected: ProjectedAtlasView[],
  pos: ArrayLike<number>,
  nrm: ArrayLike<number>,
  labels: string[],
  opts: {
    /** Minimum ratio to median part residual to flag a `(view, part)` outlier (default `1.45`). */
    outlierRatio?: number;
    /** Minimum absolute RGB RMSE (0..255) to flag a `(view, part)` outlier (default `22`). */
    minRmse?: number;
    /** Minimum overlapping texels required to judge a `(view, part)` pair (default `24`). */
    minTexels?: number;
  } = {},
): ConsensusOutlierReport {
  const V = projected.length;
  const N = nrm.length / 4;
  if (V < 2) return { dropViewParts: [], dropViews: [], partConsistency: [] };

  const outlierRatio = opts.outlierRatio ?? 1.45;
  const minRmse = opts.minRmse ?? 22;
  const minTexels = opts.minTexels ?? 24;

  // Compute robust trimmed-median consensus RGB per covered texel observed by >= 2 views
  // (using trimmed/median instead of plain weighted mean so 1 bright close rogue view CANNOT pull consensus!).
  const obsV: number[] = [];
  const obsR: number[] = [];
  const obsG: number[] = [];
  const obsB: number[] = [];
  const obsW: number[] = [];

  // Per-(view, part) residual accumulators
  const vpErr = new Map<number, { sqSum: number; wSum: number; n: number }>();
  const partAcc = new Map<number, { sqSum: number; wSum: number; n: number }>();
  const vpKey = (v: number, p: number) => v * 65536 + p;

  const medianOf = (arr: number[]) => {
    const s = arr.slice().sort((a, b) => a - b);
    const mid = s.length >> 1;
    return s.length % 2 === 1 ? s[mid] : 0.5 * (s[mid - 1] + s[mid]);
  };

  for (let i = 0; i < N; i++) {
    if (nrm[4 * i + 3] < 0.5) continue;
    obsV.length = obsR.length = obsG.length = obsB.length = obsW.length = 0;
    const i4 = 4 * i;
    for (let v = 0; v < V; v++) {
      const w = projected[v].weight[i];
      if (!(w > 0) || projected[v].rgba[i4 + 3] === 0) continue;
      obsV.push(v);
      obsR.push(projected[v].rgba[i4]);
      obsG.push(projected[v].rgba[i4 + 1]);
      obsB.push(projected[v].rgba[i4 + 2]);
      obsW.push(w);
    }
    if (obsV.length < 2) continue;

    // For >= 3 views: true channel-wise median is immune to 1 rogue view!
    // For 2 views: bias slightly toward the earlier (lower-index autoregressive anchor!) view (0.6 / 0.4)
    let cR: number, cG: number, cB: number;
    if (obsV.length >= 3) {
      cR = medianOf(obsR);
      cG = medianOf(obsG);
      cB = medianOf(obsB);
    } else {
      cR = 0.6 * obsR[0] + 0.4 * obsR[1];
      cG = 0.6 * obsG[0] + 0.4 * obsG[1];
      cB = 0.6 * obsB[0] + 0.4 * obsB[1];
    }

    const part = Math.max(0, Math.round(pos[i4 + 3]) - 1);
    let pa = partAcc.get(part);
    if (!pa) { pa = { sqSum: 0, wSum: 0, n: 0 }; partAcc.set(part, pa); }

    for (let k = 0; k < obsV.length; k++) {
      const dr = obsR[k] - cR, dg = obsG[k] - cG, db = obsB[k] - cB;
      const err2 = (dr * dr + dg * dg + db * db) / 3;
      const w = obsW[k];
      const key = vpKey(obsV[k], part);
      let s = vpErr.get(key);
      if (!s) { s = { sqSum: 0, wSum: 0, n: 0 }; vpErr.set(key, s); }
      s.sqSum += w * err2;
      s.wSum += w;
      s.n++;
      pa.sqSum += w * err2;
      pa.wSum += w;
      pa.n++;
    }
  }

  // Group per-part view RMSEs so we can compare each view against the median residual of that SAME part
  const byPart = new Map<number, { view: number; rmse: number; texels: number }[]>();
  const viewTotalParts = new Map<number, number>();
  const viewBadParts = new Map<number, number>();

  for (const [key, s] of vpErr) {
    if (s.n < minTexels || s.wSum <= 1e-6) continue;
    const view = Math.floor(key / 65536);
    const part = key % 65536;
    const rmse = Math.sqrt(s.sqSum / s.wSum);
    let list = byPart.get(part);
    if (!list) { list = []; byPart.set(part, list); }
    list.push({ view, rmse, texels: s.n });
    viewTotalParts.set(view, (viewTotalParts.get(view) ?? 0) + 1);
  }

  const dropViewParts: ViewPartOutlier[] = [];
  for (const [part, list] of byPart) {
    if (list.length < 3) continue;
    const med = Math.max(8, medianOf(list.map((x) => x.rmse)));
    const maxDropForPart = Math.max(1, Math.floor((list.length - 1) / 3));
    const candidates: ViewPartOutlier[] = [];
    for (const item of list) {
      // Never drop the hero prefill view `v0` unless it is wildly inconsistent across >= 3 overlapping views
      const thrRatio = item.view === 0 ? outlierRatio * 1.35 : outlierRatio;
      const ratio = item.rmse / med;
      if (item.rmse >= minRmse && ratio >= thrRatio) {
        candidates.push({
          view: item.view,
          part,
          partName: labels[part] || `part_${part}`,
          rmse: +item.rmse.toFixed(1),
          ratioToMedian: +ratio.toFixed(2),
          texels: item.texels,
        });
      }
    }
    candidates.sort((a, b) => b.rmse - a.rmse);
    for (const c of candidates.slice(0, maxDropForPart)) {
      dropViewParts.push(c);
      viewBadParts.set(c.view, (viewBadParts.get(c.view) ?? 0) + 1);
    }
  }

  dropViewParts.sort((a, b) => b.rmse - a.rmse);

  const dropViews: number[] = [];
  for (const [v, badCount] of viewBadParts) {
    const total = viewTotalParts.get(v) ?? 1;
    if (v > 0 && badCount >= 2 && badCount / total >= 0.5) {
      dropViews.push(v);
    }
  }
  dropViews.sort((a, b) => a - b);

  const partConsistency = [...partAcc.entries()]
    .filter(([, a]) => a.n >= minTexels && a.wSum > 1e-6)
    .map(([part, a]) => ({
      part,
      partName: labels[part] || `part_${part}`,
      meanRmse: +Math.sqrt(a.sqSum / a.wSum).toFixed(1),
      overlapTexels: a.n,
    }))
    .sort((a, b) => b.meanRmse - a.meanRmse);

  return { dropViewParts, dropViews, partConsistency };
}
