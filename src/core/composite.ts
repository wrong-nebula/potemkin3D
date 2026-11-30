/**
 * CPU image utilities for one view (top-down RGBA8, square or not). Pure functions, unit-tested.
 */

export interface ViewMasks {
  /** 1 where the pixel shows level geometry (0 = sky/background). */
  geometry: Uint8Array;
  /** 1 where the pixel shows texture that is already good enough to keep. */
  known: Uint8Array;
}

export function masksFromState(mask: Uint8ClampedArray): ViewMasks {
  const n = mask.length / 4;
  const geometry = new Uint8Array(n);
  const known = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    geometry[i] = mask[4 * i] > 127 ? 1 : 0;
    known[i] = mask[4 * i + 1] > 127 ? 1 : 0;
  }
  return { geometry, known };
}

/** 1 where the pixel shows geometry with any paint at all, however poor (blue channel of the state mask). */
export function paintedFromState(mask: Uint8ClampedArray): Uint8Array {
  const out = new Uint8Array(mask.length / 4);
  for (let i = 0; i < out.length; i++) out[i] = mask[4 * i + 2] > 127 ? 1 : 0;
  return out;
}

/**
 * Pixels of `area` the model handed back as it got them: still the gray clay, give or take compression noise
 * (mean of the largest channel difference over a (2r+1)² box below `tol`). Projected, they would pass for paint.
 */
export function untouched(state: Uint8ClampedArray, gen: Uint8ClampedArray, area: Uint8Array, w: number, h: number,
  tol = 6, r = 3): Uint8Array {
  // The largest channel difference per pixel (whole numbers 0..255), box-summed over the (2r+1)² window clipped to
  // the image, divided by the window's pixel count: integer sums, so this is exact, and the mean is compared as
  // the float32 it always was.
  const n = w * h;
  const d = new Int32Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const a = gen[p] - state[p], b = gen[p + 1] - state[p + 1], c = gen[p + 2] - state[p + 2];
    const x = a < 0 ? -a : a, y = b < 0 ? -b : b, z = c < 0 ? -c : c;
    d[i] = x > y ? (x > z ? x : z) : (y > z ? y : z);
  }
  const rows = boxSumRows(d, w, h, r);
  const sums = boxSumCols(rows, w, h, r);
  const out = new Uint8Array(n);
  for (let y = 0; y < h; y++) {
    const cy = Math.min(h - 1, y + r) - Math.max(0, y - r) + 1;
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!area[i]) continue;
      const cx = Math.min(w - 1, x + r) - Math.max(0, x - r) + 1;
      if (Math.fround(sums[i] / (cx * cy)) < tol) out[i] = 1;
    }
  }
  return out;
}

/** Sum of `a` over a window of `r` either side along each row, clipped to the row (whole numbers, exact). */
function boxSumRows(a: Int32Array, w: number, h: number, r: number): Int32Array {
  const out = new Int32Array(a.length);
  const lead = Math.min(r, w - 1);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let acc = 0;
    for (let k = 0; k <= lead; k++) acc += a[row + k];
    for (let x = 0; x < w; x++) {
      out[row + x] = acc;
      const add = x + r + 1, sub = x - r;
      if (add < w) acc += a[row + add];
      if (sub >= 0) acc -= a[row + sub];
    }
  }
  return out;
}

/** The same along columns, swept row by row so the image is read in memory order. */
function boxSumCols(a: Int32Array, w: number, h: number, r: number): Int32Array {
  const out = new Int32Array(a.length);
  const acc = new Int32Array(w);
  const lead = Math.min(r, h - 1);
  for (let k = 0; k <= lead; k++) for (let x = 0, o = k * w; x < w; x++) acc[x] += a[o + x];
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) out[row + x] = acc[x];
    const add = y + r + 1, sub = y - r;
    if (add < h) for (let x = 0, o = add * w; x < w; x++) acc[x] += a[o + x];
    if (sub >= 0) for (let x = 0, o = sub * w; x < w; x++) acc[x] -= a[o + x];
  }
  return out;
}

