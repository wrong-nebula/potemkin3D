// SPDX-License-Identifier: Apache-2.0
// Nano Banana 3 -> Point Cloud -> Screened-Poisson 2.5D Mesh -> Full Potemkin 3D Multi-View Reconstructor.

export interface CameraIntrinsics {
  width: number;
  height: number;
  fovYDeg: number;
  fx: number;
  fy: number;
  cx: number;
  cy: number;
}

export function makeIntrinsics(width: number, height: number, fovYDeg = 52): CameraIntrinsics {
  const fovRad = (fovYDeg * Math.PI) / 180;
  const fy = (height * 0.5) / Math.tan(fovRad * 0.5);
  const fx = fy;
  return {
    width,
    height,
    fovYDeg,
    fx,
    fy,
    cx: (width - 1) * 0.5,
    cy: (height - 1) * 0.5,
  };
}

export interface CameraPose {
  /** Camera position in OpenGL world space (+X right, +Y up, -Z forward from hero camera at origin). */
  pos: [number, number, number];
  /** Look-at target in OpenGL world space. */
  target: [number, number, number];
  fovYDeg: number;
}

export interface IntegrateOptions {
  gridW?: number;
  gridH?: number;
  fovYDeg?: number;
  /** Weight on log(Z0) metric anchor vs normal gradients. */
  lambdaDepth?: number;
  /** Log-depth edge-stopping sigma across depth discontinuities. */
  edgeSigmaLogZ?: number;
  iterations?: number;
  minDepthM?: number;
  maxDepthM?: number;
}

export interface IntegratedGrid {
  gridW: number;
  gridH: number;
  intr: CameraIntrinsics;
  rawDepth: Float32Array;
  refinedDepth: Float32Array;
  normals: Float32Array;
  photoRgba: Uint8Array;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Edge-aware resampling from full-res maps onto (gridW, gridH) without flying-pixel silhouette blur. */
export function resamplePerceptionToGrid(
  photoRgba: Uint8Array | Uint8ClampedArray,
  photoW: number,
  photoH: number,
  depthMeters: Float32Array,
  depthW: number,
  depthH: number,
  normalsGl: Float32Array,
  normW: number,
  normH: number,
  gridW: number,
  gridH: number,
  fovYDeg = 52,
  minDepthM = 0.35,
  maxDepthM = 45.0,
): Omit<IntegratedGrid, 'refinedDepth'> {
  const n = gridW * gridH;
  const rawDepth = new Float32Array(n);
  const normals = new Float32Array(n * 3);
  const outRgba = new Uint8Array(n * 4);
  const pStride = photoRgba.length === photoW * photoH * 3 ? 3 : 4;

  for (let gy = 0; gy < gridH; gy++) {
    const vNorm = gridH > 1 ? gy / (gridH - 1) : 0.5;
    const py = clamp(Math.round(vNorm * (photoH - 1)), 0, photoH - 1);
    const dy = clamp(Math.round(vNorm * (depthH - 1)), 0, depthH - 1);
    const ny = clamp(Math.round(vNorm * (normH - 1)), 0, normH - 1);

    for (let gx = 0; gx < gridW; gx++) {
      const uNorm = gridW > 1 ? gx / (gridW - 1) : 0.5;
      const px = clamp(Math.round(uNorm * (photoW - 1)), 0, photoW - 1);
      const dx = clamp(Math.round(uNorm * (depthW - 1)), 0, depthW - 1);
      const nx = clamp(Math.round(uNorm * (normW - 1)), 0, normW - 1);

      const gIdx = gy * gridW + gx;

      // 3x3 median on depth avoids single-pixel Hilbert decoding spikes at silhouettes
      const dSamples: number[] = [];
      for (let oy = -1; oy <= 1; oy++) {
        const sy = clamp(dy + oy, 0, depthH - 1);
        for (let ox = -1; ox <= 1; ox++) {
          const sx = clamp(dx + ox, 0, depthW - 1);
          dSamples.push(depthMeters[sy * depthW + sx]);
        }
      }
      dSamples.sort((a, b) => a - b);
      rawDepth[gIdx] = clamp(dSamples[4], minDepthM, maxDepthM);

      const nOff = (ny * normW + nx) * 3;
      normals[gIdx * 3] = normalsGl[nOff];
      normals[gIdx * 3 + 1] = normalsGl[nOff + 1];
      normals[gIdx * 3 + 2] = normalsGl[nOff + 2];

      const pOff = (py * photoW + px) * pStride;
      outRgba[gIdx * 4] = photoRgba[pOff];
      outRgba[gIdx * 4 + 1] = photoRgba[pOff + 1];
      outRgba[gIdx * 4 + 2] = photoRgba[pOff + 2];
      outRgba[gIdx * 4 + 3] = pStride === 4 ? photoRgba[pOff + 3] : 255;
    }
  }

  return {
    gridW,
    gridH,
    intr: makeIntrinsics(gridW, gridH, fovYDeg),
    rawDepth,
    normals,
    photoRgba: outRgba,
  };
}

/**
 * Bilateral Screened-Poisson Normal-Depth Integration in log-depth space.
 * Fuses Nano Banana 3's calibrated metric depth Z0 with camera-space surface normals n = (nx, ny, nz)
 * while decoupling across depth discontinuities so foreground occluders keep razor-sharp silhouettes.
 */
export function integrateNormalDepth(
  photoRgba: Uint8Array | Uint8ClampedArray,
  photoW: number,
  photoH: number,
  depthMeters: Float32Array,
  depthW: number,
  depthH: number,
  normalsGl: Float32Array,
  normW: number,
  normH: number,
  opts: IntegrateOptions = {},
): IntegratedGrid {
  const gridW = opts.gridW ?? 288;
  const gridH = opts.gridH ?? 216;
  const fovYDeg = opts.fovYDeg ?? 52;
  const lambdaDepth = opts.lambdaDepth ?? 0.24;
  const edgeSigma = opts.edgeSigmaLogZ ?? 0.06;
  const iterations = opts.iterations ?? 64;
  const minDepthM = opts.minDepthM ?? 0.35;
  const maxDepthM = opts.maxDepthM ?? 45.0;

  const base = resamplePerceptionToGrid(
    photoRgba, photoW, photoH,
    depthMeters, depthW, depthH,
    normalsGl, normW, normH,
    gridW, gridH, fovYDeg, minDepthM, maxDepthM,
  );
  const { intr, rawDepth, normals } = base;
  const n = gridW * gridH;

  const logZ0 = new Float32Array(n);
  const logZ = new Float32Array(n);
  const gxTarget = new Float32Array(n); // d(log Z)/du at pixel p
  const gyTarget = new Float32Array(n); // d(log Z)/dv at pixel p

  for (let y = 0; y < gridH; y++) {
    const yn = -(y - intr.cy) / intr.fy;
    for (let x = 0; x < gridW; x++) {
      const xn = (x - intr.cx) / intr.fx;
      const i = y * gridW + x;
      const lz = Math.log(rawDepth[i]);
      logZ0[i] = lz;
      logZ[i] = lz;

      const nx = normals[i * 3];
      const ny = normals[i * 3 + 1];
      const nz = normals[i * 3 + 2];
      // Perspective plane equation: P = Z * (xn, yn, -1), n . dP/du = 0, n . dP/dv = 0
      const denom = Math.max(0.24, nz - nx * xn - ny * yn);
      gxTarget[i] = clamp(nx / (intr.fx * denom), -0.16, 0.16);
      gyTarget[i] = clamp(-ny / (intr.fy * denom), -0.16, 0.16);
    }
  }

  // Precompute horizontal & vertical bilateral edge weights + half-edge target differences
  const wH = new Float32Array(n); // edge (x, y) -> (x+1, y)
  const dH = new Float32Array(n);
  const wV = new Float32Array(n); // edge (x, y) -> (x, y+1)
  const dV = new Float32Array(n);
  const inv2Sig2 = 1.0 / (2.0 * edgeSigma * edgeSigma);

  for (let y = 0; y < gridH; y++) {
    for (let x = 0; x < gridW; x++) {
      const i = y * gridW + x;
      if (x + 1 < gridW) {
        const j = i + 1;
        const diff = logZ0[j] - logZ0[i];
        const nDot = Math.max(0,
          normals[i * 3] * normals[j * 3] +
          normals[i * 3 + 1] * normals[j * 3 + 1] +
          normals[i * 3 + 2] * normals[j * 3 + 2],
        );
        wH[i] = Math.exp(-diff * diff * inv2Sig2) * (0.25 + 0.75 * nDot);
        dH[i] = 0.5 * (gxTarget[i] + gxTarget[j]);
      }
      if (y + 1 < gridH) {
        const j = i + gridW;
        const diff = logZ0[j] - logZ0[i];
        const nDot = Math.max(0,
          normals[i * 3] * normals[j * 3] +
          normals[i * 3 + 1] * normals[j * 3 + 1] +
          normals[i * 3 + 2] * normals[j * 3 + 2],
        );
        wV[i] = Math.exp(-diff * diff * inv2Sig2) * (0.25 + 0.75 * nDot);
        dV[i] = 0.5 * (gyTarget[i] + gyTarget[j]);
      }
    }
  }

  // Red-Black SOR solver
  const omega = 1.68;
  for (let iter = 0; iter < iterations; iter++) {
    for (let color = 0; color < 2; color++) {
      for (let y = 0; y < gridH; y++) {
        const xStart = (y + color) & 1;
        for (let x = xStart; x < gridW; x += 2) {
          const i = y * gridW + x;
          let sumW = lambdaDepth;
          let rhs = lambdaDepth * logZ0[i];

          if (x > 0) {
            const w = wH[i - 1];
            sumW += w;
            rhs += w * (logZ[i - 1] + dH[i - 1]);
          }
          if (x + 1 < gridW) {
            const w = wH[i];
            sumW += w;
            rhs += w * (logZ[i + 1] - dH[i]);
          }
          if (y > 0) {
            const w = wV[i - gridW];
            sumW += w;
            rhs += w * (logZ[i - gridW] + dV[i - gridW]);
          }
          if (y + 1 < gridH) {
            const w = wV[i];
            sumW += w;
            rhs += w * (logZ[i + gridW] - dV[i]);
          }

          const target = rhs / sumW;
          logZ[i] = logZ[i] + omega * (target - logZ[i]);
        }
      }
    }
  }

  const refinedDepth = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    refinedDepth[i] = clamp(Math.exp(logZ[i]), minDepthM, maxDepthM);
  }

