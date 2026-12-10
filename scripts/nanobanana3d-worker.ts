// SPDX-License-Identifier: Apache-2.0
// Cloudflare Worker entrypoint for https://nanobanana3d.wrong.systems
// Only runs on `/` (all static assets & `/llms.txt` bypass the Worker directly):
// - Serves `/llms.txt` directly when an AI agent or CLI requests Markdown/plain text or uses an LLM crawler UA.
// - Serves `/index.html` to browsers with a `Link: </llms.txt>; rel="alternate"; type="text/markdown"` discovery header.

interface Env {
  ASSETS: {
    fetch(input: Request | URL | string): Promise<Response>;
  };
}

const AGENT_UA_RE =
  /ClaudeBot|Claude-Web|Claude-User|Anthropic|GPTBot|ChatGPT-User|OAI-SearchBot|OpenAI|PerplexityBot|Google-Extended|Gemini|Cursor|Codex|Aider|Cline|Windsurf|Manus|Devin|CCBot|ExaBot|Firecrawl|Jina|curl\/|wget\/|python-requests|Python-urllib|httpx|aiohttp|axios|undici|node-fetch|got\/|Go-http-client|reqwest|Bun\/|Deno\//i;

function prefersMarkdownOrAgent(req: Request): boolean {
  const accept = (req.headers.get('accept') || '').toLowerCase();
  const ua = req.headers.get('user-agent') || '';
  if (accept.includes('text/markdown')) return true;
  if (accept.includes('text/plain') && !accept.includes('text/html')) return true;
  if (!accept.includes('text/html') && AGENT_UA_RE.test(ua)) return true;
  if (AGENT_UA_RE.test(ua) && !ua.includes('Mozilla/5.0')) return true;
  return false;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/' && prefersMarkdownOrAgent(request)) {
      const llmsUrl = new URL('/llms.txt', url.origin);
      const assetRes = await env.ASSETS.fetch(llmsUrl);
      const headers = new Headers(assetRes.headers);
      headers.set('Content-Type', 'text/markdown; charset=utf-8');
      headers.set('Link', '</llms.txt>; rel="alternate"; type="text/markdown"');
      headers.set('Vary', 'Accept, User-Agent');
      headers.set('Access-Control-Allow-Origin', '*');
      return new Response(assetRes.body, { status: assetRes.status, headers });
    }

    const res = await env.ASSETS.fetch(request);
    const headers = new Headers(res.headers);
    headers.set('Link', '</llms.txt>; rel="alternate"; type="text/markdown"');
    headers.set('Vary', 'Accept, User-Agent');
    return new Response(res.body, { status: res.status, headers });
  },
};
