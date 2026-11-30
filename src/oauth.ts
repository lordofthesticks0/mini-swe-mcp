import { createHash, timingSafeEqual } from "node:crypto";
import type { Config } from "./config";

const CODE_TTL_MS = 60_000;
const LOGIN_WINDOW_MS = 5 * 60_000;
const LOGIN_MAX_FAILURES = 8;
const LOGIN_LOCKOUT_MS = 60_000;

type PendingCode = {
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  expiresAt: number;
};

type AccessGrant = {
  scope: string;
  expiresAt: number;
};

type RefreshGrant = {
  scope: string;
  expiresAt: number;
};

function token(bytes = 32): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64url");
}

function s256(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

function safeEqual(a: string, b: string): boolean {
  const left = createHash("sha256").update(a).digest();
  const right = createHash("sha256").update(b).digest();
  return timingSafeEqual(left, right);
}

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      pragma: "no-cache",
      ...extra,
    },
  });
}

function isLoopback(uri: string): boolean {
  try {
    const url = new URL(uri);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    return ["localhost", "127.0.0.1", "[::1]", "::1"].includes(url.hostname);
  } catch {
    return false;
  }
}

export class OAuth {
  private codes = new Map<string, PendingCode>();
  private accessTokens = new Map<string, AccessGrant>();
  private refreshTokens = new Map<string, RefreshGrant>();
  private redirects = new Set<string>();
  private failures: number[] = [];
  private lockedUntil = 0;

  constructor(private readonly cfg: Config) {}

  private clientOk(clientId: string | null, clientSecret: string | null): boolean {
    if (clientId !== this.cfg.clientId) return false;
    // Public clients send no secret; confidential ones must match the baked one.
    if (clientSecret === null) return true;
    return safeEqual(clientSecret, this.cfg.clientSecret);
  }

  private redirectOk(uri: string): boolean {
    if (this.cfg.allowAnyRedirect) {
      try {
        const parsed = new URL(uri);
        return parsed.protocol === "http:" || parsed.protocol === "https:";
      } catch {
        return false;
      }
    }
    if (this.redirects.has(uri)) return true;
    if (this.cfg.allowedRedirectUris.includes(uri)) return true;
    return isLoopback(uri);
  }

  register(body: Record<string, unknown>): Response {
    const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
    for (const uri of uris) {
      if (typeof uri === "string" && uri.length < 2048) this.redirects.add(uri);
    }
    this.redirects.add("https://claude.ai/api/mcp/auth_callback");
    this.redirects.add("https://claude.com/api/mcp/auth_callback");

    return json(
      {
        client_id: this.cfg.clientId,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: "shell-mcp",
        redirect_uris: [...uris, ...this.cfg.allowedRedirectUris],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: "shell",
      },
      201,
    );
  }

  verify(tokenValue: string): boolean {
    const grant = this.accessTokens.get(tokenValue);
    if (!grant) return false;
    if (grant.expiresAt <= Date.now()) {
      this.accessTokens.delete(tokenValue);
      return false;
    }
    return true;
  }

  revoke(tokenValue: string): void {
    this.accessTokens.delete(tokenValue);
    this.refreshTokens.delete(tokenValue);
  }

  private lockedOut(): boolean {
    const now = Date.now();
    this.failures = this.failures.filter((at) => now - at < LOGIN_WINDOW_MS);
    return this.lockedUntil > now || this.failures.length >= LOGIN_MAX_FAILURES;
  }

  private recordFailure(): void {
    const now = Date.now();
    this.failures.push(now);
    if (this.failures.length >= LOGIN_MAX_FAILURES) this.lockedUntil = now + LOGIN_LOCKOUT_MS;
  }

