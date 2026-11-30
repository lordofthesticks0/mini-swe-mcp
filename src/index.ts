import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { loadConfig } from "./config";
import { buildMcpServer } from "./mcp";
import { OAuth, htmlPage } from "./oauth";

const cfg = loadConfig();
const oauth = new OAuth(cfg);

const CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers":
    "authorization, content-type, mcp-session-id, mcp-protocol-version, last-event-id",
  "access-control-expose-headers": "mcp-session-id, www-authenticate",
};

function base(req: Request): string {
  if (cfg.publicUrl) return cfg.publicUrl;
  const url = new URL(req.url);
  const proto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() || url.protocol.replace(":", "");
  const host = req.headers.get("x-forwarded-host")?.split(",")[0]?.trim() || url.host;
  return `${proto}://${host}`;
}

function unauthorized(req: Request): Response {
  const header = req.headers.get("authorization");
  const detail = header ? 'error="invalid_token", ' : "";
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized" } }),
    {
      status: 401,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
        "www-authenticate": `Bearer ${detail}realm="shell-mcp", resource_metadata="${base(req)}/.well-known/oauth-protected-resource"`,
        ...CORS,
      },
    },
  );
}

async function handleMcp(req: Request): Promise<Response> {
  const header = req.headers.get("authorization") ?? "";
  const bearer = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  if (!bearer || !oauth.verify(bearer)) return unauthorized(req);

  // Stateless: a fresh server + transport per request, no session bookkeeping.
  const server = buildMcpServer(cfg);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: false,
  });
  await server.connect(transport);

  const response = await transport.handleRequest(req);
  for (const [key, value] of Object.entries(CORS)) response.headers.set(key, value);
  return response;
}

const server = Bun.serve({
  hostname: cfg.host,
  port: cfg.port,
  idleTimeout: 255,
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }

    if (path === "/healthz") {
      return Response.json({ ok: true, name: "mini-swe-agent" });
    }

    if (path === "/.well-known/oauth-authorization-server" || path === "/.well-known/oauth-authorization-server/mcp") {
      return oauth.metadata(base(req));
    }

    if (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp") {
      return oauth.protectedResource(base(req));
    }

    if ((path === "/oauth/register" || path === "/register") && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      return oauth.register(body);
    }

    if (path === "/oauth/authorize" || path === "/authorize") {
      return oauth.authorize(req);
    }

    if ((path === "/oauth/token" || path === "/token") && req.method === "POST") {
      return oauth.exchange(req);
    }

    if ((path === "/oauth/revoke" || path === "/revoke") && req.method === "POST") {
      const body = await req.text();
      const tokenValue = new URLSearchParams(body).get("token");
      if (tokenValue) oauth.revoke(tokenValue);
      return new Response(null, { status: 200, headers: { "cache-control": "no-store" } });
    }

    if (path === "/mcp") {
      if (req.method !== "POST" && req.method !== "GET" && req.method !== "DELETE") {
        return new Response("Method not allowed", { status: 405, headers: CORS });
      }
      return handleMcp(req);
    }

    if (path === "/") {
      return htmlPage(
        "mini-swe-agent MCP",
        `<p>A <a href="https://github.com/SWE-agent/mini-swe-agent">mini-swe-agent</a> harness over MCP. One <code>bash</code> tool, one user.</p>
<p>MCP endpoint: <code>${base(req)}/mcp</code><br>OAuth metadata: <a href="/.well-known/oauth-authorization-server">/.well-known/oauth-authorization-server</a></p>
<p>Point an MCP client at the endpoint above and it will be walked through sign-in.</p>`,
      );
    }

    return new Response("Not found", { status: 404 });
  },
});

const originDisplay = cfg.publicUrl || `http://${server.hostname}:${server.port}`;
console.log(`[mini-swe-agent] listening on http://${server.hostname}:${server.port}`);
console.log(`[mini-swe-agent] public url: ${cfg.publicUrl || "(derived from request)"}`);
console.log(`[mini-swe-agent] mcp endpoint: ${originDisplay}/mcp`);
