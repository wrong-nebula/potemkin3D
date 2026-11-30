/* Potemkin3D — Per-view local edge-guided pre-alignment before atlas projection. */

/**
 * Coarse-to-fine local optical-flow / edge-NCC pre-alignment that snaps subtle 2–6 px generator
 * expansions or micro-shifts (e.g. protruding hex bolts, raised flange grooves, trim ribs,
 * nameplate borders) onto the exact 3D geometry silhouettes BEFORE `atlas.project()`.
 *
 * Uses shading-invariant structural edge magnitude (`E_geo` from 3D depth/normal/part-ID/clay
 * vs `E_gen` from generated image luminance + chroma Sobel gradients), estimates per-cell
 * sub-pixel shifts with strict correlation-gain gating, regularizes into a C¹ fold-free
 * membrane warp that anchors already-known reprojected pixels at `(0, 0)`, and bilinearly
 * resamples `gen` at full view resolution.
 */

export interface PreAlignOptions {
  /** Maximum local shift at 1024 px view size (scales proportionally with `size`; default `6`). */
  maxShiftPx?: number;
  /** Working edge-matching resolution along a side (default `512`, capped at `size`). */
  workSize?: number;
  /** Coarse displacement grid cells per side (default `24`). */
  grid?: number;
  /** Minimum normalized cross-correlation improvement over `(0, 0)` required to move a cell (default `0.025`). */
  minGain?: number;
  /** Minimum absolute NCC required to trust a cell's displacement (default `0.30`). */
  minCorr?: number;
  /** Membrane smoothness weight `λ` for iterative Jacobi regularization (default `1.2`). */
  smooth?: number;
  /** Relative depth jump threshold for 3D depth-silhouette edges (default `0.025`). */
  depthJump?: number;
  /** Minimum absolute depth step (m) for 3D silhouette edges (default `0.02`). */
  minDepthStep?: number;
}

export interface PreAlignResult {
  /** Edge-aligned RGBA8 image (same dimensions as input `gen`). */
  rgba: Uint8ClampedArray;
  /** Mean displacement magnitude in output pixels across active geometry pixels. */
  meanShiftPx: number;
  /** Maximum displacement magnitude in output pixels. */
  maxShiftPx: number;
  /** Global geometry-vs-generated edge NCC before warping. */
  edgeCorrBefore: number;
  /** Global geometry-vs-generated edge NCC after warping. */
  edgeCorrAfter: number;
  /** Number of coarse grid cells with confident non-zero edge shifts. */
  activeCells: number;
  /** True when the warp measurably improved edge alignment and was applied. */
  applied: boolean;
  /** Wall-clock runtime in seconds. */
  seconds: number;
}

/** Downsample RGBA8 to `W × W` grayscale + chroma-weighted Sobel edge magnitude in `[0, 1]`. */
function imageEdgeField(rgba: Uint8ClampedArray, size: number, W: number): Float32Array {
  const lum = new Float32Array(W * W);
  const rg = new Float32Array(W * W);
  const yb = new Float32Array(W * W);
  const step = size / W;

  for (let y = 0; y < W; y++) {
    const sy0 = Math.min(size - 1, Math.floor(y * step));
    const sy1 = Math.min(size - 1, Math.max(sy0, Math.floor((y + 1) * step) - 1));
    for (let x = 0; x < W; x++) {
      const sx0 = Math.min(size - 1, Math.floor(x * step));
      const sx1 = Math.min(size - 1, Math.max(sx0, Math.floor((x + 1) * step) - 1));
      // 2×2 box sample inside cell for fast anti-aliased downsampling
      const i00 = 4 * (sy0 * size + sx0);
      const i10 = 4 * (sy0 * size + sx1);
      const i01 = 4 * (sy1 * size + sx0);
      const i11 = 4 * (sy1 * size + sx1);
      const r = 0.25 * (rgba[i00] + rgba[i10] + rgba[i01] + rgba[i11]);
      const g = 0.25 * (rgba[i00 + 1] + rgba[i10 + 1] + rgba[i01 + 1] + rgba[i11 + 1]);
      const b = 0.25 * (rgba[i00 + 2] + rgba[i10 + 2] + rgba[i01 + 2] + rgba[i11 + 2]);
      const p = y * W + x;
      lum[p] = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
      rg[p] = (r - g) / 255;
      yb[p] = (0.5 * (r + g) - b) / 255;
    }
  }

  const mag = new Float32Array(W * W);
  let maxVal = 0;
  for (let y = 1; y < W - 1; y++) {
    const rm = (y - 1) * W, r0 = y * W, rp = (y + 1) * W;
    for (let x = 1; x < W - 1; x++) {
      const gxL = -lum[rm + x - 1] + lum[rm + x + 1] - 2 * lum[r0 + x - 1] + 2 * lum[r0 + x + 1] - lum[rp + x - 1] + lum[rp + x + 1];
      const gyL = -lum[rm + x - 1] - 2 * lum[rm + x] - lum[rm + x + 1] + lum[rp + x - 1] + 2 * lum[rp + x] + lum[rp + x + 1];
      const gxC = rg[r0 + x + 1] - rg[r0 + x - 1];
      const gyC = rg[rp + x] - rg[rm + x];
      const gxY = yb[r0 + x + 1] - yb[r0 + x - 1];
      const gyY = yb[rp + x] - yb[rm + x];
      const v = 0.25 * Math.hypot(gxL, gyL) + 0.35 * Math.hypot(gxC, gyC) + 0.25 * Math.hypot(gxY, gyY);
      mag[r0 + x] = v;
      if (v > maxVal) maxVal = v;
    }
  }
  const scale = maxVal > 1e-4 ? 1 / Math.max(0.18, maxVal * 0.65) : 0;
  for (let i = 0; i < mag.length; i++) mag[i] = Math.min(1, mag[i] * scale);
  return mag;
}

