#!/usr/bin/env node
/* Modified from Patch Trompe by the Potemkin contributors; see NOTICE and PROVENANCE.md. */
// Per-stage timing benchmark of the local pipeline (projection, atlas baking, consolidation, KTX2 packing), $0:
// paints with the built-in procedural backend, so no model is called and no key is needed.
//   TROMPE_CHROME=/path/to/chrome node scripts/bench-pipeline.mjs --level samples/courtyard.glb --views 12 \
//     [--atlas 2048] [--view-size 1024] [--parallel 1] [--latency 0] [--consolidate] [--ktx2] [--save] [--json out.json]
// --latency N simulates a remote painter: each procedural call waits N ms (and --concurrency caps calls in flight),
// so the network concurrency floor can be measured without spending money.
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { launchBrowser, openApp, startServer } from './browser.mjs';

const { values: a } = parseArgs({ options: {
  level: { type: 'string', default: 'samples/courtyard.glb' },
  views: { type: 'string', default: '12' },
  atlas: { type: 'string', default: '2048' },
  'view-size': { type: 'string', default: '1024' },
  parallel: { type: 'string', default: '1' },
  latency: { type: 'string', default: '0' },
  concurrency: { type: 'string' },
  consolidate: { type: 'boolean', default: false },
  ktx2: { type: 'boolean', default: false },
  save: { type: 'boolean', default: false },
  holes: { type: 'string', default: '0' },
  json: { type: 'string' },
  label: { type: 'string', default: 'run' },
} });

const { server, url } = await startServer();
const browser = await launchBrowser();
const wall = {};
const tick = async (name, fn) => { const t = performance.now(); const r = await fn(); wall[name] = +(performance.now() - t).toFixed(1); return r; };
let out;
try {
  const page = await openApp(browser, url, { onLog: (s) => { if (/error|pageerror/i.test(s)) console.error(s); } });
  await page.evaluate(() => window.trompe.timings({ enable: true, reset: true }));
  const info = await tick('load', () => page.evaluate(([lvl, atlas, viewSize]) => window.trompe.load(`/${lvl}`, { lighting: 'overcast', atlasSize: +atlas, viewSize: +viewSize }),
    [a.level, a.atlas, a['view-size']]));
  await page.evaluate((o) => window.trompe.provider(o), { provider: 'local', localBackend: 'procedural' });
  if (+a.latency > 0 || a.concurrency) {
    await page.evaluate(([latency, concurrency]) => { globalThis.POTEMKIN_PROCEDURAL_LATENCY_MS = latency; if (concurrency) globalThis.POTEMKIN_PROCEDURAL_CONCURRENCY = concurrency; },
      [+a.latency, a.concurrency ? +a.concurrency : 0]);
  }
  const planOpts = { maxViews: +a.views, maxParallel: +a.parallel, holes: +a.holes };
  const plan = await tick('plan', () => page.evaluate((o) => window.trompe.plan(o), planOpts));
  await page.evaluate(() => window.trompe.timings({ reset: true }));
  const id = a.save ? `bench-${a.label}-${Date.now().toString(36)}` : undefined;
  const run = await tick('paint', () => page.evaluate(([o, id]) => window.trompe.run(o, undefined, id),
    [{ firstModel: 'flux3-klein', fillModel: 'flux3-klein', nameParts: false, check: false, checkPlanes: false, provider: 'local', localBackend: 'procedural', plan: planOpts }, id]));
  const paintStages = await page.evaluate(() => window.trompe.timings({ reset: true }).stages);
  let consolidate;
  if (a.consolidate) consolidate = await tick('consolidate', () => page.evaluate(() => window.trompe.consolidate()));
  const consolidateStages = await page.evaluate(() => window.trompe.timings({ reset: true }).stages);
  let ktx2;
  if (a.ktx2) {
    ktx2 = await tick('ktx2', () => page.evaluate(async () => {
      const t = performance.now();
      const glb = await window.trompe.exportGlb({ format: 'ktx2', mipmaps: true });
      return { bytes: glb.byteLength, ms: performance.now() - t };
    }));
  }
  const ktx2Stages = await page.evaluate(() => window.trompe.timings({ reset: true }).stages);
  out = { label: a.label, level: a.level, views: +a.views, atlas: +a.atlas, viewSize: +a['view-size'], parallel: +a.parallel,
    latency: +a.latency, info, plan: { views: plan.views, waves: plan.waves?.length ?? plan.waves }, run, consolidate, ktx2, wall,
    stages: { paint: paintStages, consolidate: consolidateStages, ktx2: ktx2Stages } };
} finally {
  await browser.close().catch(() => {});
  await server.close();
}

const table = (title, st) => {
  const rows = Object.entries(st ?? {});
  if (!rows.length) return '';
  return `\n### ${title}\n| stage | total ms | calls | max ms |\n|---|---:|---:|---:|\n` +
    rows.map(([k, v]) => `| ${k} | ${v.ms.toFixed(1)} | ${v.count} | ${v.max.toFixed(1)} |`).join('\n') + '\n';
};
console.log(`## ${out.label}: ${out.level} · ${out.views} views · atlas ${out.atlas} · view ${out.viewSize} · parallel ${out.parallel} · latency ${out.latency} ms`);
console.log(`wall ms: ${JSON.stringify(out.wall)}  coverage ${out.run?.coverage?.toFixed?.(4)}  ktx2 ${out.ktx2 ? `${out.ktx2.bytes} B` : '-'}`);
console.log(table('paint', out.stages.paint) + table('consolidate', out.stages.consolidate) + table('ktx2 export', out.stages.ktx2));
if (a.json) fs.writeFileSync(a.json, JSON.stringify(out, null, 2));