  return { ...base, refinedDepth };
}

export function unprojectPixel(u: number, v: number, z: number, intr: CameraIntrinsics): [number, number, number] {
  const x = ((u - intr.cx) / intr.fx) * z;
  const y = -((v - intr.cy) / intr.fy) * z;
  return [x, y, -z];
}

export interface PointCloudGeometryData {
  positions: Float32Array;
  colors: Float32Array;
  normals: Float32Array;
  depths: Float32Array;
  count: number;
}

export function buildPointCloudData(grid: IntegratedGrid, useRefined = true): PointCloudGeometryData {
  const { gridW, gridH, intr, rawDepth, refinedDepth, normals, photoRgba } = grid;
  const depth = useRefined ? refinedDepth : rawDepth;
  const count = gridW * gridH;
  const positions = new Float32Array(count * 3);
  const colors = new Float32Array(count * 3);
  const outNormals = new Float32Array(count * 3);
  const depths = new Float32Array(count);

  for (let y = 0; y < gridH; y++) {
    for (let x = 0; x < gridW; x++) {
      const i = y * gridW + x;
      const z = depth[i];
      const [px, py, pz] = unprojectPixel(x, y, z, intr);
      positions[i * 3] = px;
      positions[i * 3 + 1] = py;
      positions[i * 3 + 2] = pz;

      colors[i * 3] = photoRgba[i * 4] / 255.0;
      colors[i * 3 + 1] = photoRgba[i * 4 + 1] / 255.0;
      colors[i * 3 + 2] = photoRgba[i * 4 + 2] / 255.0;

      outNormals[i * 3] = normals[i * 3];
      outNormals[i * 3 + 1] = normals[i * 3 + 1];
      outNormals[i * 3 + 2] = normals[i * 3 + 2];
      depths[i] = z;
    }
  }
  return { positions, colors, normals: outNormals, depths, count };
}

export interface MeshPartData {
  name: string;
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  indices: Uint32Array;
}

function computeSmoothNormals(positions: Float32Array, indices: Uint32Array, fallbackNormals?: Float32Array): Float32Array {
  const vCount = positions.length / 3;
  const normals = new Float32Array(positions.length);
  for (let t = 0; t < indices.length; t += 3) {
    const i0 = indices[t] * 3;
    const i1 = indices[t + 1] * 3;
    const i2 = indices[t + 2] * 3;
    const ax = positions[i1] - positions[i0], ay = positions[i1 + 1] - positions[i0 + 1], az = positions[i1 + 2] - positions[i0 + 2];
    const bx = positions[i2] - positions[i0], by = positions[i2 + 1] - positions[i0 + 1], bz = positions[i2 + 2] - positions[i0 + 2];
    const nx = ay * bz - az * by;
    const ny = az * bx - ax * bz;
    const nz = ax * by - ay * bx;
    normals[i0] += nx; normals[i0 + 1] += ny; normals[i0 + 2] += nz;
    normals[i1] += nx; normals[i1 + 1] += ny; normals[i1 + 2] += nz;
    normals[i2] += nx; normals[i2 + 1] += ny; normals[i2 + 2] += nz;
  }
  for (let v = 0; v < vCount; v++) {
    const o = v * 3;
    let nx = normals[o], ny = normals[o + 1], nz = normals[o + 2];
    const len = Math.hypot(nx, ny, nz);
    if (len > 1e-8) {
      nx /= len; ny /= len; nz /= len;
      if (fallbackNormals) {
        // Blend geometric integrated normal with Nano Banana 3 high-frequency normal
        const fnx = fallbackNormals[o], fny = fallbackNormals[o + 1], fnz = fallbackNormals[o + 2];
        const dot = nx * fnx + ny * fny + nz * fnz;
        if (dot > 0.2) {
          nx = nx * 0.55 + fnx * 0.45;
          ny = ny * 0.55 + fny * 0.45;
          nz = nz * 0.55 + fnz * 0.45;
          const l2 = Math.hypot(nx, ny, nz) || 1;
          nx /= l2; ny /= l2; nz /= l2;
        }
      }
      normals[o] = nx; normals[o + 1] = ny; normals[o + 2] = nz;
    } else if (fallbackNormals) {
      normals[o] = fallbackNormals[o];
      normals[o + 1] = fallbackNormals[o + 1];
      normals[o + 2] = fallbackNormals[o + 2];
    } else {
      normals[o] = 0; normals[o + 1] = 0; normals[o + 2] = 1;
    }
  }
  return normals;
}

/**
 * Stage 04 (`nanobanana-3-test` video baseline): Single-view normal-refined 2.5D triangle mesh.
 * Tears triangles across depth jumps > tearRelJump so silhouette edges don't rubber-sheet,
 * exposing the classic 2.5D black disocclusion gaps behind foreground columns when orbited.
 */
export function build25DVideoMesh(grid: IntegratedGrid, tearRelJump = 0.085): MeshPartData {
  const { gridW, gridH, intr, refinedDepth, normals } = grid;
  const vCount = gridW * gridH;
  const positions = new Float32Array(vCount * 3);
  const uvs = new Float32Array(vCount * 2);

  for (let y = 0; y < gridH; y++) {
    for (let x = 0; x < gridW; x++) {
      const i = y * gridW + x;
      const [px, py, pz] = unprojectPixel(x, y, refinedDepth[i], intr);
      positions[i * 3] = px;
      positions[i * 3 + 1] = py;
      positions[i * 3 + 2] = pz;
      uvs[i * 2] = gridW > 1 ? x / (gridW - 1) : 0.5;
      uvs[i * 2 + 1] = gridH > 1 ? 1.0 - y / (gridH - 1) : 0.5;
    }
  }

  const tris: number[] = [];
  for (let y = 0; y + 1 < gridH; y++) {
    for (let x = 0; x + 1 < gridW; x++) {
      const i00 = y * gridW + x;
      const i10 = i00 + 1;
      const i01 = i00 + gridW;
      const i11 = i01 + 1;

      const z00 = refinedDepth[i00], z10 = refinedDepth[i10], z01 = refinedDepth[i01], z11 = refinedDepth[i11];

      const minA = Math.min(z00, z01, z10);
      const maxA = Math.max(z00, z01, z10);
      if ((maxA - minA) / Math.max(0.1, minA) <= tearRelJump) {
        // CCW in OpenGL (+X right, +Y up, -Z forward): (0,0) top-left -> (0,1) bottom-left -> (1,0) top-right
        tris.push(i00, i01, i10);
      }

      const minB = Math.min(z10, z01, z11);
      const maxB = Math.max(z10, z01, z11);
      if ((maxB - minB) / Math.max(0.1, minB) <= tearRelJump) {
        tris.push(i10, i01, i11);
      }
    }
  }

  const indices = new Uint32Array(tris);
  const smoothNormals = computeSmoothNormals(positions, indices, normals);
  return { name: 'shell_25d', positions, normals: smoothNormals, uvs, indices };
}

export interface ForegroundDecomposition {
  fgMask: Uint8Array;
  bgDepth: Float32Array;
  bgNormals: Float32Array;
  fgFraction: number;
}

/**
 * Separates foreground occluders (columns, pillars, lanterns, gate posts, props) from the enclosing
 * room/street background envelope, then harmonically inpaints the occluded background depth & normals
 * behind every foreground structure.
 */
