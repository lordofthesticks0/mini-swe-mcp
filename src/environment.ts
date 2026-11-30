import { spawn } from "node:child_process";
import type { Config } from "./config";

/**
 * Environment variables from mini-swe-agent's `mini.yaml` plus non-interactive
 * defaults so pagers, progress bars, and ANSI escapes do not disrupt output.
 */
const DEFAULT_ENV: Record<string, string> = {
  PAGER: "cat",
  MANPAGER: "cat",
  GIT_PAGER: "cat",
  LESS: "-R",
  PIP_PROGRESS_BAR: "off",
  TQDM_DISABLE: "1",
  TERM: "dumb",
  NO_COLOR: "1",
};

export type ExecuteOptions = {
  raw?: boolean;
  timeoutSeconds?: number;
  cwd?: string;
};

export type ExecutionResult = {
  command: string;
  executed: string;
  filtered: boolean;
  returncode: number;
  output: string;
  outputHead: string;
  outputTail: string;
  totalChars: number;
  truncated: boolean;
  exceptionInfo: string;
  durationMs: number;
  recallHashes: string[];
};

// rtk prints either "[full output: rtk recall <hash>]" or
// "[+15 hidden: rtk recall <hash>]", sometimes more than once per result.
const RECALL_RE = /rtk recall ([A-Za-z0-9]{4,})/g;

function extractRecallHashes(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(RECALL_RE)) found.add(match[1]!);
  return [...found];
}

/**
 * Ask rtk for the filtered equivalent of a command string.
 * rtk rewrite exits 0 (rewrite) / 3 (rewrite, needs approval) / 1 (no rewrite)
 * / 2 (denied). Falls back to the original command on any failure.
 */
