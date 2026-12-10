// SPDX-License-Identifier: Apache-2.0
// Dedicated off-main-thread worker for heavy Potemkin 3D preparation:
//   1. `bakeSdf`: 1-Lipschitz FP16 3D SDF bake (`bakeFastSdf`)
//   2. `prepPerception`: Hilbert RGB depth decode + 9-anchor normal decode + normal-depth Poisson
//      integration + metric 3D point cloud back-projection
// Keeping all of this off the main thread guarantees locked 60-120fps typing & WebGL2 generation!
import * as THREE from 'three';
import { bakeFastSdf, type BakeFastSdfOptions } from '../core/fast-sdf-ao.ts';
import { decodeHilbertDepth, decodeSurfaceNormals } from './perception.ts';
import { buildPointCloudData, integrateNormalDepth } from './reconstruct.ts';

interface BakeSdfRequest {
  type?: 'bakeSdf';
  id: number;
  positions: Float32Array;
  index: Uint32Array | null;
  opts: BakeFastSdfOptions;
}

interface PrepPerceptionRequest {
  type: 'prepPerception';
  id: number;
  photoRgba: Uint8ClampedArray;
  photoW: number;
  photoH: number;
  depthRgba: Uint8ClampedArray;
  depthW: number;
  depthH: number;
  normRgba: Uint8ClampedArray;
  normW: number;
  normH: number;
  gridW: number;
  gridH: number;
  fovYDeg: number;
}

type WorkerRequest = BakeSdfRequest | PrepPerceptionRequest;

self.onmessage = (ev: MessageEvent<WorkerRequest>) => {
  const msg = ev.data;
  try {
    if (msg.type === 'prepPerception') {
      const decDepth = decodeHilbertDepth(msg.depthRgba, msg.depthW, msg.depthH, { clipMaxM: 45.0 });
      const decNorm = decodeSurfaceNormals(msg.normRgba, msg.normW, msg.normH, 'opengl');
      const grid = integrateNormalDepth(
        msg.photoRgba, msg.photoW, msg.photoH,
        decDepth.depthMeters, msg.depthW, msg.depthH,
        decNorm.normals, msg.normW, msg.normH,
        {
          gridW: msg.gridW,
          gridH: msg.gridH,
          fovYDeg: msg.fovYDeg,
          minDepthM: 0.35,
          maxDepthM: Math.max(12.0, Math.min(42.0, decDepth.p95Meters * 1.6)),
        },
      );
      const pcLocal = buildPointCloudData(grid, true);
      (self as unknown as Worker).postMessage(
        {
          id: msg.id,
          depthMeters: decDepth.depthMeters,
          pcPositions: pcLocal.positions,
          pcColors: pcLocal.colors,
        },
        [decDepth.depthMeters.buffer, pcLocal.positions.buffer, pcLocal.colors.buffer],
      );
      return;
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(msg.positions, 3));
    if (msg.index) geo.setIndex(new THREE.BufferAttribute(msg.index, 1));
    const volume = bakeFastSdf(geo, msg.opts);
    (self as unknown as Worker).postMessage({ id: msg.id, volume }, [volume.f32.buffer, volume.f16.buffer]);
  } catch (err) {
    (self as unknown as Worker).postMessage({ id: msg.id, error: String((err as Error)?.message ?? err) });
  }
};