/** Build 3D geometry structural edge field from depth jumps, normal creases, semantic part boundaries and clay edges. */
function geometryEdgeField(
  clay: Uint8ClampedArray,
  geometry: Uint8Array,
  size: number,
  W: number,
  depth?: Float32Array,
  nrm?: Float32Array,
  depthJump = 0.025,
  minDepthStep = 0.02,
): Float32Array {
  const clayE = imageEdgeField(clay, size, W);
  if (!depth && !nrm) return clayE;

  const out = new Float32Array(W * W);
  const step = size / W;

  for (let y = 1; y < W - 1; y++) {
    const sy = Math.min(size - 2, Math.max(1, Math.floor((y + 0.5) * step)));
    const sdy = Math.max(1, Math.round(step));
    for (let x = 1; x < W - 1; x++) {
      const sx = Math.min(size - 2, Math.max(1, Math.floor((x + 0.5) * step)));
      const sdx = Math.max(1, Math.round(step));
      const si = sy * size + sx;
      const p = y * W + x;
      let e = clayE[p] * 0.55;

      const g0 = geometry[si];
      const d0 = depth ? depth[si] : 0;
      const thr = depth ? Math.max(minDepthStep, d0 * depthJump) : 1e9;
      const nx0 = nrm ? nrm[4 * si] : 0, ny0 = nrm ? nrm[4 * si + 1] : 0, nz0 = nrm ? nrm[4 * si + 2] : 0;
      const pid0 = nrm && nrm[4 * si + 3] >= 0.5 ? Math.round(nrm[4 * si + 3]) - 1 : -1;

      for (const [ox, oy] of [[sdx, 0], [-sdx, 0], [0, sdy], [0, -sdy]]) {
        const nx = Math.min(size - 1, Math.max(0, sx + ox));
        const ny = Math.min(size - 1, Math.max(0, sy + oy));
        const sj = ny * size + nx;
        if (geometry[sj] !== g0) {
          e = Math.max(e, 1.0); // crisp outer silhouette boundary
          continue;
        }
        if (!g0) continue;
        if (depth) {
          const jump = Math.abs(depth[sj] - d0);
          if (jump > thr) e = Math.max(e, Math.min(1.0, 0.75 + 0.25 * (jump / thr)));
        }
        if (nrm) {
          const pidj = nrm[4 * sj + 3] >= 0.5 ? Math.round(nrm[4 * sj + 3]) - 1 : -1;
          if (pid0 >= 0 && pidj >= 0 && pidj !== pid0) {
            e = Math.max(e, 0.92); // exact semantic part seam (e.g. bolt/flange, nameplate/body)
          }
          const dot = nx0 * nrm[4 * sj] + ny0 * nrm[4 * sj + 1] + nz0 * nrm[4 * sj + 2];
          if (dot < 0.88) {
            e = Math.max(e, Math.min(0.95, (1 - dot) * 1.4)); // raised flange grooves, hex bevels, ribs
          }
        }
      }
      out[p] = Math.min(1, e);
    }
  }
  return out;
}