export function decomposeForegroundBackground(
  grid: IntegratedGrid,
  jumpRatio = 1.11,
  searchRadiusFrac = 0.14,
): ForegroundDecomposition {
  const { gridW, gridH, refinedDepth, normals } = grid;
  const n = gridW * gridH;
  const fgMask = new Uint8Array(n);
  const rad = Math.max(4, Math.round(gridW * searchRadiusFrac));

  // A pixel is a foreground occluder if BOTH left and right (or up and down) scans within `rad`
  // hit significantly deeper background surfaces, OR if it sits on a sharp protruding depth island.
  for (let y = 0; y < gridH; y++) {
    for (let x = 0; x < gridW; x++) {
      const i = y * gridW + x;
      const z = refinedDepth[i];
      let deeperLeft = false, deeperRight = false, deeperUp = false, deeperDown = false;

      for (let d = 1; d <= rad; d++) {
        if (x - d >= 0 && refinedDepth[i - d] > z * jumpRatio) deeperLeft = true;
        if (x + d < gridW && refinedDepth[i + d] > z * jumpRatio) deeperRight = true;
        if (y - d >= 0 && refinedDepth[(y - d) * gridW + x] > z * jumpRatio) deeperUp = true;
        if (y + d < gridH && refinedDepth[(y + d) * gridW + x] > z * jumpRatio) deeperDown = true;
      }

      if ((deeperLeft && deeperRight) || (deeperUp && deeperDown) || ((deeperLeft || deeperRight) && (deeperUp || deeperDown))) {
        fgMask[i] = 1;
      }
    }
  }

  // Dilate fgMask by 2 pixels so silhouette transition fringes belong cleanly to the foreground layer
  let curMask = fgMask;
  for (let pass = 0; pass < 2; pass++) {
    const next = new Uint8Array(curMask);
    for (let y = 1; y + 1 < gridH; y++) {
      for (let x = 1; x + 1 < gridW; x++) {
        const i = y * gridW + x;
        if (curMask[i] || curMask[i - 1] || curMask[i + 1] || curMask[i - gridW] || curMask[i + gridW]) {
          // Only dilate onto pixels that aren't already the deep background
          const minNb = Math.min(
            refinedDepth[i],
            refinedDepth[i - 1],
            refinedDepth[i + 1],
            refinedDepth[i - gridW],
            refinedDepth[i + gridW],
          );
          if (refinedDepth[i] <= minNb * 1.15) next[i] = 1;
        }
      }
    }
    curMask = next;
  }

  // Harmonic Dirichlet solve for log(bgDepth) and bgNormals inside curMask === 1
  const logBg = new Float32Array(n);
  const bgNormals = new Float32Array(normals);

  // Initialize occluded pixels from nearest non-occluded horizontal/vertical background neighbor
  for (let y = 0; y < gridH; y++) {
    for (let x = 0; x < gridW; x++) {
      const i = y * gridW + x;
      if (!curMask[i]) {
        logBg[i] = Math.log(refinedDepth[i]);
        continue;
      }
      let wSum = 0;
      let lzSum = 0;
      let nxSum = 0, nySum = 0, nzSum = 0;
      const dirs: [number, number][] = [[-1, 0], [1, 0], [0, -1], [0, 1]];
      for (const [dx, dy] of dirs) {
        for (let step = 1; step < Math.max(gridW, gridH); step++) {
          const sx = x + dx * step, sy = y + dy * step;
          if (sx < 0 || sx >= gridW || sy < 0 || sy >= gridH) break;
          const si = sy * gridW + sx;
          if (!curMask[si]) {
            const w = 1.0 / (step + 0.5);
            wSum += w;
            lzSum += w * Math.log(refinedDepth[si]);
            nxSum += w * normals[si * 3];
            nySum += w * normals[si * 3 + 1];
            nzSum += w * normals[si * 3 + 2];
            break;
          }
        }
      }
      if (wSum > 0) {
        logBg[i] = Math.max(Math.log(refinedDepth[i] * 1.04), lzSum / wSum);
        const nl = Math.hypot(nxSum, nySum, nzSum) || 1;
        bgNormals[i * 3] = nxSum / nl;
        bgNormals[i * 3 + 1] = nySum / nl;
        bgNormals[i * 3 + 2] = nzSum / nl;
      } else {
        logBg[i] = Math.log(refinedDepth[i] * 1.15);
      }
    }
  }

  // Smooth harmonic relaxation over occluded domain
  for (let iter = 0; iter < 80; iter++) {
    for (let color = 0; color < 2; color++) {
      for (let y = 0; y < gridH; y++) {
        for (let x = (y + color) & 1; x < gridW; x += 2) {
          const i = y * gridW + x;
          if (!curMask[i]) continue;
          let cnt = 0, s = 0, snx = 0, sny = 0, snz = 0;
          if (x > 0) { cnt++; s += logBg[i - 1]; snx += bgNormals[(i - 1) * 3]; sny += bgNormals[(i - 1) * 3 + 1]; snz += bgNormals[(i - 1) * 3 + 2]; }
          if (x + 1 < gridW) { cnt++; s += logBg[i + 1]; snx += bgNormals[(i + 1) * 3]; sny += bgNormals[(i + 1) * 3 + 1]; snz += bgNormals[(i + 1) * 3 + 2]; }
          if (y > 0) { cnt++; s += logBg[i - gridW]; snx += bgNormals[(i - gridW) * 3]; sny += bgNormals[(i - gridW) * 3 + 1]; snz += bgNormals[(i - gridW) * 3 + 2]; }
          if (y + 1 < gridH) { cnt++; s += logBg[i + gridW]; snx += bgNormals[(i + gridW) * 3]; sny += bgNormals[(i + gridW) * 3 + 1]; snz += bgNormals[(i + gridW) * 3 + 2]; }
          if (cnt > 0) {
            const nextLz = s / cnt;
            logBg[i] = Math.max(Math.log(refinedDepth[i] * 1.02), logBg[i] + 1.55 * (nextLz - logBg[i]));
            const nl = Math.hypot(snx, sny, snz) || 1;
            bgNormals[i * 3] = snx / nl;
            bgNormals[i * 3 + 1] = sny / nl;
            bgNormals[i * 3 + 2] = snz / nl;
          }
        }
      }
    }
  }

  const bgDepth = new Float32Array(n);
  let fgCount = 0;
  for (let i = 0; i < n; i++) {
    bgDepth[i] = Math.exp(logBg[i]);
    if (curMask[i]) fgCount++;
  }

  return {
    fgMask: curMask,
    bgDepth,
    bgNormals,
    fgFraction: fgCount / Math.max(1, n),
  };
}

export interface FullPotemkinGeometry {
  parts: MeshPartData[];
  decomp: ForegroundDecomposition;
  /** Combined single-mesh view of all parts for SDF AO baking & unified Z-buffer projection. */
  merged: MeshPartData;
}

/**
 * Stage 05 (`Full Potemkin 3D`): Builds a hole-free multi-part 3D architectural scene with non-overlapping
 * 2-chart UV atlas:
 *  - Chart A `u in [0.004, 0.496]`: Continuous completed background envelope (`background_envelope`),
 *    split into architectural semantic sub-parts (floor/ground, ceiling/canopy, walls) for multi-LOD RADIANT GI!
 *  - Chart B `u in [0.504, 0.996]`: Volumetric foreground structures (`foreground_structures`) with
 *    extruded 3D side-wall return bevels and back faces so pillars/posts/lanterns have true 3D thickness!
 */
