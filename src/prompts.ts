import os from "node:os";
import type { Config } from "./config";

export type SystemInfo = {
  system: string;
  release: string;
  version: string;
  machine: string;
};

export function getSystemInfo(): SystemInfo {
  return {
    system: os.type(),
    release: os.release(),
    version: os.version(),
    machine: typeof os.machine === "function" ? os.machine() : os.arch(),
  };
}

const RTK_SECTION = `

## RTK Output Filtering

Command output may be condensed by RTK before it reaches you (for git, ls, grep, cargo, npm, bun, docker, tests, diffs, and similar tools).
- When RTK elides part of an output, it includes a breadcrumb like \`[full output: rtk recall <hash>]\` and this tool adds an \`rtk_recall\` field with the exact command to run (\`rtk recall <hash>\`, optionally with \`--full\`, \`--grep PATTERN\`, \`--from N\`, or \`--lines N\`).
- Pass \`raw: true\` to the \`bash\` tool to bypass RTK entirely and receive unfiltered output with a larger character cap.`;

function buildWorkflowAndRules(info: SystemInfo, rtkEnabled: boolean): string {
  const macOsSedNotice =
    info.system === "Darwin"
      ? `
<important>
You are on MacOS. For all the below examples, you need to use \`sed -i ''\` instead of \`sed -i\`.
</important>
`
      : "";

  return `You can execute bash commands and edit files to implement the necessary changes.

## Recommended Workflow

This workflow should be done step-by-step so that you can iterate on your changes and any possible problems.

1. Analyze the codebase by finding and reading relevant files
2. Create a script to reproduce the issue
3. Edit the source code to resolve the issue
4. Verify your fix works by running your script again
5. Test edge cases to ensure your fix is robust

## Command Execution Rules

You are operating in an environment where

1. You issue at least one command
2. The system executes the command(s) in a subshell
3. You see the result(s)
4. You write your next command(s)

Each response should include:

1. **Reasoning text** where you explain your analysis and plan
2. At least one tool call with your command

**CRITICAL REQUIREMENTS:**

- Your response SHOULD include reasoning text explaining what you're doing
- Directory or environment variable changes are not persistent. Every action is executed in a new subshell.
- However, you can prefix any action with \`MY_ENV_VAR=MY_VALUE cd /path/to/working/dir && ...\` or write/load environment variables from files

Example of a CORRECT response:
<example_response>
I need to understand the structure of the repository first. Let me check what files are in the current directory to get a better understanding of the codebase.

[Makes bash tool call with {"command": "ls -la"} as arguments]
</example_response>

<system_information>
${info.system} ${info.release} ${info.version} ${info.machine}
</system_information>

## Useful command examples

### Create a new file:

\`\`\`bash
cat <<'EOF' > newfile.py
import numpy as np
hello = "world"
print(hello)
EOF
\`\`\`

### Edit files with sed:
${macOsSedNotice}
\`\`\`bash
# Replace all occurrences
sed -i 's/old_string/new_string/g' filename.py

# Replace only first occurrence
sed -i 's/old_string/new_string/' filename.py

# Replace first occurrence on line 1
sed -i '1s/old_string/new_string/' filename.py

# Replace all occurrences in lines 1-10
sed -i '1,10s/old_string/new_string/g' filename.py
\`\`\`

### View file content:

\`\`\`bash
# View specific lines with numbers
nl -ba filename.py | sed -n '10,20p'
\`\`\`

### Any other command you want to run

\`\`\`bash
anything
\`\`\`${rtkEnabled ? RTK_SECTION : ""}`;
}

/**
 * mini-swe-agent's `mini.yaml` system + workflow prompt, adapted for interactive
 * MCP use (without the `COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT` exit sentinel).
 * Sent via MCP server `instructions` so clients inject it into system context.
 */
export function buildSystemPrompt(cfg: Config, info: SystemInfo = getSystemInfo()): string {
  return `You are a helpful assistant that can interact with a computer.

${buildWorkflowAndRules(info, cfg.rtkEnabled)}`;
}

/**
 * mini-swe-agent's `mini.yaml` `instance_template` rendered for a specific task.
 * Exposed as the MCP `solve` prompt.
 */
export function buildInstancePrompt(
  task: string,
  cfg: Config,
  info: SystemInfo = getSystemInfo(),
): string {
  return `Please solve this issue: ${task}

${buildWorkflowAndRules(info, cfg.rtkEnabled)}`;
}
