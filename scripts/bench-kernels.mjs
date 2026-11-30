#!/usr/bin/env node
/* Modified from Patch Trompe by the Potemkin contributors; see NOTICE and PROVENANCE.md. */
// CPU kernel benchmark for the local pipeline: KTX2 packing (mips, UASTC, Zstandard) and the per-view image kernels,
// on real 4096² / 2048² inputs, against a frozen baseline copy of the same modules (--baseline DIR). Checks that the
// optimised kernels give the same bytes as the baseline (or reports the largest difference) and prints a timing table.
//   node scripts/bench-kernels.mjs --fixtures DIR [--baseline DIR] [--size 4096] [--reps 3] [--json out.json]
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createServer } from 'vite';

const { values: a } = parseArgs({ options: {
  fixtures: { type: 'string' }, baseline: { type: 'string' }, size: { type: 'string', default: '4096' },
  view: { type: 'string', default: '2048' }, reps: { type: 'string', default: '3' }, json: { type: 'string' },
  only: { type: 'string' },
} });
const server = await createServer({ logLevel: 'error', server: { middlewareMode: true, hmr: false, watch: null }, appType: 'custom' });
const load = (p) => server.ssrLoadModule(p);
const cur = { ktx2: await load('/src/core/ktx2.ts'), zstd: await load('/src/core/zstd.ts'), comp: await load('/src/core/composite.ts'),
  finish: await load('/src/core/finish.ts'), sem: await load('/src/core/semantics.ts'), fid: await load('/src/core/fidelity.ts'),
  avm: await load('/src/core/avm.ts'), refs: await load('/src/core/references.ts') };
const base = a.baseline ? { ktx2: await load(path.join(a.baseline, 'ktx2.ts')), zstd: await load(path.join(a.baseline, 'zstd.ts')),
  comp: await load(path.join(a.baseline, 'composite.ts')), finish: await load(path.join(a.baseline, 'finish.ts')),
  sem: await load(path.join(a.baseline, 'semantics.ts')), fid: await load(path.join(a.baseline, 'fidelity.ts')),
  avm: await load(path.join(a.baseline, 'avm.ts')), refs: await load(path.join(a.baseline, 'references.ts')) } : undefined;

const N = +a.size, V = +a.view, reps = +a.reps;
const fixture = (name, n = N) => {
  const f = a.fixtures && path.join(a.fixtures, `${name}.rgba`);
  if (f && fs.existsSync(f)) {
    const buf = new Uint8ClampedArray(fs.readFileSync(f).buffer.slice(0));
    if (n === 4096) return buf;
    // nearest down-sample of the 4096 fixture
    const out = new Uint8ClampedArray(n * n * 4), s = 4096 / n;
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) out.set(buf.subarray(4 * ((y * s) * 4096 + x * s), 4 * ((y * s) * 4096 + x * s) + 4), 4 * (y * n + x));
    return out;
  }
  // deterministic stand-in: smooth gradients, mortar lines and noise
  const out = new Uint8ClampedArray(n * n * 4);
  let h = 1;
  for (let i = 0; i < n * n; i++) {
    h = Math.imul(h ^ (h >>> 15), 2246822519) + 7 >>> 0;
    const x = i % n, y = (i / n) | 0, m = x % 32 === 0 || y % 16 === 0 ? -30 : 0;
    out[4 * i] = 120 + ((x * 90) / n) + m + (h & 15); out[4 * i + 1] = 100 + ((y * 80) / n) + m + ((h >>> 4) & 15);
    out[4 * i + 2] = 80 + (((x + y) * 60) / n) + m + ((h >>> 8) & 15); out[4 * i + 3] = 255;
  }
  return out;
};

