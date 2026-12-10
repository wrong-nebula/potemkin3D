#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Offline Potemkin 3D atlas polish + PBR map synthesis for the Nano Banana 3 showcase.
//
// For every baked scene GLB:
//   1. Rasterises each material's UV triangles into a coverage mask (+ per-texel material ID map for Sento).
//   2. Fixes crushed black timber ceiling/beam shadows in Sento (eliminating the dark ceiling wedge above Mount Fuji)
//      and cleans metallic mirror/chrome texels so PBR IBL reflections read cleanly.
//   3. Synthesises true 4096² tangent-space normal maps (bevelled ceramic tile grout, timber grain, plaster relief,
//      optically flat mirrors/chrome/water) and 4096² glTF ORM maps (R=cavity AO, G=roughness, B=metalness) for Sento,
//      and push-pull seam-dilates Luxor's 4 × 4096² PATINA base/normal/ORM maps.
//   4. Writes high-quality JPEG pages to public/nanobanana3/<scene>/tex/ + tex.json for zero-hitch lazy 4K upgrades.
//
// Usage: node scripts/repair-potemkin-atlas.mjs

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SCENES = [
  {
    id: 'sento_bathhouse',
    glb: 'public/nanobanana3/sento_bathhouse/potemkin.glb',
    synthPbr: true,
    pages: [{ material: 'all', source: 'embedded:0', upscale: 2 }],
  },
  {
    id: 'luxor_temple',
    glb: 'public/nanobanana3/luxor_temple/potemkin.glb',
    synthPbr: false,
    pages: [0, 1, 2, 3].map((i) => ({
      material: i,
      source: `deploy/luxor/hi/p${i}_base.jpg`,
      normal: `deploy/luxor/hi/p${i}_normal.jpg`,
      orm: `deploy/luxor/hi/p${i}_orm.jpg`,
      upscale: 1,
    })),
  },
];

function readGlb(file) {
  const b = fs.readFileSync(file);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const jl = dv.getUint32(12, true);
  const gltf = JSON.parse(new TextDecoder().decode(b.subarray(20, 20 + jl)));
  const bin = b.subarray(20 + jl + 8);
  const acc = (i) => {
    const a = gltf.accessors[i], v = gltf.bufferViews[a.bufferView];
    const o = (v.byteOffset || 0) + (a.byteOffset || 0), n = { VEC3: 3, VEC2: 2, SCALAR: 1 }[a.type];
    const C = a.componentType === 5126 ? Float32Array : a.componentType === 5125 ? Uint32Array : Uint16Array;
    const stride = v.byteStride || n * C.BYTES_PER_ELEMENT;
    if (stride === n * C.BYTES_PER_ELEMENT) {
      return new C(bin.buffer.slice(bin.byteOffset + o, bin.byteOffset + o + a.count * n * C.BYTES_PER_ELEMENT));
    }
    const out = new C(a.count * n), view = new DataView(bin.buffer, bin.byteOffset + o);
    for (let k = 0; k < a.count; k++) for (let c = 0; c < n; c++) out[k * n + c] = view.getFloat32(k * stride + c * 4, true);
    return out;
  };
  const image = (i) => {
    const v = gltf.bufferViews[gltf.images[i].bufferView];
    return Buffer.from(bin.subarray(v.byteOffset || 0, (v.byteOffset || 0) + v.byteLength));
  };
  return { gltf, acc, image };
}

function probeSize(file) {
  const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file]).toString().trim();
  const [w, h] = out.split(',').map(Number);
  return { w, h };
}

function decodeRgba(file, w, h) {
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${w}x${h}`, '-'], { maxBuffer: w * h * 4 + 1024 });
  return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
}

function encodeJpeg(rgba, w, h, out, { upscale = 1, quality = 2, sharpen = 0.55 } = {}) {
  const filters = [];
  if (upscale > 1) filters.push(`scale=${w * upscale}:${h * upscale}:flags=lanczos`);
  if (sharpen > 0) filters.push(`unsharp=5:5:${sharpen.toFixed(2)}:5:5:0.0`);
  const vf = filters.length ? ['-vf', filters.join(',')] : [];
  execFileSync(
    'ffmpeg',
    ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${w}x${h}`, '-i', '-', ...vf, '-q:v', String(quality), out],
    { input: Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength), maxBuffer: 1 << 26 },
  );
}