  async authorize(req: Request): Promise<Response> {
    const url = new URL(req.url);

    let params: Record<string, string>;
    if (req.method === "POST") {
      const form = new URLSearchParams(await req.text());
      params = Object.fromEntries(form.entries());
    } else {
      params = Object.fromEntries(url.searchParams.entries());
    }

    const clientId = params.client_id ?? null;
    const redirectUri = params.redirect_uri ?? "";

    if (!this.clientOk(clientId, null)) {
      return htmlPage("Unknown client", "This server only knows one OAuth client.", 400);
    }
    if (!redirectUri || !this.redirectOk(redirectUri)) {
      return htmlPage(
        "Redirect not allowed",
        `"${esc(redirectUri || "(missing)")}" was not registered with this server. Add it to ALLOWED_REDIRECT_URIS.`,
        400,
      );
    }
    if (params.response_type !== "code") {
      return this.redirectError(redirectUri, params.state, "unsupported_response_type");
    }
    const challenge = params.code_challenge;
    if (!challenge) {
      return this.redirectError(redirectUri, params.state, "invalid_request", "PKCE required");
    }
    if ((params.code_challenge_method ?? "S256") !== "S256") {
      return this.redirectError(redirectUri, params.state, "invalid_request", "S256 only");
    }

    if (req.method === "GET") {
      return htmlPage(
        `Sign in to ${esc("shell-mcp")}`,
        this.loginForm(params),
      );
    }

    if (this.lockedOut()) {
      return htmlPage("Too many attempts", "Wait a minute, then try again.", 429);
    }
    if (!safeEqual(params.password ?? "", this.cfg.password)) {
      this.recordFailure();
      return htmlPage(
        "Wrong password",
        `${this.loginForm(params)}<p class="err">Wrong password.</p>`,
        401,
      );
    }

    const code = token(24);
    this.codes.set(code, {
      redirectUri,
      codeChallenge: challenge,
      scope: params.scope || "shell",
      expiresAt: Date.now() + CODE_TTL_MS,
    });

    const target = new URL(redirectUri);
    target.searchParams.set("code", code);
    if (params.state) target.searchParams.set("state", params.state);
    return new Response(null, {
      status: 302,
      headers: { location: target.toString(), "cache-control": "no-store" },
    });
  }

  private redirectError(uri: string, state: string | undefined, error: string, description?: string) {
    const target = new URL(uri);
    target.searchParams.set("error", error);
    if (description) target.searchParams.set("error_description", description);
    if (state) target.searchParams.set("state", state);
    return new Response(null, { status: 302, headers: { location: target.toString() } });
  }

  async exchange(req: Request): Promise<Response> {
    const raw = await req.text();
    let body: Record<string, string>;
    if ((req.headers.get("content-type") ?? "").includes("application/json")) {
      try {
        body = JSON.parse(raw) as Record<string, string>;
      } catch {
        return json({ error: "invalid_request" }, 400);
      }
    } else {
      body = Object.fromEntries(new URLSearchParams(raw).entries());
    }

    let clientId = body.client_id ?? null;
    let clientSecret = body.client_secret ?? null;
    const basic = req.headers.get("authorization");
    if (basic?.toLowerCase().startsWith("basic ")) {
      const decoded = Buffer.from(basic.slice(6), "base64").toString("utf8");
      const index = decoded.indexOf(":");
      clientId = decodeURIComponent(decoded.slice(0, index));
      clientSecret = decodeURIComponent(decoded.slice(index + 1));
    }

    if (!this.clientOk(clientId, clientSecret)) {
      return json(
        { error: "invalid_client", error_description: "Unknown client id or secret" },
        401,
        { "www-authenticate": 'Basic realm="shell-mcp"' },
      );
    }

    if (body.grant_type === "authorization_code") {
      const pending = this.codes.get(body.code ?? "");
      if (!pending) return json({ error: "invalid_grant", error_description: "Unknown code" }, 400);
      this.codes.delete(body.code as string);
      if (pending.expiresAt <= Date.now()) {
        return json({ error: "invalid_grant", error_description: "Code expired" }, 400);
      }
      if (pending.redirectUri !== body.redirect_uri) {
        return json({ error: "invalid_grant", error_description: "redirect_uri mismatch" }, 400);
      }
      if (!body.code_verifier || s256(body.code_verifier) !== pending.codeChallenge) {
        return json({ error: "invalid_grant", error_description: "Bad code_verifier" }, 400);
      }
      return this.issue(pending.scope);
    }

    if (body.grant_type === "refresh_token") {
      const grant = this.refreshTokens.get(body.refresh_token ?? "");
      if (!grant || grant.expiresAt <= Date.now()) {
        return json({ error: "invalid_grant", error_description: "Unknown refresh token" }, 400);
      }
      this.refreshTokens.delete(body.refresh_token as string);
      return this.issue(grant.scope);
    }

    return json({ error: "unsupported_grant_type" }, 400);
  }

