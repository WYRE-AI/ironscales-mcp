# Ironscales MCP Server

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](https://opensource.org/licenses/Apache-2.0)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18.0.0-brightgreen.svg)](https://nodejs.org/)

A Model Context Protocol (MCP) server for Ironscales email security. Enables AI assistants to investigate phishing incidents, manage email classification, execute remediations, and view security statistics.

This is a [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server that connects Claude (or any MCP-compatible AI) to your Ironscales environment.

> **Part of the [MSP Claude Plugins](https://github.com/WYRE-AI) ecosystem** — a growing suite of AI integrations for the MSP stack. Built by MSPs, for MSPs.

## Deployment models

### Behind Conduit (supported)

Conduit runs `ironscales-mcp` as a container sidecar and calls it through the Conduit gateway.
The gateway signs every `/mcp` request with `X-Gateway-S2S`.
Behind Conduit, `CONDUIT_S2S_SECRET` is the per-vendor key Conduit issues, not a shared master secret.

### Self-hosted Node container (supported, with S2S)

Set `CONDUIT_S2S_SECRET` and sign every `/mcp` request with a valid `X-Gateway-S2S` header.
The image defaults to `AUTH_MODE=gateway`, which requires `X-Ironscales-API-Key` and
`X-Ironscales-Company-ID` on each request. With `AUTH_MODE=env` or when the mode is unset,
provide `IRONSCALES_API_KEY` and `IRONSCALES_COMPANY_ID` in the environment.

The Node HTTP server refuses to start with a missing or known placeholder secret.
If set, `AUTH_MODE` must be `env` or `gateway` for Node HTTP to start.
For local development only, `MCP_ALLOW_INSECURE_DEV=1` permits an empty secret and
forces a loopback bind. A non-loopback `MCP_HTTP_HOST` is refused in that case.

### Self-hosted Cloudflare Worker (not supported for production)

The Worker entry (`src/worker.ts`) requires `CONDUIT_S2S_SECRET` as a Worker secret.
Every `/mcp` request except OPTIONS preflight must carry a valid `X-Gateway-S2S`
header signed with that secret. A missing or invalid signature returns 401.
A missing secret, a placeholder, or a secret shorter than 32 characters returns 503. For local development only,
`MCP_ALLOW_INSECURE_DEV=1` permits an empty secret. Short non-empty secrets and placeholders are always refused.

The Worker defaults to `AUTH_MODE=env` and reads the Ironscales credentials from
Worker bindings. Set `AUTH_MODE=gateway` to require the same credential headers as Node.
An empty Worker mode defaults to `env`. Any other mode besides `env` or `gateway` returns 400 after S2S verification.
Both health routes (`/health` and `/healthz`) remain open. OPTIONS returns 204.

By default the Worker sends no `Access-Control-Allow-Origin` header. Set
`CORS_ALLOWED_ORIGINS` to a comma-separated list of exact origins to echo a matching
`Origin`. With the list configured, every response includes `Vary: Origin`. Wildcards are ignored.

### Durable Objects

This repo does not ship a Durable Object entry.

## Interactive Incident Card (MCP Apps)

`ironscales_incidents_get` renders as an interactive card in MCP Apps hosts
(Claude Desktop/web) showing the phishing incident's subject, status, severity,
sender, affected recipients, and threat indicators; plain-JSON behavior is
unchanged in other hosts. The card is read-only — remediation stays with the
model-driven remediation tools. It is neutral by default and brandable via
`window.__BRAND__` injection or `MCP_BRAND_*` env vars (`MCP_BRAND_NAME`,
`MCP_BRAND_LOGO_URL`, `MCP_BRAND_PRIMARY_COLOR`, `MCP_BRAND_ACCENT_COLOR`,
`MCP_BRAND_BG`, `MCP_BRAND_TEXT`) — no rebuild needed.

## Installation

```bash
npm install @wyre-ai/ironscales-mcp
```

## Configuration

Copy [`.env.example`](.env.example) and set the variables below.

| Variable | Required | Description |
|----------|----------|-------------|
| `IRONSCALES_API_KEY` | For stdio and `AUTH_MODE=env` | Ironscales API key |
| `IRONSCALES_COMPANY_ID` | For stdio and `AUTH_MODE=env` | Ironscales company ID |
| `MCP_TRANSPORT` | No | `stdio` (default) or `http` |
| `AUTH_MODE` | No | `gateway` (Docker image and Compose) or `env`. Gateway mode requires `X-Ironscales-API-Key` and `X-Ironscales-Company-ID` on each `/mcp` request and never falls back to `IRONSCALES_*`. `env` uses those variables only after S2S auth succeeds. Unset means `env` (stdio and single-tenant HTTP). |
| `CONDUIT_S2S_SECRET` | Yes for HTTP | Service-to-service secret. Use at least 32 characters after trimming surrounding whitespace. The Node HTTP server logs an error and exits non-zero when this is empty or a known placeholder (`changeme`, `secret`, `replace-me`, `replace-with-a-real-secret`, and the other example values). Generate one with `openssl rand -hex 32`. Compose will not start without it. The value is never logged. |
| `MCP_ALLOW_INSECURE_DEV` | No | Set to exactly `1` only for local development to start Node HTTP without `CONDUIT_S2S_SECRET`. The process logs a warning, does not enforce `X-Gateway-S2S`, and binds `127.0.0.1` only. A non-loopback `MCP_HTTP_HOST` refuses to start. Node HTTP still rejects known placeholders and non-empty secrets shorter than 32 characters. |
| `MCP_HTTP_HOST` | No | Bind address when a real `CONDUIT_S2S_SECRET` is set. Unset keeps `0.0.0.0`, the historical container bind. The image and Compose set `0.0.0.0` inside the container. |
| `MCP_HTTP_PORT` | No | HTTP port. Defaults to `8080`. |

`/health` and `/healthz` are health checks (no credentials required) and do not read credentials. The stdio transport does not use `CONDUIT_S2S_SECRET`.

### HTTP authentication

With `MCP_TRANSPORT=http` and `CONDUIT_S2S_SECRET` set, every `/mcp` request must include `X-Gateway-S2S`. The check is `verifyS2sHeader` in [`src/s2s-verify.ts`](src/s2s-verify.ts): the header value is `t=<unix seconds>,v1=<hex>`, where the hex is HMAC-SHA256 of the literal string `t=<unix seconds>` keyed with `CONDUIT_S2S_SECRET` (64 lowercase hex characters). The timestamp must be within 300 seconds of the server clock. A missing or invalid header is HTTP 401, before vendor credentials are read.

```bash
TS=$(date +%s)
SIG=$(printf 't=%s' "$TS" | openssl dgst -sha256 -hmac "$CONDUIT_S2S_SECRET" -hex | awk '{print $NF}')
curl -sS http://127.0.0.1:8080/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H "X-Gateway-S2S: t=${TS},v1=${SIG}" \
  -H "X-Ironscales-API-Key: $IRONSCALES_API_KEY" \
  -H "X-Ironscales-Company-ID: $IRONSCALES_COMPANY_ID" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

In `AUTH_MODE=gateway`, `/mcp` also requires `X-Ironscales-API-Key` and `X-Ironscales-Company-ID`. Those headers are the only credential source for that request. `AUTH_MODE=env` still requires the signed `X-Gateway-S2S` header, then uses `IRONSCALES_API_KEY` and `IRONSCALES_COMPANY_ID` from the environment.

## Usage

### Running with Claude Desktop

Add to your Claude Desktop `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "ironscales-mcp": {
      "command": "npx",
      "args": ["@wyre-ai/ironscales-mcp"],
      "env": {
        "IRONSCALES_API_KEY": "your-ironscales-api-key"
        "IRONSCALES_COMPANY_ID": "your-ironscales-company-id"
      }
    }
  }
}
```

### Running with Claude Code (CLI)

```bash
claude mcp add ironscales-mcp \
  -e IRONSCALES_API_KEY=your-value \
  -e IRONSCALES_COMPANY_ID=your-value \
  -- npx -y @wyre-ai/ironscales-mcp
```

### Docker

The image listens on `0.0.0.0` inside the container (`MCP_HTTP_HOST`) and defaults to `AUTH_MODE=gateway`. Publish the port on loopback and pass a real S2S secret. In gateway mode, Ironscales credentials arrive on each request as headers; they are not read from the environment.

```bash
# Placeholder values are rejected at startup; generate a real secret first.
export CONDUIT_S2S_SECRET="$(openssl rand -hex 32)"
docker build -t ironscales-mcp .
docker run \
  -e CONDUIT_S2S_SECRET \
  -p 127.0.0.1:8080:8080 \
  ironscales-mcp
```

Compose refuses to start when `CONDUIT_S2S_SECRET` is unset. The gateway service sets `AUTH_MODE=gateway`, does not inject `IRONSCALES_API_KEY` or `IRONSCALES_COMPANY_ID`, and publishes `127.0.0.1:8080:8080`:

```bash
export CONDUIT_S2S_SECRET="$(openssl rand -hex 32)"
docker compose up
```

Single-tenant HTTP (`AUTH_MODE=env`) still requires the S2S secret, then uses `IRONSCALES_API_KEY` and `IRONSCALES_COMPANY_ID`. It is separate from the gateway Compose service above.

```bash
export CONDUIT_S2S_SECRET="$(openssl rand -hex 32)"
docker run \
  -e CONDUIT_S2S_SECRET \
  -e AUTH_MODE=env \
  -e IRONSCALES_API_KEY=your-value \
  -e IRONSCALES_COMPANY_ID=your-value \
  -p 127.0.0.1:8080:8080 \
  ironscales-mcp
```

Local HTTP without a secret is development-only. It binds `127.0.0.1` and logs a warning. A non-loopback `MCP_HTTP_HOST` (including the image default `0.0.0.0`) makes startup exit:

```bash
MCP_TRANSPORT=http MCP_HTTP_HOST=127.0.0.1 MCP_ALLOW_INSECURE_DEV=1 npm run start:http
```

## Available Tools

Every tool is listed and callable immediately; there is no domain to enter first.
The groupings below are documentation only.

> **Upgrading?** `ironscales_navigate` and `ironscales_back` are removed. Call the
> domain tools directly. `ironscales_status` still works and now lists the available tools.

### Status
- `ironscales_status` - Connection status and the available tools

### Allowlist
- `ironscales_allowlist_manage` - Manage email allowlists and blocklists

### Email
- `ironscales_email_classify` - Email investigation and classification

### Incidents
- `ironscales_incidents_list` - List phishing incidents
- `ironscales_incidents_get` - Get a phishing incident

### Remediation
- `ironscales_remediation_act` - Execute email remediations and quarantine

### Stats
- `ironscales_stats_company` - Security statistics and reporting


## Development

```bash
# Clone the repository
git clone https://github.com/WYRE-AI/ironscales-mcp.git
cd ironscales-mcp

# Install dependencies
npm install

# Build
npm run build

# Run tests
npm test
```

## Contributing

Contributions are welcome! Please see [CONTRIBUTING.md](CONTRIBUTING.md) if present, or open an issue to discuss changes.

## Verifying the image

Release images on `ghcr.io/wyre-ai/ironscales-mcp` are signed with
[cosign](https://docs.sigstore.dev/cosign/overview/) keyless signing (Sigstore,
GitHub OIDC) by the shared
[release workflow](https://github.com/WYRE-AI/reusable-workflows#verifying-the-image).
Releases published before signing was turned on are not signed.

**cosign v3 or later is required.** Images are signed with cosign v3, which uses
the new Sigstore bundle format; cosign v2 does not find the signature.

Resolve the tag to a digest, then verify the digest:

```bash
IMAGE=ghcr.io/wyre-ai/ironscales-mcp
DIGEST=$(docker buildx imagetools inspect "$IMAGE:latest" --format '{{json .Manifest.Digest}}' | tr -d '"')

cosign verify "$IMAGE@$DIGEST" \
  --certificate-identity-regexp '^https://github\.com/WYRE-AI/reusable-workflows/\.github/workflows/mcp-server-release\.yml@.+$' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-github-workflow-repository WYRE-AI/ironscales-mcp \
  --certificate-github-workflow-ref refs/heads/main \
  --certificate-github-workflow-trigger push
```

Deploy by the `@sha256:...` digest, not a tag. Each release's workflow summary
prints the digest and this command with the values filled in.

## License

Licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE) for details.
