import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";

export type ToolDescriptions = {
  tool: string;
  rtk: string;
  command: string;
  raw: string;
  timeout: string;
};

export type Config = {
  host: string;
  port: number;
  /** Public origin used in OAuth metadata. Empty means "derive from the request". */
  publicUrl: string;
  password: string;
  user: string;
  clientId: string;
  clientSecret: string;
  allowedRedirectUris: string[];
  allowAnyRedirect: boolean;
  rtkEnabled: boolean;
  shellWorkdir: string;
  shellTimeoutSeconds: number;
  rtkBin: string;
  maxOutputChars: number;
  maxRawOutputChars: number;
  tokenTtlSeconds: number;
  descriptions: ToolDescriptions;
};

type FileConfig = {
  url?: string;
  host?: string;
  port?: number;
  allowed_redirects?: string[];
  allow_any_redirect?: boolean;
  rtk_enabled?: boolean;
  cwd?: string;
  timeout?: number;
  max_output_chars?: number;
  max_raw_output_chars?: number;
  descriptions?: Partial<Record<keyof ToolDescriptions, string>>;
};

export const DEFAULT_DESCRIPTIONS: ToolDescriptions = {
  tool:
    "Execute a bash command in a fresh, non-persistent subshell. " +
    "Prefix with `cd /path/to/dir && ...` or `VAR=val ...` when needed. " +
    "Returns JSON with `returncode` and `output` (or `output_head`, `output_tail`, `elided_chars`, `warning` if truncated).",
  rtk:
    "Output may be condensed by RTK; when RTK elides output, `rtk_recall` gives the `rtk recall <hash>` command to inspect it, or pass `raw: true` to bypass RTK.",
  command: "The bash command to execute",
  raw: "Bypass RTK and return unfiltered output (larger truncation cap).",
  timeout: "Kill the command process group after this many seconds (default {timeout}).",
};

const DEFAULT_FILE_CONFIG: FileConfig = {
  url: "https://example.com",
  host: "0.0.0.0",
  port: 8080,
  allowed_redirects: [],
  allow_any_redirect: false,
  rtk_enabled: true,
  descriptions: { ...DEFAULT_DESCRIPTIONS },
};

const CONFIG_PATH = resolve(process.env.CONFIG_PATH?.trim() || "config.json");

function readFileConfig(): FileConfig {
  if (!existsSync(CONFIG_PATH)) {
    mkdirSync(dirname(CONFIG_PATH), { recursive: true });
    writeFileSync(CONFIG_PATH, `${JSON.stringify(DEFAULT_FILE_CONFIG, null, 2)}\n`, "utf8");
    console.log(`[shell-mcp] Generated default config at ${CONFIG_PATH}`);
    return DEFAULT_FILE_CONFIG;
  }
  try {
    const parsed = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as FileConfig;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("expected a JSON object");
    }
    return parsed;
  } catch (error) {
    console.error(
      `[shell-mcp] ${CONFIG_PATH} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    console.error(
      `[shell-mcp] ${name} is not set. Copy .env.example to .env and fill it in.`,
    );
    process.exit(1);
  }
  return value;
}

function num(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function positive(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function list(name: string): string[] {
  return (process.env[name] ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function resolveDescriptions(
  raw: FileConfig["descriptions"],
  timeoutSeconds: number,
): ToolDescriptions {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const str = (key: keyof ToolDescriptions): string =>
    typeof obj[key] === "string" ? obj[key] : DEFAULT_DESCRIPTIONS[key];

  return {
    tool: str("tool"),
    rtk: str("rtk"),
    command: str("command"),
    raw: str("raw"),
    timeout: str("timeout").replaceAll("{timeout}", String(timeoutSeconds)),
  };
}

export function loadConfig(): Config {
  const file = readFileConfig();

  const port = positive(file.port) ?? num("PORT", 8080);
  // config.json is the source of truth; env vars are the fallback.
  const publicUrl = (file.url ?? process.env.PUBLIC_URL ?? "")
    .trim()
    .replace(/\/+$/, "");
  const allowedRedirectUris = (file.allowed_redirects ?? []).filter(
    (entry): entry is string => typeof entry === "string" && entry.length > 0,
  );

  // mini-swe-agent defaults to 10,000 chars (5,000 head + 5,000 tail).
  // Also honors legacy MAX_OUTPUT_BYTES / MAX_RAW_OUTPUT_BYTES env vars if set.
  const maxOutputChars =
    positive(file.max_output_chars) ??
    num("MAX_OUTPUT_CHARS", num("MAX_OUTPUT_BYTES", 10_000));
  const maxRawOutputChars =
    positive(file.max_raw_output_chars) ??
    num("MAX_RAW_OUTPUT_CHARS", num("MAX_RAW_OUTPUT_BYTES", 65_536));

  const shellTimeoutSeconds = positive(file.timeout) ?? num("SHELL_TIMEOUT", 60);

  return {
    host: file.host?.trim() || process.env.HOST?.trim() || "127.0.0.1",
    port,
    publicUrl,
    password: required("MCP_PASSWORD"),
    user: process.env.MCP_USER?.trim() || "user",
    clientId: required("OAUTH_CLIENT_ID"),
    clientSecret: required("OAUTH_CLIENT_SECRET"),
    allowedRedirectUris:
      allowedRedirectUris.length > 0 ? allowedRedirectUris : list("ALLOWED_REDIRECT_URIS"),
    allowAnyRedirect: file.allow_any_redirect === true,
    rtkEnabled: typeof file.rtk_enabled === "boolean" ? file.rtk_enabled : true,
    shellWorkdir: file.cwd?.trim() || process.env.SHELL_WORKDIR?.trim() || homedir(),
    shellTimeoutSeconds,
    rtkBin: process.env.RTK_BIN?.trim() || "rtk",
    maxOutputChars,
    maxRawOutputChars,
    tokenTtlSeconds: num("TOKEN_TTL", 12 * 60 * 60),
    descriptions: resolveDescriptions(file.descriptions, shellTimeoutSeconds),
  };
}
