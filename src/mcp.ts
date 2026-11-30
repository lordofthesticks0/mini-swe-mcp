import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Config } from "./config";
import { LocalEnvironment, formatObservation } from "./environment";
import { buildInstancePrompt, buildSystemPrompt } from "./prompts";

const BASE_TOOL_DESCRIPTION =
  "Execute a bash command in a fresh, non-persistent subshell. " +
  "Prefix with `cd /path/to/dir && ...` or `VAR=val ...` when needed. " +
  "Returns JSON with `returncode` and `output` (or `output_head`, `output_tail`, `elided_chars`, `warning` if truncated).";

const RTK_TOOL_DESCRIPTION =
  " Output may be condensed by RTK; when RTK elides output, `rtk_recall` gives the `rtk recall <hash>` command to inspect it, or pass `raw: true` to bypass RTK.";

export function buildMcpServer(cfg: Config): McpServer {
  const env = new LocalEnvironment(cfg);

  const server = new McpServer(
    { name: "mini-swe-agent", version: "0.2.0" },
    { instructions: buildSystemPrompt(cfg) },
  );

  const inputSchema = {
    command: z.string().min(1).describe("The bash command to execute"),
    ...(cfg.rtkEnabled
      ? {
          raw: z
            .boolean()
            .optional()
            .describe("Bypass RTK and return unfiltered output (larger truncation cap)."),
        }
      : {}),
    timeout: z
      .number()
      .int()
      .min(1)
      .max(600)
      .optional()
      .describe(
        `Kill the command process group after this many seconds (default ${cfg.shellTimeoutSeconds}).`,
      ),
  };

  server.registerTool(
    "bash",
    {
      title: "Bash",
      description: BASE_TOOL_DESCRIPTION + (cfg.rtkEnabled ? RTK_TOOL_DESCRIPTION : ""),
      inputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    async (args: { command: string; raw?: boolean; timeout?: number }) => {
      const raw = cfg.rtkEnabled ? Boolean(args.raw) : false;
      try {
        const result = await env.execute(args.command, {
          raw,
          timeoutSeconds: args.timeout,
        });
        return {
          content: [{ type: "text", text: formatObservation(result, cfg, raw) }],
          isError: Boolean(result.exceptionInfo),
        };
      } catch (error) {
        const payload = {
          returncode: -1,
          output: "",
          exception_info: `An error occurred while executing the command: ${
            error instanceof Error ? error.message : String(error)
          }`,
        };
        return {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
          isError: true,
        };
      }
    },
  );

  server.registerPrompt(
    "solve",
    {
      title: "Solve Task (mini-swe-agent)",
      description:
        "mini-swe-agent workflow prompt for solving a software engineering task using the bash tool.",
      argsSchema: {
        task: z.string().min(1).describe("The issue or task to solve."),
      },
    },
    ({ task }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: buildInstancePrompt(task, cfg),
          },
        },
      ],
    }),
  );

  return server;
}
