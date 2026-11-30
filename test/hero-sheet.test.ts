import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { heroTurnaroundPrompt, heroTurnaroundViews, packGrid2x2, splitGrid2x2 } from '../src/core/hero-sheet';
import { makeCamera } from '../src/core/views';

describe('Synchronized 2×2 Hero Turnaround Wave 0 (#4)', () => {
  it('places 4 balanced 90°-spaced full-silhouette corner cameras framing the entire bounding box', () => {
    const geom = new THREE.BoxGeometry(1.4, 2.74, 1.4).toNonIndexed();
    geom.translate(0, 1.37, 0);
    geom.computeBoundingBox();
    const bounds = geom.boundingBox!;
    const bvh = new MeshBVH(geom);

    const views = heroTurnaroundViews({ bounds, bvh });
    expect(views).toHaveLength(4);

    // Every single one of the 8 bounding-box corners must project cleanly inside NDC [-1, 1] in ALL 4 cameras!
    const corners: THREE.Vector3[] = [];
    for (const x of [bounds.min.x, bounds.max.x]) {
      for (const y of [bounds.min.y, bounds.max.y]) {
        for (const z of [bounds.min.z, bounds.max.z]) {
          corners.push(new THREE.Vector3(x, y, z));
        }
      }
    }
    const azimuths: number[] = [];
    const centre = bounds.getCenter(new THREE.Vector3());
    for (const v of views) {
      const cam = makeCamera(v);
      for (const c of corners) {
        const ndc = c.clone().project(cam);
        expect(Math.abs(ndc.x)).toBeLessThan(0.98);
        expect(Math.abs(ndc.y)).toBeLessThan(0.98);
      }
      azimuths.push(Math.atan2(v.position[0] - centre.x, v.position[2] - centre.z));
    }

    // Neighboring corner cameras sit ~90° apart around the vertical axis
    for (let i = 0; i < 4; i++) {
      let diff = Math.abs(azimuths[(i + 1) % 4] - azimuths[i]);
      if (diff > Math.PI) diff = 2 * Math.PI - diff;
      expect(diff).toBeCloseTo(Math.PI / 2, 2);
    }
  });

  it('packs 4 distinct panels into a 2×2 turnaround sheet and splits them back accurately', () => {
    const P = 32;
    const makeSolid = (r: number, g: number, b: number) => {
      const a = new Uint8ClampedArray(P * P * 4);
      for (let i = 0; i < a.length; i += 4) { a[i] = r; a[i + 1] = g; a[i + 2] = b; a[i + 3] = 255; }
      return a;
    };
    const panels = [
      makeSolid(210, 40, 40),   // TL
      makeSolid(40, 200, 60),   // TR
      makeSolid(50, 80, 220),   // BL
      makeSolid(230, 190, 40),  // BR
    ] as const;

    const grid = packGrid2x2(panels, P, 2 * P);
    expect(grid.length).toBe(2 * P * 2 * P * 4);
    const out = splitGrid2x2(grid, 2 * P, P, 1);

    const expected = [[210, 40, 40], [40, 200, 60], [50, 80, 220], [230, 190, 40]];
    for (let k = 0; k < 4; k++) {
      const mid = 4 * ((P / 2) * P + (P / 2));
      expect(out[k][mid]).toBe(expected[k][0]);
      expect(out[k][mid + 1]).toBe(expected[k][1]);
      expect(out[k][mid + 2]).toBe(expected[k][2]);
      expect(out[k][mid + 3]).toBe(255);
    }
  });

  it('adapts 2×2 turnaround prompt wording for semantic-ao vs gray clay guide and overcast vs diffuse lighting', () => {
    const pSem = heroTurnaroundPrompt({
      look: 'weathered 1889 Victorian dockyard sluice valve',
      parts: 'painted iron body, gunmetal bronze trim',
      overcast: true,
      guide: 'semantic-ao',
    });
    expect(pSem).toContain('STRICT 2x2 FOUR-VIEW');
    expect(pSem).toContain('color-coded 3D reference views');
    expect(pSem).toContain('overcast studio daylight');
    expect(pSem).toContain('painted iron body, gunmetal bronze trim');

    const pClay = heroTurnaroundPrompt({
      look: 'weathered cast-iron valve',
      parts: '',
      overcast: false,
      guide: 'clay',
      diffuse: true,
    });
    expect(pClay).toContain('untextured gray 3D reference views');
    expect(pClay).toContain('pure unlit surface colour');
  });
});
