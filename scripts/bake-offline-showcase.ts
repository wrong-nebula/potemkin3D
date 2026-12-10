#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Offline 5-step baked showcase generator for Potemkin 3D x Nano Banana 3.
// Bakes `sento_bathhouse` (Kyoto Sento Bathhouse) and `luxor_temple` (Luxor Hypostyle Hall)
// with supersampled Jolteon WASM views, exact Nano Banana 3 Hilbert RGB metric depth,
// 9-anchor OpenGL camera-space surface normals, and watertight multi-view Potemkin 3D GLBs.

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  JolteonWasmRuntime,
  buildJolteonPipeScript,
} from '../src/nanobanana3/jolteon-runtime.ts';
import {
  decodeHilbertDepth,
  decodeSurfaceNormals,
  encodeHilbertDepthRgb,
} from '../src/nanobanana3/perception.ts';
import { decodePngRgba, encodePngRgba } from '../src/nanobanana3/png-codec.ts';
import { makeIntrinsics } from '../src/nanobanana3/reconstruct.ts';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

interface LoadedPrimitive {
  positions: Float32Array;
  normals: Float32Array | null;
  uvs: Float32Array;
  indices: Uint32Array;
  texIdx: number;
}

interface DecodedTex {
  width: number;
  height: number;
  rgba: Uint8Array;
}

export interface CameraViewPreset {
  pos: [number, number, number];
  target: [number, number, number];
  fovYDeg: number;
}

export interface BakedSceneSpec {
  id: string;
  title: string;
  subtitle: string;
  sceneBrief: string;
  glbRelPath: string;
  envPreset: 'arch_overcast' | 'clear_day_sky' | 'golden_hour_sky';
  sunAzDeg: number;
  sunElDeg: number;
  orbPos: [number, number, number];
  cameras: {
    hero: CameraViewPreset;
    left: CameraViewPreset;
    right: CameraViewPreset;
    walk: CameraViewPreset;
  };
}

async function decodeEmbeddedImageToRgba(bytes: Uint8Array, mimeType: string, tmpDir: string, idx: number): Promise<DecodedTex> {
  if (mimeType === 'image/png') {
    try {
      return decodePngRgba(bytes);
    } catch {
      // fall through to ffmpeg
    }
  }
  const ext = mimeType.includes('jpeg') ? 'jpg' : 'png';
  const inFile = path.join(tmpDir, `tex_${idx}.${ext}`);
  const outFile = path.join(tmpDir, `tex_${idx}_out.png`);
  await fs.writeFile(inFile, bytes);
  await execFileAsync('ffmpeg', ['-y', '-i', inFile, '-frames:v', '1', '-pix_fmt', 'rgba', outFile], { timeout: 20_000 });
  const pngBytes = new Uint8Array(await fs.readFile(outFile));
  return decodePngRgba(pngBytes);
}

function mat4Identity(): Float64Array {
  const m = new Float64Array(16);
  m[0] = 1; m[5] = 1; m[10] = 1; m[15] = 1;
  return m;
}