/** Conservative UV-space rasterisation; also records per-texel material index when `matIds` is provided. */
function rasterCoverageWithMaterials(primList, w, h, grow = 1.25) {
  const mask = new Uint8Array(w * h);
  const matId = new Int16Array(w * h).fill(-1);
  for (const { tris, matIdx } of primList) {
    for (let t = 0; t < tris.length; t += 6) {
      const ax = tris[t] * w, ay = tris[t + 1] * h, bx = tris[t + 2] * w, by = tris[t + 3] * h, cx = tris[t + 4] * w, cy = tris[t + 5] * h;
      const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
      if (!Number.isFinite(area)) continue;
      const s = area >= 0 ? 1 : -1;
      const x0 = Math.max(0, Math.floor(Math.min(ax, bx, cx) - grow)), x1 = Math.min(w - 1, Math.ceil(Math.max(ax, bx, cx) + grow));
      const y0 = Math.max(0, Math.floor(Math.min(ay, by, cy) - grow)), y1 = Math.min(h - 1, Math.ceil(Math.max(ay, by, cy) + grow));
      const edges = [[ax, ay, bx, by], [bx, by, cx, cy], [cx, cy, ax, ay]].map(([px, py, qx, qy]) => {
        const len = Math.hypot(qx - px, qy - py) || 1;
        return { px, py, nx: -(qy - py) * s / len, ny: (qx - px) * s / len };
      });
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const fx = x + 0.5, fy = y + 0.5;
          let inside = true;
          for (const e of edges) {
            if ((fx - e.px) * e.nx + (fy - e.py) * e.ny < -grow) { inside = false; break; }
          }
          if (inside) {
            const idx = y * w + x;
            mask[idx] = 1;
            if (matId[idx] < 0) matId[idx] = matIdx;
          }
        }
      }
    }
  }
  return { mask, matId };
}

/** Push-pull inpaint: fills every texel with mask=0 from a weighted image pyramid of the covered texels. */
function pushPull(rgba, mask, w, h) {
  const levels = [];
  let cw = w, ch = h;
  let col = new Float32Array(w * h * 3), wt = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    if (!mask[i]) continue;
    wt[i] = 1;
    col[i * 3] = rgba[i * 4]; col[i * 3 + 1] = rgba[i * 4 + 1]; col[i * 3 + 2] = rgba[i * 4 + 2];
  }
  levels.push({ w: cw, h: ch, col, wt });
  while (cw > 1 || ch > 1) {
    const nw = Math.max(1, cw >> 1), nh = Math.max(1, ch >> 1);
    const ncol = new Float32Array(nw * nh * 3), nwt = new Float32Array(nw * nh);
    for (let y = 0; y < nh; y++) {
      for (let x = 0; x < nw; x++) {
        let sw = 0, r = 0, g = 0, b = 0;
        for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
          const sx = Math.min(cw - 1, x * 2 + dx), sy = Math.min(ch - 1, y * 2 + dy), si = sy * cw + sx;
          const ww = wt[si];
          sw += ww; r += col[si * 3] * ww; g += col[si * 3 + 1] * ww; b += col[si * 3 + 2] * ww;
        }
        const di = y * nw + x;
        if (sw > 0) { ncol[di * 3] = r / sw; ncol[di * 3 + 1] = g / sw; ncol[di * 3 + 2] = b / sw; nwt[di] = Math.min(1, sw); }
      }
    }
    cw = nw; ch = nh; col = ncol; wt = nwt;
    levels.push({ w: cw, h: ch, col, wt });
  }
  for (let l = levels.length - 2; l >= 0; l--) {
    const fine = levels[l], coarse = levels[l + 1];
    for (let y = 0; y < fine.h; y++) {
      for (let x = 0; x < fine.w; x++) {
        const i = y * fine.w + x, ww = fine.wt[i];
        if (ww >= 1) continue;
        const u = Math.min(coarse.w - 1, Math.max(0, (x + 0.5) / 2 - 0.5)), v = Math.min(coarse.h - 1, Math.max(0, (y + 0.5) / 2 - 0.5));
        const x0 = Math.floor(u), y0 = Math.floor(v), x1 = Math.min(coarse.w - 1, x0 + 1), y1 = Math.min(coarse.h - 1, y0 + 1);
        const fx = u - x0, fy = v - y0;
        for (let c = 0; c < 3; c++) {
          const s = (xx, yy) => coarse.col[(yy * coarse.w + xx) * 3 + c];
          const up = (s(x0, y0) * (1 - fx) + s(x1, y0) * fx) * (1 - fy) + (s(x0, y1) * (1 - fx) + s(x1, y1) * fx) * fy;
          fine.col[i * 3 + c] = fine.col[i * 3 + c] * ww + up * (1 - ww);
        }
        fine.wt[i] = 1;
      }
    }
  }
  const out = new Uint8Array(rgba.length);
  const base = levels[0];
  for (let i = 0; i < w * h; i++) {
    if (mask[i]) {
      out[i * 4] = rgba[i * 4]; out[i * 4 + 1] = rgba[i * 4 + 1]; out[i * 4 + 2] = rgba[i * 4 + 2];
    } else {
      out[i * 4] = base.col[i * 3]; out[i * 4 + 1] = base.col[i * 3 + 1]; out[i * 4 + 2] = base.col[i * 3 + 2];
    }
    out[i * 4 + 3] = 255;
  }
  return out;
}

