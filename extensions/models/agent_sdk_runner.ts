/**
 * Run Claude Code turns through the Claude Agent SDK, as a drop-in for @swamp/agent-runner's `run`.
 *
 * The SDK drives one exact, checksum-verified Claude Code version. Usage made through the Agent SDK
 * is billed as Agent SDK usage (so organization credits that cover the Agent SDK apply), where the
 * `claude` CLI started directly is billed as Claude Code.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";
import { resolve } from "node:path";
import {
  GlobalArgsSchema,
  RunArgsSchema,
  RunResultSchema,
} from "./_lib/schemas.ts";
import { ensureClaudeBinary } from "./_lib/binary.ts";
import { runOnce } from "./_lib/sdk_run.ts";

/** Binaries are cached inside the swamp repo, never in the agent's working directory. */
const CACHE_DIR = ".swamp/agent-sdk-runner/bin/claude";

interface Logger {
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
}
interface DataHandle {
  name: string;
}
interface RunContext {
  globalArgs: unknown;
  /** Repository root (swamp sets it; also with --repo-dir from another directory). */
  repoDir?: string;
  logger: Logger;
  signal?: AbortSignal;
  writeResource(
    specName: string,
    name: string,
    data: Record<string, unknown>,
    opts?: { tags?: Record<string, string> },
  ): Promise<DataHandle>;
}

/** Absolute path, resolved like agent-runner (symlinks are not followed, so session lookup matches). */
async function absoluteDir(
  dir: string,
  base: string,
  what: string,
): Promise<string> {
  const path = resolve(base, dir);
  const info = await Deno.stat(path).catch(() => {
    throw new Error(`${what} does not exist: ${dir}`);
  });
  if (!info.isDirectory) throw new Error(`${what} is not a directory: ${dir}`);
  return path;
}

/** The agent-sdk-runner behavior: one `run` method that writes a `runResult`. */
export const model = {
  type: "@vcjdeboer/agent-sdk-runner",
  version: "2026.12.11.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    runResult: {
      description:
        "Output of one agent turn (same shape as @swamp/agent-runner's runResult)",
      schema: RunResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 100,
    },
  },
  methods: {
    run: {
      description:
        "Run a prompt through Claude Code via the Agent SDK and store the result",
      arguments: RunArgsSchema,
      execute: async (args: z.infer<typeof RunArgsSchema>, ctx: RunContext) => {
        const g = GlobalArgsSchema.parse(ctx.globalArgs);
        const repoDir = ctx.repoDir ?? Deno.cwd();
        const workingDir = await absoluteDir(
          args.workingDir ?? repoDir,
          repoDir,
          "workingDir",
        );
        const additionalDirs = await Promise.all(
          (args.additionalDirs ?? []).map((d) =>
            absoluteDir(d, repoDir, "additionalDirs entry")
          ),
        );
        const claude = (args.providerConfig?.claude ?? {}) as Record<
          string,
          unknown
        >;
        const list = (x: unknown) =>
          Array.isArray(x)
            ? x.filter((s): s is string => typeof s === "string")
            : undefined;
        const modelName = args.model ?? g.defaultModel;

        const binaryPath = await ensureClaudeBinary(
          g.version,
          `${repoDir}/${CACHE_DIR}`,
          {
            signal: ctx.signal,
            log: (m) => ctx.logger.info(m),
          },
        );
        ctx.logger.info(
          `running Claude Code ${g.version} through the Agent SDK`,
          {
            model: modelName ?? "(default)",
            effort: args.effort ?? "(default)",
            resume: args.resumeSessionId ? "yes" : "no",
          },
        );

        const r = await runOnce({
          binaryPath,
          prompt: args.prompt,
          apiKey: g.apiKey,
          workingDir,
          additionalDirs,
          readOnly: args.readOnly,
          model: modelName,
          effort: args.effort,
          resumeSessionId: args.resumeSessionId,
          outputSchema: args.outputSchema,
          persistSession: args.persistSession,
          allowedTools: list(claude.allowedTools),
          disallowedTools: list(claude.disallowedTools),
          promptCacheTtl: g.promptCacheTtl,
          maxCommandMinutes: g.maxCommandMinutes,
          maxWaitMinutes: g.maxWaitMinutes,
          totalsDir: `${repoDir}/.swamp/agent-sdk-runner/session-totals`,
          ...(g.progress
            ? { progress: (line: string) => ctx.logger.info(line) }
            : {}),
          signal: ctx.signal,
          log: (m) => ctx.logger.warn(m),
        });

        // A run on any other Claude Code version than the pinned one is marked failed (it is still stored).
        const result = { ...r };
        if (r.claudeCodeVersion && r.claudeCodeVersion !== g.version) {
          result.exitCode = 1;
          result.errors = [
            ...(r.errors ?? []),
            `ran Claude Code ${r.claudeCodeVersion}, expected ${g.version}`,
          ];
        }
        if (result.exitCode !== 0) {
          ctx.logger.warn("agent turn did not succeed", {
            capacityStop: result.capacityStop === true,
          });
        }

        const handle = await ctx.writeResource(
          "runResult",
          `run-${crypto.randomUUID()}`,
          {
            ...result,
            workingDir,
            ...(args.effort ? { effort: args.effort } : {}),
          },
          {
            tags: {
              provider: "claude",
              runner: "agent-sdk",
              exitCode: String(result.exitCode),
              ...(modelName ? { model: modelName } : {}),
              ...(args.effort ? { effort: args.effort } : {}),
              ...(result.capacityStop ? { capacityStop: "true" } : {}),
            },
          },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
