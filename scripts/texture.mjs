#!/usr/bin/env node
/* Modified from Patch Trompe by the Potemkin contributors; see NOTICE and PROVENANCE.md. */
// Texture a level headlessly and save the run to runs/<id>/.
//   FAL_KEY=... node scripts/texture.mjs --level samples/courtyard.glb --id courtyard --views 24 \
//     [--lighting overcast|outdoor|indoor|indoor-soft] [--style "..."] [--first flux3-klein|h3] [--fill flux3-klein|h3|fibo2] [--view-size 2048|4096] [--aerial 8] [--roofs 24] [--floors 16] [--holes 12] [--plan-only]
//     [--pbr [--pbr-size 4096]]   also make normal and roughness maps for the finished texture
//     [--ao [--ao-size 1024]]     also bake ambient occlusion into the material's occlusion channel (no model call)
//     [--unwrap auto|always|off] UVs from scratch (xatlas) when the file's can't hold a painting (default auto)
//     [--cavity 0.7] with --layout seen|near: enclosed islands (creases, recesses) drawn smaller, down to that scale
//     [--weights]    geometry prepasses (openness, convex curvature, light, semantic class) weighting layout and camera planning
//     [--paths]      walkable nav-graph + simulated bot gaze importance map weighting layout, camera planning and repairs
//     [--adaptive]   iterative importance-driven camera planning (geodesic + surface weights + Fisher detail + adaptive lenses)
//     [--mode auto|level|object] [--focus barrel,face]  discrete prop/character/vehicle mode (enclosing sphere + close-ups)
//     [--provider fal|openrouter|local|auto] [--provider-fallback none|fal|openrouter|local]
//                    [--openrouter-model bytedance-seed/seedream-5-5] [--openrouter-vision-model google/gemini-2.5-flash]
//                    [--local-backend auto|comfyui|diffusers|hunyuan3d|procedural] [--local-url http://127.0.0.1:8188] [--local-model ...]
//     [--consolidate] confidence-weighted tangent-flow + Screened-Poisson atlas stitch to remove --parallel view seams (free)
//     [--uv-refine]  Paint3D-style position/normal-conditioned UV inpainting + intrinsic delighting & importance-gated sharpening
//     [--layout seen] lay the texture out again so the faces players can see get the texels (the exported GLB carries the new UVs)
//     [--full]       a clean-up pass, hard parts textured on their own, and the finishing fill (add --floors 12 for plain ground
//                    such as concrete: on patterned ground the floor pass still drifts in scale from view to view)
//     [--ground 3]   lay the ground from tiles painted from straight above (scripts/ground.mjs does the same for a saved run)
//     [--frame-margin 0.04]  don't paint from the outer 4% of each image, where the models let things peek into the frame
//     [--notes notes.json]  things to add at spots in the level (a poster, a rug): each is drawn as a red note on the renders of the
//                    views that see its spot, until one has painted it. Flat things only; MiniMax H3 only (--first h3 --fill h3)
//     [--look samples/luxor.look.json]  a place's own look, as a JSON file: its level, lighting and texture size, the look in words
//                    (style, floorStyle, roofStyle, wording), how prompts speak of such a place (setting: see PromptSetting in
//                    src/providers/models.ts), photos of the real place to paint from (styleImages) and eye positions on floors the
//                    planner cannot climb to, such as a mezzanine up a long flight of stairs (spots). A flag given by hand wins
//     [--no-names]   don't have a vision model name the shapes of a level that names none of its parts
//     [--style-reference]  show mostly-unpainted views a sheet of material samples from the texture so far
//     [--no-planes]  skip the plane test (one MoGe-2 call per view with a big flat face, about a cent)
//     [--no-check] [--check-retries 1] [--check-threshold 0.5]   the blockout check (on by default): faces the model
//                                        painted over are left for a later view; with retries, such a view is painted
//                                        again first; a lower threshold lets more through
// Every view is written to runs/<id>/ as it's painted. A run whose page dies resumes itself (up to three times);
// one stopped by hand can be picked up with --resume <id>.
import { parseArgs } from 'node:util';
import { falKey, launchBrowser, openApp, openRouterKey, startServer } from './browser.mjs';
import { markdownToAnsi, writeRunReportFiles } from '../automation/words.mjs';