export function buildFullPotemkinGeometry(grid: IntegratedGrid): FullPotemkinGeometry {
  const decomp = decomposeForegroundBackground(grid);
  const { gridW, gridH, intr, refinedDepth, normals } = grid;
  const { fgMask, bgDepth, bgNormals } = decomp;

  // --- Part Group A: Continuous Completed Background Envelope (split into floor, ceiling, walls for RADIANT GI) ---
  const bgVCount = gridW * gridH;
  const bgPos = new Float32Array(bgVCount * 3);
  const bgUv = new Float32Array(bgVCount * 2);

  for (let y = 0; y < gridH; y++) {
    for (let x = 0; x < gridW; x++) {
      const i = y * gridW + x;
      const [px, py, pz] = unprojectPixel(x, y, bgDepth[i], intr);
      bgPos[i * 3] = px;
      bgPos[i * 3 + 1] = py;
      bgPos[i * 3 + 2] = pz;
      const u01 = gridW > 1 ? x / (gridW - 1) : 0.5;
      const v01 = gridH > 1 ? 1.0 - y / (gridH - 1) : 0.5;
      bgUv[i * 2] = 0.004 + u01 * 0.492;
      bgUv[i * 2 + 1] = 0.004 + v01 * 0.992;
    }
  }

  const floorTris: number[] = [];
  const ceilingTris: number[] = [];
  const wallTris: number[] = [];

  for (let y = 0; y + 1 < gridH; y++) {
    for (let x = 0; x + 1 < gridW; x++) {
      const i00 = y * gridW + x;
      const i10 = i00 + 1;
      const i01 = i00 + gridW;
      const i11 = i01 + 1;

      // Classify quad by average normal Y into floor (+Y > 0.52), ceiling (-Y < -0.52), or walls
      const nyAvg = 0.25 * (
        bgNormals[i00 * 3 + 1] + bgNormals[i10 * 3 + 1] +
        bgNormals[i01 * 3 + 1] + bgNormals[i11 * 3 + 1]
      );
      const bucket = nyAvg > 0.52 ? floorTris : nyAvg < -0.52 ? ceilingTris : wallTris;
      bucket.push(i00, i01, i10, i10, i01, i11);
    }
  }

  const bgFullIdx = new Uint32Array([...floorTris, ...ceilingTris, ...wallTris]);
  const bgSmoothNormals = computeSmoothNormals(bgPos, bgFullIdx, bgNormals);

  const extractSubPart = (name: string, triList: number[]): MeshPartData | null => {
    if (triList.length === 0) return null;
    const remap = new Int32Array(bgVCount).fill(-1);
    const pOut: number[] = [];
    const nOut: number[] = [];
    const uvOut: number[] = [];
    const idxOut = new Uint32Array(triList.length);
    let nextV = 0;
    for (let k = 0; k < triList.length; k++) {
      const oldV = triList[k];
      let nv = remap[oldV];
      if (nv < 0) {
        nv = nextV++;
        remap[oldV] = nv;
        pOut.push(bgPos[oldV * 3], bgPos[oldV * 3 + 1], bgPos[oldV * 3 + 2]);
        nOut.push(bgSmoothNormals[oldV * 3], bgSmoothNormals[oldV * 3 + 1], bgSmoothNormals[oldV * 3 + 2]);
        uvOut.push(bgUv[oldV * 2], bgUv[oldV * 2 + 1]);
      }
      idxOut[k] = nv;
    }
    return {
      name,
      positions: new Float32Array(pOut),
      normals: new Float32Array(nOut),
      uvs: new Float32Array(uvOut),
      indices: idxOut,
    };
  };

  const parts: MeshPartData[] = [];
  for (const [nm, tris] of [
    ['bg_floor', floorTris],
    ['bg_walls', wallTris],
    ['bg_ceiling', ceilingTris],
  ] as const) {
    const sub = extractSubPart(nm, tris);
    if (sub) parts.push(sub);
  }

  // --- Part B: Volumetric Foreground Structures (Front + 3D Extruded Side Skirts + Back Caps) ---
  const fgFrontRemap = new Int32Array(bgVCount).fill(-1);
  const fgBackRemap = new Int32Array(bgVCount).fill(-1);
  const fgPos: number[] = [];
  const fgNormHint: number[] = [];
  const fgUv: number[] = [];
  const fgTris: number[] = [];

  const computeInwardNudge = (x: number, y: number): [number, number] => {
    const hasL = x > 0 && fgMask[y * gridW + (x - 1)] ? 1 : 0;
    const hasR = x + 1 < gridW && fgMask[y * gridW + (x + 1)] ? 1 : 0;
    const hasU = y > 0 && fgMask[(y - 1) * gridW + x] ? 1 : 0;
    const hasD = y + 1 < gridH && fgMask[(y + 1) * gridW + x] ? 1 : 0;
    return [(hasR - hasL) * 0.65, (hasD - hasU) * 0.65];
  };

  const ensureFgFront = (x: number, y: number): number => {
    const i = y * gridW + x;
    if (fgFrontRemap[i] >= 0) return fgFrontRemap[i];
    const idx = fgPos.length / 3;
    fgFrontRemap[i] = idx;
    const [px, py, pz] = unprojectPixel(x, y, refinedDepth[i], intr);
    fgPos.push(px, py, pz);
    fgNormHint.push(normals[i * 3], normals[i * 3 + 1], normals[i * 3 + 2]);
    const u01 = gridW > 1 ? x / (gridW - 1) : 0.5;
    const v01 = gridH > 1 ? 1.0 - y / (gridH - 1) : 0.5;
    fgUv.push(0.504 + u01 * 0.492, 0.004 + v01 * 0.992);
    return idx;
  };

  const ensureFgBack = (x: number, y: number): number => {
    const i = y * gridW + x;
    if (fgBackRemap[i] >= 0) return fgBackRemap[i];
    const idx = fgPos.length / 3;
    fgBackRemap[i] = idx;
    const zFront = refinedDepth[i];
    const gap = Math.max(0.08, bgDepth[i] - zFront);
    // Physical pillar/beam thickness capped proportionally to depth so foreground columns are solid 3D volumes
    const thickness = Math.min(gap * 0.88, Math.max(0.16, zFront * 0.12));
    const [nxOff, nyOff] = computeInwardNudge(x, y);
    const bx = clamp(x + nxOff, 0, gridW - 1);
    const by = clamp(y + nyOff, 0, gridH - 1);
    const [px, py, pz] = unprojectPixel(bx, by, zFront + thickness, intr);
    fgPos.push(px, py, pz);
    fgNormHint.push(-normals[i * 3], -normals[i * 3 + 1], -normals[i * 3 + 2]);
    const u01 = gridW > 1 ? clamp(x + nxOff * 1.8, 0, gridW - 1) / (gridW - 1) : 0.5;
    const v01 = gridH > 1 ? 1.0 - clamp(y + nyOff * 1.8, 0, gridH - 1) / (gridH - 1) : 0.5;
    fgUv.push(0.504 + u01 * 0.492, 0.004 + v01 * 0.992);
    return idx;
  };

  const fgQuadActive = new Uint8Array((gridW - 1) * (gridH - 1));
  for (let y = 0; y + 1 < gridH; y++) {
    for (let x = 0; x + 1 < gridW; x++) {
      const i00 = y * gridW + x;
      const i10 = i00 + 1;
      const i01 = i00 + gridW;
      const i11 = i01 + 1;
      if (!fgMask[i00] || !fgMask[i10] || !fgMask[i01] || !fgMask[i11]) continue;

      const zMin = Math.min(refinedDepth[i00], refinedDepth[i10], refinedDepth[i01], refinedDepth[i11]);
      const zMax = Math.max(refinedDepth[i00], refinedDepth[i10], refinedDepth[i01], refinedDepth[i11]);
      // Don't bridge two separate foreground pillars at different depths!
      if ((zMax - zMin) / Math.max(0.1, zMin) > 0.10) continue;

      fgQuadActive[y * (gridW - 1) + x] = 1;
      const f00 = ensureFgFront(x, y);
      const f10 = ensureFgFront(x + 1, y);
      const f01 = ensureFgFront(x, y + 1);
      const f11 = ensureFgFront(x + 1, y + 1);
      fgTris.push(f00, f01, f10, f10, f01, f11);

      const b00 = ensureFgBack(x, y);
      const b10 = ensureFgBack(x + 1, y);
      const b01 = ensureFgBack(x, y + 1);
      const b11 = ensureFgBack(x + 1, y + 1);
      // Reverse winding for back face
      fgTris.push(b00, b10, b01, b10, b11, b01);
    }
  }

  // Add tapered 3D side-wall return bevels along every active foreground quad boundary
  const addSideQuad = (ax: number, ay: number, bx: number, by: number, outNx: number, outNy: number) => {
    const fa = ensureFgFront(ax, ay);
    const fb = ensureFgFront(bx, by);
    const ba = ensureFgBack(ax, ay);
    const bb = ensureFgBack(bx, by);

    const base = fgPos.length / 3;
    for (const srcIdx of [fa, fb, ba, bb]) {
      fgPos.push(fgPos[srcIdx * 3], fgPos[srcIdx * 3 + 1], fgPos[srcIdx * 3 + 2]);
      fgNormHint.push(outNx * 0.72, outNy * 0.72, 0.69);
      fgUv.push(fgUv[srcIdx * 2], fgUv[srcIdx * 2 + 1]);
    }
    fgTris.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
  };

  const qw = gridW - 1, qh = gridH - 1;
  for (let y = 0; y < qh; y++) {
    for (let x = 0; x < qw; x++) {
      if (!fgQuadActive[y * qw + x]) continue;
      // Left boundary: outward normal (-1, 0) -> winding (x,y) -> (x,y+1) front-to-back? Check cross product:
      // fa=(x,y,zf), fb=(x,y+1,zf) [down: -Y], ba=(x,y,zb) [back: -Z]. (fb-fa) x (ba-fa) = (0,-1,0) x (0,0,-1) = (+1,0,0) -> inward!
      // So swap (ax,ay) and (bx,by) on right vs left so cross product points OUTWARD!
      if (x === 0 || !fgQuadActive[y * qw + (x - 1)]) {
        addSideQuad(x, y + 1, x, y, -1, 0);
      }
      if (x + 1 === qw || !fgQuadActive[y * qw + (x + 1)]) {
        addSideQuad(x + 1, y, x + 1, y + 1, 1, 0);
      }
      if (y === 0 || !fgQuadActive[(y - 1) * qw + x]) {
        addSideQuad(x, y, x + 1, y, 0, 1);
      }
      if (y + 1 === qh || !fgQuadActive[(y + 1) * qw + x]) {
        addSideQuad(x + 1, y + 1, x, y + 1, 0, -1);
      }
    }
  }

  if (fgTris.length > 0) {
    const fgPosArr = new Float32Array(fgPos);
    const fgIdxArr = new Uint32Array(fgTris);
    const fgNormalsArr = computeSmoothNormals(fgPosArr, fgIdxArr, new Float32Array(fgNormHint));
    parts.push({
      name: 'fg_structures',
      positions: fgPosArr,
      normals: fgNormalsArr,
      uvs: new Float32Array(fgUv),
      indices: fgIdxArr,
    });
  }

  // Merge all parts into one combined MeshPartData for unified Z-buffer projection & Fast-SDF-AO baking
  let totalVerts = 0, totalIdx = 0;
  for (const p of parts) {
    totalVerts += p.positions.length / 3;
    totalIdx += p.indices.length;
  }
  const mPos = new Float32Array(totalVerts * 3);
  const mNorm = new Float32Array(totalVerts * 3);
  const mUv = new Float32Array(totalVerts * 2);
  const mIdx = new Uint32Array(totalIdx);
  let vOff = 0, iOff = 0;
  for (const p of parts) {
    mPos.set(p.positions, vOff * 3);
    mNorm.set(p.normals, vOff * 3);
    mUv.set(p.uvs, vOff * 2);
    for (let k = 0; k < p.indices.length; k++) {
      mIdx[iOff + k] = p.indices[k] + vOff;
    }
    vOff += p.positions.length / 3;
    iOff += p.indices.length;
  }

  return {
    parts,
    decomp,
    merged: { name: 'potemkin_full', positions: mPos, normals: mNorm, uvs: mUv, indices: mIdx },
  };
}

