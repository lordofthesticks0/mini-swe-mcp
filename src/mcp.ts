import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Config } from "./config";
import { LocalEnvironment, formatObservation } from "./environment";

export function buildMcpServer(cfg: Config): McpServer {
  const env = new LocalEnvironment(cfg);

  const server = new McpServer({ name: "mini-swe-agent", version: "0.2.0" });

  const inputSchema = {
    command: z.string().min(1).describe(cfg.descriptions.command),
    ...(cfg.rtkEnabled
      ? {
          raw: z.boolean().optional().describe(cfg.descriptions.raw),
        }
      : {}),
    timeout: z
      .number()
      .int()
      .min(1)
      .max(600)
      .optional()
      .describe(cfg.descriptions.timeout),
  };

  const description = [
    cfg.descriptions.tool,
    cfg.rtkEnabled ? cfg.descriptions.rtk : "",
  ]
    .filter(Boolean)
    .join(" ");

  server.registerTool(
    "bash",
    {
      title: "Bash",
      description,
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

  return server;
}