const { values: a } = parseArgs({
  options: {
    level: { type: 'string', default: 'samples/courtyard.glb' },
    look: { type: 'string' },
    id: { type: 'string' },
    lighting: { type: 'string' },
    style: { type: 'string' },
    'roof-style': { type: 'string' },
    'min-cos': { type: 'string' },      // don't paint a surface seen at a lower angle than this cosine (default 0.08; 0.2 leaves stretched ground to better views)
    'edge-guard': { type: 'string' }, 'frame-margin': { type: 'string' },   // leave a farther surface unpainted this close (px at 1024) to a nearer one's outline (default 0 = off)
    'check-cells': { type: 'boolean', default: false },   // with the plane test: hold back patches painted as another surface, cell by cell
    floors: { type: 'string', default: '0' },      // max views straight down at the ground, painted first (0 = none)
    'floor-style': { type: 'string' },           // what the ground is made of
    first: { type: 'string', default: 'flux3-klein' },
    fill: { type: 'string', default: 'flux3-klein' },
    views: { type: 'string', default: '36' },
    spacing: { type: 'string', default: '4' },
    aerial: { type: 'string', default: '0' },
    roofs: { type: 'string', default: '0' },
    holes: { type: 'string', default: '0' },
    ground: { type: 'string', default: '0' },      // lay the ground from this many tiles painted from straight above (1 to 3; about $0.014 each), after the views
    'ground-span': { type: 'string' },             // metres of ground a tile shows across (default 3): sets the size of the stones
    cleanup: { type: 'string', default: '0' },
    parts: { type: 'string', default: '0' },       // max parts to texture on their own where the painting left them unfinished ($0.30 each)
    consolidate: { type: 'boolean', default: false }, // confidence-weighted tangent-flow + Screened-Poisson atlas stitch after views (no model call)
    'uv-refine': { type: 'boolean', default: false }, // Paint3D-style position/normal-conditioned UV inpainting + intrinsic delighting & importance-gated sharpening
    texfusion: { type: 'boolean', default: false }, // TexFusion Sequential Interlaced Multiview Sampler across overlapping views (local provider)
    'gaussian-field': { type: 'boolean', default: false }, // Fixed-geometry Surface Gaussian Appearance Field consistency check & glare disentangling
    'sds-polish': { type: 'boolean', default: false }, // Importance-gated hybrid Score Distillation Sampling polish on hero surfaces
    finish: { type: 'boolean', default: false },
    diffuse: { type: 'boolean', default: false },
    notes: { type: 'string' },     // a JSON file of things to add at spots in the level: [{ text: 'add a poster here', at: [x, y, z], size: 1.2 }] in JSON (models that read notes only: h3)
    'hole-model': { type: 'string' },   // the model for hole and clean-up views when not the fill model (h3-fast: quicker, twice the price)
    'gap-notes': { type: 'boolean', default: false },   // hole and clean-up views carry notes naming their biggest gaps (H3)
    props: { type: 'string', default: '0' },   // max props painted on their own by H3 from cameras round them, with a note and references (about $0.15 a prop)
    references: { type: 'string' },   // how many earlier views of the same place a gap-filling view is sent as references (H3; default 2, 0 = none, about $0.008 each)
    wording: { type: 'string' },   // 'retro' (a screenshot from a mid-2000s shooter with photo-sourced textures), 'photo' (a documentary photograph, lens and aperture), 'aaa' (a next gen AAA game texture pass), 'scout' (an unedited scouting photo: the calmest) or 'cel' (a background painting from a hand-drawn animated film of the late 1980s); default: a photorealistic photo   // paint surface colour only, no shading: a base for other maps (tried on MiniMax H3 first views only)
    full: { type: 'boolean', default: false },     // the passes that have earned their place: --cleanup 10 --parts 5 --finish, each unless given   // give what no view painted its part's colours, so no clay is left (no model call)     // max views aimed at what players see that is unpainted or poorly captured
    objective: { type: 'string', default: 'coverage' },    // 'coverage', 'sharpness', or 'fisher'
    adaptive: { type: 'boolean', default: false },         // iterative importance-driven refinement (geodesic + surface weights + Fisher metric + adaptive lenses)
    autoregressive: { type: 'boolean', default: false },   // AVM-style prefill -> 3D reprojected autoregressive ordering & wave rings with single-image pixel lock
    'single-image-lock': { type: 'boolean', default: false }, // enforce image_urls.length === 1 on follow-up views carrying 3D reprojected paint
    'covis-cleanup': { type: 'string', default: '0' },     // AVM pose-ranked co-visibility cleanup views targeting largest remaining unpainted/grazing surfaces (e.g. 2)
    'decision-gate': { type: 'boolean', default: false },  // enable 4-layer per-view Decision Gate (silhouette recall, cross-part bleed, edge/ceiling guards)
    'pre-align': { type: 'boolean', default: false },      // enable per-view local edge-guided pre-alignment before atlas projection (auto-on in --mode object)
    heal: { type: 'boolean', default: false },             // run Layer 3 per-(view, part) consensus misprojection healer after painting (no model call)
    mode: { type: 'string', default: 'auto' },             // 'auto' (default), 'level', or 'object' (Fibonacci sphere + feature close-ups for props/characters/vehicles)
    'hero-sheet': { type: 'boolean', default: false },     // in object mode: synchronized 2x2 four-corner turnaround Wave 0 (1 model call for all 4 sides)
    guide: { type: 'string', default: 'clay' },            // 'clay' (default plain grey) or 'semantic-ao' (glTF part colours/base map + 3D openness/AO & convex curvature)
    focus: { type: 'string' },                             // in object mode: comma-separated part names to give close-up cameras (e.g. 'barrel,face,wheel')
    'look-at': { type: 'string', default: '0' },           // extra candidate cameras aimed at each patch of surface, per patch
    parallel: { type: 'string', default: '1' },
    atlas: { type: 'string', default: '4096' },
    pages: { type: 'string' },   // 4 or 16: paint over that many textures of --atlas px each (the islands are packed again over them, all at one scale)
    area: { type: 'string' },     // 'x0,y0,z0,x1,y1,z1': where players can be, when the level has more floor than that
    cavity: { type: 'string' },   // with --layout seen or near: draw enclosed islands (creases, slots, recesses) smaller, down to this scale (e.g. 0.7)
    weights: { type: 'boolean', default: false },   // run all four geometry prepasses (openness, convex curvature, static light, semantic class) for layout and planning
    paths: { type: 'boolean', default: false },     // bake a walkable nav-graph and walk simulated bots to weight UV packing, planning and repairs by player gaze
    unwrap: { type: 'string' },   // 'auto' (default): make UVs from scratch (xatlas) when the file's are missing, collapsed, tiling or overlapping; 'always'; 'off': the file's own, as they are
    layout: { type: 'string' },   // 'seen': lay the texture out by what players can see; 'near': join faces into strips and size each island by how near players get; 'file' (default): the level's own UVs
    'view-size': { type: 'string' },   // 2048 (default), or 1024: a quarter of the pixels, quicker, FLUX 3 Klein charges $0.009 instead of $0.014
    'plan-only': { type: 'boolean', default: false },
    resume: { type: 'string' },
    pbr: { type: 'boolean', default: false },
    'pbr-mode': { type: 'string', default: 'auto' }, // 'auto', 'intrinsic' ($0 local albedo+geometry PBR), or 'patina'
    'pbr-toksvig': { type: 'string', default: '1' }, // baked Toksvig normal-variance-to-roughness AA strength (0 = off, 1 = default)
    ao: { type: 'boolean', default: false },
    'ao-size': { type: 'string', default: '1024' },
    'no-check': { type: 'boolean', default: false },
    'no-names': { type: 'boolean', default: false },
    'no-planes': { type: 'boolean', default: false },
    'style-reference': { type: 'boolean', default: false },
    'check-retries': { type: 'string', default: '1' },
    'check-threshold': { type: 'string', default: '0.5' },
    'pbr-size': { type: 'string', default: '4096' },
    provider: { type: 'string' },                 // 'fal' (default), 'openrouter' (native OpenRouter API), 'local' ($0 paint), or 'auto'
    'provider-fallback': { type: 'string' },      // 'none' (default), 'fal', 'openrouter', or 'local'
    'openrouter-model': { type: 'string' },       // explicit OpenRouter image slug override (e.g. 'bytedance-seed/seedream-5-5')
    'openrouter-vision-model': { type: 'string' }, // explicit OpenRouter vision slug for part naming (default 'google/gemini-2.5-flash')
    'local-backend': { type: 'string' },          // 'auto' (default), 'comfyui', 'diffusers', 'hunyuan3d', or 'procedural'
    'local-url': { type: 'string' },              // e.g. 'http://127.0.0.1:8188'
    'local-model': { type: 'string' },            // local checkpoint / model name override
    'local-tail': { type: 'boolean', default: false },
    ansi: { type: 'boolean', default: false },    // render structured ANSI summary via @pierre/words
  },
});
// A look file stands in for the flags it names; whatever was typed on the command line wins.
const given = (flag) => process.argv.some((x) => x === `--${flag}` || x.startsWith(`--${flag}=`));
if (!given('provider') && a.resume) {
  const fs = await import('node:fs');
  const saved = JSON.parse(fs.readFileSync(`runs/${a.resume}/run.json`, 'utf8')).options;
  if (saved?.provider) a.provider = saved.provider;
  if (!given('provider-fallback') && saved?.providerFallback) a['provider-fallback'] = saved.providerFallback;
  if (!given('openrouter-model') && saved?.openrouterModel) a['openrouter-model'] = saved.openrouterModel;
  if (!given('openrouter-vision-model') && saved?.openrouterVisionModel) a['openrouter-vision-model'] = saved.openrouterVisionModel;
  if (!given('local-backend') && saved?.localBackend) a['local-backend'] = saved.localBackend;
  if (!given('local-url') && saved?.localUrl) a['local-url'] = saved.localUrl;
  if (!given('local-model') && saved?.localModel) a['local-model'] = saved.localModel;
}
const isLocalModelFlag = (m) => typeof m === 'string' && (m.startsWith('local-') || m.startsWith('hunyuan3d'));
a.provider ??= isLocalModelFlag(a.first) && isLocalModelFlag(a.fill) ? 'local' : 'fal';
const needsOpenRouter = a.provider === 'openrouter' || a['provider-fallback'] === 'openrouter';
const needsFal = a.provider === 'fal'
  || a['provider-fallback'] === 'fal'
  || (a.provider === 'auto' && a['provider-fallback'] !== 'openrouter')
  || (a.pbr && a['pbr-mode'] === 'patina');