// ---------------------------------------------------------------------------
// Software Camera Matrix, Novel-View Disocclusion Renderer & UV Consolidator
// ---------------------------------------------------------------------------

interface CamBasis {
  pos: [number, number, number];
  right: [number, number, number];
  up: [number, number, number];
  fwd: [number, number, number]; // unit vector in look direction (-Z_cam)
  intr: CameraIntrinsics;
}

function makeCamBasis(pose: CameraPose, width: number, height: number): CamBasis {
  let fx = pose.target[0] - pose.pos[0];
  let fy = pose.target[1] - pose.pos[1];
  let fz = pose.target[2] - pose.pos[2];
  const fl = Math.hypot(fx, fy, fz) || 1;
  fx /= fl; fy /= fl; fz /= fl;

  // right = normalize(fwd x worldUp(0,1,0)) = (-fz, 0, fx)
  let rx = -fz, ry = 0, rz = fx;
  const rl = Math.hypot(rx, ry, rz) || 1;
  rx /= rl; ry /= rl; rz /= rl;

  // up = right x fwd
  const ux = ry * fz - rz * fy;
  const uy = rz * fx - rx * fz;
  const uz = rx * fy - ry * fx;

  return {
    pos: pose.pos,
    right: [rx, ry, rz],
    up: [ux, uy, uz],
    fwd: [fx, fy, fz],
    intr: makeIntrinsics(width, height, pose.fovYDeg),
  };
}

function worldToCam(px: number, py: number, pz: number, cam: CamBasis): [number, number, number] {
  const dx = px - cam.pos[0], dy = py - cam.pos[1], dz = pz - cam.pos[2];
  const xc = dx * cam.right[0] + dy * cam.right[1] + dz * cam.right[2];
  const yc = dx * cam.up[0] + dy * cam.up[1] + dz * cam.up[2];
  const zDepth = dx * cam.fwd[0] + dy * cam.fwd[1] + dz * cam.fwd[2]; // positive forward distance
  return [xc, yc, zDepth];
}

function sampleBilinearRgba(rgba: Uint8Array | Uint8ClampedArray, w: number, h: number, u01: number, v01: number): [number, number, number] {
  const stride = rgba.length === w * h * 3 ? 3 : 4;
  const fx = clamp(u01 * (w - 1), 0, w - 1);
  const fy = clamp(v01 * (h - 1), 0, h - 1);
  const x0 = Math.floor(fx), y0 = Math.floor(fy);
  const x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1);
  const tx = fx - x0, ty = fy - y0;

  const o00 = (y0 * w + x0) * stride;
  const o10 = (y0 * w + x1) * stride;
  const o01 = (y1 * w + x0) * stride;
  const o11 = (y1 * w + x1) * stride;

  const r = (1 - ty) * ((1 - tx) * rgba[o00] + tx * rgba[o10]) + ty * ((1 - tx) * rgba[o01] + tx * rgba[o11]);
  const g = (1 - ty) * ((1 - tx) * rgba[o00 + 1] + tx * rgba[o10 + 1]) + ty * ((1 - tx) * rgba[o01 + 1] + tx * rgba[o11 + 1]);
  const b = (1 - ty) * ((1 - tx) * rgba[o00 + 2] + tx * rgba[o10 + 2]) + ty * ((1 - tx) * rgba[o01 + 2] + tx * rgba[o11 + 2]);
  return [r, g, b];
}

export interface DisocclusionRenderResult {
  width: number;
  height: number;
  /** RGB composite with hero-visible pixels locked and disoccluded pixels harmonically guided (RGBA). */
  compositeRgba: Uint8Array;
  /** Lossless binary PNG mask for `gemini-api image --mask` (white 255 = edit disoccluded, black 0 = preserve hero). */
  maskRgba: Uint8Array;
  /** Depth buffer in camera space (meters) for accurate back-projection. */
  zBuffer: Float32Array;
  disoccludedFraction: number;
}

/**
 * Renders the Full Potemkin 3D mesh from a novel displaced camera pose, identifying every pixel
 * that was occluded in the hero camera (behind pillars/arches or on newly exposed 3D side faces)
 * and outputting both the reprojected guide image and a clean lossless binary `--mask` for Nano Banana 3!
 */