async function rtkRewrite(command: string, cfg: Config, cwd: string): Promise<string | null> {
  let proc;
  try {
    proc = Bun.spawn([cfg.rtkBin, "rewrite", command], {
      cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
  } catch {
    return null;
  }

  const killer = setTimeout(() => proc.kill("SIGKILL"), 10_000);
  try {
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    if ((code === 0 || code === 3) && stdout.trim()) return stdout.trim();
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(killer);
  }
}

/**
 * Bounded character collector that retains the exact first `headLimit` chars and
 * last `tailLimit` chars while tracking the true total character count, so huge
 * command output cannot exhaust server memory.
 */
class BoundedCharCollector {
  private readonly headLimit: number;
  private readonly tailLimit: number;
  private readonly maxChars: number;
  private readonly decoder = new TextDecoder("utf-8", { fatal: false });
  private head = "";
  private tail = "";
  private totalChars = 0;

  constructor(maxChars: number) {
    this.maxChars = maxChars;
    this.headLimit = Math.floor(maxChars / 2);
    this.tailLimit = maxChars - this.headLimit;
  }

  pushChunk(chunk: Buffer | Uint8Array): void {
    this.pushText(this.decoder.decode(chunk, { stream: true }));
  }

  private pushText(text: string): void {
    if (!text) return;
    this.totalChars += text.length;

    if (this.head.length < this.headLimit) {
      const room = this.headLimit - this.head.length;
      if (text.length <= room) {
        this.head += text;
      } else {
        this.head += text.slice(0, room);
        this.appendTail(text.slice(room));
      }
    } else {
      this.appendTail(text);
    }
  }

  private appendTail(text: string): void {
    this.tail += text;
    if (this.tail.length > this.tailLimit * 2) {
      this.tail = this.tail.slice(-this.tailLimit);
    }
  }

  finish(): {
    output: string;
    outputHead: string;
    outputTail: string;
    totalChars: number;
    truncated: boolean;
  } {
    this.pushText(this.decoder.decode());
    const truncated = this.totalChars > this.maxChars;
    if (!truncated) {
      const output = this.head + this.tail;
      return {
        output,
        outputHead: output,
        outputTail: "",
        totalChars: this.totalChars,
        truncated: false,
      };
    }

    const outputTail = this.tail.slice(-this.tailLimit);
    return {
      output: `${this.head}\n\n[... ${this.totalChars - this.head.length - outputTail.length} characters elided ...]\n\n${outputTail}`,
      outputHead: this.head,
      outputTail,
      totalChars: this.totalChars,
      truncated: true,
    };
  }
}

/**
 * Local bash execution environment modeled on mini-swe-agent's `LocalEnvironment`.
 * Each command runs in a fresh, non-persistent subshell in its own process group
 * so timeouts cleanly terminate the entire process tree.
 */
export class LocalEnvironment {
  constructor(private readonly cfg: Config) {}

  async execute(command: string, options: ExecuteOptions = {}): Promise<ExecutionResult> {
    const cwd = options.cwd || this.cfg.shellWorkdir;
    const raw = this.cfg.rtkEnabled ? Boolean(options.raw) : false;
    const rewritten = raw || !this.cfg.rtkEnabled ? null : await rtkRewrite(command, this.cfg, cwd);
    const executed = rewritten ?? command;
    const filtered = rewritten !== null;
    const timeoutSeconds = options.timeoutSeconds ?? this.cfg.shellTimeoutSeconds;
    const maxChars =
      raw && this.cfg.rtkEnabled ? this.cfg.maxRawOutputChars : this.cfg.maxOutputChars;

    const started = Date.now();
    const collector = new BoundedCharCollector(maxChars);
    const script = `{\n${executed}\n} 2>&1`;

    return new Promise<ExecutionResult>((resolve) => {
      const child = spawn("bash", ["-lc", script], {
        cwd,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, ...DEFAULT_ENV },
      });

      let timedOut = false;
      let spawnError: Error | null = null;

      child.stdout?.on("data", (chunk: Buffer) => collector.pushChunk(chunk));
      child.stderr?.on("data", (chunk: Buffer) => collector.pushChunk(chunk));

      const killProcessGroup = () => {
        if (child.pid && process.platform !== "win32") {
          try {
            process.kill(-child.pid, "SIGKILL");
            return;
          } catch {
            // Fall through to direct child kill if process group already exited.
          }
        }
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore if already exited.
        }
      };

      const killer = setTimeout(() => {
        timedOut = true;
        killProcessGroup();
      }, timeoutSeconds * 1000);

      let settled = false;
      const finalize = (code: number | null, signal: NodeJS.Signals | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(killer);

        const collected = collector.finish();
        let returncode: number;
        let exceptionInfo = "";

        if (spawnError) {
          returncode = -1;
          exceptionInfo = `An error occurred while executing the command: ${spawnError.message}`;
        } else if (timedOut) {
          returncode = -1;
          exceptionInfo = `An error occurred while executing the command: Command '${command}' timed out after ${timeoutSeconds} seconds`;
        } else if (code !== null) {
          returncode = code;
        } else if (signal) {
          returncode = -1;
          exceptionInfo = `An error occurred while executing the command: Terminated by signal ${signal}`;
        } else {
          returncode = -1;
        }

        const recallSource = collected.truncated
          ? `${collected.outputHead}\n${collected.outputTail}`
          : collected.output;

        resolve({
          command,
          executed,
          filtered,
          returncode,
          output: collected.output,
          outputHead: collected.outputHead,
          outputTail: collected.outputTail,
          totalChars: collected.totalChars,
          truncated: collected.truncated,
          exceptionInfo,
          durationMs: Date.now() - started,
          recallHashes: this.cfg.rtkEnabled ? extractRecallHashes(recallSource) : [],
        });
      };

      child.on("error", (err) => {
        spawnError = err;
        finalize(-1, null);
      });

      child.on("close", (code, signal) => {
        finalize(code, signal);
      });
    });
  }
}

/**
 * Format an execution result using mini-swe-agent's `mini.yaml` JSON
 * `observation_template` (`returncode`, `output` or `output_head`/`output_tail`/
 * `elided_chars`/`warning`, plus optional `exception_info` and RTK hints).
 */
export function formatObservation(result: ExecutionResult, cfg: Config, raw: boolean): string {
  const payload: Record<string, unknown> = {
    returncode: result.returncode,
  };

  if (!result.truncated) {
    payload.output = result.output;
  } else {
    payload.output_head = result.outputHead;
    payload.output_tail = result.outputTail;
    payload.elided_chars = result.totalChars - result.outputHead.length - result.outputTail.length;
    payload.warning = "Output too long.";
  }

  if (result.exceptionInfo) {
    payload.exception_info = result.exceptionInfo;
  }

  if (cfg.rtkEnabled) {
    if (result.filtered) {
      payload.rtk_command = result.executed;
    } else if (raw) {
      payload.rtk_bypassed = true;
    }

    if (result.recallHashes.length > 0) {
      const hashes = result.recallHashes.slice(0, 3);
      payload.rtk_recall = hashes.map((hash) => `rtk recall ${hash}`);
    }
  }

  return JSON.stringify(payload, null, 2);
}