if (!a['plan-only'] && needsOpenRouter && !(await openRouterKey())) {
  console.error('OPENROUTER_API_KEY is not set (export OPENROUTER_API_KEY=sk-or-..., put OPENROUTER_API_KEY=... in .env.local, or set OPENROUTER_API_KEY_FILE)');
  process.exit(1);
}
if (!a['plan-only'] && needsFal && !(await falKey())) {
  console.error('FAL_KEY is not set (export FAL_KEY=your-fal-key, put FAL_KEY=... in .env.local, or use --provider openrouter / --provider local)');
  process.exit(1);
}
let look = {};
if (a.look) {
  look = JSON.parse((await import('node:fs')).readFileSync(a.look, 'utf8'));
  for (const [flag, key] of [['level', 'level'], ['lighting', 'lighting'], ['atlas', 'atlas'], ['style', 'style'], ['floor-style', 'floorStyle'],
    ['roof-style', 'roofStyle'], ['wording', 'wording'], ['area', 'area'], ['first', 'first'], ['fill', 'fill']]) {
    if (look[key] !== undefined && !given(flag)) a[flag] = String(look[key]);
  }
}
// spots given by hand (floors the planner cannot climb to) ride along after the play area's six numbers
if (look.spots?.length && a.area && !given('area')) a.area += `,${look.spots.flat().join(',')}`;
if (a.full) {
  // every pass that has earned its place, at the settings they were measured with; a flag given by hand wins
  if (!given('cleanup')) a.cleanup = '10';
  if (!given('parts')) a.parts = '5';
  a.finish = true;
}
const id = a.resume ?? a.id ?? `${a.level.split('/').pop().replace(/\.\w+$/, '')}-${Date.now().toString(36)}`;
// a top-up paints in the light the run was painted in (runs from before overcast painting were sunny)
if (!a.lighting && a.resume) {
  const fs = await import('node:fs');
  const saved = JSON.parse(fs.readFileSync(`runs/${a.resume}/run.json`, 'utf8'));
  a.lighting = saved.lighting?.name ?? 'outdoor';
}
if (!a.pages && a.resume) {
  // and over as many textures as it was painted over
  const fs = await import('node:fs');
  const saved = JSON.parse(fs.readFileSync(`runs/${a.resume}/run.json`, 'utf8')).pages;
  if (saved) { a.pages = String(saved.count); a.atlas = String(saved.size); }
}
if (!a.layout && a.resume) {
  // and on the layout it was painted on, so its maps still fit
  const fs = await import('node:fs');
  a.layout = JSON.parse(fs.readFileSync(`runs/${a.resume}/run.json`, 'utf8')).layout?.kind;
}
a.layout ??= 'file';
if (!a.unwrap && a.resume) {
  // on the texture coordinates it was painted on: a run unwrapped when it didn't need to be was asked to
  const fs = await import('node:fs');
  if (JSON.parse(fs.readFileSync(`runs/${a.resume}/run.json`, 'utf8')).unwrap?.reason === 'asked') a.unwrap = 'always';
}
a.unwrap ??= 'auto';
if (!a.cavity && a.resume) {
  const fs = await import('node:fs');
  const saved = JSON.parse(fs.readFileSync(`runs/${a.resume}/run.json`, 'utf8')).layout?.cavity;
  if (saved) a.cavity = String(saved);
}
if (!given('weights') && a.resume) {
  const fs = await import('node:fs');
  const saved = JSON.parse(fs.readFileSync(`runs/${a.resume}/run.json`, 'utf8'));
  if (saved.layout?.weights || saved.weights) a.weights = true;
}
if (!given('paths') && a.resume) {
  const fs = await import('node:fs');
  const saved = JSON.parse(fs.readFileSync(`runs/${a.resume}/run.json`, 'utf8'));
  if (saved.layout?.paths || saved.paths) a.paths = true;
}
if (!given('mode') && a.resume) {
  const fs = await import('node:fs');
  const saved = JSON.parse(fs.readFileSync(`runs/${a.resume}/run.json`, 'utf8'));
  if (saved.mode) a.mode = saved.mode;
}
if (!a.area && a.resume) {
  const fs = await import('node:fs');
  const saved = JSON.parse(fs.readFileSync(`runs/${a.resume}/run.json`, 'utf8')).area;
  if (saved) a.area = saved.join(',');
}
const area = a.area ? a.area.split(',').map(Number) : undefined;
if (!a['view-size'] && a.resume) {
  const fs = await import('node:fs');
  a['view-size'] = String(JSON.parse(fs.readFileSync(`runs/${a.resume}/run.json`, 'utf8')).viewSize ?? 1024);
}
a['view-size'] ??= '2048';
a.lighting ??= 'overcast';
const { server, url } = await startServer();
const browser = await launchBrowser();
const t0 = Date.now();
const log = (s) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${s}`);
let again = false;
try {
  const page = await openApp(browser, url, {
    onLog: log,
    onEvent: (e) => {
      if (e.type === 'view-done') log(`view ${String(e.index).padStart(2)} ${e.model.padEnd(12)} ${e.seconds}s unknown ${(100 * e.unknown).toFixed(0)}% → painted ${(100 * e.coverage).toFixed(1)}% · $${e.cost.toFixed(2)}` +
        (e.again ? ' · second go' : '') + (e.swatches ? ' · with material samples' : '') + (e.ignored ? ` · ${(100 * e.ignored).toFixed(0)}% painted over the blockout, held back` : ''));
      else if (e.type === 'check' || e.type === 'parts') log(e.message);
      else if (e.type === 'save') log(`saving ${e.msg}`);
      else if (e.type === 'pbr') log(`maps: tile ${e.done}/${e.total}`);
      else log(JSON.stringify(e));
    },
  });
  const info = await page.evaluate(([lvl, lighting, atlas, viewSize, layout, area, pages, unwrap, cavity, weights, mode, paths, guide]) => window.trompe.load(`/${lvl}`, { lighting, atlasSize: +atlas, viewSize: +viewSize, layout, area, pages, unwrap, cavity: +cavity, weights, mode, paths, guide }),
    [a.level, a.lighting, a.atlas, a['view-size'], a.layout, area, +(a.pages ?? 1), a.unwrap, a.cavity ?? '0', !!a.weights, a.mode, !!a.paths, a.guide]);
  log(`level: ${JSON.stringify(info)}`);
  if (a['min-cos'] || a['edge-guard'] || a['frame-margin']) {
    log(`projection: ${JSON.stringify(await page.evaluate((o) => window.trompe.projection(o),
      { ...(a['min-cos'] ? { minCos: +a['min-cos'] } : {}), ...(a['edge-guard'] ? { edgeGuard: +a['edge-guard'] } : {}), ...(a['frame-margin'] ? { frameMargin: +a['frame-margin'] } : {}) }))}`);
  }
  const providerOpts = {
    provider: a.provider,
    ...(a['provider-fallback'] ? { providerFallback: a['provider-fallback'] } : {}),
    ...(a['openrouter-model'] ? { openrouterModel: a['openrouter-model'] } : {}),
    ...(a['openrouter-vision-model'] ? { openrouterVisionModel: a['openrouter-vision-model'] } : {}),
    ...(a['local-backend'] ? { localBackend: a['local-backend'] } : {}),
    ...(a['local-url'] ? { localUrl: a['local-url'] } : {}),
    ...(a['local-model'] ? { localModel: a['local-model'] } : {}),
    ...(a['local-tail'] ? { localTail: true } : {}),
  };
  await page.evaluate((p) => window.trompe.provider(p), providerOpts);
  const focusParts = a.focus ? a.focus.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
  const planOpts = { maxViews: +a.views, spacing: +a.spacing, aerial: +a.aerial, roofs: +a.roofs, floors: +a.floors, holes: +a.holes, cleanup: +a.cleanup, maxParallel: +a.parallel, objective: a.objective, lookAt: +a['look-at'], ...(a.adaptive ? { adaptive: true } : {}), ...(a.autoregressive ? { autoregressive: true } : {}), ...(a['hero-sheet'] ? { heroSheet: true } : {}), ...(+a['covis-cleanup'] > 0 ? { covisCleanup: +a['covis-cleanup'] } : {}), ...(a.mode !== 'auto' ? { mode: a.mode } : {}), ...(focusParts?.length ? { focusParts } : {}) };
  const opts = { firstModel: a.first, fillModel: a.fill, diffuse: a.diffuse, gapNotes: a['gap-notes'], ...(a['hole-model'] ? { holeModel: a['hole-model'] } : {}), ...(a.references !== undefined ? { references: +a.references } : {}), ...(a.wording ? { wording: a.wording } : {}), ...(a.notes ? { notes: JSON.parse((await import('node:fs')).readFileSync(a.notes, 'utf8')) } : {}), plan: planOpts, ...(a['single-image-lock'] || a.autoregressive ? { singleImageLock: true } : {}), ...(a['decision-gate'] || a.autoregressive ? { decisionGate: true } : {}), ...(a['pre-align'] ? { preAlign: true } : {}), ...(+a['covis-cleanup'] > 0 ? { covisCleanup: +a['covis-cleanup'] } : {}), nameParts: !a['no-names'], check: !a['no-check'], checkPlanes: !a['no-planes'], checkCells: a['check-cells'], ...(look.setting ? { setting: look.setting } : {}), ...(look.styleImages ? { styleImages: look.styleImages } : {}), ...(look.styleMax ? { styleMax: look.styleMax } : {}), styleReference: a['style-reference'], checkRetries: +a['check-retries'], checkThreshold: +a['check-threshold'], ...(a.style ? { style: a.style } : {}),
  ...(a['roof-style'] ? { roofStyle: a['roof-style'] } : {}), ...(a['floor-style'] ? { floorStyle: a['floor-style'] } : {}), ...providerOpts };
  if (a.resume) {
    log(`resuming ${JSON.stringify(await page.evaluate((r) => window.trompe.loadRun(r), a.resume))}`);
    // keep the run's look unless told otherwise
    const fs = await import('node:fs');
    const saved = JSON.parse(fs.readFileSync(`runs/${a.resume}/run.json`, 'utf8')).options;
    opts.style ??= saved.style;
    if (saved.roofStyle) opts.roofStyle ??= saved.roofStyle;
    if (saved.floorStyle) opts.floorStyle ??= saved.floorStyle;
    if (saved.notes) opts.notes ??= saved.notes;   // notes not yet carried out still stand
    if (saved.setting) opts.setting ??= saved.setting;
    if (saved.styleImages) opts.styleImages ??= saved.styleImages;
    if (saved.styleMax) opts.styleMax ??= saved.styleMax;
    if (saved.wording) opts.wording ??= saved.wording;
  } else {
    const plan = await page.evaluate((o) => window.trompe.plan(o), planOpts);
    log(`plan: ${JSON.stringify(plan)}`);
    const q = await page.evaluate((o) => window.trompe.quote(o), {
      firstModel: opts.firstModel,
      fillModel: opts.fillModel,
      holes: planOpts.holes,
      secondGoes: opts.check ? opts.checkRetries : 0,
      planes: opts.check && opts.checkPlanes,
      provider: providerOpts.provider,
      ...(providerOpts.providerFallback ? { providerFallback: providerOpts.providerFallback } : {}),
    });
    log(`quote: ${JSON.stringify(q)}`);
  }
  if (!a['plan-only']) {
    const res = await page.evaluate((o) => (o.resume ? window.trompe.topUp(o.opts, undefined, o.id) : window.trompe.run(o.opts, undefined, o.id)),
      { resume: !!a.resume, opts, id });
    log(`run: ${JSON.stringify(res)}`);
    if (a.texfusion) log(`texfusion: ${JSON.stringify(await page.evaluate(() => window.trompe.texfusion()))}`);
    if (a['gaussian-field']) log(`gaussian-field: ${JSON.stringify(await page.evaluate(() => window.trompe.gaussianField({ applyDiffuse: true })))}`);
    if (a.heal) log(`heal: ${JSON.stringify(await page.evaluate(() => window.trompe.heal()))}`);
    if (a.consolidate) log(`consolidate: ${JSON.stringify(await page.evaluate(() => window.trompe.consolidate()))}`);
    if (a.ao) log(`ambient occlusion: ${JSON.stringify(await page.evaluate((size) => window.trompe.ao({ size }), +a['ao-size']))}`);
    if (a.pbr) log(`maps: ${JSON.stringify(await page.evaluate(([size, mode, toksvig]) => window.trompe.pbr({ size, mode, toksvig }), [+a['pbr-size'], a['pbr-mode'], +a['pbr-toksvig']]))}`);
    if (+a.ground > 0) log(`ground: ${JSON.stringify(await page.evaluate(([o, runId]) => window.trompe.ground(o, undefined, runId), [{ tiles: +a.ground, ...(a['ground-span'] ? { span: +a['ground-span'] } : {}) }, id]))}`);
    if (+a.props > 0) log(`prop pass: ${JSON.stringify(await page.evaluate(([max, runId]) => window.trompe.props({ max }, undefined, runId), [+a.props, id]))}`);
    if (+a.parts > 0) log(`part pass: ${JSON.stringify(await page.evaluate(([max, runId]) => window.trompe.parts({ max }, undefined, runId), [+a.parts, id]))}`);
    if (a['uv-refine']) log(`uv-refine: ${JSON.stringify(await page.evaluate(() => window.trompe.uvRefine()))}`);
    if (a['sds-polish']) log(`sds-polish: ${JSON.stringify(await page.evaluate(() => window.trompe.sdsPolish()))}`);
    if (a.finish) log(`finishing fill: ${JSON.stringify(await page.evaluate(() => window.trompe.finish()))}`);
    if (a.texfusion || a['gaussian-field'] || a.consolidate || a['uv-refine'] || a['sds-polish'] || a.ao || a.pbr || a.finish || +a.parts > 0 || +a.ground > 0 || +a.props > 0) await page.evaluate((runId) => window.trompe.save(runId), id);
    const rep = writeRunReportFiles(id);
    log(`saved to runs/${id}/${rep ? ` (${rep.htmlPath})` : ''}`);
    if (a.ansi && rep) process.stdout.write(markdownToAnsi(rep.markdown, { width: process.stdout.columns || 88 }));
  }
} catch (e) {
  // The page sometimes dies under a long run (it closes, or reloads). Every view is on disk by then, so pick the
  // run up where it stopped, a few times at most.
  const died = /Target page|has been closed|context was destroyed|crashed/i.test(String(e?.message ?? e));
  const fs = await import('node:fs');
  if (!died || a['plan-only'] || +(process.env.TROMPE_ATTEMPT ?? 0) >= 3 || !fs.existsSync(`runs/${id}/run.json`)) throw e;
  log(`the page died (${String(e?.message ?? e).split('\n')[0]}); resuming ${id}`);
  again = true;
} finally {
  await browser.close().catch(() => {});
  await server.close();
}
if (again) {
  const fs = await import('node:fs');
  const { spawnSync } = await import('node:child_process');
  const done = JSON.parse(fs.readFileSync(`runs/${id}/run.json`, 'utf8')).views;
  const count = (kind) => done.filter((v) => !v.spec.again && (v.spec.kind ?? 'ground') === kind).length;
  // what was asked for, less what is painted: a resumed run plans only where the texture is still missing
  const left = { views: Math.max(0, +a.views - count('ground')), floors: Math.max(0, +a.floors - count('floor')) };
  const drop = new Set(['--id', '--resume', '--views', '--floors']);
  const args = [];
  for (let i = 2; i < process.argv.length; i++) {
    const [flag] = process.argv[i].split('=');
    if (drop.has(flag)) { if (!process.argv[i].includes('=')) i++; continue; }
    args.push(process.argv[i]);
  }
  const r = spawnSync(process.execPath, [process.argv[1], ...args, '--resume', id, '--views', String(left.views), '--floors', String(left.floors)],
    { stdio: 'inherit', env: { ...process.env, TROMPE_ATTEMPT: String(+(process.env.TROMPE_ATTEMPT ?? 0) + 1) } });
  process.exit(r.status ?? 1);
}