/** Separable 5-tap Gaussian blur (`[1, 4, 6, 4, 1] / 16`) widening the edge basin of attraction. */
function blur5(src: Float32Array, W: number, passes = 1): Float32Array {
  let cur = src;
  const tmp = new Float32Array(W * W);
  for (let pass = 0; pass < passes; pass++) {
    const dst = new Float32Array(W * W);
    for (let y = 0; y < W; y++) {
      const row = y * W;
      for (let x = 0; x < W; x++) {
        const x0 = Math.max(0, x - 2), x1 = Math.max(0, x - 1), x3 = Math.min(W - 1, x + 1), x4 = Math.min(W - 1, x + 2);
        tmp[row + x] = (cur[row + x0] + 4 * cur[row + x1] + 6 * cur[row + x] + 4 * cur[row + x3] + cur[row + x4]) * 0.0625;
      }
    }
    for (let y = 0; y < W; y++) {
      const y0 = Math.max(0, y - 2) * W, y1 = Math.max(0, y - 1) * W, y2 = y * W;
      const y3 = Math.min(W - 1, y + 1) * W, y4 = Math.min(W - 1, y + 2) * W;
      for (let x = 0; x < W; x++) {
        dst[y2 + x] = (tmp[y0 + x] + 4 * tmp[y1 + x] + 6 * tmp[y2 + x] + 4 * tmp[y3 + x] + tmp[y4 + x]) * 0.0625;
      }
    }
    cur = dst;
  }
  return cur;
}

/** Normalized cross-correlation between two scalar edge fields over a window with integer shift `(sx, sy)`. */
function windowNcc(
  a: Float32Array,
  b: Float32Array,
  W: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  sx: number,
  sy: number,
): number {
  let ab = 0, aa = 0, bb = 0;
  for (let y = y0; y < y1; y++) {
    const by = y + sy;
    if (by < 0 || by >= W) continue;
    const ra = y * W, rb = by * W;
    for (let x = x0; x < x1; x++) {
      const bx = x + sx;
      if (bx < 0 || bx >= W) continue;
      const va = a[ra + x];
      const vb = b[rb + bx];
      ab += va * vb;
      aa += va * va;
      bb += vb * vb;
    }
  }
  const denom = Math.sqrt(aa * bb);
  return denom > 1e-6 ? ab / denom : 0;
}

/** Global geometry-masked edge NCC at the working resolution. */
function globalEdgeNcc(a: Float32Array, b: Float32Array, mask: Uint8Array): number {
  let ab = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) {
    if (!mask[i]) continue;
    const va = a[i], vb = b[i];
    ab += va * vb;
    aa += va * va;
    bb += vb * vb;
  }
  const denom = Math.sqrt(aa * bb);
  return denom > 1e-6 ? ab / denom : 0;
}

/**
 * Align a generated view `gen` to its exact 3D geometry silhouettes (`clay`, `depth`, `nrm`) via a
 * regularized local edge-NCC displacement field before compositing and UV projection.
 */