/** Square-kernel binary dilation (Chebyshev radius r), separable. */
export function dilate(m: Uint8Array, w: number, h: number, r: number): Uint8Array {
  if (r <= 0) return m.slice();
  const tmp = new Uint8Array(m.length);
  const out = new Uint8Array(m.length);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let run = -1e9;
    for (let x = 0; x < w; x++) { if (m[row + x]) run = x; tmp[row + x] = x - run <= r ? 1 : 0; }
    run = 1e9;
    for (let x = w - 1; x >= 0; x--) { if (m[row + x]) run = x; if (run - x <= r) tmp[row + x] = 1; }
  }
  // Columns: the nearest set row above and below each pixel, tracked for every column at once, row by row.
  const above = new Int32Array(w).fill(-1e9);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (tmp[row + x]) above[x] = y;
      out[row + x] = y - above[x] <= r ? 1 : 0;
    }
  }
  const below = above.fill(1e9);
  for (let y = h - 1; y >= 0; y--) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (tmp[row + x]) below[x] = y;
      if (below[x] - y <= r) out[row + x] = 1;
    }
  }
  return out;
}

/**
 * Chamfer distance (3-4 weights, in pixels) from every pixel to the nearest pixel where `seed` is 1.
 * Seeds have distance 0.
 */
export function distanceTo(seed: Uint8Array, w: number, h: number): Float32Array {
  const INF = 1e9;
  const d = new Float32Array(w * h);
  for (let i = 0; i < d.length; i++) d[i] = seed[i] ? 0 : INF;
  // Each candidate is computed in float64 from the float32 neighbour and kept if smaller, exactly as
  // `Math.min(v, d[j] + a)` chains do, and stored as float32 once per pixel. Edge columns are handled apart so the
  // inner loop has no bounds tests.
  const b = Math.SQRT2;
  if (w === 1) {
    for (let y = 1; y < h; y++) { const t = d[y - 1] + 1; if (t < d[y]) d[y] = t; }
    for (let y = h - 2; y >= 0; y--) { const t = d[y + 1] + 1; if (t < d[y]) d[y] = t; }
    return d;
  }
  // forward pass: row 0 looks left only
  for (let x = 1; x < w; x++) { const t = d[x - 1] + 1; if (t < d[x]) d[x] = t; }
  for (let y = 1; y < h; y++) {
    const row = y * w;
    // x = 0: up, up-right
    let i = row;
    let v = d[i], t = d[i - w] + 1;
    if (t < v) v = t;
    t = d[i - w + 1] + b; if (t < v) v = t;
    d[i] = v;
    for (let x = 1; x < w - 1; x++) {
      i = row + x;
      v = d[i];
      t = d[i - 1] + 1; if (t < v) v = t;
      t = d[i - w] + 1; if (t < v) v = t;
      t = d[i - w - 1] + b; if (t < v) v = t;
      t = d[i - w + 1] + b; if (t < v) v = t;
      d[i] = v;
    }
    // x = w - 1: left, up, up-left
    i = row + w - 1;
    v = d[i];
    t = d[i - 1] + 1; if (t < v) v = t;
    t = d[i - w] + 1; if (t < v) v = t;
    t = d[i - w - 1] + b; if (t < v) v = t;
    d[i] = v;
  }
  // backward pass: the last row looks right only
  const last = (h - 1) * w;
  for (let x = w - 2; x >= 0; x--) { const t = d[last + x + 1] + 1; if (t < d[last + x]) d[last + x] = t; }
  for (let y = h - 2; y >= 0; y--) {
    const row = y * w;
    // x = w - 1: down, down-left
    let i = row + w - 1;
    let v = d[i], t = d[i + w] + 1;
    if (t < v) v = t;
    t = d[i + w - 1] + b; if (t < v) v = t;
    d[i] = v;
    for (let x = w - 2; x >= 1; x--) {
      i = row + x;
      v = d[i];
      t = d[i + 1] + 1; if (t < v) v = t;
      t = d[i + w] + 1; if (t < v) v = t;
      t = d[i + w + 1] + b; if (t < v) v = t;
      t = d[i + w - 1] + b; if (t < v) v = t;
      d[i] = v;
    }
    // x = 0: right, down, down-right
    i = row;
    v = d[i];
    t = d[i + 1] + 1; if (t < v) v = t;
    t = d[i + w] + 1; if (t < v) v = t;
    t = d[i + w + 1] + b; if (t < v) v = t;
    d[i] = v;
  }
  return d;
}

/** Pixels the model should paint: geometry that isn't known yet, grown `grow` px into the known side. */
export function editMask(m: ViewMasks, w: number, h: number, grow = 3): Uint8Array {
  const unknown = new Uint8Array(m.geometry.length);
  for (let i = 0; i < unknown.length; i++) unknown[i] = m.geometry[i] && !m.known[i] ? 1 : 0;
  const g = dilate(unknown, w, h, grow);
  for (let i = 0; i < g.length; i++) g[i] &= m.geometry[i];
  return g;
}

