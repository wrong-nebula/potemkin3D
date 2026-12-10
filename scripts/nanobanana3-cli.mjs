#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// CLI runner for Potemkin 3D x Nano Banana 3 (`gemini-api` v0.7.0).
// Usage:
//   node --experimental-strip-types scripts/nanobanana3-cli.mjs --preset subway_platform
//   node --experimental-strip-types scripts/nanobanana3-cli.mjs --id custom --photo ./my_photo.jpg

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runNanoBanana3PotemkinPipeline } from '../src/nanobanana3/gemini-cli-runner.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const PRESET_SCENES = {
  subway_platform: {
    id: 'subway_platform',
    title: 'Subway Platform',
    photoPrompt:
      'Documentary architectural photograph of an empty vintage New York City subway platform, 4:3 medium-format lens, eye-level perspective looking down the platform. Left side has weathered teal-green glazed ceramic brick tiles; a row of freestanding painted dark-teal riveted steel structural columns stands along the platform with clear floor and wall space visible behind them; concrete platform floor with a yellow tactile safety strip; recessed dark railway track bed and opposite steel columns on the right; exposed concrete beam ceiling with conduit pipes under even, diffused ambient station lighting, crisp focus front to back, no people, no text overlays, no watermarks.',
  },
  temple_gate: {
    id: 'temple_gate',
    title: 'Kyoto Temple Gate',
    photoPrompt:
      'Documentary architectural survey photograph looking straight through a vermilion-red timber Japanese temple gate in the foreground onto a stone-paved historic Kyoto lane, 4:3 35mm architectural lens, eye-level perspective. Two thick freestanding vermilion wooden gate pillars and roof eaves frame the left and right foreground with warm paper lanterns hanging under the lintel; behind the pillars, plastered earthen walls, dark timber townhouses, and a distant five-story vermilion pagoda recede cleanly down the stone street under soft overcast daylight, true colors, sharp architectural planes, no people, no watermarks.',
  },
};

function parseSizePair(spec) {
  if (!spec) return undefined;
  const m = String(spec).match(/^(\d+)x(\d+)$/i);
  if (!m) throw new Error(`Invalid size '${spec}', expected WxH (e.g. 288x216)`);
  return [Number(m[1]), Number(m[2])];
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--preset') out.preset = argv[++i];
    else if (a === '--id') out.id = argv[++i];
    else if (a === '--title') out.title = argv[++i];
    else if (a === '--photo') out.photo = argv[++i];
    else if (a === '--depth') out.depth = argv[++i];
    else if (a === '--normals') out.normals = argv[++i];
    else if (a === '--prompt') out.prompt = argv[++i];
    else if (a === '--model') out.model = argv[++i];
    else if (a === '--fov') out.fovYDeg = Number(argv[++i]);
    else if (a === '--grid') out.grid = parseSizePair(argv[++i]);
    else if (a === '--atlas') out.atlas = parseSizePair(argv[++i]);
    else if (a === '--out-dir') out.outDir = argv[++i];
    else if (a === '--no-inpaint') out.multiViewInpaint = false;
    else if (a === '--no-index') out.noIndex = true;
  }
  return out;
}