// A synthetic but realistic view: G-buffers of a box room seen from inside, half painted.
function syntheticView(S) {
  const pos = new Float32Array(S * S * 4), nrm = new Float32Array(S * S * 4);
  const state = new Uint8ClampedArray(S * S * 4), gen = new Uint8ClampedArray(S * S * 4);
  const geometry = new Uint8Array(S * S), known = new Uint8Array(S * S);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const i = y * S + x, u = x / S - 0.5, v = 0.5 - y / S;
    const sky = v > 0.32 && Math.abs(u) < 0.2;
    if (sky) continue;
    geometry[i] = 1;
    // floor below the horizon, walls left/right/back
    let n = [0, 0, 1], p = [u * 8, v * 8, -4], label = 1;
    if (v < -0.1) { n = [0, 1, 0]; p = [u * 8 / (-v), -1.5, -1.5 / (-v)]; label = 2; }
    else if (u < -0.3) { n = [1, 0, 0]; p = [-3, v * 6, -u * 10]; label = 3; }
    else if (u > 0.3) { n = [-1, 0, 0]; p = [3, v * 6, u * 10]; label = 4; }
    if (x % 97 < 6 && y % 61 < 40) { p[2] += 0.6; label = 5; n = [0, 0, 1]; }   // pillars: depth jumps
    const d = Math.hypot(p[0], p[1], p[2]);
    pos.set([p[0], p[1], p[2], d], 4 * i); nrm.set([n[0], n[1], n[2], label + 1], 4 * i);
    const painted = (x * 7 + y * 3) % S < S * 0.55;
    known[i] = painted ? 1 : 0;
    const c = 128 + ((x ^ y) & 31);
    state.set(painted ? [c + 30, c + 10, c - 20, 255] : [140, 140, 140, 255], 4 * i);
    gen.set([c + 34 + (x & 3), c + 12, c - 16 + (y & 3), 255], 4 * i);
  }
  for (let i = 0; i < S * S; i++) if (!geometry[i]) { state.set([150, 180, 220, 255], 4 * i); gen.set([152, 182, 222, 255], 4 * i); }
  return { pos, nrm, state, gen, masks: { geometry, known } };
}

function time(fn) {
  let best = Infinity, out;
  for (let r = 0; r < reps; r++) { const t = performance.now(); out = fn(); best = Math.min(best, performance.now() - t); }
  return { ms: best, out };
}
function diff(x, y) {
  if (x === y) return { equal: true, max: 0, n: 0 };
  if (x == null || y == null) return { equal: x === y, max: NaN, n: NaN };
  if (typeof x === 'number') return { equal: Object.is(x, y), max: Math.abs(x - y), n: Object.is(x, y) ? 0 : 1 };
  if (ArrayBuffer.isView(x)) {
    let max = 0, n = 0;
    const L = Math.max(x.length, y.length);
    for (let i = 0; i < L; i++) { const d = Math.abs((x[i] ?? NaN) - (y[i] ?? NaN)); if (!(d === 0)) { n++; if (d > max || Number.isNaN(d)) max = d; } }
    return { equal: n === 0 && x.length === y.length, max, n };
  }
  if (Array.isArray(x)) {
    let r = { equal: x.length === y.length, max: 0, n: 0 };
    x.forEach((v, i) => { const d = diff(v, y[i]); r = { equal: r.equal && d.equal, max: Math.max(r.max, d.max || 0), n: r.n + (d.n || 0) }; });
    return r;
  }
  let r = { equal: true, max: 0, n: 0 };
  for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) {
    const d = diff(x[k], y[k]);
    r = { equal: r.equal && d.equal, max: Math.max(r.max, d.max || 0), n: r.n + (d.n || 0) };
  }
  return r;
}

const rows = [];
function bench(name, fn) {
  if (a.only && !name.includes(a.only)) return;
  // interleaved rounds, best of each: both sides see the same machine load
  let c = { ms: Infinity, out: undefined }, b = base ? { ms: Infinity, out: undefined } : undefined;
  for (let r = 0; r < reps; r++) {
    let t = performance.now(); const oc = fn(cur); const mc = performance.now() - t;
    if (mc < c.ms) c = { ms: mc, out: oc };
    if (base) { t = performance.now(); const ob = fn(base); const mb = performance.now() - t; if (mb < b.ms) b = { ms: mb, out: ob }; }
  }
  const d = b ? diff(c.out, b.out) : undefined;
  const row = { name, ms: +c.ms.toFixed(1), base: b ? +b.ms.toFixed(1) : undefined, speedup: b ? +(b.ms / c.ms).toFixed(1) : undefined,
    identical: d ? d.equal : undefined, maxDiff: d && !d.equal ? d.max : 0, diffs: d && !d.equal ? d.n : 0 };
  rows.push(row);
  console.error(`${name}: ${row.ms} ms${b ? ` (baseline ${row.base} ms, ${row.speedup}x, ${d.equal ? 'identical' : `${d.n} differ, max ${d.max}`})` : ''}`);
}