export function fraction(mask: Uint8Array, of?: Uint8Array): number {
  let n = 0;
  let d = 0;
  for (let i = 0; i < mask.length; i++) {
    if (of && !of[i]) continue;
    d++;
    if (mask[i]) n++;
  }
  return d ? n / d : 0;
}

/**
 * Put the model's output back next to texture we already trust: known pixels are kept exactly, except a
 * `feather`-px band along the boundary where the new image fades in (cuts visible seams; see spike/README.md).
 */
export function featherComposite(state: Uint8ClampedArray, gen: Uint8ClampedArray, m: ViewMasks,
  w: number, h: number, feather = 6): Uint8ClampedArray {
  const out = new Uint8ClampedArray(state.length);
  const unknown = new Uint8Array(m.geometry.length);
  for (let i = 0; i < unknown.length; i++) unknown[i] = m.geometry[i] && !m.known[i] ? 1 : 0;
  const dk = feather > 0 ? distanceTo(unknown, w, h) : null;
  for (let i = 0; i < unknown.length; i++) {
    const p = 4 * i;
    let t: number;                    // weight of the generated image
    if (!m.geometry[i]) t = 1;        // sky: whatever the model painted (never projected)
    else if (unknown[i]) t = 1;
    else if (dk && dk[i] <= feather) t = 1 - dk[i] / (feather + 1);
    else t = 0;
    out[p] = state[p] + (gen[p] - state[p]) * t;
    out[p + 1] = state[p + 1] + (gen[p + 1] - state[p + 1]) * t;
    out[p + 2] = state[p + 2] + (gen[p + 2] - state[p + 2]) * t;
    out[p + 3] = 255;
  }
  return out;
}

/** Separable box blur of the masked pixels only (normalised convolution). Returns RGB float, NaN-free. */
export function maskedBlur(src: Uint8ClampedArray, mask: Uint8Array, w: number, h: number, r: number): Float32Array {
  const num = new Float32Array(w * h * 3);
  const den = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    if (!mask[i]) continue;
    num[3 * i] = src[4 * i]; num[3 * i + 1] = src[4 * i + 1]; num[3 * i + 2] = src[4 * i + 2];
    den[i] = 1;
  }
  const n2 = boxPassCols(boxPassRows(num, w, h, 3, r), w, h, 3, r);
  const d2 = boxPassCols(boxPassRows(den, w, h, 1, r), w, h, 1, r);
  for (let i = 0; i < w * h; i++) {
    const d = d2[i] > 1e-6 ? d2[i] : 0;
    const o = 3 * i;
    if (d) { n2[o] = n2[o] / d; n2[o + 1] = n2[o + 1] / d; n2[o + 2] = n2[o + 2] / d; }
    else { n2[o] = 0; n2[o + 1] = 0; n2[o + 2] = 0; }
  }
  return n2;
}

/**
 * Running-sum box filter of `ch`-channel float rows, `r` either side, clipped at the ends: float64 sums, each
 * written out as float32 before the add and the subtract that move it on.
 */
function boxPassRows(a: Float32Array, w: number, h: number, ch: number, r: number): Float32Array {
  const out = new Float32Array(a.length);
  const lead = Math.min(r, w - 1);
  const rowLen = w * ch;
  if (ch === 1) {
    for (let y = 0; y < h; y++) {
      const row = y * w;
      let acc = 0;
      for (let k = 0; k <= lead; k++) acc += a[row + k];
      for (let x = 0; x < w; x++) {
        out[row + x] = acc;
        const add = x + r + 1, sub = x - r;
        if (add < w) acc += a[row + add];
        if (sub >= 0) acc -= a[row + sub];
      }
    }
    return out;
  }
  for (let y = 0; y < h; y++) {
    const row = y * rowLen;
    let a0 = 0, a1 = 0, a2 = 0;
    for (let k = 0; k <= lead; k++) { const o = row + 3 * k; a0 += a[o]; a1 += a[o + 1]; a2 += a[o + 2]; }
    for (let x = 0; x < w; x++) {
      const o = row + 3 * x;
      out[o] = a0; out[o + 1] = a1; out[o + 2] = a2;
      const add = x + r + 1, sub = x - r;
      if (add < w) { const q = row + 3 * add; a0 += a[q]; a1 += a[q + 1]; a2 += a[q + 2]; }
      if (sub >= 0) { const q = row + 3 * sub; a0 -= a[q]; a1 -= a[q + 1]; a2 -= a[q + 2]; }
    }
  }
  return out;
}