export function renderNovelDisocclusionView(
  mesh: MeshPartData,
  heroPhotoRgba: Uint8Array | Uint8ClampedArray,
  heroPhotoW: number,
  heroPhotoH: number,
  heroGrid: IntegratedGrid,
  novelPose: CameraPose,
  outW: number,
  outH: number,
): DisocclusionRenderResult {
  const heroPose: CameraPose = { pos: [0, 0, 0], target: [0, 0, -4], fovYDeg: heroGrid.intr.fovYDeg };
  const heroCam = makeCamBasis(heroPose, heroGrid.gridW, heroGrid.gridH);
  const cam = makeCamBasis(novelPose, outW, outH);

  const nPx = outW * outH;
  const zBuffer = new Float32Array(nPx).fill(Infinity);
  const hitPos = new Float32Array(nPx * 3);
  const hitNorm = new Float32Array(nPx * 3);
  const hitMask = new Uint8Array(nPx);

  const { positions, normals, indices } = mesh;
  const vCount = positions.length / 3;
  const projU = new Float32Array(vCount);
  const projV = new Float32Array(vCount);
  const projZ = new Float32Array(vCount);

  for (let v = 0; v < vCount; v++) {
    const [xc, yc, zd] = worldToCam(positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2], cam);
    projZ[v] = zd;
    if (zd > 0.05) {
      projU[v] = cam.intr.cx + (xc / zd) * cam.intr.fx;
      projV[v] = cam.intr.cy - (yc / zd) * cam.intr.fy;
    }
  }

  for (let t = 0; t < indices.length; t += 3) {
    const i0 = indices[t], i1 = indices[t + 1], i2 = indices[t + 2];
    const z0 = projZ[i0], z1 = projZ[i1], z2 = projZ[i2];
    if (z0 <= 0.1 || z1 <= 0.1 || z2 <= 0.1) continue;

    const u0 = projU[i0], v0 = projV[i0];
    const u1 = projU[i1], v1 = projV[i1];
    const u2 = projU[i2], v2 = projV[i2];

    // Screen-space signed area (backface cull in screen Y-down coords: CCW in 3D (+X right, +Y up) -> area < 0 in Y-down)
    const area = (u1 - u0) * (v2 - v0) - (v1 - v0) * (u2 - u0);
    if (Math.abs(area) < 1e-4) continue;

    const minX = Math.max(0, Math.floor(Math.min(u0, u1, u2)));
    const maxX = Math.min(outW - 1, Math.ceil(Math.max(u0, u1, u2)));
    const minY = Math.max(0, Math.floor(Math.min(v0, v1, v2)));
    const maxY = Math.min(outH - 1, Math.ceil(Math.max(v0, v1, v2)));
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
        const pIdx = py * outW + px;
        if (z < zBuffer[pIdx]) {
          zBuffer[pIdx] = z;
          hitMask[pIdx] = 1;
          // Perspective-correct world position & normal
          const b0 = (w0 * iz0) * z, b1 = (w1 * iz1) * z, b2 = (w2 * iz2) * z;
          hitPos[pIdx * 3] = b0 * positions[i0 * 3] + b1 * positions[i1 * 3] + b2 * positions[i2 * 3];
          hitPos[pIdx * 3 + 1] = b0 * positions[i0 * 3 + 1] + b1 * positions[i1 * 3 + 1] + b2 * positions[i2 * 3 + 1];
          hitPos[pIdx * 3 + 2] = b0 * positions[i0 * 3 + 2] + b1 * positions[i1 * 3 + 2] + b2 * positions[i2 * 3 + 2];

          const nx = b0 * normals[i0 * 3] + b1 * normals[i1 * 3] + b2 * normals[i2 * 3];
          const ny = b0 * normals[i0 * 3 + 1] + b1 * normals[i1 * 3 + 1] + b2 * normals[i2 * 3 + 1];
          const nz = b0 * normals[i0 * 3 + 2] + b1 * normals[i1 * 3 + 2] + b2 * normals[i2 * 3 + 2];
          const nl = Math.hypot(nx, ny, nz) || 1;
          hitNorm[pIdx * 3] = nx / nl;
          hitNorm[pIdx * 3 + 1] = ny / nl;
          hitNorm[pIdx * 3 + 2] = nz / nl;
        }
      }
    }
  }

  const compositeRgba = new Uint8Array(nPx * 4);
  const rawDisocc = new Uint8Array(nPx);

  for (let i = 0; i < nPx; i++) {
    if (!hitMask[i]) {
      rawDisocc[i] = 1;
      compositeRgba[i * 4 + 3] = 255;
      continue;
    }
    const wx = hitPos[i * 3], wy = hitPos[i * 3 + 1], wz = hitPos[i * 3 + 2];
    const [hxc, hyc, hzd] = worldToCam(wx, wy, wz, heroCam);
    if (hzd <= 0.1) {
      rawDisocc[i] = 1;
      compositeRgba[i * 4 + 3] = 255;
      continue;
    }
    const hu = heroCam.intr.cx + (hxc / hzd) * heroCam.intr.fx;
    const hv = heroCam.intr.cy - (hyc / hzd) * heroCam.intr.fy;
    if (hu < 1 || hu >= heroGrid.gridW - 2 || hv < 1 || hv >= heroGrid.gridH - 2) {
      rawDisocc[i] = 1;
      compositeRgba[i * 4 + 3] = 255;
      continue;
    }

    // Hero visibility test against refinedDepth + grazing angle test
    const gx = Math.round(hu), gy = Math.round(hv);
    const heroZ = heroGrid.refinedDepth[gy * heroGrid.gridW + gx];
    // View vector from surface to hero camera (0,0,0)
    const vx = -wx, vy = -wy, vz = -wz;
    const vl = Math.hypot(vx, vy, vz) || 1;
    const cosHero = (vx * hitNorm[i * 3] + vy * hitNorm[i * 3 + 1] + vz * hitNorm[i * 3 + 2]) / vl;

    const occludedInHero = hzd > heroZ * 1.038;
    const grazingInHero = cosHero < 0.22;

    if (occludedInHero || grazingInHero) {
      rawDisocc[i] = 1;
      compositeRgba[i * 4 + 3] = 255;
    } else {
      const u01 = hu / (heroGrid.gridW - 1);
      const v01 = hv / (heroGrid.gridH - 1);
      const [r, g, b] = sampleBilinearRgba(heroPhotoRgba, heroPhotoW, heroPhotoH, u01, v01);
      compositeRgba[i * 4] = Math.round(r);
      compositeRgba[i * 4 + 1] = Math.round(g);
      compositeRgba[i * 4 + 2] = Math.round(b);
      compositeRgba[i * 4 + 3] = 255;
    }
  }

  // Dilate disocclusion mask by 2 px so silhouette color-fringe pixels are cleanly repainted
  const dilated = new Uint8Array(rawDisocc);
  for (let pass = 0; pass < 2; pass++) {
    const src = pass === 0 ? rawDisocc : new Uint8Array(dilated);
    for (let y = 1; y + 1 < outH; y++) {
      for (let x = 1; x + 1 < outW; x++) {
        const i = y * outW + x;
        if (src[i - 1] || src[i + 1] || src[i - outW] || src[i + outW]) dilated[i] = 1;
      }
    }
  }

  // Fill disoccluded pixels in compositeRgba with smooth horizontal/vertical neighborhood color guide
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      const i = y * outW + x;
      if (!dilated[i]) continue;
      let wSum = 0, rSum = 0, gSum = 0, bSum = 0;
      for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]] as const) {
        for (let s = 1; s < Math.max(outW, outH); s += 2) {
          const sx = x + dx * s, sy = y + dy * s;
          if (sx < 0 || sx >= outW || sy < 0 || sy >= outH) break;
          const si = sy * outW + sx;
          if (!dilated[si]) {
            const w = 1.0 / (s + 2);
            wSum += w;
            rSum += w * compositeRgba[si * 4];
            gSum += w * compositeRgba[si * 4 + 1];
            bSum += w * compositeRgba[si * 4 + 2];
            break;
          }
        }
      }
      if (wSum > 0) {
        compositeRgba[i * 4] = Math.round(rSum / wSum);
        compositeRgba[i * 4 + 1] = Math.round(gSum / wSum);
        compositeRgba[i * 4 + 2] = Math.round(bSum / wSum);
      } else {
        compositeRgba[i * 4] = 48;
        compositeRgba[i * 4 + 1] = 48;
        compositeRgba[i * 4 + 2] = 52;
      }
      compositeRgba[i * 4 + 3] = 255;
    }
  }

  const maskRgba = new Uint8Array(nPx * 4);
  let disoccCount = 0;
  for (let i = 0; i < nPx; i++) {
    const val = dilated[i] ? 255 : 0;
    if (val) disoccCount++;
    maskRgba[i * 4] = val;
    maskRgba[i * 4 + 1] = val;
    maskRgba[i * 4 + 2] = val;
    maskRgba[i * 4 + 3] = 255;
  }

  return {
    width: outW,
    height: outH,
    compositeRgba,
    maskRgba,
    zBuffer,
    disoccludedFraction: disoccCount / Math.max(1, nPx),
  };
}

export interface PaintedCameraView {
  pose: CameraPose;
  rgba: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
  zBuffer: Float32Array;
  zWidth: number;
  zHeight: number;
  /** Priority boost (1.0 for hero view, 0.85 for novel inpainted fill views). */
  weightBoost?: number;
}

/**
 * Potemkin Multi-View UV Atlas Consolidator:
 * Projects the hero view + all Nano Banana 3 `--mask` inpainted novel views onto the 2-chart UV atlas
 * using Potemkin's `cos^1.5(theta) / d^2 * visibility` confidence weighting, followed by multi-scale
 * push-pull gutter & unreached-crevice inpainting so 100% of UV texels are seamlessly populated.
 */