/** Semantic PBR profile per Sento material name (clean, refined relief — zero gritty over-bump). */
function sentoMatProfile(name) {
  const s = (name || '').toLowerCase();
  if (s.includes('mirror')) return { kind: 'mirror', rough: 0.03, metal: 0.90, normalStr: 0.0, aoFloor: 0.99 };
  if (s.includes('chrome') || s.includes('tap')) return { kind: 'chrome', rough: 0.09, metal: 0.96, normalStr: 0.0, aoFloor: 0.98 };
  if (s.includes('water')) return { kind: 'water', rough: 0.04, metal: 0.05, normalStr: 0.06, aoFloor: 0.99 };
  if (s.includes('pendant lamp') || s.includes('globe') || s.includes('frosted glass')) {
    return { kind: 'glass', rough: 0.16, metal: 0.0, normalStr: 0.0, aoFloor: 0.99 };
  }
  if (s.includes('ceiling') || s.includes('beam')) {
    return { kind: 'timber_dark', rough: 0.42, metal: 0.0, normalStr: 0.65, aoFloor: 0.94 };
  }
  if (s.includes('wood') || s.includes('timber') || s.includes('cypress') || s.includes('bamboo') || s.includes('bench') || s.includes('shelf')) {
    return { kind: 'timber', rough: 0.46, metal: 0.0, normalStr: 0.55, aoFloor: 0.94 };
  }
  if (s.includes('tile')) return { kind: 'tile', rough: 0.17, metal: 0.02, normalStr: 0.58, aoFloor: 0.93 };
  if (s.includes('mural')) return { kind: 'mural', rough: 0.34, metal: 0.0, normalStr: 0.14, aoFloor: 0.98 };
  if (s.includes('bowl') || s.includes('stool') || s.includes('plastic')) {
    return { kind: 'plastic', rough: 0.20, metal: 0.0, normalStr: 0.0, aoFloor: 0.97 };
  }
  return { kind: 'plaster', rough: 0.70, metal: 0.0, normalStr: 0.18, aoFloor: 0.96 };
}

/**
 * Polishes Sento's base colour (lifting crushed black ceiling/beam wedges into rich warm Japanese cedar,
 * cleaning chrome/mirror bases for crisp IBL reflections) and synthesises matched tangent-space normal + ORM maps.
 */