/** The same along columns, all columns at once, swept row by row (the same sums, in the same order, per column). */
function boxPassCols(a: Float32Array, w: number, h: number, ch: number, r: number): Float32Array {
  const out = new Float32Array(a.length);
  const rowLen = w * ch;
  const acc = new Float64Array(rowLen);
  const lead = Math.min(r, h - 1);
  for (let k = 0; k <= lead; k++) for (let x = 0, o = k * rowLen; x < rowLen; x++) acc[x] += a[o + x];
  for (let y = 0; y < h; y++) {
    const row = y * rowLen;
    for (let x = 0; x < rowLen; x++) out[row + x] = acc[x];
    const add = y + r + 1, sub = y - r;
    if (add < h) for (let x = 0, o = add * rowLen; x < rowLen; x++) acc[x] += a[o + x];
    if (sub >= 0) for (let x = 0, o = sub * rowLen; x < rowLen; x++) acc[x] -= a[o + x];
  }
  return out;
}

/**
 * Push-pull interpolation: values known where `wt` > 0 spread smoothly into everything else (a cheap stand-in for
 * a membrane / Poisson fill). RGB float in, RGB float out.
 */
export function pushPull(val: Float32Array, wt: Float32Array, w: number, h: number): Float32Array {
  type L = { v: Float32Array; a: Float32Array; w: number; h: number };
  const levels: L[] = [{ v: val.slice(), a: wt.slice(), w, h }];
  while (levels[levels.length - 1].w > 1 || levels[levels.length - 1].h > 1) {
    const F = levels[levels.length - 1];
    const cw = Math.max(1, Math.ceil(F.w / 2)), ch = Math.max(1, Math.ceil(F.h / 2));
    const v = new Float32Array(cw * ch * 3), a = new Float32Array(cw * ch);
    const Fv = F.v, Fa = F.a, Fw = F.w, Fh = F.h;
    for (let y = 0; y < ch; y++) {
      for (let x = 0; x < cw; x++) {
        // the four fine cells in the order (0,0), (1,0), (0,1), (1,1), skipping those past the edge
        let s0 = 0, s1 = 0, s2 = 0, sa = 0;
        const fx0 = 2 * x, fy0 = 2 * y, inX = fx0 + 1 < Fw, inY = fy0 + 1 < Fh;
        let j = fy0 * Fw + fx0, wj = Fa[j];
        s0 += Fv[3 * j] * wj; s1 += Fv[3 * j + 1] * wj; s2 += Fv[3 * j + 2] * wj; sa += wj;
        if (inX) { j = fy0 * Fw + fx0 + 1; wj = Fa[j]; s0 += Fv[3 * j] * wj; s1 += Fv[3 * j + 1] * wj; s2 += Fv[3 * j + 2] * wj; sa += wj; }
        if (inY) {
          j = (fy0 + 1) * Fw + fx0; wj = Fa[j]; s0 += Fv[3 * j] * wj; s1 += Fv[3 * j + 1] * wj; s2 += Fv[3 * j + 2] * wj; sa += wj;
          if (inX) { j = (fy0 + 1) * Fw + fx0 + 1; wj = Fa[j]; s0 += Fv[3 * j] * wj; s1 += Fv[3 * j + 1] * wj; s2 += Fv[3 * j + 2] * wj; sa += wj; }
        }
        const k = y * cw + x;
        if (sa > 0) { v[3 * k] = s0 / sa; v[3 * k + 1] = s1 / sa; v[3 * k + 2] = s2 / sa; }
        a[k] = Math.min(1, sa);
      }
    }
    levels.push({ v, a, w: cw, h: ch });
  }
  for (let li = levels.length - 2; li >= 0; li--) {
    const F = levels[li], C = levels[li + 1];
    const Fv = F.v, Fa = F.a, Cv = C.v, Cw = C.w;
    for (let y = 0; y < F.h; y++) {
      const cy = Math.min(C.h - 1, Math.max(0, (y + 0.5) / 2 - 0.5));
      const y0 = Math.floor(cy), y1 = Math.min(C.h - 1, y0 + 1), fy = cy - y0;
      for (let x = 0; x < F.w; x++) {
        const j = y * F.w + x, a = Fa[j];
        if (a >= 1) continue;
        const cx = Math.min(Cw - 1, Math.max(0, (x + 0.5) / 2 - 0.5));
        const x0 = Math.floor(cx), x1 = Math.min(Cw - 1, x0 + 1), fx = cx - x0;
        const q00 = 3 * (y0 * Cw + x0), q01 = 3 * (y0 * Cw + x1), q10 = 3 * (y1 * Cw + x0), q11 = 3 * (y1 * Cw + x1);
        for (let c = 0; c < 3; c++) {
          const top = Cv[q00 + c] * (1 - fx) + Cv[q01 + c] * fx;
          const bot = Cv[q10 + c] * (1 - fx) + Cv[q11 + c] * fx;
          Fv[3 * j + c] = a * Fv[3 * j + c] + (1 - a) * (top * (1 - fy) + bot * fy);
        }
        Fa[j] = 1;
      }
    }
  }
  return levels[0].v;
}

