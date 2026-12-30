import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import * as mcpServer from '../server.js';
import worker, { type Env } from '../worker.js';

const secret = 'worker-test-signing-key-for-local-tests';
const configured = { CONDUIT_S2S_SECRET: secret };
const origin = 'https://client.example';
const allowOrigin = 'Access-Control-Allow-Origin';

function sign(key = secret, seconds = Math.floor(Date.now() / 1000)) {
  const timestamp = `t=${seconds}`;
  const signature = createHmac('sha256', key).update(timestamp).digest('hex');
  return `${timestamp},v1=${signature}`;
}

function post(env: Env, signature?: string, requestOrigin = origin, extraHeaders: Record<string, string> = {}) {
  const headers = new Headers({
    Accept: 'application/json, text/event-stream',
    'Content-Type': 'application/json',
    Origin: requestOrigin,
    ...extraHeaders,
  });
  if (signature) headers.set('X-Gateway-S2S', signature);
  return worker.fetch(
    new Request('https://worker.local/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    }),
    env
  );
}

describe('Worker gateway signing', () => {
  it.each([undefined, 'env', 'gateway', 'invalid'])(
    'refuses a missing secret before creating the server with AUTH_MODE=%s',
    async (mode) => {
      const create = vi.spyOn(mcpServer, 'createServer');
      try {
        const res = await post({ AUTH_MODE: mode });
        expect(res.status).toBe(503);
        expect(await res.json()).toMatchObject({
          error: expect.stringContaining('CONDUIT_S2S_SECRET'),
        });
        expect(create).not.toHaveBeenCalled();
      } finally {
        create.mockRestore();
      }
    }
  );

  it('allows an empty secret only with the local development flag', async () => {
    expect((await post({ MCP_ALLOW_INSECURE_DEV: '1' })).status).toBe(200);
    expect((await post({ MCP_ALLOW_INSECURE_DEV: 'true' })).status).toBe(503);
    const placeholder = await post({ CONDUIT_S2S_SECRET: '  ChangeMe ', MCP_ALLOW_INSECURE_DEV: '1' });
    expect(placeholder.status).toBe(503);
  });

  it.each([undefined, '1'])('rejects a 31-character secret with dev flag %s', async (flag) => {
    const key = 'x'.repeat(31);
    const res = await post({ CONDUIT_S2S_SECRET: key, MCP_ALLOW_INSECURE_DEV: flag }, sign(key));
    expect(res.status).toBe(503);
  });

  it('rejects an unknown mode after signing succeeds', async () => {
    const res = await post({ ...configured, AUTH_MODE: 'invalid' }, sign());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid AUTH_MODE: expected "env" or "gateway".' });
  });

  it.each(['GET', 'DELETE'])('requires a signature on %s requests', async (method) => {
    const request = new Request('https://worker.local/mcp', { method });
    expect((await worker.fetch(request, configured)).status).toBe(401);
  });

  it.each([undefined, 'env', 'gateway', 'invalid'])('checks signing first with AUTH_MODE=%s', async (mode) => {
    const res = await post({ ...configured, AUTH_MODE: mode, MCP_ALLOW_INSECURE_DEV: '1' });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: 'Missing or invalid X-Gateway-S2S header: this endpoint only accepts requests signed by the gateway.',
    });
  });

  it('refuses wrong and expired signatures', async () => {
    expect((await post(configured, sign('wrong-key-for-worker-signature-tests'))).status).toBe(401);
    const expired = sign(secret, Math.floor(Date.now() / 1000) - 301);
    expect((await post(configured, expired)).status).toBe(401);
  });

  it.each([undefined, '', 'env'])('serves signed requests with a 32-character key and AUTH_MODE=%s', async (mode) => {
    const secret = 'x'.repeat(32);
    const res = await post({ AUTH_MODE: mode, CONDUIT_S2S_SECRET: `  ${secret}  ` }, sign(secret));
    expect(res.status).toBe(200);
    const data = (await res.text()).split('\n').find((line) => line.startsWith('data: '));
    expect(JSON.parse(data!.slice(6))).toMatchObject({ id: 1, result: {} });
  });

  it('requires both Ironscales headers in gateway mode even with Worker credentials', async () => {
    const env = { ...configured, AUTH_MODE: 'gateway', IRONSCALES_API_KEY: 'key', IRONSCALES_COMPANY_ID: '123' };
    expect((await post(env, sign())).status).toBe(401);
    const res = await post(env, sign(), origin, {
      'X-Ironscales-API-Key': 'gateway-key',
      'X-Ironscales-Company-ID': '456',
    });
    expect(res.status).toBe(200);
  });
});

describe('Worker CORS', () => {
  it.each([undefined, `https://other.example, ${origin}`])(
    'applies the origin policy to every route with allowlist %s',
    async (CORS_ALLOWED_ORIGINS) => {
      const env = { CORS_ALLOWED_ORIGINS };
      const request = (path: string, method = 'GET') =>
        worker.fetch(new Request(`https://worker.local${path}`, { method, headers: { Origin: origin } }), env);
      const responses = [
        await request('/health'),
        await request('/healthz'),
        await request('/mcp', 'OPTIONS'),
        await post({ ...env, ...configured }, sign()),
        await post({ ...env, ...configured }),
        await post(env),
        await request('/unknown'),
      ];
      expect(responses.map((res) => res.status)).toEqual([200, 200, 204, 200, 401, 503, 404]);
      for (const res of responses) {
        expect(res.headers.get(allowOrigin)).toBe(CORS_ALLOWED_ORIGINS ? origin : null);
        if (CORS_ALLOWED_ORIGINS) expect(res.headers.get('Vary')).toContain('Origin');
      }
    }
  );

  it('varies by Origin when the request omits Origin', async () => {
    const res = await worker.fetch(new Request('https://worker.local/health'), { CORS_ALLOWED_ORIGINS: origin });
    expect(res.headers.get(allowOrigin)).toBeNull();
    expect(res.headers.get('Vary')).toBe('Origin');
  });

  it.each(['https://client.example.other', '*'])('does not echo %s', async (value) => {
    const res = await post({ CORS_ALLOWED_ORIGINS: `${origin}, *` }, undefined, value);
    expect(res.headers.get('Vary')).toBe('Origin');
    expect(res.headers.get(allowOrigin)).toBeNull();
  });
});