// ---- KTX2 packing on a real 4096² atlas ----
const tex = fixture('p0_base');
const encoded = cur.ktx2.encodeUastcLevel(tex, N, N);
bench('ktx2.mip (one 2x level)', (m) => m.ktx2.downsampleMip2x(tex, N, N, true).data);
bench('ktx2.uastc (level 0)', (m) => m.ktx2.encodeUastcLevel(tex, N, N));
bench('ktx2.zstd (level 0)', (m) => m.zstd.zstdCompress(encoded));
bench('ktx2.encode (srgb, mips, zstd)', (m) => m.ktx2.encodeUastcKtx2(tex, N, N, { srgb: true, mipmaps: true }));
const nrmTex = fixture('p0_normal');
bench('ktx2.encode (linear normal, mips, zstd)', (m) => m.ktx2.encodeUastcKtx2(nrmTex, N, N, { srgb: false, mipmaps: true }));

// ---- per-view kernels on a 2048² view ----
const v = syntheticView(V);
const unknown = v.masks.geometry.map((g, i) => (g && !v.masks.known[i] ? 1 : 0));
const k = V / 1024;
bench('view.colorCorrect', (m) => m.comp.colorCorrect(v.state, v.gen, v.masks, V, V, { band: 6 * k, blur: Math.round(8 * k), falloff: 120 * k }));
bench('view.untouched', (m) => m.comp.untouched(v.state, v.gen, unknown, V, V));
bench('view.feather', (m) => m.comp.featherComposite(v.state, v.gen, v.masks, V, V, 6 * k));
bench('prep.editMask', (m) => m.comp.editMask(v.masks, V, V, Math.round(3 * k)));
bench('prep.dilate r2', (m) => m.comp.dilate(unknown, V, V, 2));
bench('prep.distanceTo', (m) => m.comp.distanceTo(unknown, V, V));
bench('prep.wear', (m) => m.finish.conditionStateWithWear(v.state, unknown, v.pos, v.nrm, V));
bench('prep.classify', (m) => m.sem.classifyView(v.nrm, v.pos, ['', 'floor', 'wall', 'wall', 'wall', 'pillar'], -1.5, true));
const cls = cur.sem.classifyView(v.nrm, v.pos, ['', 'floor', 'wall', 'wall', 'wall', 'pillar'], -1.5, true);
const edit = cur.comp.editMask(v.masks, V, V, Math.round(3 * k));
bench('prep.describe', (m) => m.sem.describeView(cls, ['', 'stone floor', 'plaster wall', 'plaster wall', 'brick wall', 'pillar'], V, edit, [false, false, false, false, false, false]));
bench('prep.faces', (m) => m.fid.viewFaces(v.pos, v.nrm, V));
const cos = new Float32Array(V * V).fill(0.6);
bench('prep.focus', (m) => m.refs.focusOf(v.pos, unknown, cos));
bench('prep.buckets', (m) => m.avm.buildPartOrientBuckets(v.nrm, V * V));

await server.close();
const total = rows.reduce((s, r) => s + r.ms, 0), totalBase = rows.reduce((s, r) => s + (r.base ?? 0), 0);
console.log(`\n| kernel | baseline ms | now ms | speedup | output |\n|---|---:|---:|---:|---|`);
for (const r of rows) console.log(`| ${r.name} | ${r.base ?? '-'} | ${r.ms} | ${r.speedup ?? '-'}x | ${r.identical === undefined ? '-' : r.identical ? 'identical' : `${r.diffs} differ (max ${r.maxDiff})`} |`);
if (base) console.log(`| **total** | ${totalBase.toFixed(1)} | ${total.toFixed(1)} | ${(totalBase / total).toFixed(1)}x | |`);
if (a.json) fs.writeFileSync(a.json, JSON.stringify(rows, null, 2));
