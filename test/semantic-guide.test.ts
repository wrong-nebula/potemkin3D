import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { buildSemanticAoVertexColors } from '../src/core/clay';
import { resolveMeshPartNames } from '../src/core/scene';
import { prompts, type PromptContext } from '../src/providers/models';

describe('Semantic + Fast-SDF-AO + Convexity Guide Mode (#1)', () => {
  it('preserves distinct mesh node names when all parts share one unified UV-atlas material', () => {
    const sharedMat = new THREE.MeshStandardMaterial({ name: 'gate_valve_1889_ao_curv_mat' });
    const meshes = [
      { name: 'gate_valve_iron', material: sharedMat },
      { name: 'gate_valve_steel', material: sharedMat },
      { name: 'gate_valve_bronze', material: sharedMat },
      { name: 'gate_valve_copper', material: sharedMat },
    ];
    expect(resolveMeshPartNames(meshes)).toEqual([
      'gate valve iron',
      'gate valve steel',
      'gate valve bronze',
      'gate valve copper',
    ]);

    // Standard multi-material GLBs continue to prefer semantic material names
    const multiMeshes = [
      { name: 'mesh_0', material: new THREE.MeshStandardMaterial({ name: 'painted_iron_body' }) },
      { name: 'mesh_1', material: new THREE.MeshStandardMaterial({ name: 'gunmetal_bronze_trim' }) },
    ];
    expect(resolveMeshPartNames(multiMeshes)).toEqual([
      'painted iron body',
      'gunmetal bronze trim',
    ]);
  });

  it('builds per-vertex semantic colors modulated by 3D openness (AO) and convex curvature', () => {
    // 2 triangles: tri 0 is occluded crevice (openness=0.1, curv=0), tri 1 is exposed convex ridge (openness=1.0, curv=0.9)
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([
      0, 0, 0,  1, 0, 0,  0, 1, 0,
      2, 0, 0,  3, 0, 0,  2, 1, 0,
    ], 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute([
      0, 0, 1,  0, 0, 1,  0, 0, 1,
      0, 0, 1,  0, 0, 1,  0, 0, 1,
    ], 3));
    g.setAttribute('label', new THREE.Float32BufferAttribute([0, 0, 0, 1, 1, 1], 1));
    g.computeBoundingBox();

    const cols = buildSemanticAoVertexColors({
      geometry: g,
      bvh: new MeshBVH(g),
      bounds: g.boundingBox!,
      labels: ['painted iron body', 'gunmetal bronze trim'],
      partBaseColors: [
        [0.16, 0.36, 0.34], // slate teal
        [0.70, 0.50, 0.20], // antique bronze
      ],
      surfaceWeights: {
        openness: new Float32Array([0.1, 1.0]),
        curvature: new Float32Array([0.0, 0.9]),
        light: new Float32Array([0.5, 0.5]),
        faceClass: new Uint8Array([0, 0]),
        importance: new Float32Array([1, 1]),
        classes: { wall: 2, floor: 0, roof: 0, ceiling: 0, 'hard-surface': 0, organic: 0 },
        mean: { openness: 0.55, curvature: 0.45, light: 0.5, importance: 1 },
        seconds: 0,
      },
    });

    // Tri 0 (teal, occluded): green > red and gently darkened by openness=0.1 (~0.676x, keeping deep bores softly legible)
    expect(cols[1]).toBeGreaterThan(cols[0]);
    expect(cols[1]).toBeCloseTo(0.36 * (0.64 + 0.36 * 0.1), 2);
    // Tri 1 (bronze, exposed + convex ridge): red > blue and hue-preserving brightened by convex ridge lift
    const o1 = 9;
    expect(cols[o1]).toBeGreaterThan(cols[o1 + 2]);
    expect(cols[o1]).toBeGreaterThan(0.70);
  });

  it('adapts caption and instruction prompts for semantic-ao guide without altering default clay prompts', () => {
    const base: PromptContext = {
      look: 'weathered 1889 Victorian dockyard sluice valve',
      roofLook: '',
      parts: 'painted iron body, gunmetal bronze trim',
      mode: 'first',
      floor: false,
      overcast: true,
      object: true,
    };

    const clayCap = prompts.caption(base);
    const semCap = prompts.caption({ ...base, guide: 'semantic-ao' });
    expect(clayCap).toContain('Every gray shape');
    expect(semCap).not.toContain('gray shape');
    expect(semCap).toContain('smooth color-coded shape');
    expect(semCap).toContain('Honor each color-coded material zone');

    const semFillInst = prompts.instruction({ ...base, mode: 'fill', guide: 'semantic-ao' });
    expect(semFillInst).not.toContain('masked gray surfaces');
    expect(semFillInst).toContain('masked smooth color-coded surfaces');
    expect(semFillInst).toContain('Honor each color-coded material zone');
  });
});