/**
 * Shift the model's output so its low frequencies continue the texture we already have: the colour difference
 * along the boundary (blurred, known side) is spread into the new region and fades out over `falloff` px.
 * Removes exposure / white-balance seams between views without touching detail.
 */
export function colorCorrect(state: Uint8ClampedArray, gen: Uint8ClampedArray, m: ViewMasks, w: number, h: number,
  opts: { band?: number; blur?: number; falloff?: number } = {}): Uint8ClampedArray {
  const band = opts.band ?? 6, blur = opts.blur ?? 8, falloff = opts.falloff ?? 120;
  const n = w * h;
  const known = new Uint8Array(n);
  const unknown = new Uint8Array(n);
  let nk = 0, nu = 0;
  for (let i = 0; i < n; i++) {
    if (!m.geometry[i]) continue;
    if (m.known[i]) { known[i] = 1; nk++; } else { unknown[i] = 1; nu++; }
  }
  if (nk < 64 || nu < 64) return gen;
  const toUnknown = distanceTo(unknown, w, h);
  const toKnown = distanceTo(known, w, h);
  // Both blurred over known pixels only: the difference is the model's drift on texture we already have, not the
  // contrast to a neighbouring material (a roof next to a wall) that blurring across the boundary would mix in.
  const S = maskedBlur(state, known, w, h, blur);
  const G = maskedBlur(gen, known, w, h, blur);
  const diff = new Float32Array(n * 3);
  const wt = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (!known[i] || toUnknown[i] > band) continue;
    const o = 3 * i;
    diff[o] = S[o] - G[o]; diff[o + 1] = S[o + 1] - G[o + 1]; diff[o + 2] = S[o + 2] - G[o + 2];
    wt[i] = 1;
  }
  const field = pushPull(diff, wt, w, h);
  const out = new Uint8ClampedArray(gen.length);
  for (let i = 0; i < n; i++) {
    const p = 4 * i;
    // exp(-0 / falloff) is exactly 1: only pixels away from known texture need the exponential
    const dk = toKnown[i];
    const f = m.geometry[i] ? (dk === 0 ? 1 : Math.exp(-dk / falloff)) : 0;
    out[p] = gen[p] + field[3 * i] * f;
    out[p + 1] = gen[p + 1] + field[3 * i + 1] * f;
    out[p + 2] = gen[p + 2] + field[3 * i + 2] * f;
    out[p + 3] = 255;
  }
  return out;
}

/**
 * Limit what a view projects: geometry outside `keep` becomes transparent (rgb 0, premultiplied), so the atlas
 * skips it and filtering at the edge only averages kept pixels. Sky pixels stay as they are.
 */
export function keepOnly(comp: Uint8ClampedArray, keep: Uint8Array, geometry: Uint8Array): Uint8ClampedArray {
  const out = comp.slice();
  for (let i = 0; i < keep.length; i++) {
    if (keep[i] || !geometry[i]) continue;
    out[4 * i] = out[4 * i + 1] = out[4 * i + 2] = out[4 * i + 3] = 0;
  }
  return out;
}

/** Mask image for a provider: 255 where the model should edit (or inverted for black-means-edit APIs). */
export function maskImage(edit: Uint8Array, invert = false): Uint8ClampedArray {
  const out = new Uint8ClampedArray(edit.length * 4);
  for (let i = 0; i < edit.length; i++) {
    const v = (edit[i] ? 255 : 0) ^ (invert ? 255 : 0);
    out[4 * i] = out[4 * i + 1] = out[4 * i + 2] = v;
    out[4 * i + 3] = 255;
  }
  return out;
}