function synthesizeSentoPbrMaps(baseRgba, mask, matId, matNames, w, h) {
  const profiles = matNames.map(sentoMatProfile);
  const polishedBase = new Uint8Array(baseRgba);
  const luma = new Float32Array(w * h);

  // Pass 1: Lift crushed dark ceiling/beam texels & refine metallic chrome/mirror bases before computing height
  for (let i = 0; i < w * h; i++) {
    let r = polishedBase[i * 4];
    let g = polishedBase[i * 4 + 1];
    let b = polishedBase[i * 4 + 2];
    const mid = matId[i];
    const prof = mid >= 0 ? profiles[mid] : null;

    if (prof?.kind === 'timber_dark') {
      // Lift crushed espresso/black timber ceiling planks while preserving cedar grain
      const nr = Math.pow(r / 255, 0.72);
      const ng = Math.pow(g / 255, 0.74);
      const nb = Math.pow(b / 255, 0.78);
      r = Math.min(255, Math.round(54 + nr * 116));
      g = Math.min(255, Math.round(41 + ng * 96));
      b = Math.min(255, Math.round(31 + nb * 78));
      polishedBase[i * 4] = r;
      polishedBase[i * 4 + 1] = g;
      polishedBase[i * 4 + 2] = b;
    } else if (prof?.kind === 'chrome') {
      const y = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
      const c = Math.min(255, Math.round(202 + y * 48));
      polishedBase[i * 4] = c;
      polishedBase[i * 4 + 1] = Math.min(255, c + 3);
      polishedBase[i * 4 + 2] = Math.min(255, c + 7);
    } else if (prof?.kind === 'mirror') {
      const y = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
      polishedBase[i * 4] = Math.min(255, Math.round(188 + y * 46));
      polishedBase[i * 4 + 1] = Math.min(255, Math.round(200 + y * 44));
      polishedBase[i * 4 + 2] = Math.min(255, Math.round(212 + y * 40));
    }

    luma[i] = (0.2126 * polishedBase[i * 4] + 0.7152 * polishedBase[i * 4 + 1] + 0.0722 * polishedBase[i * 4 + 2]) / 255;
  }

  // Pass 1b: Remove the slanted dark ceiling-overhang projection wedge & false green stripe baked onto the
  // top edge of the Mount Fuji mural UV island (U in [0.283..0.312], V in [0.336..0.604]) by seamlessly
  // extending the clean painted cyan-azure Fuji sky upward with horizontally smoothed sky samples (skipping
  // white snow-peak pixels so zero vertical streaks ever appear) and a smooth 14px feather.
  const vStart = Math.floor(0.336 * h);
  const vEnd = Math.min(h - 1, Math.ceil(0.604 * h));
  const uTopMax = Math.min(w - 1, Math.ceil(0.312 * w));
  const colLen = vEnd - vStart + 1;
  const colSkyR = new Float32Array(colLen);
  const colSkyG = new Float32Array(colLen);
  const colSkyB = new Float32Array(colLen);
  const colCutX = new Int32Array(colLen);

  for (let yi = 0; yi < colLen; yi++) {
    const y = vStart + yi;
    const vNorm = y / h;
    const t = Math.max(0, Math.min(1, (vNorm - 0.339) / (0.6013 - 0.339)));
    // Slanted boundary cleanly above Mount Fuji's snow peak and below the false green beam stripe
    const peakLift = 0.0022 * Math.exp(-Math.pow((t - 0.44) / 0.14, 2));
    const uCutNorm = 0.2830 + (0.3092 - 0.2830) * t + peakLift;
    const xCut = Math.floor(uCutNorm * w);
    colCutX[yi] = xCut;

    const sampleSpan = Math.max(10, Math.round(0.010 * w));
    let sr = 0, sg = 0, sb = 0, sw = 0;
    for (let sx = Math.max(0, xCut - sampleSpan); sx < xCut; sx++) {
      const idx = y * w + sx;
      const r = polishedBase[idx * 4], g = polishedBase[idx * 4 + 1], b = polishedBase[idx * 4 + 2];
      // Exclude bright snow-peak pixels and dark tree pixels; favour clean painted sky blue (b >= r)
      const isSnow = r > 170 && g > 175 && b > 175;
      const isDark = r < 45 && g < 60 && b < 70;
      const wt = isSnow || isDark ? 0.02 : (b >= r ? 1.5 : 0.4);
      sr += r * wt; sg += g * wt; sb += b * wt; sw += wt;
    }
    colSkyR[yi] = sw > 0 ? sr / sw : 72;
    colSkyG[yi] = sw > 0 ? sg / sw : 134;
    colSkyB[yi] = sw > 0 ? sb / sw : 162;
  }

  // Wide horizontal Gaussian-like smooth across sky columns -> completely streak-free painted sky gradient!
  const smoothR = new Float32Array(colLen);
  const smoothG = new Float32Array(colLen);
  const smoothB = new Float32Array(colLen);
  const hRad = 28;
  for (let yi = 0; yi < colLen; yi++) {
    let sr = 0, sg = 0, sb = 0, sw = 0;
    for (let k = -hRad; k <= hRad; k++) {
      const j = Math.max(0, Math.min(colLen - 1, yi + k));
      const wt = Math.exp(-(k * k) / (2 * 13 * 13));
      sr += colSkyR[j] * wt; sg += colSkyG[j] * wt; sb += colSkyB[j] * wt; sw += wt;
    }
    smoothR[yi] = sr / sw;
    smoothG[yi] = sg / sw;
    smoothB[yi] = sb / sw;
  }

  const blendW = 14;
  for (let yi = 0; yi < colLen; yi++) {
    const y = vStart + yi;
    const xCut = colCutX[yi];
    const baseR = smoothR[yi], baseG = smoothG[yi], baseB = smoothB[yi];
    const zenR = 48, zenG = 116, zenB = 152;
    for (let x = Math.max(0, xCut - blendW); x <= uTopMax; x++) {
      const idx = y * w + x;
      const rawA = x < xCut ? (x - (xCut - blendW)) / blendW : 1.0;
      const alpha = rawA * rawA * (3 - 2 * rawA);
      const elev = Math.max(0, Math.min(1, (x - xCut) / Math.max(1, uTopMax - xCut)));
      const grain = ((Math.sin(x * 12.9898 + y * 78.233) * 43758.5453) % 1) - 0.5;
      const gOff = grain * 3.8;
      const tr = baseR * (1 - elev * 0.34) + zenR * (elev * 0.34) + gOff;
      const tg = baseG * (1 - elev * 0.28) + zenG * (elev * 0.28) + gOff;
      const tb = baseB * (1 - elev * 0.24) + zenB * (elev * 0.24) + gOff;
      polishedBase[idx * 4] = Math.max(0, Math.min(255, Math.round(polishedBase[idx * 4] * (1 - alpha) + tr * alpha)));
      polishedBase[idx * 4 + 1] = Math.max(0, Math.min(255, Math.round(polishedBase[idx * 4 + 1] * (1 - alpha) + tg * alpha)));
      polishedBase[idx * 4 + 2] = Math.max(0, Math.min(255, Math.round(polishedBase[idx * 4 + 2] * (1 - alpha) + tb * alpha)));
      luma[idx] = (0.2126 * polishedBase[idx * 4] + 0.7152 * polishedBase[idx * 4 + 1] + 0.0722 * polishedBase[idx * 4 + 2]) / 255;
    }
  }

  // Clean the north pale-mint plaster frieze strip above the mural (eliminating dark bleed & lamp ghost cutouts)
  const pV0 = Math.floor(0.320 * h), pV1 = Math.min(h - 1, Math.ceil(0.604 * h));
  const pU0 = Math.floor(0.134 * w), pU1 = Math.min(w - 1, Math.ceil(0.153 * w));
  for (let y = pV0; y <= pV1; y++) {
    for (let x = pU0; x <= pU1; x++) {
      const idx = y * w + x;
      const grain = ((Math.sin(x * 19.13 + y * 47.71) * 43758.5453) % 1) - 0.5;
      const elev = (x - pU0) / Math.max(1, pU1 - pU0);
      const shade = 1.0 - elev * 0.08 + grain * 0.025;
      polishedBase[idx * 4] = Math.max(0, Math.min(255, Math.round(186 * shade)));
      polishedBase[idx * 4 + 1] = Math.max(0, Math.min(255, Math.round(205 * shade)));
      polishedBase[idx * 4 + 2] = Math.max(0, Math.min(255, Math.round(192 * shade)));
      luma[idx] = (0.2126 * polishedBase[idx * 4] + 0.7152 * polishedBase[idx * 4 + 1] + 0.0722 * polishedBase[idx * 4 + 2]) / 255;
    }
  }

  // Pass 2: Local 5×5 mean luminance for grout/seam detection (high-pass crease depth)
  const localMean = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const ym2 = Math.max(0, y - 2), yp2 = Math.min(h - 1, y + 2);
    for (let x = 0; x < w; x++) {
      const xm2 = Math.max(0, x - 2), xp2 = Math.min(w - 1, x + 2);
      const s =
        luma[ym2 * w + xm2] + luma[ym2 * w + x] + luma[ym2 * w + xp2] +
        luma[y * w + xm2] + luma[y * w + x] + luma[y * w + xp2] +
        luma[yp2 * w + xm2] + luma[yp2 * w + x] + luma[yp2 * w + xp2];
      localMean[y * w + x] = s / 9;
    }
  }

  // Pass 3: Multi-scale Sobel tangent-space Normal map + physically calibrated ORM map
  const normalRgba = new Uint8Array(w * h * 4);
  const ormRgba = new Uint8Array(w * h * 4);

  for (let y = 0; y < h; y++) {
    const ym1 = Math.max(0, y - 1), yp1 = Math.min(h - 1, y + 1);
    const ym3 = Math.max(0, y - 3), yp3 = Math.min(h - 1, y + 3);
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const xm1 = Math.max(0, x - 1), xp1 = Math.min(w - 1, x + 1);
      const xm3 = Math.max(0, x - 3), xp3 = Math.min(w - 1, x + 3);

      const mid = matId[i];
      const prof = mid >= 0 ? profiles[mid] : { kind: 'plaster', rough: 0.68, metal: 0.0, normalStr: 0.8, aoFloor: 0.86 };

      // Fine 3×3 Sobel + broad 7×7 Sobel for bevelled ceramic tiles & timber plank joints
      const gx1 =
        (luma[ym1 * w + xp1] + 2 * luma[y * w + xp1] + luma[yp1 * w + xp1]) -
        (luma[ym1 * w + xm1] + 2 * luma[y * w + xm1] + luma[yp1 * w + xm1]);
      const gy1 =
        (luma[yp1 * w + xm1] + 2 * luma[yp1 * w + x] + luma[yp1 * w + xp1]) -
        (luma[ym1 * w + xm1] + 2 * luma[ym1 * w + x] + luma[ym1 * w + xp1]);

      const gx3 =
        (luma[ym3 * w + xp3] + 2 * luma[y * w + xp3] + luma[yp3 * w + xp3]) -
        (luma[ym3 * w + xm3] + 2 * luma[y * w + xm3] + luma[yp3 * w + xm3]);
      const gy3 =
        (luma[yp3 * w + xm3] + 2 * luma[yp3 * w + x] + luma[yp3 * w + xp3]) -
        (luma[ym3 * w + xm3] + 2 * luma[ym3 * w + x] + luma[ym3 * w + xp3]);

      const dx = (gx1 * 0.68 + gx3 * 0.32) * prof.normalStr;
      const dy = (gy1 * 0.68 + gy3 * 0.32) * prof.normalStr;
      let nx = -dx, ny = dy, nz = 1.0;
      const invL = 1 / Math.hypot(nx, ny, nz);
      nx *= invL; ny *= invL; nz *= invL;

      normalRgba[i * 4] = Math.max(0, Math.min(255, Math.round((nx * 0.5 + 0.5) * 255)));
      normalRgba[i * 4 + 1] = Math.max(0, Math.min(255, Math.round((ny * 0.5 + 0.5) * 255)));
      normalRgba[i * 4 + 2] = Math.max(0, Math.min(255, Math.round((nz * 0.5 + 0.5) * 255)));
      normalRgba[i * 4 + 3] = 255;

      // Gentle crease factor (only true tile joints / plank seams, never amplifying subtle wall mottling)
      const crease = Math.max(0, Math.min(1, (localMean[i] - luma[i] - 0.025) * 3.2));
      const ao = Math.max(prof.aoFloor, Math.min(1.0, 1.0 - crease * (1.0 - prof.aoFloor)));
      let rough = prof.rough;
      if (prof.kind === 'tile') {
        // Glossy clean glazed ceramic tile faces (0.17) with satin-matte grout lines (0.62)
        rough = Math.min(0.68, prof.rough + crease * 0.45);
      } else if (prof.kind === 'timber' || prof.kind === 'timber_dark') {
        rough = Math.min(0.72, prof.rough + crease * 0.20);
      } else {
        rough = Math.min(0.92, Math.max(0.03, prof.rough + crease * 0.08));
      }

      ormRgba[i * 4] = Math.round(ao * 255);
      ormRgba[i * 4 + 1] = Math.round(rough * 255);
      ormRgba[i * 4 + 2] = Math.round(prof.metal * 255);
      ormRgba[i * 4 + 3] = 255;
    }
  }

  return {
    base: pushPull(polishedBase, mask, w, h),
    normal: pushPull(normalRgba, mask, w, h),
    orm: pushPull(ormRgba, mask, w, h),
  };
}

