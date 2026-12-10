// SPDX-License-Identifier: Apache-2.0
// Builds the standalone static bundle for https://nanobanana3d.wrong.systems into dist-nanobanana3d/
// Includes index.html (from nanobanana3.html), /llms.txt, robots.txt, JS/CSS/worker chunks, and
// only the clean baked nanobanana3/ assets (zero unrelated repo files or symlinks).

import fs from 'node:fs/promises';
import path from 'node:path';
import { build } from 'vite';

const root = path.resolve(import.meta.dirname, '..');
const outDir = path.join(root, 'dist-nanobanana3d');

async function copyDir(src, dst) {
  await fs.mkdir(dst, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const ent of entries) {
    if (ent.name === '.DS_Store') continue;
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) {
      const sub = await fs.readdir(s);
      if (sub.length === 0) continue; // skip empty scratch directories
      await copyDir(s, d);
    } else if (ent.isFile()) {
      await fs.copyFile(s, d);
    }
  }
}

await fs.rm(outDir, { recursive: true, force: true });

await build({
  configFile: false,
  root,
  base: '/',
  publicDir: false,
  build: {
    outDir,
    emptyOutDir: true,
    target: 'es2022',
    chunkSizeWarningLimit: 1200,
    rolldownOptions: {
      input: {
        index: path.resolve(root, 'nanobanana3.html'),
      },
      output: {
        codeSplitting: {
          groups: [
            { name: 'three', test: /node_modules[\\/](three|three-mesh-bvh)/, priority: 30 },
          ],
        },
      },
    },
  },
});

// Promote nanobanana3.html -> index.html so https://nanobanana3d.wrong.systems/ serves it at root
const builtHtml = path.join(outDir, 'nanobanana3.html');
const indexHtml = path.join(outDir, 'index.html');
await fs.rename(builtHtml, indexHtml);

// Copy llms.txt to site root (https://nanobanana3d.wrong.systems/llms.txt)
await fs.copyFile(path.join(root, 'public', 'nanobanana3', 'llms.txt'), path.join(outDir, 'llms.txt'));

// Copy robots.txt
await fs.writeFile(
  path.join(outDir, 'robots.txt'),
  'User-agent: *\nAllow: /\n\n# Agent & LLM technique specification:\n# https://nanobanana3d.wrong.systems/llms.txt\n',
  'utf8',
);

// Copy clean baked scenes + RADIANT Q8 weights (skip unused jolteon_wasm.wasm & empty dirs)
const nb3Dst = path.join(outDir, 'nanobanana3');
await fs.mkdir(path.join(nb3Dst, 'weights'), { recursive: true });
await fs.copyFile(path.join(root, 'public', 'nanobanana3', 'scenes.json'), path.join(nb3Dst, 'scenes.json'));
await fs.copyFile(
  path.join(root, 'public', 'nanobanana3', 'weights', 'radiant_gi_q8.bin'),
  path.join(nb3Dst, 'weights', 'radiant_gi_q8.bin'),
);
await copyDir(path.join(root, 'public', 'nanobanana3', 'sento_bathhouse'), path.join(nb3Dst, 'sento_bathhouse'));
await copyDir(path.join(root, 'public', 'nanobanana3', 'luxor_temple'), path.join(nb3Dst, 'luxor_temple'));

// Clean Cloudflare static headers for crisp caching + text/plain UTF-8 for llms.txt + CORS on assets
await fs.writeFile(
  path.join(outDir, '_headers'),
  [
    '/llms.txt',
    '  Content-Type: text/plain; charset=utf-8',
    '  Cache-Control: public, max-age=300',
    '  Access-Control-Allow-Origin: *',
    '',
    '/assets/*',
    '  Cache-Control: public, max-age=31536000, immutable',
    '',
    '/nanobanana3/*',
    '  Cache-Control: public, max-age=86400',
    '  Access-Control-Allow-Origin: *',
    '',
  ].join('\n'),
  'utf8',
);

console.log('Built standalone site at:', outDir);