async function updateScenesIndex(publicBaseDir) {
  const entries = await fs.readdir(publicBaseDir, { withFileTypes: true }).catch(() => []);
  const scenes = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name === 'weights') continue;
    try {
      const mPath = path.join(publicBaseDir, ent.name, 'manifest.json');
      const m = JSON.parse(await fs.readFile(mPath, 'utf8'));
      scenes.push({
        id: m.id,
        title: m.title,
        subtitle: m.subtitle,
        createdAt: m.createdAt,
        metrics: m.metrics,
      });
    } catch {
      // ignore non-scene dir
    }
  }
  await fs.writeFile(path.join(publicBaseDir, 'scenes.json'), JSON.stringify({ scenes }, null, 2));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log([
      'Potemkin 3D x Nano Banana 3 CLI (optional workflow)',
      '',
      'Usage:',
      '  # 1) Text prompt -> 4:3 first view -> depth + normals -> watertight Potemkin 3D GLB',
      '  GEMINI_API_KEY=... npm run nanobanana3 -- --prompt "<4:3 architectural scene>" --id my_scene --title "My Scene"',
      '',
      '  # 2) Existing photo -> Nano Banana 3 depth + normals -> Potemkin 3D GLB',
      '  GEMINI_API_KEY=... npm run nanobanana3 -- --photo ./photo.png --id my_photo_scene',
      '',
      '  # 3) 100% offline with pre-generated Nano Banana 3 maps (zero API keys required)',
      '  npm run nanobanana3 -- --photo ./photo.png --depth ./depth_hilbert.png --normals ./normals_rgb.png --id my_scene --no-inpaint',
      '',
      '  # 4) Built-in preset prompts',
      '  npm run nanobanana3 -- --preset subway_platform|temple_gate|all',
      '',
      'Options:',
      '  --id <slug>           Scene directory/manifest ID (default: custom_scene)',
      '  --title <text>        Human-readable scene title',
      '  --prompt <text>       Text prompt to synthesize the initial 4:3 view',
      '  --photo <path>        Existing input photograph (PNG natively; JPEG/WebP requires ffmpeg)',
      '  --depth <path>        Pre-generated Hilbert RGB metric depth PNG (offline mode)',
      '  --normals <path>      Pre-generated 9-anchor OpenGL normal map PNG (offline mode)',
      '  --fov <deg>           Vertical camera FoV in degrees (default: 52)',
      '  --grid <WxH>          Normal-depth integration grid (default: 288x216)',
      '  --atlas <WxH>         Consolidated UV atlas size (default: 1536x768)',
      '  --model <id>          Gemini image model (default: gemini-nano-banana-3)',
      '  --out-dir <dir>       Custom output directory (defaults to public/nanobanana3/<id>)',
      '  --no-inpaint          Skip remote novel-view mask inpainting',
      '  --no-index            Do not update public/nanobanana3/scenes.json',
      '',
      'Providers (auto-selected): GEMINI_API_KEY (direct REST), gemini-api CLI, FAL_KEY (fal.ai), or offline maps.',
      'Preview in viewer: npm run dev -> http://localhost:5178/nanobanana3.html?scene=<id>',
    ].join('\n'));
    return;
  }
  const publicBase = path.join(ROOT, 'public', 'nanobanana3');

  const targets =
    args.preset === 'all'
      ? Object.values(PRESET_SCENES)
      : args.preset
        ? [PRESET_SCENES[args.preset]]
        : [
            {
              id: args.id || 'custom_scene',
              title: args.title || args.id || 'Custom Scene',
              photoPath: args.photo ? path.resolve(args.photo) : undefined,
              depthPath: args.depth ? path.resolve(args.depth) : undefined,
              normalsPath: args.normals ? path.resolve(args.normals) : undefined,
              photoPrompt: args.prompt,
            },
          ];

  let wroteInsidePublic = false;
  for (const t of targets) {
    if (!t) throw new Error(`Unknown preset '${args.preset}'`);
    const outDir = args.outDir ? path.resolve(args.outDir) : path.join(publicBase, t.id);
    if (outDir.startsWith(publicBase + path.sep)) wroteInsidePublic = true;
    const manifest = await runNanoBanana3PotemkinPipeline({
      id: t.id,
      title: t.title,
      outDir,
      photoPath: t.photoPath,
      depthPath: t.depthPath,
      normalsPath: t.normalsPath,
      photoPrompt: t.photoPrompt,
      model: args.model,
      fovYDeg: Number.isFinite(args.fovYDeg) ? args.fovYDeg : undefined,
      gridW: args.grid?.[0],
      gridH: args.grid?.[1],
      atlasW: args.atlas?.[0],
      atlasH: args.atlas?.[1],
      multiViewInpaint: args.multiViewInpaint ?? true,
      onProgress: (stage, detail) => {
        console.log(`[${t.id}] [${stage}] ${detail}`);
      },
    });
    console.log(`[${t.id}] Manifest written -> ${path.join(outDir, 'manifest.json')} (${manifest.metrics.potemkinTriangles} tris)`);
  }

  if (wroteInsidePublic && !args.noIndex) {
    await updateScenesIndex(publicBase);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
