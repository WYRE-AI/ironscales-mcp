/**
 * Cloudflare Workers Streamable HTTP entry. Every /mcp request except OPTIONS
 * requires X-Gateway-S2S signed with CONDUIT_S2S_SECRET in all auth modes.
 * Only local development with MCP_ALLOW_INSECURE_DEV=1 permits an empty secret.
 * Gateway mode reads Ironscales credentials from request headers. The default
 * uses Worker bindings. Health probes and preflight remain open.
 */
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { createServer } from './server.js';
import { runWithCredentials } from './utils/client.js';
import { KNOWN_PLACEHOLDER_SECRETS, S2S_HEADER, verifyS2sHeader } from './s2s-verify.js';

const MIN_S2S_SECRET_LENGTH = 32;

/** Worker bindings: vendor credentials, AUTH_MODE, CONDUIT_S2S_SECRET, CORS_ALLOWED_ORIGINS and the local-development flag MCP_ALLOW_INSECURE_DEV. */
export interface Env {
  IRONSCALES_API_KEY?: string;
  IRONSCALES_COMPANY_ID?: string;
  AUTH_MODE?: string;
  CONDUIT_S2S_SECRET?: string;
  MCP_ALLOW_INSECURE_DEV?: string;
  CORS_ALLOWED_ORIGINS?: string;
}

/**
 * Module-worker fetch export.
 *
 * Cloudflare's `ExportedHandler` is declared by `@cloudflare/workers-types`,
 * which is not part of this compilation. That package's `Request` and
 * `Response` are different types from the Web Standard globals this file
 * shares with the MCP SDK, so naming `ExportedHandler` here does not
 * typecheck. This alias checks the fetch shape we actually export.
 */
interface WorkerFetchHandler<E> {
  fetch(request: Request, env: E): Promise<Response>;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const response = await handleRequest(request, env);
    const headers = new Headers(response.headers);
    headers.set('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    headers.set(
      'Access-Control-Allow-Headers',
      'Content-Type, Accept, Authorization, X-Gateway-S2S, Mcp-Session-Id, MCP-Protocol-Version, X-Ironscales-API-Key, X-Ironscales-Company-ID'
    );
    headers.set('Access-Control-Expose-Headers', 'Mcp-Session-Id');
    headers.delete('Access-Control-Allow-Origin');
    const allowedOrigins = env.CORS_ALLOWED_ORIGINS?.trim();
    if (allowedOrigins) {
      const vary = headers.get('Vary')?.split(',');
      if (!vary?.some((field) => field.trim().toLowerCase() === 'origin')) {
        headers.append('Vary', 'Origin');
      }
      const origin = request.headers.get('Origin');
      if (origin && origin !== '*' && allowedOrigins.split(',').some((entry) => entry.trim() === origin)) {
        headers.set('Access-Control-Allow-Origin', origin);
      }
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  },
} satisfies WorkerFetchHandler<Env>;

async function handleRequest(request: Request, env: Env): Promise<Response> {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204 });

  const { pathname } = new URL(request.url);
  if (pathname === '/health' || pathname === '/healthz') {
    return Response.json({
      status: 'ok',
      transport: 'cloudflare-worker',
      timestamp: new Date().toISOString(),
    });
  }
  if (pathname !== '/mcp') return Response.json({ error: 'Not found' }, { status: 404 });

  const secret = env.CONDUIT_S2S_SECRET?.trim() ?? '';
  if (
    (secret.length > 0 && secret.length < MIN_S2S_SECRET_LENGTH) ||
    KNOWN_PLACEHOLDER_SECRETS.has(secret.toLowerCase()) ||
    (!secret && env.MCP_ALLOW_INSECURE_DEV !== '1')
  ) {
    return Response.json(
      { error: `CONDUIT_S2S_SECRET must be a non-placeholder secret of at least ${MIN_S2S_SECRET_LENGTH} characters.` },
      { status: 503 }
    );
  }
  if (secret && !verifyS2sHeader(request.headers.get(S2S_HEADER) ?? undefined, secret)) {
    return Response.json(
      { error: 'Missing or invalid X-Gateway-S2S header: this endpoint only accepts requests signed by the gateway.' },
      { status: 401 }
    );
  }

  const mode = env.AUTH_MODE || 'env';
  if (mode !== 'env' && mode !== 'gateway') {
    return Response.json({ error: 'Invalid AUTH_MODE: expected "env" or "gateway".' }, { status: 400 });
  }
  const gateway = mode === 'gateway';
  const apiKey = gateway ? request.headers.get('X-Ironscales-API-Key') : env.IRONSCALES_API_KEY;
  const companyId = gateway ? request.headers.get('X-Ironscales-Company-ID') : env.IRONSCALES_COMPANY_ID;
  if (gateway && (!apiKey || !companyId)) {
    return Response.json(
      { error: 'Missing credentials. Gateway must inject X-Ironscales-API-Key and X-Ironscales-Company-ID headers.' },
      { status: 401 }
    );
  }

  return runWithCredentials({ apiKey: apiKey ?? '', companyId: companyId ?? '' }, async () => {
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    const server = createServer();
    await server.connect(transport);
    return transport.handleRequest(request);
  });
}