export function consolidatePotemkinUvAtlas(
  mesh: MeshPartData,
  views: PaintedCameraView[],
  atlasW = 1024,
  atlasH = 512,
): Uint8Array {
  const nTex = atlasW * atlasH;
  const accumR = new Float32Array(nTex);
  const accumG = new Float32Array(nTex);
  const accumB = new Float32Array(nTex);
  const accumW = new Float32Array(nTex);

  const cams = views.map((v) => ({
    view: v,
    cam: makeCamBasis(v.pose, v.zWidth, v.zHeight),
    boost: v.weightBoost ?? 1.0,
  }));

  const { positions, normals, uvs, indices } = mesh;

  for (let t = 0; t < indices.length; t += 3) {
    const i0 = indices[t], i1 = indices[t + 1], i2 = indices[t + 2];
    const u0 = uvs[i0 * 2] * (atlasW - 1), v0 = (1.0 - uvs[i0 * 2 + 1]) * (atlasH - 1);
    const u1 = uvs[i1 * 2] * (atlasW - 1), v1 = (1.0 - uvs[i1 * 2 + 1]) * (atlasH - 1);
    const u2 = uvs[i2 * 2] * (atlasW - 1), v2 = (1.0 - uvs[i2 * 2 + 1]) * (atlasH - 1);

    const area = (u1 - u0) * (v2 - v0) - (v1 - v0) * (u2 - u0);
    if (Math.abs(area) < 1e-6) continue;
    const invArea = 1.0 / area;

    const minX = Math.max(0, Math.floor(Math.min(u0, u1, u2)));
    const maxX = Math.min(atlasW - 1, Math.ceil(Math.max(u0, u1, u2)));
    const minY = Math.max(0, Math.floor(Math.min(v0, v1, v2)));
    const maxY = Math.min(atlasH - 1, Math.ceil(Math.max(v0, v1, v2)));

    for (let ty = minY; ty <= maxY; ty++) {
      const sy = ty + 0.5;
      for (let tx = minX; tx <= maxX; tx++) {
        const sx = tx + 0.5;
        const b0 = ((u1 - sx) * (v2 - sy) - (v1 - sy) * (u2 - sx)) * invArea;
        const b1 = ((u2 - sx) * (v0 - sy) - (v2 - sy) * (u0 - sx)) * invArea;
        const b2 = 1.0 - b0 - b1;
        if (b0 < -0.02 || b1 < -0.02 || b2 < -0.02) continue;

        const cb0 = Math.max(0, b0), cb1 = Math.max(0, b1), cb2 = Math.max(0, b2);
        const bSum = cb0 + cb1 + cb2 || 1;
        const w0 = cb0 / bSum, w1 = cb1 / bSum, w2 = cb2 / bSum;

        const wx = w0 * positions[i0 * 3] + w1 * positions[i1 * 3] + w2 * positions[i2 * 3];
        const wy = w0 * positions[i0 * 3 + 1] + w1 * positions[i1 * 3 + 1] + w2 * positions[i2 * 3 + 1];
        const wz = w0 * positions[i0 * 3 + 2] + w1 * positions[i1 * 3 + 2] + w2 * positions[i2 * 3 + 2];

        let nx = w0 * normals[i0 * 3] + w1 * normals[i1 * 3] + w2 * normals[i2 * 3];
        let ny = w0 * normals[i0 * 3 + 1] + w1 * normals[i1 * 3 + 1] + w2 * normals[i2 * 3 + 1];
        let nz = w0 * normals[i0 * 3 + 2] + w1 * normals[i1 * 3 + 2] + w2 * normals[i2 * 3 + 2];
        const nl = Math.hypot(nx, ny, nz) || 1;
        nx /= nl; ny /= nl; nz /= nl;

        const texIdx = ty * atlasW + tx;

        for (const { view, cam, boost } of cams) {
          const [xc, yc, zd] = worldToCam(wx, wy, wz, cam);
          if (zd <= 0.1) continue;
          const pu = cam.intr.cx + (xc / zd) * cam.intr.fx;
          const pv = cam.intr.cy - (yc / zd) * cam.intr.fy;
          if (pu < 1 || pu >= view.zWidth - 2 || pv < 1 || pv >= view.zHeight - 2) continue;

          const zx = Math.round(pu), zy = Math.round(pv);
          const bufZ = view.zBuffer[zy * view.zWidth + zx];
          if (zd > bufZ * 1.045) continue; // occluded in this view!

          const vx = cam.pos[0] - wx, vy = cam.pos[1] - wy, vz = cam.pos[2] - wz;
          const dist = Math.hypot(vx, vy, vz) || 1;
          const cosTheta = (vx * nx + vy * ny + vz * nz) / dist;
          if (cosTheta <= 0.06) continue;

          // Feather toward image borders so view transitions never show hard frustum cuts
          const edgeU = Math.min(pu / view.zWidth, 1.0 - pu / view.zWidth);
          const edgeV = Math.min(pv / view.zHeight, 1.0 - pv / view.zHeight);
          const borderFeather = clamp(Math.min(edgeU, edgeV) * 12.0, 0.05, 1.0);

          const conf = boost * borderFeather * Math.pow(cosTheta, 1.6) / Math.max(0.25, dist * dist * 0.15);
          const [cr, cg, cb] = sampleBilinearRgba(
            view.rgba,
            view.width,
            view.height,
            pu / (view.zWidth - 1),
            pv / (view.zHeight - 1),
          );
          accumR[texIdx] += cr * conf;
          accumG[texIdx] += cg * conf;
          accumB[texIdx] += cb * conf;
          accumW[texIdx] += conf;
        }
      }
    }
  }

  const out = new Uint8Array(nTex * 4);
  const filled = new Uint8Array(nTex);
  for (let i = 0; i < nTex; i++) {
    if (accumW[i] > 1e-7) {
      out[i * 4] = clamp(Math.round(accumR[i] / accumW[i]), 0, 255);
      out[i * 4 + 1] = clamp(Math.round(accumG[i] / accumW[i]), 0, 255);
      out[i * 4 + 2] = clamp(Math.round(accumB[i] / accumW[i]), 0, 255);
      out[i * 4 + 3] = 255;
      filled[i] = 1;
    }
  }

  // Multi-pass UV gutter & back-crevice dilation within each half-chart (Chart A: x < atlasW/2, Chart B: x >= atlasW/2)
  const midX = atlasW >> 1;
  for (let pass = 0; pass < 48; pass++) {
    let remaining = 0;
    for (let y = 0; y < atlasH; y++) {
      for (let x = 0; x < atlasW; x++) {
        const i = y * atlasW + x;
        if (filled[i]) continue;
        const chartLo = x < midX ? 0 : midX;
        const chartHi = x < midX ? midX - 1 : atlasW - 1;
        let cnt = 0, rS = 0, gS = 0, bS = 0;
        for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [1, -1], [-1, 1], [1, 1]] as const) {
          const nx = x + dx, ny = y + dy;
          if (nx < chartLo || nx > chartHi || ny < 0 || ny >= atlasH) continue;
          const ni = ny * atlasW + nx;
          if (filled[ni] === 1 || (filled[ni] === 2 && pass > 0)) {
            cnt++;
            rS += out[ni * 4];
            gS += out[ni * 4 + 1];
            bS += out[ni * 4 + 2];
          }
        }
        if (cnt > 0) {
          out[i * 4] = Math.round(rS / cnt);
          out[i * 4 + 1] = Math.round(gS / cnt);
          out[i * 4 + 2] = Math.round(bS / cnt);
          out[i * 4 + 3] = 255;
          filled[i] = 2;
        } else {
          remaining++;
        }
      }
    }
    for (let i = 0; i < nTex; i++) {
      if (filled[i] === 2) filled[i] = 1;
    }
    if (remaining === 0) break;
  }

  // Fallback neutral fill for any completely disconnected chart margin
  for (let i = 0; i < nTex; i++) {
    if (!filled[i]) {
      out[i * 4] = 64;
      out[i * 4 + 1] = 62;
      out[i * 4 + 2] = 58;
      out[i * 4 + 3] = 255;
    }
  }
  return out;
}

export interface IntrinsicPbrAtlases {
  /** Delighted albedo RGBA for true multi-bounce GI & directional relighting. */
  albedoRgba: Uint8Array;
  /** glTF ORM (R=1.0 occlusion slot, G=roughness, B=metallic). */
  ormRgba: Uint8Array;
  /** Tangent-space micro-relief normal map RGBA. */
  detailNormalRgba: Uint8Array;
}

/**
 * Potemkin $0 Intrinsic Albedo Delighting + Roughness/Normal Decomposition:
 * Lifts deep baked shadow pockets via soft Retinex luminance envelope normalization while preserving
 * chromaticity and fine material contrast so RADIANT 3-bounce GI + Fast-SDF-AO + Jolteon relight physically.
 */
export function deriveIntrinsicPbrAtlases(
  bakedRgba: Uint8Array,
  atlasW: number,
  atlasH: number,
  delightStrength = 0.52,
): IntrinsicPbrAtlases {
  const n = atlasW * atlasH;
  const luma = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    luma[i] = (0.2126 * bakedRgba[i * 4] + 0.7152 * bakedRgba[i * 4 + 1] + 0.0722 * bakedRgba[i * 4 + 2]) / 255.0;
  }

  // Separable box-blur pyramid approximation to Gaussian illumination envelope (radius ~14 px)
  let env = new Float32Array(luma);
  const tmp = new Float32Array(n);
  const rad = 12;
  for (let pass = 0; pass < 2; pass++) {
    for (let y = 0; y < atlasH; y++) {
      let acc = 0, cnt = 0;
      const row = y * atlasW;
      for (let x = 0; x < Math.min(atlasW, rad); x++) { acc += env[row + x]; cnt++; }
      for (let x = 0; x < atlasW; x++) {
        if (x + rad < atlasW) { acc += env[row + x + rad]; cnt++; }
        if (x - rad - 1 >= 0) { acc -= env[row + x - rad - 1]; cnt--; }
        tmp[row + x] = acc / Math.max(1, cnt);
      }
    }
    for (let x = 0; x < atlasW; x++) {
      let acc = 0, cnt = 0;
      for (let y = 0; y < Math.min(atlasH, rad); y++) { acc += tmp[y * atlasW + x]; cnt++; }
      for (let y = 0; y < atlasH; y++) {
        if (y + rad < atlasH) { acc += tmp[(y + rad) * atlasW + x]; cnt++; }
        if (y - rad - 1 >= 0) { acc -= tmp[(y - rad - 1) * atlasW + x]; cnt--; }
        env[y * atlasW + x] = acc / Math.max(1, cnt);
      }
    }
  }

  let meanEnv = 0;
  for (let i = 0; i < n; i++) meanEnv += env[i];
  meanEnv = Math.max(0.28, Math.min(0.62, meanEnv / Math.max(1, n)));

  const albedoRgba = new Uint8Array(n * 4);
  const ormRgba = new Uint8Array(n * 4);
  const detailNormalRgba = new Uint8Array(n * 4);

  for (let y = 0; y < atlasH; y++) {
    for (let x = 0; x < atlasW; x++) {
      const i = y * atlasW + x;
      const e = Math.max(0.10, env[i]);
      // Lift baked deep shadows toward mean illumination without blowing out dark pigments
      const gain = clamp(Math.pow(meanEnv / e, delightStrength), 0.72, 2.35);

      albedoRgba[i * 4] = clamp(Math.round(bakedRgba[i * 4] * gain), 6, 248);
      albedoRgba[i * 4 + 1] = clamp(Math.round(bakedRgba[i * 4 + 1] * gain), 6, 248);
      albedoRgba[i * 4 + 2] = clamp(Math.round(bakedRgba[i * 4 + 2] * gain), 6, 248);
      albedoRgba[i * 4 + 3] = 255;

      // Micro-relief gradients -> tangent normal & roughness modulation
      const xm = Math.max(0, x - 1), xp = Math.min(atlasW - 1, x + 1);
      const ym = Math.max(0, y - 1), yp = Math.min(atlasH - 1, y + 1);
      const gx = (luma[y * atlasW + xp] - luma[y * atlasW + xm]) * 2.2;
      const gy = (luma[yp * atlasW + x] - luma[ym * atlasW + x]) * 2.2;
      const nl = Math.hypot(-gx, gy, 1.0);
      detailNormalRgba[i * 4] = clamp(Math.round(((-gx / nl) * 0.5 + 0.5) * 255), 0, 255);
      detailNormalRgba[i * 4 + 1] = clamp(Math.round(((gy / nl) * 0.5 + 0.5) * 255), 0, 255);
      detailNormalRgba[i * 4 + 2] = clamp(Math.round(((1.0 / nl) * 0.5 + 0.5) * 255), 128, 255);
      detailNormalRgba[i * 4 + 3] = 255;

      // Glazed tiles / wet specular highlights -> smoother roughness (0.32..0.88)
      const localHigh = Math.max(0, luma[i] - env[i]);
      const rough = clamp(0.76 - localHigh * 1.35 + Math.hypot(gx, gy) * 0.18, 0.28, 0.92);
      ormRgba[i * 4] = 255; // R = AO placeholder (modulated live by Fast-SDF-AO)
      ormRgba[i * 4 + 1] = Math.round(rough * 255);
      ormRgba[i * 4 + 2] = 10; // slight dielectric-metallic sheen on fixtures
      ormRgba[i * 4 + 3] = 255;
    }
  }

  return { albedoRgba, ormRgba, detailNormalRgba };
}

