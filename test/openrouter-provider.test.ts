import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { quote } from '../src/core/pipeline';
import { MODELS, type EditInput } from '../src/providers/models';
import {
  buildOpenRouterImageRequest,
  configureOpenRouter,
  DEFAULT_OPENROUTER_URL,
  DEFAULT_OPENROUTER_VISION_MODEL,
  hasOpenRouterKey,
  resolutionForSize,
  resolveOpenRouterModel,
  runOpenRouterEdit,
  runOpenRouterVision,
} from '../src/providers/openrouter';
import {
  configureProvider,
  hasFalAccess,
  isLocalRoute,
  resetProviderConfig,
  routeEdit,
  routeVision,
} from '../src/providers/router';

const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
const TINY_DATA_URL = `data:image/png;base64,${TINY_PNG_B64}`;

function sampleInput(overrides: Partial<EditInput> = {}): EditInput {
  return {
    imageUrl: TINY_DATA_URL,
    prompt: {
      look: 'weathered cast iron dockyard sluice valve with bronze trim',
      roofLook: 'slate',
      parts: 'painted iron body, gunmetal bronze trim',
      mode: 'first',
      floor: false,
    },
    seed: 42,
    size: 2048,
    ...overrides,
  };
}

const servers: http.Server[] = [];
async function startMockServer(handler: http.RequestListener): Promise<string> {
  const srv = http.createServer(handler);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  servers.push(srv);
  const addr = srv.address() as { port: number };
  return `http://127.0.0.1:${addr.port}`;
}

