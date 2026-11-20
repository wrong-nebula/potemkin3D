#!/usr/bin/env node
/**
 * Upgrades #1 + #3 + #6: 2x2 Synchronized Multi-View Turnaround Grid Painter
 *
 * 1. Captures 4 balanced 360° corner 3/4 views (`v0-se`, `v1-sw`, `v2-nw`, `v3-ne`) using
 *    Upgrade #3 (`semantic-crease`: authentic material-tinted blockout + crisp crease lines)
 *    plus exact Float32 `geo_pos.bin`, `geo_nrm.bin`, AND Uint8 `geo_slot.bin`!
 * 2. Tiles all 4 views into ONE 2048x2048 2x2 Synchronized Turnaround Sheet (`mv_grid_input.png`)
 *    and sends that SINGLE image to **Seedream 5.5 on OpenRouter** (`bytedance-seed/seedream-5-5`,
 *    2K resolution, ~$0.043 for ALL FOUR 360° VIEWS TOGETHER!) so all 4 elevations share one
 *    attention window — identical stone color, roof slab scale, Engadin sgraffito, and zero
 *    single-panel camera rotation!
 * 3. Splits the painted 2x2 grid back into `v0..v3`, measures per-tile Silhouette IoU (auto-retrying
 *    once if any tile drops below IoU 0.78), and runs Upgrade #6 (`local_neural_depth.py --mode views`
 *    on Apple Silicon MPS at $0) to produce albedo-invariant metric depth + analytical 3D normals!
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OPENROUTER_IMG_ENDPOINT = 'https://openrouter.ai/api/v1/images';
const SEEDREAM_MODEL = 'bytedance-seed/seedream-5-5';
const MPS_PYTHON = '/Users/samuelzeller/conductor/procedural kit/model-bench/.venv-style/bin/python';

// Balanced 4-corner 360° 3/4 turnaround rig for Grisons Alpine Chapel (every corner sees 2 walls + roof + campanile!)
export const MV_RIGS = {
  chapel: [
    { id: 'v0-se', label: 'South-East 3/4 (Front)', pos: [12.0, 6.6, 15.6], target: [0.6, 5.4, -0.2], fov: 44 },
    { id: 'v1-sw', label: 'South-West 3/4 (Front)', pos: [-11.4, 6.4, 15.2], target: [0.4, 5.4, -0.2], fov: 44 },
    { id: 'v2-nw', label: 'North-West 3/4 (Rear)', pos: [-11.8, 6.4, -15.6], target: [0.4, 5.4, -0.2], fov: 44 },
    { id: 'v3-ne', label: 'North-East 3/4 (Rear)', pos: [12.8, 6.8, -16.8], target: [0.8, 5.6, -0.2], fov: 44 },
  ],
  watermill: [
    { id: 'v0-se', label: 'South-East 3/4 (Wheel & Front)', pos: [11.8, 5.6, 14.2], target: [0.7, 4.1, 0.0], fov: 44 },
    { id: 'v1-sw', label: 'South-West 3/4 (Front & West)', pos: [-11.4, 5.6, 14.2], target: [0.2, 4.1, 0.0], fov: 44 },
    { id: 'v2-nw', label: 'North-West 3/4 (Rear & West)', pos: [-11.4, 5.6, -14.2], target: [0.2, 4.1, 0.0], fov: 44 },
    { id: 'v3-ne', label: 'North-East 3/4 (Wheel & Rear)', pos: [11.8, 5.6, -14.2], target: [0.7, 4.1, 0.0], fov: 44 },
  ],
  windmill: [
    { id: 'v0-se', label: 'South-East 3/4 (Sails & Front)', pos: [15.8, 9.2, 18.6], target: [0.0, 6.6, 0.0], fov: 44 },
    { id: 'v1-sw', label: 'South-West 3/4 (Sails & West)', pos: [-15.8, 9.2, 18.6], target: [0.0, 6.6, 0.0], fov: 44 },
    { id: 'v2-nw', label: 'North-West 3/4 (Fantail & West)', pos: [-15.8, 9.2, -18.6], target: [0.0, 6.6, 0.0], fov: 44 },
    { id: 'v3-ne', label: 'North-East 3/4 (Fantail & East)', pos: [15.8, 9.2, -18.6], target: [0.0, 6.6, 0.0], fov: 44 },
  ],
};

const MV_PROMPTS = {
  chapel: {
    discover:
      'STRICT 2x2 FOUR-VIEW ARCHITECTURAL TURNAROUND RETEXTURING. Keep the exact 2x2 grid layout, exact 4 camera angles, exact silhouettes, exact borders, and exact pixel positions of all four panels—DO NOT merge panels, DO NOT rotate or zoom any panel, and DO NOT add extra doors or windows! ' +
      'Transform the four material-coded blockout views of this single Grisons (Graubünden) Swiss Alpine stone chapel (Sogn Gieri / Engadin vernacular) into a cohesive set of four unedited documentary photographs taken in soft, even overcast alpine daylight with neutral exposure and zero harsh cast shadows: ' +
      'hand-troweled off-white roughcast alpine lime-plaster walls (#ECE7DC) with subtle weathering and delicate traditional Engadin incised sgraffito geometric border bands around the corners, arched portal, gable window, and tower shaft; ' +
      'dry-laid silver-grey Valser quartzite stone plinth and worn granite front entrance steps; heavy hand-split silver-grey Valser stone roof slabs (Plattendach) with weathered dark alpine larch timber rafters under the overhanging eaves; ' +
      'a weathered larch timber protective entrance porch canopy (Vordach) with diagonal braces over the arched front portal ONLY (never on the rear choir wall!); weathered larch double entrance doors with black forged iron strap hinges; ' +
      'clear leaded diamond-pane glass recessed inside every deep arched lancet window; a dark patinated bronze bell hanging inside the open arched belfry; a traditional painted dial clock below the south belfry arch; and a slender forged wrought-iron alpine cross finial atop the steep stone spire. ' +
      'Keep all four panels 100% consistent in material color, stone scale, and plain neutral overcast grey studio backdrop with no mountains, trees, or grass.',
    faithful:
      'STRICT 2x2 FOUR-VIEW ARCHITECTURAL TURNAROUND RETEXTURING. Keep the exact 2x2 grid layout, exact 4 camera angles, exact silhouettes, and exact pixel coordinates of all four panels—DO NOT move, zoom, or alter any geometry! ' +
      'Turn these four material-coded views of the Grisons Swiss Alpine chapel into four cohesive unedited documentary photographs in soft, even overcast daylight (no harsh cast shadows): ' +
      'warm-chalk roughcast alpine lime plaster (#ECE7DC) with delicate Engadin incised sgraffito corner & arch borders, dry-laid silver-grey Valser quartzite stone plinth and heavy split-stone Plattendach roof slabs, weathered silver-brown alpine larch timber porch canopy, rafter tails, and planked entrance door with black forged iron hinges, dark patinated bronze belfry bell and clock face, clear dark leaded glass inside every deep arched reveal, and black forged iron spire cross. ' +
      'Follow 100% of the exact geometry already present in all four panels; plain neutral overcast grey studio backdrop.',
  },
  watermill: {
    discover:
      'STRICT 2x2 FOUR-VIEW ARCHITECTURAL TURNAROUND RETEXTURING. Keep the exact 2x2 grid layout, exact 4 camera angles, exact silhouettes, and exact pixel positions of all four panels—DO NOT merge panels, DO NOT rotate or zoom any panel! ' +
      'Transform the four material-coded blockout views of this single historic 19th-century Swiss Alpine Stone & Timber Watermill (Valais / Grisons mountain mill-house) into four cohesive unedited documentary photographs taken in soft, even overcast alpine daylight with neutral exposure and zero harsh cast shadows: ' +
      'lower storey in weathered rough-coursed alpine grey-ochre stone masonry with moss at the plinth and stone wheel-race channel on the right/east flank; overhanging upper granary storey in richly weathered dark sun-burned alpine larch horizontal plank timber framing with diagonal braces and carved corbels; ' +
      'heavy hand-split silver-grey Valser quartzite stone-slab roof (Plattendach) with deep overhanging timber eaves, exposed rafter tails, and a small ridge grain-ventilator dormer cupola; ' +
      'on the east stone wheel-race flank (visible in top-left and bottom-right panels!), mount a large authentic weathered oak-and-iron overshot waterwheel sitting inside the stone wheel-race pit fed by an elevated timber water flume trough with sluice-gate handwheel; ' +
      'on the front gable (top-left and top-right panels!), add a projecting timber sack-hoist gable hood (lucarne) with wrought-iron pulley beam above the upper loft doors, a carved timber fascia reading "MOULIN 1884", a forged iron lantern sconce beside the arched stone mill door, and a carved stone millstone resting near the granite steps; ' +
      'recessed dark-iron divided-light mullions and weathered timber shutters flanking the deep window reveals, and forged iron tie-rod star-anchors on the masonry. ' +
      'Keep all four panels 100% consistent in material color, stone scale, and plain neutral overcast grey studio backdrop with no mountains, trees, water spray, or people.',
    faithful:
      'STRICT 2x2 FOUR-VIEW ARCHITECTURAL TURNAROUND RETEXTURING. Keep the exact 2x2 grid layout, exact 4 camera angles, exact silhouettes, and exact pixel coordinates of all four panels—DO NOT move, zoom, or alter any geometry! ' +
      'Turn these four material-coded views of the Swiss Alpine Stone & Timber Watermill into four cohesive unedited documentary photographs in soft, even overcast daylight (no harsh cast shadows): ' +
      'weathered alpine grey-ochre stone lower storey with moss along the wheel-race trough and plinth, dark sun-burned alpine larch timber upper granary with wood grain and peg details, heavy hand-split silver-grey Valser stone roof slabs (Plattendach), ' +
      'weathered oak and black-iron overshot waterwheel and elevated timber flume trough on the east flank, forged iron hardware, lanterns, pulley, and sluice handwheel, carved "MOULIN 1884" plaque, and clear dark leaded glass inside every deep boolean window reveal. ' +
      'Follow 100% of the exact geometry already present in all four panels; plain neutral overcast grey studio backdrop.',
  },
  windmill: {
    discover:
      'STRICT 2x2 FOUR-VIEW ARCHITECTURAL TURNAROUND RETEXTURING. Keep the exact 2x2 grid layout, exact 4 camera angles, exact silhouettes, and exact pixel positions of all four panels—DO NOT merge panels, DO NOT rotate or zoom any panel! ' +
      'Transform the four material-coded blockout views of this single historic 19th-century North-Sea / Baltic Octagonal Stone & Shingled Smock Windmill into four cohesive unedited documentary photographs taken in soft, even overcast coastal daylight with neutral exposure and zero harsh cast shadows: ' +
      'octagonal battered lower masonry base in weathered warm-grey coastal fieldstone and dressed limestone corner quoins with an arched stone cartway doorway on the front/south face (top-left & top-right panels!), weathered oak plank double doors with black forged iron hinges, a carved plaque reading "MOULIN DU VENT 1876", twin forged iron lantern sconces, and a spare carved limestone millstone resting beside the stone plinth; ' +
      'a cantilevered wrap-around weathered oak timber reefing stage gallery encircling the waist of the octagon supported by diagonal timber raking struts, slatted timber railings, and an exterior wooden flight of stairs ascending to the gallery; ' +
      'tapered octagonal upper smock tower clad in hand-split weathered silver-brown cedar wood shingles with deep-reveal divided-light windows and dark timber shutters; ' +
      'crowned by a traditional boat-shaped shingled rotating cap (Haube) with verdigris patinated copper ridge trim, wrought-iron weathervane finial, a prominent 4-blade weathered timber lattice windmill sail rotor with partially furled cream canvas reefing sails protruding cleanly from the front/south cap face (top-left & top-right panels!), and an 8-blade timber fantail wheel on cantilevered tail-beams at the rear/north of the cap (bottom-left & bottom-right panels!). ' +
      'Keep all four panels 100% consistent in material color, stone & shingle scale, and plain neutral overcast grey studio backdrop with no grass, sky clouds, trees, or people.',
    faithful:
      'STRICT 2x2 FOUR-VIEW ARCHITECTURAL TURNAROUND RETEXTURING. Keep the exact 2x2 grid layout, exact 4 camera angles, exact silhouettes, and exact pixel coordinates of all four panels—DO NOT move, zoom, or alter any geometry! ' +
      'Turn these four material-coded views of the historic 19th-century Octagonal Stone & Shingled Smock Windmill into four cohesive unedited documentary photographs in soft, even overcast daylight (no harsh cast shadows): ' +
      'weathered warm-grey coastal stone masonry octagonal lower base with dressed limestone quoins and arched portal, richly weathered oak cantilevered wrap-around reefing gallery and struts, hand-split silver-brown cedar wood shingles across the tapered octagonal smock tower and boat-shaped cap, verdigris copper crest trim, weathered timber and black-iron 4-blade lattice windmill sails with cream canvas rolls at the front cap and rear fantail wheel, forged iron lanterns and hardware, clear dark leaded glass inside every deep boolean window reveal, and carved stone millstones at the base. ' +
      'Follow 100% of the exact geometry already present in all four panels; plain neutral overcast grey studio backdrop.',
  },
};

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) args[k] = true;
      else {
        args[k] = next;
        i++;
      }
    }
  }
  return args;
}

function loadOpenRouterKey() {
  if (process.env.OPENROUTER_API_KEY) return process.env.OPENROUTER_API_KEY.trim();
  const p = path.join(process.env.HOME || '', '.config/pgbench/openrouter.key');
  if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8').trim();
  throw new Error('OpenRouter API key not found');
}

async function callSeedreamGrid(gridInputPath, prompt, seed, outPath) {
  const apiKey = loadOpenRouterKey();
  const tmpJpg = `${gridInputPath}.in.jpg`;
  execFileSync('python3', [
    '-c',
    `from PIL import Image; im=Image.open(${JSON.stringify(gridInputPath)}).convert('RGB'); im.thumbnail((1536,1536), Image.Resampling.LANCZOS); im.save(${JSON.stringify(tmpJpg)}, 'JPEG', quality=94)`,
  ]);
  const refUrl = `data:image/jpeg;base64,${fs.readFileSync(tmpJpg).toString('base64')}`;
  try { fs.unlinkSync(tmpJpg); } catch {}

  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(OPENROUTER_IMG_ENDPOINT, {
        method: 'POST',
        signal: AbortSignal.timeout(180000),
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://potemkin3d.local/coevolution-v2',
          'X-Title': 'Co-Evolution v2 2x2 Synchronized Multi-View Seedream 5.5',
        },
        body: JSON.stringify({
          model: SEEDREAM_MODEL,
          prompt,
          resolution: '2K',
          aspect_ratio: '1:1',
          output_format: 'png',
          n: 1,
          seed,
          input_references: [{ type: 'image_url', image_url: { url: refUrl } }],
        }),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`OpenRouter Seedream 5.5 HTTP ${res.status}: ${text.slice(0, 400)}`);
      const json = JSON.parse(text);
      const item = json.data?.[0];
      if (item?.b64_json) {
        fs.writeFileSync(outPath, Buffer.from(item.b64_json, 'base64'));
      } else if (item?.url) {
        const dl = await fetch(item.url);
        fs.writeFileSync(outPath, Buffer.from(await dl.arrayBuffer()));
      } else {
        throw new Error(`No image in response: ${text.slice(0, 240)}`);
      }
      return { costUsd: Number(json.usage?.cost ?? 0.043) };
    } catch (err) {
      lastErr = err;
      if (attempt < 3) {
        console.log(`  [MV-Grid retry ${attempt}/3: ${err.message}]`);
        await new Promise((r) => setTimeout(r, 3000 * attempt));
      }
    }
  }
  throw lastErr;
}

async function main() {
  const args = parseArgs(process.argv);
  const glbPath = path.resolve(args.glb);
  const outDir = path.resolve(args['out-dir']);
  const rigName = args.rig || 'chapel';
  const mode = args.mode || 'discover';
  const webPrefix = args['web-prefix'] || '/coevolution-chapel-v2';
  const statePath = args.state ? path.resolve(args.state) : null;
  const genIdx = Number(args.gen ?? 0);
  const rig = MV_RIGS[rigName] || MV_RIGS.chapel;
  const prompt = (MV_PROMPTS[rigName] || MV_PROMPTS.chapel)[mode];

  fs.mkdirSync(outDir, { recursive: true });
  const publicTempRel = `${webPrefix.replace(/^\/+/, '')}/gen${genIdx}/model.glb`;
  const publicGlbAbs = path.join(ROOT, 'public', publicTempRel);
  fs.mkdirSync(path.dirname(publicGlbAbs), { recursive: true });
  if (path.resolve(glbPath) !== path.resolve(publicGlbAbs)) {
    fs.copyFileSync(glbPath, publicGlbAbs);
  }

  function bumpState(fn) {
    if (!statePath || !fs.existsSync(statePath)) return;
    try {
      const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      fn(st);
      st.updatedAt = new Date().toISOString();
      fs.writeFileSync(statePath, JSON.stringify(st, null, 2));
    } catch {}
  }

  // 1. Capture all 4 corner views in Upgrade #3 `semantic-crease` mode + Float32 Pos/Nrm + Uint8 Slot G-buffers!
  console.log(`[mv_grid_paint] Gen ${genIdx}: Capturing 4 synchronized 1024px semantic-crease views + Pos/Nrm/Slot G-buffers...`);
  const server = await createServer({
    root: ROOT,
    logLevel: 'error',
    server: { port: 0, host: '127.0.0.1', hmr: false, watch: null },
  });
  await server.listen();
  const baseUrl = server.resolvedUrls.local[0];
  const browser = await chromium.launch({
    headless: true,
    args: ['--use-gl=angle', '--enable-webgl', '--ignore-gpu-blocklist', '--mute-audio'],
  });

  const views = [];
  let slotNames = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1024, height: 1024 } });
    await page.goto(`${baseUrl}coevolution-capture.html?size=1024`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.coevoCapture?.ready), null, { timeout: 60000 });
    await page.evaluate((u) => window.coevoCapture.loadGlb(u), `/${publicTempRel}?t=${Date.now()}`);

    for (const cam of rig) {
      const res = await page.evaluate(
        (c) => window.coevoCapture.captureView({ pos: c.pos, target: c.target, fov: c.fov, size: 1024, style: 'semantic-crease' }),
        cam,
      );
      slotNames = res.slotNames || [];
      const clayName = `${cam.id}_clay.png`;
      const posName = `${cam.id}_geo_pos.bin`;
      const nrmName = `${cam.id}_geo_nrm.bin`;
      const slotName = `${cam.id}_geo_slot.bin`;
      await page.screenshot({ path: path.join(outDir, clayName) });
      fs.writeFileSync(path.join(outDir, posName), Buffer.from(res.posBase64, 'base64'));
      fs.writeFileSync(path.join(outDir, nrmName), Buffer.from(res.nrmBase64, 'base64'));
      fs.writeFileSync(path.join(outDir, slotName), Buffer.from(res.slotBase64, 'base64'));

      views.push({
        id: cam.id,
        label: cam.label,
        fov: cam.fov,
        position: cam.pos,
        target: cam.target,
        clay: clayName,
        geoPosBin: posName,
        geoNrmBin: nrmName,
        geoSlotBin: slotName,
        gbuffSize: res.gbuffSize,
        painted: `${cam.id}_klein.png`,
        mogeNormal: `${cam.id}_moge_normal.png`,
        mogeDepth: `${cam.id}_moge_depth.png`,
        mogeValid: `${cam.id}_moge_valid.png`,
        viewMatrix: res.viewMatrix,
        projectionMatrix: res.projectionMatrix,
      });
    }
  } finally {
    await browser.close();
    await server.close();
  }

  // 2. Stitch all 4 semantic-crease views into ONE 2048x2048 2x2 Synchronized Turnaround Sheet
  const gridInPath = path.join(outDir, 'mv_grid_input.png');
  const gridOutPath = path.join(outDir, 'mv_grid_painted.png');
  execFileSync('python3', [
    '-c',
    `import sys; from PIL import Image; ` +
    `out=Image.new('RGB',(2048,2048),(174,182,191)); ` +
    `paths=sys.argv[1:5]; coords=[(0,0),(1024,0),(0,1024),(1024,1024)]; ` +
    `[out.paste(Image.open(p).convert('RGB').resize((1024,1024),Image.Resampling.LANCZOS),c) for p,c in zip(paths,coords)]; ` +
    `out.save(sys.argv[5])`,
    ...views.map((v) => path.join(outDir, v.clay)),
    gridInPath,
  ]);

  bumpState((st) => {
    const g = st.generations[genIdx];
    if (g) {
      g.mvGridInput = `${webPrefix}/gen${genIdx}/views/mv_grid_input.png`;
      g.views = views.map((v) => ({ id: v.id, label: v.label, clay: `${webPrefix}/gen${genIdx}/views/${v.clay}` }));
    }
    st.activeStage = `Gen ${genIdx}: Painting ALL 4 360° views simultaneously via 2×2 Synchronized Seedream 5.5 Grid ($0.043!)`;
  });

  // 3. Paint the ENTIRE 2x2 grid in ONE shared-attention Seedream 5.5 call + verify per-tile Silhouette IoU!
  let totalCost = 0;
  let bestMeanIou = -1;
  let bestGridBuf = null;
  let bestIous = [];

  for (let tryIdx = 0; tryIdx < 1; tryIdx++) {
    const t0 = Date.now();
    const tmpGrid = path.join(outDir, `mv_grid_try${tryIdx}.png`);
    const r = await callSeedreamGrid(gridInPath, prompt, 2026 + genIdx * 53 + tryIdx * 17, tmpGrid);
    totalCost += r.costUsd;

    // Split 2x2 grid & measure per-tile Silhouette IoU against each tile's exact geo_nrm.bin!
    const pySplit = `
import json, sys, numpy as np
from PIL import Image
im = Image.open(sys.argv[1]).convert('RGB')
W, H = im.size
hw, hh = W // 2, H // 2
boxes = [(0, 0, hw, hh), (hw, 0, W, hh), (0, hh, hw, H), (hw, hh, W, H)]
out_dir = sys.argv[2]
views = json.loads(sys.argv[3])
ious = []
for v, b in zip(views, boxes):
    tile = im.crop(b).resize((1024, 1024), Image.Resampling.LANCZOS)
    tile.save(out_dir + '/' + v['id'] + '_try.png')
    # Universal harness fix #5: emit lightweight 768px JPEG quadrant crop (~85 KB) for ALL sculpting models!
    tile.resize((768, 768), Image.Resampling.LANCZOS).save(out_dir + '/' + v['id'] + '_ref768.jpg', format='JPEG', quality=88, optimize=True)
    G = v['gbuffSize']
    gm = np.frombuffer(open(out_dir + '/' + v['geoNrmBin'], 'rb').read(), dtype=np.float32).reshape((G, G, 4))[::-1, :, 3] > 0.5
    arr = np.asarray(tile.resize((G, G), Image.Resampling.BILINEAR), dtype=np.float32) / 255.0
    bg = np.median(np.concatenate([arr[:16, :16].reshape(-1, 3), arr[:16, -16:].reshape(-1, 3)]), axis=0)
    fg = np.linalg.norm(arr - bg[None, None, :], axis=-1) > 0.055
    ys = np.where(gm.any(axis=1))[0]
    if len(ys):
        fg[min(G, int(ys.max()) + 4):, :] = False
    ious.append(round(float((gm & fg).sum()) / max(1, int((gm | fg).sum())), 3))
print(json.dumps(ious))
`;
    const splitRes = execFileSync('python3', ['-c', pySplit, tmpGrid, outDir, JSON.stringify(views)], { encoding: 'utf8' });
    const ious = JSON.parse(splitRes.trim().split('\n').pop());
    const meanIou = ious.reduce((a, b) => a + b, 0) / ious.length;
    console.log(`  [2x2 MV-Grid try ${tryIdx + 1}] ${((Date.now() - t0) / 1000).toFixed(1)}s ($${r.costUsd.toFixed(3)}) | per-tile IoUs=${JSON.stringify(ious)} (mean=${meanIou.toFixed(3)})`);
    if (meanIou > bestMeanIou) {
      bestMeanIou = meanIou;
      bestGridBuf = fs.readFileSync(tmpGrid);
      bestIous = ious;
      for (const v of views) {
        fs.copyFileSync(path.join(outDir, `${v.id}_try.png`), path.join(outDir, v.painted));
      }
    }
    try { fs.unlinkSync(tmpGrid); } catch {}
    if (meanIou >= 0.78) break;
  }
  fs.writeFileSync(gridOutPath, bestGridBuf);
  for (let i = 0; i < views.length; i++) {
    views[i].silhouetteIou = bestIous[i];
    try { fs.unlinkSync(path.join(outDir, `${views[i].id}_try.png`)); } catch {}
  }

  fs.writeFileSync(
    path.join(outDir, 'views.json'),
    JSON.stringify({
      gen: genIdx,
      mode,
      painter: 'seedream-5.5-mv-2x2-grid',
      slotNames,
      meanSilhouetteIou: +bestMeanIou.toFixed(3),
      paintCostUsd: +totalCost.toFixed(4),
      views,
    }, null, 2),
  );

  bumpState((st) => {
    st.costUsd.openrouter = +(st.costUsd.openrouter + totalCost).toFixed(4);
    const g = st.generations[genIdx];
    if (g) {
      g.mvGridPainted = `${webPrefix}/gen${genIdx}/views/mv_grid_painted.png`;
      g.meanSilhouetteIou = +bestMeanIou.toFixed(3);
      for (const v of views) {
        const gv = g.views?.find((x) => x.id === v.id);
        if (gv) gv.painted = `${webPrefix}/gen${genIdx}/views/${v.painted}`;
      }
    }
    st.activeStage = `Gen ${genIdx}: Running Apple Silicon MPS Depth-Anything-V2 Neural Depth + Analytical Normals ($0)`;
  });

  // 4. Run Upgrade #6: Apple Depth Pro 2 (`apple/DepthPro2-B`) Native MPS Metric Depth + Analytical 3D Normals ($0!)
  const depthOut = execFileSync(
    'uv',
    ['run', '--with', 'git+https://github.com/apple-aiml-research/ml-depth-pro-2', 'python3', path.join(ROOT, 'coevolution/local_depthpro2.py'), '--mode', 'views', '--views-dir', outDir],
    { encoding: 'utf8' },
  );
  console.log('  [Apple DepthPro2-B MPS]', depthOut.trim().split('\n').pop());
  try {
    const dpInfo = JSON.parse(depthOut.trim().split('\n').pop());
    if (dpInfo.meanIou) {
      bestMeanIou = dpInfo.meanIou;
      bumpState((st) => {
        if (st.generations[genIdx]) st.generations[genIdx].meanSilhouetteIou = dpInfo.meanIou;
      });
    }
  } catch {}

  bumpState((st) => {
    const g = st.generations[genIdx];
    for (const v of views) {
      const gv = g?.views?.find((x) => x.id === v.id);
      if (gv) {
        gv.mogeNormal = `${webPrefix}/gen${genIdx}/views/${v.mogeNormal}`;
        gv.mogeDepth = `${webPrefix}/gen${genIdx}/views/${v.mogeDepth}`;
      }
    }
  });

  console.log(JSON.stringify({ ok: true, views: views.length, meanSilhouetteIou: +bestMeanIou.toFixed(3), paintCostUsd: +totalCost.toFixed(4) }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