function uvPrimitivesFor(glb, materialFilter) {
  const list = [];
  for (const mesh of glb.gltf.meshes) {
    for (const prim of mesh.primitives) {
      if (materialFilter !== 'all' && prim.material !== materialFilter) continue;
      if (prim.attributes.TEXCOORD_0 === undefined) continue;
      const uv = glb.acc(prim.attributes.TEXCOORD_0), idx = glb.acc(prim.indices);
      const tris = new Float32Array(idx.length * 2);
      for (let t = 0; t < idx.length; t++) {
        tris[t * 2] = uv[idx[t] * 2];
        tris[t * 2 + 1] = uv[idx[t] * 2 + 1];
      }
      list.push({ tris, matIdx: prim.material ?? 0 });
    }
  }
  return list;
}

const onlyIdx = process.argv.indexOf('--only');
const onlyScene = onlyIdx >= 0 ? process.argv[onlyIdx + 1] : null;

for (const scene of SCENES) {
  if (onlyScene && scene.id !== onlyScene) continue;
  const glb = readGlb(path.join(ROOT, scene.glb));
  const matNames = (glb.gltf.materials ?? []).map((m) => m.name ?? '');
  const outDir = path.join(ROOT, 'public/nanobanana3', scene.id, 'tex');
  fs.mkdirSync(outDir, { recursive: true });
  const manifest = { pages: [] };

  for (const page of scene.pages) {
    const t0 = Date.now();
    let srcFile = page.source;
    let tmp = null;
    if (srcFile.startsWith('embedded:')) {
      tmp = path.join(outDir, '.embedded_src.jpg');
      fs.writeFileSync(tmp, glb.image(Number(srcFile.split(':')[1])));
      srcFile = tmp;
    } else {
      srcFile = path.join(ROOT, srcFile);
    }
    const { w, h } = probeSize(srcFile);
    const rgba = decodeRgba(srcFile, w, h);
    const primList = uvPrimitivesFor(glb, page.material);
    const { mask, matId } = rasterCoverageWithMaterials(primList, w, h, 1.25);
    let covered = 0;
    for (let i = 0; i < mask.length; i++) covered += mask[i];

    const tag = page.material === 'all' ? 'p0' : `p${page.material}`;
    const baseName = `${tag}_base.jpg`;
    const entry = { material: page.material, base: baseName, size: w * page.upscale };

    if (scene.synthPbr) {
      const synth = synthesizeSentoPbrMaps(rgba, mask, matId, matNames, w, h);
      encodeJpeg(synth.base, w, h, path.join(outDir, baseName), { upscale: page.upscale, quality: 2, sharpen: 0.16 });
      const normalName = `${tag}_normal.jpg`;
      const ormName = `${tag}_orm.jpg`;
      encodeJpeg(synth.normal, w, h, path.join(outDir, normalName), { upscale: page.upscale, quality: 2, sharpen: 0 });
      encodeJpeg(synth.orm, w, h, path.join(outDir, ormName), { upscale: page.upscale, quality: 2, sharpen: 0 });
      entry.normal = normalName;
      entry.orm = ormName;
    } else {
      const filled = pushPull(rgba, mask, w, h);
      encodeJpeg(filled, w, h, path.join(outDir, baseName), { upscale: page.upscale, quality: 2, sharpen: 0 });
      for (const kind of ['normal', 'orm']) {
        if (!page[kind]) continue;
        const kFile = path.join(ROOT, page[kind]);
        const k = probeSize(kFile);
        const kRgba = decodeRgba(kFile, k.w, k.h);
        const kMask = k.w === w && k.h === h ? mask : rasterCoverageWithMaterials(primList, k.w, k.h, 1.25).mask;
        const kFilled = pushPull(kRgba, kMask, k.w, k.h);
        const kName = `${tag}_${kind}.jpg`;
        encodeJpeg(kFilled, k.w, k.h, path.join(outDir, kName), { quality: 3, sharpen: 0 });
        entry[kind] = kName;
      }
    }

    if (tmp) fs.rmSync(tmp, { force: true });
    manifest.pages.push(entry);
    console.log(`${scene.id} ${tag}: ${w}×${h} → ${entry.size}², coverage ${(100 * covered / mask.length).toFixed(1)}%, maps=[${[entry.base, entry.normal, entry.orm].filter(Boolean).join(', ')}], ${Date.now() - t0} ms`);
  }
  fs.writeFileSync(path.join(outDir, 'tex.json'), JSON.stringify(manifest, null, 2));
}