  private issue(scope: string): Response {
    const access = token();
    const refresh = token();
    const now = Date.now();
    this.accessTokens.set(access, {
      scope,
      expiresAt: now + this.cfg.tokenTtlSeconds * 1000,
    });
    this.refreshTokens.set(refresh, {
      scope,
      expiresAt: now + this.cfg.tokenTtlSeconds * 4000,
    });

    return json({
      access_token: access,
      token_type: "Bearer",
      expires_in: this.cfg.tokenTtlSeconds,
      refresh_token: refresh,
      scope,
    });
  }

  metadata(origin: string): Response {
    return json({
      issuer: this.cfg.publicUrl || origin,
      authorization_endpoint: `${this.cfg.publicUrl || origin}/oauth/authorize`,
      token_endpoint: `${this.cfg.publicUrl || origin}/oauth/token`,
      registration_endpoint: `${this.cfg.publicUrl || origin}/oauth/register`,
      revocation_endpoint: `${this.cfg.publicUrl || origin}/oauth/revoke`,
      scopes_supported: ["shell"],
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
      code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: false,
    });
  }

  protectedResource(origin: string): Response {
    const base = this.cfg.publicUrl || origin;
    return json({
      resource: `${base}/mcp`,
      resource_name: "shell-mcp",
      authorization_servers: [base],
      scopes_supported: ["shell"],
      bearer_methods_supported: ["header"],
    });
  }

  private loginForm(params: Record<string, string>): string {
    const hidden = [
      "response_type",
      "client_id",
      "redirect_uri",
      "code_challenge",
      "code_challenge_method",
      "scope",
      "state",
      "resource",
    ]
      .filter((key) => params[key])
      .map(
        (key) =>
          `<input type="hidden" name="${key}" value="${esc(params[key])}">`,
      )
      .join("\n");

    return `<form method="post" action="/oauth/authorize">
${hidden}
<label for="password">Password for ${esc(this.cfg.user)}</label>
<input id="password" name="password" type="password" autocomplete="current-password" autofocus required>
<button type="submit">Sign in</button>
</form>`;
  }
}

function htmlPage(title: string, body: string, status = 200): Response {
  const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
:root { color-scheme: dark light }
body { font: 15px/1.5 ui-sans-serif, system-ui, sans-serif; display: grid; place-items: center;
  min-height: 100vh; margin: 0; background: #0e1116; color: #e6edf3 }
main { width: min(24rem, 90vw); padding: 1.75rem; border: 1px solid #263041;
  border-radius: 12px; background: #151b24 }
h1 { font-size: 1.05rem; margin: 0 0 1rem; font-weight: 600 }
label { display: block; font-size: .8rem; letter-spacing: .02em; text-transform: uppercase;
  color: #8c9aad; margin-bottom: .4rem }
input[type=password] { width: 100%; box-sizing: border-box; padding: .6rem .7rem;
  border-radius: 8px; border: 1px solid #2c3648; background: #0e1116; color: inherit; font: inherit }
button { margin-top: 1rem; width: 100%; padding: .6rem; border-radius: 8px; border: 0;
  background: #3d7eff; color: #fff; font: inherit; font-weight: 600; cursor: pointer }
button:hover { background: #2f6ae8 }
p { margin: 0 0 .75rem; color: #a4b0c0; font-size: .9rem }
.err { color: #ff8080; margin-top: .9rem }
</style></head>
<body><main><h1>${title}</h1>${body}</main></body></html>`;
  return new Response(page, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

export { htmlPage };