export function preAlignGeneratedView(input: {
  gen: Uint8ClampedArray;
  clay: Uint8ClampedArray;
  geometry: Uint8Array;
  known?: Uint8Array;
  depth?: Float32Array;
  nrm?: Float32Array;
  size: number;
  opts?: PreAlignOptions;
}): PreAlignResult {
  const t0 = performance.now();
  const { gen, clay, geometry, known, depth, nrm, size } = input;
  const o = input.opts ?? {};
  const maxShiftAt1024 = Math.max(0, o.maxShiftPx ?? 6);
  const maxShiftOut = (maxShiftAt1024 * size) / 1024;
  if (maxShiftOut < 0.5 || size < 32) {
    return {
      rgba: new Uint8ClampedArray(gen),
      meanShiftPx: 0,
      maxShiftPx: 0,
      edgeCorrBefore: 1,
      edgeCorrAfter: 1,
      activeCells: 0,
      applied: false,
      seconds: (performance.now() - t0) / 1000,
    };
  }

  const W = Math.min(size, Math.max(64, o.workSize ?? 512));
  const scaleToOut = size / W;
  const maxR = Math.max(1, Math.min(10, Math.ceil(maxShiftOut / scaleToOut)));
  const grid = Math.min(48, Math.max(8, o.grid ?? 24));
  const minGain = o.minGain ?? 0.025;
  const minCorr = o.minCorr ?? 0.30;
  const smooth = o.smooth ?? 0.55;

  // Build smoothed 3D geometry & generated structural edge fields at working resolution `W × W`
  const eGeoRaw = geometryEdgeField(clay, geometry, size, W, depth, nrm, o.depthJump ?? 0.025, o.minDepthStep ?? 0.02);
  const eGenRaw = imageEdgeField(gen, size, W);
  const eGeo = blur5(eGeoRaw, W, 1);
  const eGen = blur5(eGenRaw, W, 1);

  // Downsample geometry and known masks onto `W × W`
  const gLow = new Uint8Array(W * W);
  const kLow = new Uint8Array(W * W);
  for (let y = 0; y < W; y++) {
    const sy = Math.min(size - 1, Math.floor((y + 0.5) * scaleToOut));
    for (let x = 0; x < W; x++) {
      const sx = Math.min(size - 1, Math.floor((x + 0.5) * scaleToOut));
      const si = sy * size + sx;
      const p = y * W + x;
      gLow[p] = geometry[si] ? 1 : 0;
      kLow[p] = known?.[si] ? 1 : 0;
    }
  }

  const edgeCorrBefore = globalEdgeNcc(eGeo, eGen, gLow);

  // Step 1: Per-cell edge-NCC block search with parabolic sub-pixel refinement
  const rawDx = new Float32Array(grid * grid);
  const rawDy = new Float32Array(grid * grid);
  const conf = new Float32Array(grid * grid);
  const cellW = W / grid;
  const halfWin = Math.max(8, Math.round(cellW * 0.95));
  const searchW = 2 * maxR + 1;
  const scoreBuf = new Float32Array(searchW * searchW);
  let activeCells = 0;

  for (let gy = 0; gy < grid; gy++) {
    const cy = Math.round((gy + 0.5) * cellW);
    const y0 = Math.max(maxR + 1, cy - halfWin);
    const y1 = Math.min(W - maxR - 1, cy + halfWin);
    if (y1 - y0 < 6) continue;
    for (let gx = 0; gx < grid; gx++) {
      const cx = Math.round((gx + 0.5) * cellW);
      const x0 = Math.max(maxR + 1, cx - halfWin);
      const x1 = Math.min(W - maxR - 1, cx + halfWin);
      if (x1 - x0 < 6) continue;

      let gCnt = 0, kCnt = 0, tot = 0, eSum = 0;
      for (let y = y0; y < y1; y++) {
        const r = y * W;
        for (let x = x0; x < x1; x++) {
          tot++;
          if (gLow[r + x]) {
            gCnt++;
            if (kLow[r + x]) kCnt++;
            eSum += eGeo[r + x];
          }
        }
      }
      const ci = gy * grid + gx;
      if (gCnt < tot * 0.12) continue;
      const knownShare = kCnt / Math.max(1, gCnt);
      // Already-painted (reprojected) tiles act as hard zero-shift anchors so earlier views never drift
      if (knownShare > 0.72) {
        conf[ci] = 1.5;
        continue;
      }
      const meanEdge = eSum / gCnt;
      if (meanEdge < 0.04) continue;

      let best = -1, bestSx = 0, bestSy = 0;
      let zeroScore = 0;
      for (let sy = -maxR; sy <= maxR; sy++) {
        for (let sx = -maxR; sx <= maxR; sx++) {
          const s = windowNcc(eGeo, eGen, W, x0, y0, x1, y1, sx, sy);
          scoreBuf[(sy + maxR) * searchW + (sx + maxR)] = s;
          if (sx === 0 && sy === 0) zeroScore = s;
          if (s > best) {
            best = s;
            bestSx = sx;
            bestSy = sy;
          }
        }
      }

      if (best >= minCorr && best > zeroScore + minGain) {
        // Parabolic sub-pixel refinement around `(bestSx, bestSy)`
        let dx = bestSx;
        let dy = bestSy;
        const bx = bestSx + maxR, by = bestSy + maxR;
        if (bx > 0 && bx < searchW - 1) {
          const sl = scoreBuf[by * searchW + bx - 1];
          const sr = scoreBuf[by * searchW + bx + 1];
          const den = sl - 2 * best + sr;
          if (Math.abs(den) > 1e-5) dx += Math.max(-0.5, Math.min(0.5, (0.5 * (sl - sr)) / den));
        }
        if (by > 0 && by < searchW - 1) {
          const su = scoreBuf[(by - 1) * searchW + bx];
          const sd = scoreBuf[(by + 1) * searchW + bx];
          const den = su - 2 * best + sd;
          if (Math.abs(den) > 1e-5) dy += Math.max(-0.5, Math.min(0.5, (0.5 * (su - sd)) / den));
        }
        const unknownWeight = 1 - knownShare;
        rawDx[ci] = dx;
        rawDy[ci] = dy;
        conf[ci] = Math.min(2.0, (best - zeroScore) * 8.0 * unknownWeight);
        activeCells++;
      } else if (zeroScore >= minCorr) {
        // Confident zero-shift anchor
        conf[ci] = 0.6;
      }
    }
  }

  if (activeCells === 0) {
    return {
      rgba: new Uint8ClampedArray(gen),
      meanShiftPx: 0,
      maxShiftPx: 0,
      edgeCorrBefore: +edgeCorrBefore.toFixed(4),
      edgeCorrAfter: +edgeCorrBefore.toFixed(4),
      activeCells: 0,
      applied: false,
      seconds: (performance.now() - t0) / 1000,
    };
  }

  // Step 2: Membrane regularization (8 Jacobi passes) -> smooth, fold-free C¹ displacement field
  // that preserves sharp localized bolt/groove corrections while decaying smoothly to (0, 0) in anchored cells.
  let uDx = new Float32Array(rawDx);
  let uDy = new Float32Array(rawDy);
  const nextDx = new Float32Array(grid * grid);
  const nextDy = new Float32Array(grid * grid);
  const maxWorkShift = maxShiftOut / scaleToOut;

  for (let iter = 0; iter < 8; iter++) {
    for (let gy = 0; gy < grid; gy++) {
      for (let gx = 0; gx < grid; gx++) {
        const i = gy * grid + gx;
        let sumX = conf[i] * rawDx[i];
        let sumY = conf[i] * rawDy[i];
        let wSum = conf[i] + 0.08; // gentle zero-anchor damping in empty regions
        if (gx > 0) { sumX += smooth * uDx[i - 1]; sumY += smooth * uDy[i - 1]; wSum += smooth; }
        if (gx + 1 < grid) { sumX += smooth * uDx[i + 1]; sumY += smooth * uDy[i + 1]; wSum += smooth; }
        if (gy > 0) { sumX += smooth * uDx[i - grid]; sumY += smooth * uDy[i - grid]; wSum += smooth; }
        if (gy + 1 < grid) { sumX += smooth * uDx[i + grid]; sumY += smooth * uDy[i + grid]; wSum += smooth; }
        let vx = sumX / wSum;
        let vy = sumY / wSum;
        const mag = Math.hypot(vx, vy);
        if (mag > maxWorkShift) {
          vx = (vx / mag) * maxWorkShift;
          vy = (vy / mag) * maxWorkShift;
        }
        nextDx[i] = vx;
        nextDy[i] = vy;
      }
    }
    uDx.set(nextDx);
    uDy.set(nextDy);
  }

  // Verify global edge NCC actually improved on the working grid before touching output pixels!
  const sampleGrid = (arr: Float32Array, fx: number, fy: number) => {
    const gx = Math.min(grid - 1, Math.max(0, fx));
    const gy = Math.min(grid - 1, Math.max(0, fy));
    const x0 = Math.floor(gx), y0 = Math.floor(gy);
    const x1 = Math.min(grid - 1, x0 + 1), y1 = Math.min(grid - 1, y0 + 1);
    const tx = gx - x0, ty = gy - y0;
    const v0 = arr[y0 * grid + x0] * (1 - tx) + arr[y0 * grid + x1] * tx;
    const v1 = arr[y1 * grid + x0] * (1 - tx) + arr[y1 * grid + x1] * tx;
    return v0 * (1 - ty) + v1 * ty;
  };

  const eGenWarped = new Float32Array(W * W);
  const movedMask = new Uint8Array(W * W);
  for (let y = 0; y < W; y++) {
    const fy = (y + 0.5) / cellW - 0.5;
    for (let x = 0; x < W; x++) {
      const p = y * W + x;
      if (!gLow[p] || kLow[p]) {
        eGenWarped[p] = eGen[p];
        continue;
      }
      const fx = (x + 0.5) / cellW - 0.5;
      const ddx = sampleGrid(uDx, fx, fy);
      const ddy = sampleGrid(uDy, fx, fy);
      if (Math.hypot(ddx, ddy) >= 0.2) movedMask[p] = 1;
      const sx = Math.min(W - 1, Math.max(0, x + ddx));
      const sy = Math.min(W - 1, Math.max(0, y + ddy));
      const x0 = Math.floor(sx), y0 = Math.floor(sy);
      const x1 = Math.min(W - 1, x0 + 1), y1 = Math.min(W - 1, y0 + 1);
      const tx = sx - x0, ty = sy - y0;
      const v0 = eGen[y0 * W + x0] * (1 - tx) + eGen[y0 * W + x1] * tx;
      const v1 = eGen[y1 * W + x0] * (1 - tx) + eGen[y1 * W + x1] * tx;
      eGenWarped[p] = v0 * (1 - ty) + v1 * ty;
    }
  }

  const edgeCorrAfter = globalEdgeNcc(eGeo, eGenWarped, gLow);
  const localBefore = globalEdgeNcc(eGeo, eGen, movedMask);
  const localAfter = globalEdgeNcc(eGeo, eGenWarped, movedMask);
  const improved = edgeCorrAfter >= edgeCorrBefore && (edgeCorrAfter > edgeCorrBefore + 0.0015 || localAfter > localBefore + 0.012);
  if (!improved) {
    return {
      rgba: new Uint8ClampedArray(gen),
      meanShiftPx: 0,
      maxShiftPx: 0,
      edgeCorrBefore: +edgeCorrBefore.toFixed(4),
      edgeCorrAfter: +edgeCorrBefore.toFixed(4),
      activeCells,
      applied: false,
      seconds: (performance.now() - t0) / 1000,
    };
  }

  // Step 3: Bilinearly resample `gen` at full `size × size` (never moving already-known pixels!)
  const out = new Uint8ClampedArray(gen);
  const cellOut = size / grid;
  let shiftSum = 0, shiftCnt = 0, maxObserved = 0;

  for (let y = 0; y < size; y++) {
    const fy = (y + 0.5) / cellOut - 0.5;
    const row = y * size;
    for (let x = 0; x < size; x++) {
      const p = row + x;
      if (!geometry[p] || known?.[p]) continue;
      const fx = (x + 0.5) / cellOut - 0.5;
      const dx = sampleGrid(uDx, fx, fy) * scaleToOut;
      const dy = sampleGrid(uDy, fx, fy) * scaleToOut;
      const mag = Math.hypot(dx, dy);
      if (mag < 0.05) continue;
      shiftSum += mag;
      shiftCnt++;
      if (mag > maxObserved) maxObserved = mag;

      const sx = Math.min(size - 1, Math.max(0, x + dx));
      const sy = Math.min(size - 1, Math.max(0, y + dy));
      const x0 = Math.floor(sx), y0 = Math.floor(sy);
      const x1 = Math.min(size - 1, x0 + 1), y1 = Math.min(size - 1, y0 + 1);
      const tx = sx - x0, ty = sy - y0;
      const w00 = (1 - tx) * (1 - ty);
      const w10 = tx * (1 - ty);
      const w01 = (1 - tx) * ty;
      const w11 = tx * ty;
      const i00 = 4 * (y0 * size + x0);
      const i10 = 4 * (y0 * size + x1);
      const i01 = 4 * (y1 * size + x0);
      const i11 = 4 * (y1 * size + x1);
      const o4 = 4 * p;
      out[o4] = Math.round(gen[i00] * w00 + gen[i10] * w10 + gen[i01] * w01 + gen[i11] * w11);
      out[o4 + 1] = Math.round(gen[i00 + 1] * w00 + gen[i10 + 1] * w10 + gen[i01 + 1] * w01 + gen[i11 + 1] * w11);
      out[o4 + 2] = Math.round(gen[i00 + 2] * w00 + gen[i10 + 2] * w10 + gen[i01 + 2] * w01 + gen[i11 + 2] * w11);
      out[o4 + 3] = 255;
    }
  }

  return {
    rgba: out,
    meanShiftPx: shiftCnt ? +(shiftSum / shiftCnt).toFixed(2) : 0,
    maxShiftPx: +maxObserved.toFixed(2),
    edgeCorrBefore: +edgeCorrBefore.toFixed(4),
    edgeCorrAfter: +edgeCorrAfter.toFixed(4),
    activeCells,
    applied: true,
    seconds: +((performance.now() - t0) / 1000).toFixed(3),
  };
}