function mat4Mul(a: Float64Array, b: Float64Array): Float64Array {
  const out = new Float64Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] =
        a[0 * 4 + r] * b[c * 4 + 0] +
        a[1 * 4 + r] * b[c * 4 + 1] +
        a[2 * 4 + r] * b[c * 4 + 2] +
        a[3 * 4 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

function nodeLocalMatrix(node: Record<string, any>): Float64Array {
  if (Array.isArray(node.matrix) && node.matrix.length === 16) {
    return Float64Array.from(node.matrix);
  }
  const t = node.translation ?? [0, 0, 0];
  const q = node.rotation ?? [0, 0, 0, 1];
  const s = node.scale ?? [1, 1, 1];
  const [x, y, z, w] = q;
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;

  const m = new Float64Array(16);
  m[0] = (1 - (yy + zz)) * s[0];
  m[1] = (xy + wz) * s[0];
  m[2] = (xz - wy) * s[0];
  m[4] = (xy - wz) * s[1];
  m[5] = (1 - (xx + zz)) * s[1];
  m[6] = (yz + wx) * s[1];
  m[8] = (xz + wy) * s[2];
  m[9] = (yz - wx) * s[2];
  m[10] = (1 - (xx + yy)) * s[2];
  m[12] = t[0];
  m[13] = t[1];
  m[14] = t[2];
  m[15] = 1;
  return m;
}

async function loadGlbWorldScene(glbBytes: Uint8Array): Promise<{
  primitives: LoadedPrimitive[];
  textures: DecodedTex[];
  totalTriangles: number;
  partCount: number;
}> {
  const dv = new DataView(glbBytes.buffer, glbBytes.byteOffset, glbBytes.byteLength);
  const jsonLen = dv.getUint32(12, true);
  const gltf = JSON.parse(new TextDecoder().decode(glbBytes.subarray(20, 20 + jsonLen)));
  const binStart = 20 + jsonLen + 8;
  const bin = glbBytes.subarray(binStart);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'potemkin-nb3-'));
  const textures: DecodedTex[] = [];
  try {
    const imgs = gltf.images ?? [];
    const decodedImgs: DecodedTex[] = [];
    for (let i = 0; i < imgs.length; i++) {
      const bv = gltf.bufferViews[imgs[i].bufferView];
      const slice = bin.subarray(bv.byteOffset ?? 0, (bv.byteOffset ?? 0) + bv.byteLength);
      decodedImgs.push(await decodeEmbeddedImageToRgba(slice, imgs[i].mimeType ?? 'image/jpeg', tmpDir, i));
    }
    for (const tex of gltf.textures ?? []) {
      textures.push(decodedImgs[tex.source ?? 0]);
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }

  const readAcc = (accIdx: number): Float32Array | Uint32Array => {
    const acc = gltf.accessors[accIdx];
    const bv = gltf.bufferViews[acc.bufferView];
    const byteOff = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
    const numComp = acc.type === 'VEC3' ? 3 : acc.type === 'VEC2' ? 2 : acc.type === 'VEC4' ? 4 : 1;
    const count = acc.count * numComp;
    const stride = bv.byteStride ?? 0;
    const view = new DataView(bin.buffer, bin.byteOffset + byteOff, bin.byteLength - byteOff);

    if (acc.componentType === 5126) {
      const out = new Float32Array(count);
      const elemStep = stride ? stride : numComp * 4;
      for (let i = 0; i < acc.count; i++) {
        for (let c = 0; c < numComp; c++) out[i * numComp + c] = view.getFloat32(i * elemStep + c * 4, true);
      }
      return out;
    }
    if (acc.componentType === 5123) {
      if (acc.normalized) {
        const out = new Float32Array(count);
        const elemStep = stride ? stride : numComp * 2;
        for (let i = 0; i < acc.count; i++) {
          for (let c = 0; c < numComp; c++) out[i * numComp + c] = view.getUint16(i * elemStep + c * 2, true) / 65535.0;
        }
        return out;
      }
      const out = new Uint32Array(count);
      for (let i = 0; i < count; i++) out[i] = view.getUint16(i * 2, true);
      return out;
    }
    if (acc.componentType === 5125) {
      const out = new Uint32Array(count);
      for (let i = 0; i < count; i++) out[i] = view.getUint32(i * 4, true);
      return out;
    }
    if (acc.componentType === 5121) {
      const out = new Uint32Array(count);
      for (let i = 0; i < count; i++) out[i] = view.getUint8(i);
      return out;
    }
    throw new Error(`Unsupported glTF componentType ${acc.componentType}`);
  };

  const primitives: LoadedPrimitive[] = [];
  let totalTriangles = 0;
  const visitNode = (nodeIdx: number, parentMat: Float64Array) => {
    const node = gltf.nodes[nodeIdx];
    const worldMat = mat4Mul(parentMat, nodeLocalMatrix(node));
    if (node.mesh !== undefined) {
      const mesh = gltf.meshes[node.mesh];
      for (const prim of mesh.primitives ?? []) {
        const rawPos = readAcc(prim.attributes.POSITION) as Float32Array;
        const vCount = rawPos.length / 3;
        const worldPos = new Float32Array(rawPos.length);
        for (let i = 0; i < vCount; i++) {
          const x = rawPos[i * 3], y = rawPos[i * 3 + 1], z = rawPos[i * 3 + 2];
          worldPos[i * 3] = worldMat[0] * x + worldMat[4] * y + worldMat[8] * z + worldMat[12];
          worldPos[i * 3 + 1] = worldMat[1] * x + worldMat[5] * y + worldMat[9] * z + worldMat[13];
          worldPos[i * 3 + 2] = worldMat[2] * x + worldMat[6] * y + worldMat[10] * z + worldMat[14];
        }

        let worldNorm: Float32Array | null = null;
        if (prim.attributes.NORMAL !== undefined) {
          const rawN = readAcc(prim.attributes.NORMAL) as Float32Array;
          worldNorm = new Float32Array(rawN.length);
          for (let i = 0; i < vCount; i++) {
            const x = rawN[i * 3], y = rawN[i * 3 + 1], z = rawN[i * 3 + 2];
            const wx = worldMat[0] * x + worldMat[4] * y + worldMat[8] * z;
            const wy = worldMat[1] * x + worldMat[5] * y + worldMat[9] * z;
            const wz = worldMat[2] * x + worldMat[6] * y + worldMat[10] * z;
            const l = Math.hypot(wx, wy, wz) || 1;
            worldNorm[i * 3] = wx / l;
            worldNorm[i * 3 + 1] = wy / l;
            worldNorm[i * 3 + 2] = wz / l;
          }
        }

        const uvs = prim.attributes.TEXCOORD_0 !== undefined
          ? (readAcc(prim.attributes.TEXCOORD_0) as Float32Array)
          : new Float32Array(vCount * 2);

        let indices: Uint32Array;
        if (prim.indices !== undefined) {
          indices = readAcc(prim.indices) as Uint32Array;
        } else {
          indices = new Uint32Array(vCount);
          for (let i = 0; i < vCount; i++) indices[i] = i;
        }

        totalTriangles += Math.floor(indices.length / 3);
        const mat = gltf.materials?.[prim.material ?? 0];
        const texIdx = mat?.pbrMetallicRoughness?.baseColorTexture?.index ?? 0;
        primitives.push({ positions: worldPos, normals: worldNorm, uvs, indices, texIdx });
      }
    }
    for (const c of node.children ?? []) visitNode(c, worldMat);
  };

  const sceneRoots = gltf.scenes?.[gltf.scene ?? 0]?.nodes ?? [];
  for (const r of sceneRoots) visitNode(r, mat4Identity());
  return { primitives, textures, totalTriangles, partCount: primitives.length };
}