beforeEach(() => {
  resetProviderConfig();
  vi.stubGlobal('createImageBitmap', async (blob: Blob) => ({
    width: 2048,
    height: 2048,
    byteLength: blob.size,
    close() {},
  }));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  resetProviderConfig();
  while (servers.length) {
    const srv = servers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

describe('OpenRouter model resolution and image request builder', () => {
  it('maps known Potemkin models and enforces Seedream seed omission and resolution clamping', () => {
    expect(resolveOpenRouterModel(MODELS['seedream-5.5'])).toEqual({
      slug: 'bytedance-seed/seedream-5-5',
      maxResolution: '2K',
      supportsSeed: false,
      supportsOutputFormat: true,
    });
    expect(resolveOpenRouterModel(MODELS['flux3-klein'])).toEqual({
      slug: 'black-forest-labs/flux-3-image-klein',
      maxResolution: '2K',
      supportsSeed: true,
      supportsOutputFormat: true,
    });
    expect(resolveOpenRouterModel(MODELS['flux3'])).toEqual({
      slug: 'black-forest-labs/flux-3-image',
      maxResolution: '2K',
      supportsSeed: false,
      supportsOutputFormat: false,
    });
    expect(resolveOpenRouterModel(MODELS['nano-banana-2.1'])).toEqual({
      slug: 'google/gemini-3.1-flash-image-preview',
      maxResolution: '4K',
      supportsSeed: true,
      supportsOutputFormat: true,
    });
    expect(resolutionForSize(1024, '2K')).toBe('1K');
    expect(resolutionForSize(2048, '2K')).toBe('2K');
    expect(resolutionForSize(4096, '2K')).toBe('2K');
    expect(resolutionForSize(4096, '4K')).toBe('4K');

    // Explicit override slug works even when base model is fal-only
    expect(resolveOpenRouterModel(MODELS['h3'], { openrouterModel: 'bytedance-seed/seedream-5-5' })).toEqual({
      slug: 'bytedance-seed/seedream-5-5',
      maxResolution: '2K',
      supportsSeed: false,
      supportsOutputFormat: true,
    });
    expect(() => resolveOpenRouterModel(MODELS['h3'])).toThrow(/no OpenRouter slug mapping/i);
  });

  it('constructs ordered input_references, gates seed per model, and respects custom model.text', () => {
    const seedreamReq = buildOpenRouterImageRequest(
      MODELS['seedream-5.5'],
      sampleInput({
        size: 4096,
        styleUrls: ['data:image/jpeg;base64,STYLE1'],
        swatchUrl: 'data:image/jpeg;base64,SWATCH',
        refUrls: ['data:image/jpeg;base64,REF1'],
        prompt: { ...sampleInput().prompt, mode: 'fill', swatches: true },
      }),
    );
    expect(seedreamReq.slug).toBe('bytedance-seed/seedream-5-5');
    expect(seedreamReq.resolution).toBe('2K');
    expect(seedreamReq.body.seed).toBeUndefined();
    expect(seedreamReq.body.aspect_ratio).toBe('1:1');
    expect(seedreamReq.body.output_format).toBe('png');
    expect(seedreamReq.body.input_references).toEqual([
      { type: 'image_url', image_url: { url: TINY_DATA_URL } },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,STYLE1' } },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,SWATCH' } },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,REF1' } },
    ]);

    const kleinReq = buildOpenRouterImageRequest(MODELS['flux3-klein'], sampleInput({ seed: 1337.9, size: 1024 }));
    expect(kleinReq.resolution).toBe('1K');
    expect(kleinReq.body.seed).toBe(1337);
    expect(kleinReq.body.output_format).toBe('png');

    const flux3Req = buildOpenRouterImageRequest(MODELS['flux3'], sampleInput({ seed: 1337, size: 2048 }));
    expect(flux3Req.slug).toBe('black-forest-labs/flux-3-image');
    expect(flux3Req.resolution).toBe('2K');
    expect(flux3Req.body.seed).toBeUndefined();
    expect(flux3Req.body.output_format).toBeUndefined();

    const customSheetModel = { ...MODELS['seedream-5.5'], text: () => 'CUSTOM 2X2 HERO SHEET PROMPT' };
    const sheetReq = buildOpenRouterImageRequest(customSheetModel, sampleInput());
    expect(sheetReq.body.prompt).toBe('CUSTOM 2X2 HERO SHEET PROMPT');
  });
});

describe('OpenRouter HTTP wire protocol (images, vision, retries, browser proxy)', () => {
  it('posts to /images, decodes b64_json, propagates actual usage.cost, and routes vision via /chat/completions', async () => {
    const calls: { path: string; auth?: string; referer?: string; title?: string; body: Record<string, unknown> }[] = [];
    const baseUrl = await startMockServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      calls.push({
        path: req.url ?? '',
        auth: req.headers.authorization,
        referer: req.headers['http-referer'] as string | undefined,
        title: req.headers['x-title'] as string | undefined,
        body: parsed,
      });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/images') {
        res.end(JSON.stringify({
          id: 'or-img-001',
          data: [{ b64_json: TINY_PNG_B64, revised_prompt: 'industrial cast-iron valve' }],
          usage: { cost: 0.0412 },
        }));
      } else if (req.url === '/chat/completions') {
        res.end(JSON.stringify({
          id: 'or-vlm-001',
          choices: [{ message: { content: 'bronze pressure gauge' } }],
          usage: { cost: 0.0014 },
        }));
      } else {
        res.statusCode = 404;
        res.end();
      }
    });

    const editRes = await runOpenRouterEdit(MODELS['seedream-5.5'], sampleInput(), undefined, {
      openrouterUrl: baseUrl,
      openrouterKey: 'sk-or-v1-test-key-0123456789abcdef',
      fetchImpl: fetch,
    });
    expect(editRes.requestId).toBe('or-img-001');
    expect(editRes.cost).toBeCloseTo(0.0412, 6);
    expect(editRes.image.width).toBe(2048);
    expect(editRes.expanded).toMatchObject({ model: 'bytedance-seed/seedream-5-5', resolution: '2K' });
    expect(calls[0].path).toBe('/images');
    expect(calls[0].auth).toBe('Bearer sk-or-v1-test-key-0123456789abcdef');
    expect(calls[0].title).toBe('Potemkin3D');
    expect(calls[0].body.seed).toBeUndefined();

    const vlmRes = await runOpenRouterVision('Identify this highlighted part.', [TINY_DATA_URL], undefined, {
      openrouterUrl: baseUrl,
      openrouterKey: 'sk-or-v1-test-key-0123456789abcdef',
      fetchImpl: fetch,
    });
    expect(vlmRes.text).toBe('bronze pressure gauge');
    expect(vlmRes.cost).toBeCloseTo(0.0014, 6);
    expect(calls[1].path).toBe('/chat/completions');
    expect(calls[1].body.model).toBe(DEFAULT_OPENROUTER_VISION_MODEL);
  });

  it('fetches remote URL output images, retries transient 429/503, and fails fast on 400', async () => {
    let attempts = 0;
    let baseUrl = '';
    baseUrl = await startMockServer(async (req, res) => {
      if (req.url === '/out.png') {
        res.setHeader('content-type', 'image/png');
        res.end(Buffer.from(TINY_PNG_B64, 'base64'));
        return;
      }
      attempts++;
      if (attempts === 1) {
        res.statusCode = 429;
        res.end('rate limited');
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        id: 'or-img-retry',
        data: [{ url: `${baseUrl}/out.png` }],
        usage: { cost: 0.015 },
      }));
    });

    const r = await runOpenRouterEdit(MODELS['flux3-klein'], sampleInput({ size: 1024 }), undefined, {
      openrouterUrl: baseUrl,
      openrouterKey: 'sk-or-v1-retry-test',
      openrouterRetries: 3,
      openrouterRetryDelayMs: 5,
      fetchImpl: fetch,
    });
    expect(attempts).toBe(2);
    expect(r.requestId).toBe('or-img-retry');
    expect(r.cost).toBeCloseTo(0.015, 6);

    let badCalls = 0;
    const badUrl = await startMockServer((_req, res) => {
      badCalls++;
      res.statusCode = 400;
      res.end('invalid model');
    });
    await expect(
      runOpenRouterEdit(MODELS['flux3-klein'], sampleInput(), undefined, {
        openrouterUrl: badUrl,
        openrouterKey: 'sk-or-v1-bad',
        openrouterRetries: 3,
        openrouterRetryDelayMs: 5,
        fetchImpl: fetch,
      }),
    ).rejects.toThrow(/HTTP 400/);
    expect(badCalls).toBe(1);
  });

  it('uses server-side /api/openrouter/* proxy in browser mode without leaking Authorization headers', async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    vi.stubGlobal('window', { location: { origin: 'http://127.0.0.1:5173' } });
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      seen.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
      return new Response(JSON.stringify({ id: 'proxy-1', data: [{ b64_json: TINY_PNG_B64 }], usage: { cost: 0.02 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const prevEnv = process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    try {
      configureOpenRouter(undefined);
      expect(hasOpenRouterKey()).toBe(false);
      const r = await runOpenRouterEdit(MODELS['flux3-klein'], sampleInput(), undefined, {
        openrouterUrl: DEFAULT_OPENROUTER_URL,
      });
      expect(r.requestId).toBe('proxy-1');
      expect(seen[0].url).toBe('/api/openrouter/images');
      expect(seen[0].headers.Authorization).toBeUndefined();
    } finally {
      if (prevEnv !== undefined) process.env.OPENROUTER_API_KEY = prevEnv;
    }
  });
});

describe('Provider router, quoting, automation schemas, and redaction for OpenRouter', () => {
  it('routes edits and vision via openrouterProvider, falls back from local to openrouter, and disables fal-only plane quotes', async () => {
    const baseUrl = await startMockServer(async (req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/images') {
        res.end(JSON.stringify({ id: 'or-routed', data: [{ b64_json: TINY_PNG_B64 }], usage: { cost: 0.039 } }));
      } else if (req.url === '/chat/completions') {
        res.end(JSON.stringify({ choices: [{ message: { content: 'handwheel' } }], usage: { cost: 0.001 } }));
      } else {
        res.statusCode = 404;
        res.end();
      }
    });

    configureProvider({
      provider: 'openrouter',
      openrouterUrl: baseUrl,
      openrouterKey: 'sk-or-v1-router-test',
      fetchImpl: fetch,
    });
    expect(isLocalRoute()).toBe(false);
    expect(hasFalAccess()).toBe(false);
    expect(hasFalAccess({ provider: 'openrouter', providerFallback: 'fal' })).toBe(true);

    const routedEdit = await routeEdit(MODELS['seedream-5.5'], sampleInput());
    expect(routedEdit.providerUsed).toBe('openrouter');
    expect(routedEdit.cost).toBeCloseTo(0.039, 6);

    const routedVlm = await routeVision('Name this part.', [TINY_DATA_URL]);
    expect(routedVlm.providerUsed).toBe('openrouter');
    expect(routedVlm.text).toBe('handwheel');

    // Fallback from unreachable local endpoint to OpenRouter
    const rescued = await routeEdit(MODELS['flux3-klein'], sampleInput(), undefined, {
      provider: 'local',
      providerFallback: 'openrouter',
      localBackend: 'diffusers',
      localUrl: 'http://127.0.0.1:1',
      openrouterUrl: baseUrl,
      openrouterKey: 'sk-or-v1-router-test',
      fetchImpl: fetch,
    });
    expect(rescued.providerUsed).toBe('openrouter');

    // Quote skips fal-only MoGe-2 plane checks when provider is openrouter without fal fallback
    const dummyPlan = {
      views: [{ kind: 'level' }, { kind: 'level' }],
      waves: [[0], [1]],
      covered: 1,
    } as unknown as Parameters<typeof quote>[0];
    const qOr = quote(dummyPlan, { firstModel: 'seedream-5.5', fillModel: 'seedream-5.5', viewSize: 2048, planes: true, provider: 'openrouter' });
    const qFal = quote(dummyPlan, { firstModel: 'seedream-5.5', fillModel: 'seedream-5.5', viewSize: 2048, planes: true, provider: 'fal' });
    expect(qOr.planes).toBe(0);
    expect(qFal.planes).toBeGreaterThan(0);
  });
});