/**
 * Minimal dependency-free binary glTF 2.0 (`.glb`) serializer for multi-part Potemkin 3D scenes + embedded PNG textures.
 * Works identically in Node CLI and Browser Web Workers so `GLTFLoader` and `Jolteon` (WASM & Metal 3 CLI)
 * load the exact reconstructed 3D scene!
 */
export function serializePotemkinGlb(
  parts: MeshPartData[],
  albedoPngBytes: Uint8Array,
  ormPngBytes?: Uint8Array,
): Uint8Array {
  const chunks: Uint8Array[] = [];
  let byteOffset = 0;

  const pushChunk = (bytes: Uint8Array): { offset: number; length: number } => {
    const offset = byteOffset;
    const length = bytes.byteLength;
    chunks.push(bytes);
    byteOffset += length;
    const pad = (4 - (byteOffset & 3)) & 3;
    if (pad > 0) {
      chunks.push(new Uint8Array(pad));
      byteOffset += pad;
    }
    return { offset, length };
  };

  const bufferViews: Record<string, unknown>[] = [];
  const accessors: Record<string, unknown>[] = [];
  const meshes: Record<string, unknown>[] = [];
  const nodes: Record<string, unknown>[] = [];

  const images: Record<string, unknown>[] = [];
  const textures: Record<string, unknown>[] = [];

  const albedoSlice = pushChunk(albedoPngBytes);
  bufferViews.push({ buffer: 0, byteOffset: albedoSlice.offset, byteLength: albedoSlice.length });
  images.push({ bufferView: bufferViews.length - 1, mimeType: 'image/png' });
  textures.push({ sampler: 0, source: images.length - 1 });

  let ormTexIdx: number | undefined;
  if (ormPngBytes && ormPngBytes.byteLength > 0) {
    const ormSlice = pushChunk(ormPngBytes);
    bufferViews.push({ buffer: 0, byteOffset: ormSlice.offset, byteLength: ormSlice.length });
    images.push({ bufferView: bufferViews.length - 1, mimeType: 'image/png' });
    textures.push({ sampler: 0, source: images.length - 1 });
    ormTexIdx = textures.length - 1;
  }

  const materialDef: Record<string, unknown> = {
    name: 'potemkin_pbr',
    doubleSided: true,
    pbrMetallicRoughness: {
      baseColorTexture: { index: 0 },
      metallicFactor: ormTexIdx !== undefined ? 1.0 : 0.04,
      roughnessFactor: ormTexIdx !== undefined ? 1.0 : 0.72,
      ...(ormTexIdx !== undefined ? { metallicRoughnessTexture: { index: ormTexIdx } } : {}),
    },
  };

  for (const part of parts) {
    if (part.indices.length === 0 || part.positions.length === 0) continue;
    const vCount = part.positions.length / 3;
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < vCount; i++) {
      const x = part.positions[i * 3], y = part.positions[i * 3 + 1], z = part.positions[i * 3 + 2];
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
    }

    const posSlice = pushChunk(new Uint8Array(part.positions.buffer, part.positions.byteOffset, part.positions.byteLength));
    const posBv = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset: posSlice.offset, byteLength: posSlice.length, target: 34962 });
    const posAcc = accessors.length;
    accessors.push({
      bufferView: posBv,
      componentType: 5126,
      count: vCount,
      type: 'VEC3',
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
    });

    const normSlice = pushChunk(new Uint8Array(part.normals.buffer, part.normals.byteOffset, part.normals.byteLength));
    const normBv = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset: normSlice.offset, byteLength: normSlice.length, target: 34962 });
    const normAcc = accessors.length;
    accessors.push({ bufferView: normBv, componentType: 5126, count: vCount, type: 'VEC3' });

    // Flip V for glTF image top-left origin convention (v_gltf = 1 - v_three)
    const gltfUvs = new Float32Array(part.uvs.length);
    for (let i = 0; i < vCount; i++) {
      gltfUvs[i * 2] = part.uvs[i * 2];
      gltfUvs[i * 2 + 1] = 1.0 - part.uvs[i * 2 + 1];
    }
    const uvSlice = pushChunk(new Uint8Array(gltfUvs.buffer));
    const uvBv = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset: uvSlice.offset, byteLength: uvSlice.length, target: 34962 });
    const uvAcc = accessors.length;
    accessors.push({ bufferView: uvBv, componentType: 5126, count: vCount, type: 'VEC2' });

    const idxSlice = pushChunk(new Uint8Array(part.indices.buffer, part.indices.byteOffset, part.indices.byteLength));
    const idxBv = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset: idxSlice.offset, byteLength: idxSlice.length, target: 34963 });
    const idxAcc = accessors.length;
    accessors.push({ bufferView: idxBv, componentType: 5125, count: part.indices.length, type: 'SCALAR' });

    const meshIdx = meshes.length;
    meshes.push({
      name: part.name,
      primitives: [{
        attributes: { POSITION: posAcc, NORMAL: normAcc, TEXCOORD_0: uvAcc },
        indices: idxAcc,
        material: 0,
      }],
    });
    nodes.push({ name: part.name, mesh: meshIdx });
  }

  const gltfJson = {
    asset: { version: '2.0', generator: 'Potemkin3D-NanoBanana3' },
    scene: 0,
    scenes: [{ name: 'PotemkinNanoBanana3', nodes: nodes.map((_, i) => i) }],
    nodes,
    meshes,
    materials: [materialDef],
    textures,
    images,
    samplers: [{ magFilter: 9729, minFilter: 9729, wrapS: 33071, wrapT: 33071 }],
    accessors,
    bufferViews,
    buffers: [{ byteLength: byteOffset }],
  };

  const jsonBytes = new TextEncoder().encode(JSON.stringify(gltfJson));
  const jsonPad = (4 - (jsonBytes.byteLength & 3)) & 3;
  const jsonTotal = jsonBytes.byteLength + jsonPad;
  const totalLen = 12 + 8 + jsonTotal + 8 + byteOffset;

  const glb = new Uint8Array(totalLen);
  const dv = new DataView(glb.buffer);
  dv.setUint32(0, 0x46546c67, true); // 'glTF'
  dv.setUint32(4, 2, true);
  dv.setUint32(8, totalLen, true);

  dv.setUint32(12, jsonTotal, true);
  dv.setUint32(16, 0x4e4f534a, true); // 'JSON'
  glb.set(jsonBytes, 20);
  for (let p = 0; p < jsonPad; p++) glb[20 + jsonBytes.byteLength + p] = 0x20;

  const binHeaderOff = 20 + jsonTotal;
  dv.setUint32(binHeaderOff, byteOffset, true);
  dv.setUint32(binHeaderOff + 4, 0x004e4942, true); // 'BIN\0'

  let cursor = binHeaderOff + 8;
  for (const c of chunks) {
    glb.set(c, cursor);
    cursor += c.byteLength;
  }
  return glb;
}