function renderExactDepthAndNormals(
  scene: { primitives: LoadedPrimitive[] },
  camPos: [number, number, number],
  camTarget: [number, number, number],
  fovYDeg: number,
  width: number,
  height: number,
): { depthMeters: Float32Array; camNormalsRgba: Uint8Array; validMask: Uint8Array } {
  let fx = camTarget[0] - camPos[0], fy = camTarget[1] - camPos[1], fz = camTarget[2] - camPos[2];
  const fl = Math.hypot(fx, fy, fz) || 1;
  fx /= fl; fy /= fl; fz /= fl;
  let rx = -fz, ry = 0, rz = fx;
  const rl = Math.hypot(rx, ry, rz) || 1;
  rx /= rl; ry /= rl; rz /= rl;
  const ux = ry * fz - rz * fy, uy = rz * fx - rx * fz, uz = rx * fy - ry * fx;

  const intr = makeIntrinsics(width, height, fovYDeg);
  const nPx = width * height;
  const depthMeters = new Float32Array(nPx).fill(36.0);
  const camNormalsRgba = new Uint8Array(nPx * 4);
  const validMask = new Uint8Array(nPx);
  const zBuf = new Float32Array(nPx).fill(Infinity);

  for (let i = 0; i < nPx; i++) {
    camNormalsRgba[i * 4] = 128;
    camNormalsRgba[i * 4 + 1] = 128;
    camNormalsRgba[i * 4 + 2] = 255;
    camNormalsRgba[i * 4 + 3] = 255;
  }

  for (const prim of scene.primitives) {
    const vCount = prim.positions.length / 3;
    const pZ = new Float32Array(vCount);

    for (let v = 0; v < vCount; v++) {
      const dx = prim.positions[v * 3] - camPos[0];
      const dy = prim.positions[v * 3 + 1] - camPos[1];
      const dz = prim.positions[v * 3 + 2] - camPos[2];
      pZ[v] = dx * fx + dy * fy + dz * fz;
    }

    for (let t = 0; t < prim.indices.length; t += 3) {
      const i0 = prim.indices[t], i1 = prim.indices[t + 1], i2 = prim.indices[t + 2];
      const zNear = 0.12;
      if (pZ[i0] <= zNear && pZ[i1] <= zNear && pZ[i2] <= zNear) continue;

      const ax = prim.positions[i1 * 3] - prim.positions[i0 * 3];
      const ay = prim.positions[i1 * 3 + 1] - prim.positions[i0 * 3 + 1];
      const az = prim.positions[i1 * 3 + 2] - prim.positions[i0 * 3 + 2];
      const bx = prim.positions[i2 * 3] - prim.positions[i0 * 3];
      const by = prim.positions[i2 * 3 + 1] - prim.positions[i0 * 3 + 1];
      const bz = prim.positions[i2 * 3 + 2] - prim.positions[i0 * 3 + 2];
      let fNx = ay * bz - az * by, fNy = az * bx - ax * bz, fNz = ax * by - ay * bx;
      const fnl = Math.hypot(fNx, fNy, fNz) || 1;
      fNx /= fnl; fNy /= fnl; fNz /= fnl;

      type ClipVert = { xc: number; yc: number; zd: number; nx: number; ny: number; nz: number };
      const mkVert = (vi: number): ClipVert => {
        const dx = prim.positions[vi * 3] - camPos[0];
        const dy = prim.positions[vi * 3 + 1] - camPos[1];
        const dz = prim.positions[vi * 3 + 2] - camPos[2];
        return {
          xc: dx * rx + dy * ry + dz * rz,
          yc: dx * ux + dy * uy + dz * uz,
          zd: dx * fx + dy * fy + dz * fz,
          nx: prim.normals ? prim.normals[vi * 3] : fNx,
          ny: prim.normals ? prim.normals[vi * 3 + 1] : fNy,
          nz: prim.normals ? prim.normals[vi * 3 + 2] : fNz,
        };
      };

      const rawPoly: ClipVert[] = [mkVert(i0), mkVert(i1), mkVert(i2)];
      const poly: ClipVert[] = [];
      for (let e = 0; e < 3; e++) {
        const cur = rawPoly[e];
        const nxt = rawPoly[(e + 1) % 3];
        const curIn = cur.zd >= zNear;
        const nxtIn = nxt.zd >= zNear;
        if (curIn) poly.push(cur);
        if (curIn !== nxtIn) {
          const alpha = (zNear - cur.zd) / (nxt.zd - cur.zd);
          poly.push({
            xc: cur.xc + alpha * (nxt.xc - cur.xc),
            yc: cur.yc + alpha * (nxt.yc - cur.yc),
            zd: zNear,
            nx: cur.nx + alpha * (nxt.nx - cur.nx),
            ny: cur.ny + alpha * (nxt.ny - cur.ny),
            nz: cur.nz + alpha * (nxt.nz - cur.nz),
          });
        }
      }
      if (poly.length < 3) continue;

      for (let f = 1; f + 1 < poly.length; f++) {
        const va = poly[0], vb = poly[f], vc = poly[f + 1];
        const z0 = va.zd, z1 = vb.zd, z2 = vc.zd;
        const u0 = intr.cx + (va.xc / z0) * intr.fx, v0 = intr.cy - (va.yc / z0) * intr.fy;
        const u1 = intr.cx + (vb.xc / z1) * intr.fx, v1 = intr.cy - (vb.yc / z1) * intr.fy;
        const u2 = intr.cx + (vc.xc / z2) * intr.fx, v2 = intr.cy - (vc.yc / z2) * intr.fy;

        const area = (u1 - u0) * (v2 - v0) - (v1 - v0) * (u2 - u0);
        if (Math.abs(area) < 1e-4) continue;

        const minX = Math.max(0, Math.floor(Math.min(u0, u1, u2)));
        const maxX = Math.min(width - 1, Math.ceil(Math.max(u0, u1, u2)));
        const minY = Math.max(0, Math.floor(Math.min(v0, v1, v2)));
        const maxY = Math.min(height - 1, Math.ceil(Math.max(v0, v1, v2)));
        if (minX > maxX || minY > maxY) continue;

        const invArea = 1.0 / area;
        const iz0 = 1.0 / z0, iz1 = 1.0 / z1, iz2 = 1.0 / z2;

        for (let py = minY; py <= maxY; py++) {
          const sy = py + 0.5;
          for (let px = minX; px <= maxX; px++) {
            const sx = px + 0.5;
            const w0 = ((u1 - sx) * (v2 - sy) - (v1 - sy) * (u2 - sx)) * invArea;
            const w1 = ((u2 - sx) * (v0 - sy) - (v2 - sy) * (u0 - sx)) * invArea;
            const w2 = 1.0 - w0 - w1;
            if (w0 < -1e-4 || w1 < -1e-4 || w2 < -1e-4) continue;

            const invZ = w0 * iz0 + w1 * iz1 + w2 * iz2;
            const z = 1.0 / invZ;
            const pIdx = py * width + px;
            if (z >= zBuf[pIdx]) continue;
            zBuf[pIdx] = z;
            depthMeters[pIdx] = Math.min(45.0, z);
            validMask[pIdx] = 1;

            const b0 = w0 * iz0 * z, b1 = w1 * iz1 * z, b2 = w2 * iz2 * z;
            let wnx = b0 * va.nx + b1 * vb.nx + b2 * vc.nx;
            let wny = b0 * va.ny + b1 * vb.ny + b2 * vc.ny;
            let wnz = b0 * va.nz + b1 * vb.nz + b2 * vc.nz;
            const nl = Math.hypot(wnx, wny, wnz) || 1;
            wnx /= nl; wny /= nl; wnz /= nl;

            const rvx = b0 * va.xc + b1 * vb.xc + b2 * vc.xc;
            const rvy = b0 * va.yc + b1 * vb.yc + b2 * vc.yc;
            let cnx = wnx * rx + wny * ry + wnz * rz;
            let cny = wnx * ux + wny * uy + wnz * uz;
            let cnz = -(wnx * fx + wny * fy + wnz * fz);
            // Orient double-sided faces toward the pixel ray (rvx, rvy, -z) -> camera origin
            if (cnx * rvx + cny * rvy - cnz * z > 0) {
              cnx = -cnx; cny = -cny; cnz = -cnz;
            }
            camNormalsRgba[pIdx * 4] = Math.max(0, Math.min(255, Math.round((1.0 - cnx) * 0.5 * 255)));
            camNormalsRgba[pIdx * 4 + 1] = Math.max(0, Math.min(255, Math.round((1.0 + cny) * 0.5 * 255)));
            camNormalsRgba[pIdx * 4 + 2] = Math.max(0, Math.min(255, Math.round((1.0 + cnz) * 0.5 * 255)));
            camNormalsRgba[pIdx * 4 + 3] = 255;
          }
        }
      }
    }
  }

  return { depthMeters, camNormalsRgba, validMask };
}

