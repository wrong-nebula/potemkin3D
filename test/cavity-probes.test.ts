import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { buildCleanupCandidates } from '../src/core/avm';
import { cavityEscapeProbes } from '../src/core/object-plan';

/** Build an open-ended cylindrical pipe bore along the X axis (`x in [-0.6, +0.6]`, `radius = 0.38 m`). */
function makeHollowPipeBore() {
  const geom = new THREE.CylinderGeometry(0.38, 0.38, 1.2, 24, 1, true).toNonIndexed();
  geom.rotateZ(Math.PI / 2); // cylinder axis now along ±X; open mouths at x = -0.6 and x = +0.6!
  geom.computeBoundingBox();
  const bvh = new MeshBVH(geom);
  return { bounds: geom.boundingBox!, bvh, mode: 'object' as const };
}

describe('Interior Bore & Deep-Pocket Escape-Cone Probes (#5)', () => {
  it('discovers both ±X axial mouth sightlines for a deep cylindrical pipe bore target', () => {
    const pipe = makeHollowPipeBore();
    const objRadius = pipe.bounds.getSize(new THREE.Vector3()).length() * 0.5;

    // Target sits at the bottom interior wall of the horizontal pipe bore: normal +Y points straight into the opposite ceiling wall!
    const target = {
      center: new THREE.Vector3(0, -0.37, 0),
      normal: new THREE.Vector3(0, 1, 0),
      radius: 0.18,
      priority: 100,
    };

    const probes = cavityEscapeProbes(pipe, [target], objRadius, 0, { maxPerTarget: 2 });
    expect(probes.length).toBe(2);

    // Both cameras must sit OUTSIDE the pipe mouths along +X and -X (opposite signs of eye.x) looking straight into the bore!
    const xs = probes.map((p) => p.position[0]).sort((a, b) => a - b);
    expect(xs[0]).toBeLessThan(-0.6);
    expect(xs[1]).toBeGreaterThan(0.6);
  });

  it('generates unobstructed axial cleanup views for unpainted bore walls in buildCleanupCandidates', () => {
    const pipe = makeHollowPipeBore();
    const targets = [{
      center: new THREE.Vector3(0, -0.37, 0),
      normal: new THREE.Vector3(0, 1, 0),
      radius: 0.18,
      cells: 24,
      unpaintedCells: 24,
      grazingCells: 0,
      part: 0,
      partName: 'painted iron body',
      score: 50,
    }];

    const cands = buildCleanupCandidates(pipe, targets, [], { perTarget: 3, fov: 64, startId: 10 });
    expect(cands.length).toBeGreaterThanOrEqual(2);
    // At least one candidate exits cleanly through a pipe mouth (`|x| > 0.6`)
    expect(cands.some((c) => Math.abs(c.position[0]) > 0.6)).toBe(true);
  });
});
