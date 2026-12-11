import { z } from "npm:zod@4.6.7";

// The `run` inputs and the `runResult` shape follow @swamp/agent-runner's `run`, so a workflow
// written for agent-runner (such as @vcjdeboer/session-agent's start/ask) runs unchanged when its
// runner input names a behavior of this type instead.

export const EffortSchema = z.enum(["low", "medium", "high", "xhigh", "max"]);
export type Effort = z.infer<typeof EffortSchema>;

export const GlobalArgsSchema = z.object({
  provider: z.literal("claude").default("claude").describe(
    "Always claude: accepted so agent-runner's create command (--global-arg provider=claude) works unchanged",
  ),
  version: z.string().min(1).regex(/^[0-9A-Za-z][0-9A-Za-z._-]*$/).describe(
    "Claude Code version to download, verify and drive through the Agent SDK (e.g. 2.1.337)",
  ),
  apiKey: z.string().min(1).meta({ sensitive: true }).describe(
    'Anthropic API key, normally a vault expression: ${{ vault.get("<vault>", "anthropic-api-key") }}',
  ),
  defaultModel: z.string().optional().describe(
    "Model used when a run gives none",
  ),
  maxCommandMinutes: z.number().positive().max(1440).optional().describe(
    "Longest a single shell command may run, passed as Claude Code's BASH_MAX_TIMEOUT_MS (its default is 10 minutes)",
  ),
  maxWaitMinutes: z.number().positive().max(1440).default(240).describe(
    "Longest one turn may run including its background tasks; the turn waits for running background " +
      "tasks (which wake the agent when they finish) and is closed at this limit",
  ),
  progress: z.boolean().default(true).describe(
    "Log the agent's text and each tool call live while the turn runs (as Claude Code shows them)",
  ),
  promptCacheTtl: z.enum(["5m", "1h"]).optional().describe(
    "Prompt cache lifetime for the main conversation, passed as CLAUDE_CODE_PROMPT_CACHE_TTL. Unset: Claude " +
      "Code's default (5 minutes with an API key). 1h writes cost more (2x input instead of 1.25x) but the cache " +
      "survives breaks of up to an hour between turns",
  ),
});
export type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

export const ClaudeConfigSchema = z.object({
  allowedTools: z.array(z.string()).optional().describe(
    "Tools the agent may use without asking",
  ),
  disallowedTools: z.array(z.string()).optional().describe(
    "Tools the agent may not use",
  ),
});

export const RunArgsSchema = z.object({
  prompt: z.string().min(1).describe("What to ask the agent"),
  model: z.string().optional().describe(
    "Model for this run (default: defaultModel, else the CLI's default)",
  ),
  effort: EffortSchema.optional().describe("Effort level"),
  readOnly: z.boolean().default(true).describe(
    "true: git/ssh identity variables are not passed to the agent (as in agent-runner)",
  ),
  workingDir: z.string().optional().describe(
    "Directory the agent works in (default: the swamp repo)",
  ),
  additionalDirs: z.array(z.string()).optional().describe(
    "Extra directories the agent may use",
  ),
  // Same pattern as agent-runner, so the value can never be read as a CLI flag.
  resumeSessionId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/).optional()
    .describe(
      "Claude Code session to continue",
    ),
  outputSchema: z.record(z.string(), z.unknown()).optional().describe(
    "JSON Schema the final answer must match",
  ),
  persistSession: z.boolean().optional().describe(
    "false: leave no session file behind",
  ),
  providerConfig: z.record(z.string(), z.unknown()).optional().describe(
    "Provider-specific config, e.g. {claude: {allowedTools: [...]}}; other providers' keys are ignored",
  ),
});
export type RunArgs = z.infer<typeof RunArgsSchema>;

const ModelUsageSchema = z.object({
  inputTokens: z.number().optional(),
  outputTokens: z.number().optional(),
  cacheReadTokens: z.number().optional(),
  cacheWriteTokens: z.number().optional(),
  costUsd: z.number().optional(),
});
export type ModelUsage = z.infer<typeof ModelUsageSchema>;

export const AgentUsageSchema = ModelUsageSchema.extend({
  model: z.string().optional(),
  numTurns: z.number().optional(),
  durationMs: z.number().optional(),
  durationApiMs: z.number().optional(),
  byModel: z.record(z.string(), ModelUsageSchema).optional(),
});
export type AgentUsage = z.infer<typeof AgentUsageSchema>;

export const RunResultSchema = z.object({
  output: z.string().describe("The agent's final answer"),
  exitCode: z.number().int().describe(
    "0 on success, 1 when the run ended in an error",
  ),
  effort: EffortSchema.optional(),
  sessionId: z.string().optional().describe(
    "Claude Code session id, for resumeSessionId",
  ),
  usage: AgentUsageSchema.optional().describe(
    "Token usage and cost the SDK reported",
  ),
  workingDir: z.string().optional().describe(
    "Absolute directory the agent ran in",
  ),
  capacityStop: z.boolean().optional().describe(
    "The run stopped on a usage limit, rate limit or overload",
  ),
  errors: z.array(z.string()).optional().describe(
    "Error messages the SDK reported",
  ),
  claudeCodeVersion: z.string().optional().describe(
    "Claude Code version the SDK actually ran",
  ),
  wakeups: z.number().int().optional().describe(
    "How often a finished background task woke the agent within this turn (output then holds every answer)",
  ),
  restoredBaselineUsd: z.number().optional().describe(
    "Running cost of the resumed session before this turn (Claude Code reports the session's running " +
      "total); subtracted, so usage is this turn's own",
  ),
});
export type RunResult = z.infer<typeof RunResultSchema>;