function downsampleAtlasPreview(tex: DecodedTex, outW = 512, outH = 512): Uint8Array {
  const out = new Uint8Array(outW * outH * 4);
  for (let y = 0; y < outH; y++) {
    const sy = Math.min(tex.height - 1, Math.floor((y / outH) * tex.height));
    for (let x = 0; x < outW; x++) {
      const sx = Math.min(tex.width - 1, Math.floor((x / outW) * tex.width));
      const sOff = (sy * tex.width + sx) * 4;
      const dOff = (y * outW + x) * 4;
      out[dOff] = tex.rgba[sOff];
      out[dOff + 1] = tex.rgba[sOff + 1];
      out[dOff + 2] = tex.rgba[sOff + 2];
      out[dOff + 3] = 255;
    }
  }
  return out;
}

async function bakeScene(jolt: JolteonWasmRuntime, spec: BakedSceneSpec) {
  const t0 = performance.now();
  const outDir = path.join(ROOT, 'public', 'nanobanana3', spec.id);
  await fs.rm(outDir, { recursive: true, force: true }).catch(() => {});
  await fs.mkdir(outDir, { recursive: true });

  const glbBytes = new Uint8Array(await fs.readFile(path.join(ROOT, spec.glbRelPath)));
  await fs.writeFile(path.join(outDir, 'potemkin.glb'), glbBytes);

  console.log(`[${spec.id}] Loading ${spec.glbRelPath} into Jolteon WASM & geometry decoder…`);
  jolt.resetAndLoadGlb(glbBytes, spec.id);
  const worldScene = await loadGlbWorldScene(glbBytes);

  const W = 1024, H = 768;
  // 1. Supersampled photorealistic `01 First View` (`photo.png`) + off-axis multi-view fills via Jolteon WASM
  const heroPipe = buildJolteonPipeScript({
    engine: 'fast',
    width: W,
    height: H,
    spp: 6,
    tone: 'agx',
    envPreset: spec.envPreset,
    sunAzDeg: spec.sunAzDeg,
    sunElDeg: spec.sunElDeg,
    camThreePos: spec.cameras.hero.pos,
    camThreeTarget: spec.cameras.hero.target,
    fovYDeg: spec.cameras.hero.fovYDeg,
    keyLightThreePos: spec.orbPos,
    keyLightPower: 95,
    framing: 'walkthrough',
    strict: true,
  });
  const heroJolt = jolt.renderAndExport(heroPipe, 'png', false);

  const leftPipe = buildJolteonPipeScript({
    engine: 'fast',
    width: 640,
    height: 480,
    spp: 4,
    tone: 'agx',
    envPreset: spec.envPreset,
    sunAzDeg: spec.sunAzDeg,
    sunElDeg: spec.sunElDeg,
    camThreePos: spec.cameras.left.pos,
    camThreeTarget: spec.cameras.left.target,
    fovYDeg: spec.cameras.left.fovYDeg,
    keyLightThreePos: spec.orbPos,
    keyLightPower: 95,
    framing: 'walkthrough',
    strict: true,
  });
  const leftJolt = jolt.renderAndExport(leftPipe, 'png', false);

  const rightPipe = buildJolteonPipeScript({
    engine: 'fast',
    width: 640,
    height: 480,
    spp: 4,
    tone: 'agx',
    envPreset: spec.envPreset,
    sunAzDeg: spec.sunAzDeg,
    sunElDeg: spec.sunElDeg,
    camThreePos: spec.cameras.right.pos,
    camThreeTarget: spec.cameras.right.target,
    fovYDeg: spec.cameras.right.fovYDeg,
    keyLightThreePos: spec.orbPos,
    keyLightPower: 95,
    framing: 'walkthrough',
    strict: true,
  });
  const rightJolt = jolt.renderAndExport(rightPipe, 'png', false);

  // 2. Pixel-aligned `02 Metric Depth` (Hilbert RGB) + `03 Surface Normals` (9-Anchor OpenGL RGB)
  const exact = renderExactDepthAndNormals(
    worldScene,
    spec.cameras.hero.pos,
    spec.cameras.hero.target,
    spec.cameras.hero.fovYDeg,
    W,
    H,
  );
  const hilbertRgba = encodeHilbertDepthRgb(exact.depthMeters);
  const depthPng = encodePngRgba(hilbertRgba, W, H);
  const normPng = encodePngRgba(exact.camNormalsRgba, W, H);

  const atlasPreviewRgba = downsampleAtlasPreview(worldScene.textures[0], 512, 512);
  const atlasPreviewPng = encodePngRgba(atlasPreviewRgba, 512, 512);

  await Promise.all([
    fs.writeFile(path.join(outDir, 'photo.png'), heroJolt.pngBytes),
    fs.writeFile(path.join(outDir, 'depth_hilbert.png'), depthPng),
    fs.writeFile(path.join(outDir, 'normals_rgb.png'), normPng),
    fs.writeFile(path.join(outDir, 'view_left.png'), leftJolt.pngBytes),
    fs.writeFile(path.join(outDir, 'view_right.png'), rightJolt.pngBytes),
    fs.writeFile(path.join(outDir, 'atlas_preview.png'), atlasPreviewPng),
  ]);

  const decDepth = decodeHilbertDepth(hilbertRgba, W, H, { clipMaxM: 45.0 });
  const decNorm = decodeSurfaceNormals(exact.camNormalsRgba, W, H, 'opengl');
  const elapsed = Math.round(performance.now() - t0);

  const manifest = {
    id: spec.id,
    title: spec.title,
    subtitle: spec.subtitle,
    sceneBrief: spec.sceneBrief,
    createdAt: new Date().toISOString(),
    fovYDeg: spec.cameras.hero.fovYDeg,
    pointCloudGridW: 288,
    pointCloudGridH: 216,
    photoWidth: W,
    photoHeight: H,
    envPreset: spec.envPreset,
    sunAzDeg: spec.sunAzDeg,
    sunElDeg: spec.sunElDeg,
    orbPos: spec.orbPos,
    cameras: spec.cameras,
    metrics: {
      minDepthMeters: Number(decDepth.minMeters.toFixed(3)),
      p95DepthMeters: Number(decDepth.p95Meters.toFixed(3)),
      maxDepthMeters: Number(decDepth.maxMeters.toFixed(3)),
      normalUnitFrac: Number(decNorm.unitNormFrac.toFixed(4)),
      potemkinTriangles: worldScene.totalTriangles,
      potemkinParts: worldScene.partCount,
      jolteonStrictPass: heroJolt.oracle.strictPass,
      totalElapsedMs: elapsed,
    },
    files: {
      photo: 'photo.png',
      depthHilbert: 'depth_hilbert.png',
      normalsRgb: 'normals_rgb.png',
      viewLeft: 'view_left.png',
      viewRight: 'view_right.png',
      atlasPreview: 'atlas_preview.png',
      potemkinGlb: 'potemkin.glb',
    },
  };

  await fs.writeFile(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(
    `[${spec.id}] Baked in ${(elapsed / 1000).toFixed(2)}s -> ${worldScene.totalTriangles} tris, ${worldScene.partCount} parts, Jolteon strict=${heroJolt.oracle.strictPass ? 'PASS' : 'WARN'}`,
  );
  return manifest;
}

async function main() {
  const publicBase = path.join(ROOT, 'public', 'nanobanana3');
  // Remove legacy loft & depth-proxy bundles
  await fs.rm(path.join(publicBase, 'new_york_loft'), { recursive: true, force: true }).catch(() => {});
  await fs.rm(path.join(publicBase, 'luxor_colonnade'), { recursive: true, force: true }).catch(() => {});

  const wasmBytes = await fs.readFile(path.join(publicBase, 'weights', 'jolteon_wasm.wasm'));
  const jolt = await JolteonWasmRuntime.createFromBytes(wasmBytes);

  const mSento = await bakeScene(jolt, {
    id: 'sento_bathhouse',
    title: 'Kyoto Sento Bathhouse',
    subtitle: '33-part watertight bathhouse hall · Mount Fuji mural · lantern skylight',
    sceneBrief:
      'Traditional Japanese sento bathhouse hall with glazed ceramic floor & columns, washing Mirrors & yellow hinoki-style bowls, cypress cold plunge tub, herbal baths, glowing glass globe lamps, and a panoramic Mount Fuji mural.',
    glbRelPath: 'src/assets/sento-floor/hall.glb',
    envPreset: 'arch_overcast',
    sunAzDeg: 34,
    sunElDeg: 46,
    orbPos: [0.35, 1.55, -1.25],
    cameras: {
      hero: { pos: [2.35, 1.68, 3.65], target: [-0.55, 1.45, -3.50], fovYDeg: 54 },
      left: { pos: [-2.45, 1.62, 3.15], target: [0.65, 1.42, -3.40], fovYDeg: 54 },
      right: { pos: [4.35, 1.72, 1.35], target: [-1.10, 1.35, -3.35], fovYDeg: 54 },
      walk: { pos: [0.35, 1.55, -0.45], target: [0.15, 1.55, -4.35], fovYDeg: 54 },
    },
  });

  const mLuxor = await bakeScene(jolt, {
    id: 'luxor_temple',
    title: 'Luxor Hypostyle Hall',
    subtitle: '4-page 2K PBR carved sandstone colonnade · inner sanctuary portal',
    sceneBrief:
      'Monumental carved Egyptian sandstone papyrus columns flanking a sunlit stone courtyard aisle leading toward an inner temple sanctuary portal under warm desert skylight.',
    glbRelPath: 'deploy/luxor/level_2k.glb',
    envPreset: 'golden_hour_sky',
    sunAzDeg: 42,
    sunElDeg: 48,
    orbPos: [-0.65, 2.15, -9.20],
    cameras: {
      hero: { pos: [1.20, 1.90, -3.50], target: [-2.50, 3.80, -14.00], fovYDeg: 54 },
      left: { pos: [-1.15, 1.85, -3.80], target: [-1.80, 3.60, -14.20], fovYDeg: 54 },
      right: { pos: [2.35, 1.95, -4.40], target: [-2.90, 3.65, -14.00], fovYDeg: 54 },
      walk: { pos: [-0.35, 1.85, -8.20], target: [-2.40, 3.50, -16.50], fovYDeg: 54 },
    },
  });

  await fs.writeFile(
    path.join(publicBase, 'scenes.json'),
    JSON.stringify(
      {
        scenes: [mSento, mLuxor].map((m) => ({
          id: m.id,
          title: m.title,
          subtitle: m.subtitle,
          metrics: m.metrics,
        })),
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
