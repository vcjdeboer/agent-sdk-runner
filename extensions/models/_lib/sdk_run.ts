// One agent run through the Claude Agent SDK. The SDK starts the pinned Claude Code binary and
// talks to it; usage made this way is billed as Agent SDK usage.
import { query } from "npm:@anthropic-ai/claude-agent-sdk@0.3.341";
import type { AgentUsage, ModelUsage, RunResult } from "./schemas.ts";

// Variables the agent process gets from swamp's environment; everything else is dropped, so no
// stray credential reaches the agent. CLAUDE_CONFIG_DIR keeps a project's own Claude profile (and
// with it session-agent's recording) in use.
export const FORWARDED_ENV = [
  "CLAUDE_CONFIG_DIR",
  "PATH",
  "HOME",
  "TMPDIR",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "SHELL",
  "TERM",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "NO_COLOR",
  "FORCE_COLOR",
  "SystemRoot",
  "SystemDrive",
  "windir",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "TEMP",
  "TMP",
  "PATHEXT",
  "COMSPEC",
  "CLAUDE_CODE_GIT_BASH_PATH",
];
// Only when the run may write (readOnly false): what git needs to commit and push as the user.
export const WRITE_ENV = [
  "SSH_AUTH_SOCK",
  "GIT_SSH_COMMAND",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
];

export function buildEnv(
  apiKey: string,
  readOnly: boolean,
  get: (k: string) => string | undefined = (k) => Deno.env.get(k),
  promptCacheTtl?: "5m" | "1h",
): Record<string, string> {
  const env: Record<string, string> = { ANTHROPIC_API_KEY: apiKey };
  for (const k of readOnly ? FORWARDED_ENV : [...FORWARDED_ENV, ...WRITE_ENV]) {
    const v = get(k);
    if (v !== undefined) env[k] = v;
  }
  // Claude Code's own switch for the main conversation's prompt cache lifetime ("5m" or "1h").
  if (promptCacheTtl) env.CLAUDE_CODE_PROMPT_CACHE_TTL = promptCacheTtl;
  return env;
}

const CAPACITY =
  /usage limit|rate limit|rate_limit|overloaded|credit balance is too low|\b(429|529)\b/i;
export function isCapacityText(s: string): boolean {
  return CAPACITY.test(s);
}

function num(x: unknown): number | undefined {
  return typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : undefined;
}
function compact<T extends Record<string, unknown>>(o: T): T {
  return Object.fromEntries(
    Object.entries(o).filter(([, v]) => v !== undefined),
  ) as T;
}

/** Usage in agent-runner's shape, from the SDK's result message. */
export function usageFromResult(
  r: Record<string, unknown>,
): AgentUsage | undefined {
  const byModel: Record<string, ModelUsage> = {};
  let main: string | undefined;
  let most = -1;
  const mu = r.modelUsage;
  if (mu && typeof mu === "object") {
    for (
      const [model, e] of Object.entries(
        mu as Record<string, Record<string, unknown>>,
      )
    ) {
      const u = compact({
        inputTokens: num(e?.inputTokens),
        outputTokens: num(e?.outputTokens),
        cacheReadTokens: num(e?.cacheReadInputTokens),
        cacheWriteTokens: num(e?.cacheCreationInputTokens),
        costUsd: num(e?.costUSD),
      });
      if (Object.keys(u).length === 0) continue;
      byModel[model] = u;
      // the main loop's model is the one that wrote the most output
      if ((u.outputTokens ?? 0) > most) {
        most = u.outputTokens ?? 0;
        main = model;
      }
    }
  }
  const models = Object.values(byModel);
  const sum = (k: keyof ModelUsage) =>
    models.some((m) => m[k] !== undefined)
      ? models.reduce((a, m) => a + (m[k] ?? 0), 0)
      : undefined;
  const block = (r.usage ?? {}) as Record<string, unknown>;
  const usage = compact({
    model: main,
    inputTokens: models.length ? sum("inputTokens") : num(block.input_tokens),
    outputTokens: models.length
      ? sum("outputTokens")
      : num(block.output_tokens),
    cacheReadTokens: models.length
      ? sum("cacheReadTokens")
      : num(block.cache_read_input_tokens),
    cacheWriteTokens: models.length
      ? sum("cacheWriteTokens")
      : num(block.cache_creation_input_tokens),
    costUsd: num(r.total_cost_usd) ?? sum("costUsd"),
    numTurns: num(r.num_turns),
    durationMs: num(r.duration_ms),
    durationApiMs: num(r.duration_api_ms),
    byModel: models.length ? byModel : undefined,
  }) as AgentUsage;
  return Object.keys(usage).length ? usage : undefined;
}

/**
 * Totals Claude Code restores when it resumes a session it last ran interactively: the project's
 * entry in <config dir>/.claude.json keeps lastSessionId with that session's running totals
 * (lastCost, lastTotal*Tokens), and the result message of a resumed turn reports them plus the
 * turn. Headless turns do not update the entry, so the same baseline comes back on every resume.
 */
export interface RestoredTotals {
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  apiDurationMs: number;
}

export function restoredTotals(
  claudeJson: unknown,
  projectDir: string,
  sessionId: string | undefined,
): RestoredTotals | undefined {
  if (!sessionId || !claudeJson || typeof claudeJson !== "object") {
    return undefined;
  }
  const projects = (claudeJson as Record<string, unknown>).projects;
  const p = projects && typeof projects === "object"
    ? (projects as Record<string, Record<string, unknown>>)[projectDir]
    : undefined;
  if (!p || p.lastSessionId !== sessionId) return undefined;
  const n = (x: unknown) => num(x) ?? 0;
  const t: RestoredTotals = {
    costUsd: n(p.lastCost),
    inputTokens: n(p.lastTotalInputTokens),
    outputTokens: n(p.lastTotalOutputTokens),
    cacheReadTokens: n(p.lastTotalCacheReadInputTokens),
    cacheWriteTokens: n(p.lastTotalCacheCreationInputTokens),
    apiDurationMs: n(p.lastAPIDuration),
  };
  return t.costUsd > 0 || t.outputTokens > 0 ? t : undefined;
}

/**
 * Claude Code reports a resumed session's running totals (all its headless turns so far), not the
 * turn alone. The runner keeps the last reported totals per session and stores the difference.
 */
export function totalsFromUsage(
  u: AgentUsage | undefined,
): RestoredTotals | undefined {
  if (!u) return undefined;
  return {
    costUsd: u.costUsd ?? 0,
    inputTokens: u.inputTokens ?? 0,
    outputTokens: u.outputTokens ?? 0,
    cacheReadTokens: u.cacheReadTokens ?? 0,
    cacheWriteTokens: u.cacheWriteTokens ?? 0,
    apiDurationMs: u.durationApiMs ?? 0,
  };
}

/** A session id as Claude Code makes them; anything else is never used in a path or a flag. */
export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** One file per session in `dir`, so concurrent runs (of other sessions) never overwrite each other. */
export async function readSessionTotals(
  dir: string,
  sessionId: string,
): Promise<RestoredTotals | undefined> {
  if (!SESSION_ID.test(sessionId)) return undefined;
  try {
    return JSON.parse(
      await Deno.readTextFile(`${dir}/${sessionId}.json`),
    ) as RestoredTotals;
  } catch {
    return undefined;
  }
}

export async function writeSessionTotals(
  dir: string,
  sessionId: string,
  t: RestoredTotals,
): Promise<void> {
  if (!SESSION_ID.test(sessionId)) return;
  await Deno.mkdir(dir, { recursive: true });
  const path = `${dir}/${sessionId}.json`;
  const tmp = `${path}.${crypto.randomUUID()}`;
  await Deno.writeTextFile(tmp, JSON.stringify(t, null, 1));
  await Deno.rename(tmp, path);
}

/** A baseline applies only if the report contains it: every count at least the baseline's. */
export function containsBaseline(
  u: AgentUsage | undefined,
  b: RestoredTotals,
): boolean {
  if (!u) return false;
  return (u.costUsd ?? 0) >= b.costUsd &&
    (u.inputTokens ?? 0) >= b.inputTokens &&
    (u.outputTokens ?? 0) >= b.outputTokens &&
    (u.cacheReadTokens ?? 0) >= b.cacheReadTokens &&
    (u.cacheWriteTokens ?? 0) >= b.cacheWriteTokens;
}

/** Removes the API key from any text that is stored or logged. */
export function redact(s: string, secret: string): string {
  return secret.length >= 8 ? s.split(secret).join("[redacted]") : s;
}

/** Path of the .claude.json Claude Code reads for this environment. */
export function claudeJsonPath(
  env: Record<string, string>,
): string | undefined {
  if (env.CLAUDE_CONFIG_DIR) return `${env.CLAUDE_CONFIG_DIR}/.claude.json`;
  return env.HOME ? `${env.HOME}/.claude.json` : undefined;
}

/** The turn's own usage: the reported totals minus what the resume restored (never below zero). */
export function subtractRestored(
  u: AgentUsage | undefined,
  base: RestoredTotals,
): AgentUsage | undefined {
  if (!u) return u;
  const minus = (x: number | undefined, b: number) =>
    x === undefined ? undefined : Math.max(0, x - b);
  return compact({
    model: u.model,
    inputTokens: minus(u.inputTokens, base.inputTokens),
    outputTokens: minus(u.outputTokens, base.outputTokens),
    cacheReadTokens: minus(u.cacheReadTokens, base.cacheReadTokens),
    cacheWriteTokens: minus(u.cacheWriteTokens, base.cacheWriteTokens),
    costUsd: minus(u.costUsd, base.costUsd),
    numTurns: u.numTurns,
    durationMs: u.durationMs,
    durationApiMs: minus(u.durationApiMs, base.apiDurationMs),
    // the per-model split cannot be corrected (the saved totals have none), so it is left out
  }) as AgentUsage;
}

/** The runResult fields that come from the SDK's final result message. */
export function resultFields(
  r: Record<string, unknown>,
): Omit<RunResult, "workingDir" | "effort"> {
  const isError = r.is_error === true || r.subtype !== "success";
  const text = typeof r.result === "string" ? r.result : "";
  const errors = Array.isArray(r.errors)
    ? r.errors.filter((e): e is string => typeof e === "string")
    : [];
  // With an output schema the validated answer is structured_output, not the closing text.
  const output =
    r.structured_output !== undefined && r.structured_output !== null
      ? JSON.stringify(r.structured_output)
      : text || errors.join("\n");
  const status = r.api_error_status;
  const capacity = isError &&
    (status === 429 || status === 529 || isCapacityText(text) ||
      errors.some(isCapacityText));
  const usage = usageFromResult(r);
  return compact({
    output,
    exitCode: isError ? 1 : 0,
    sessionId: typeof r.session_id === "string" ? r.session_id : undefined,
    usage,
    capacityStop: capacity ? true : undefined,
    errors: errors.length ? errors : undefined,
  }) as Omit<RunResult, "workingDir" | "effort">;
}

function oneLine(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** The part of a tool call worth showing: the command, the file, the pattern, the URL, the task. */
export function toolSummary(name: string, input: unknown): string {
  const i = (input && typeof input === "object" ? input : {}) as Record<
    string,
    unknown
  >;
  const pick = [
    "command",
    "file_path",
    "path",
    "pattern",
    "url",
    "query",
    "description",
    "prompt",
    "skill",
  ]
    .map((k) => i[k])
    .find((v) => typeof v === "string" && v.length > 0) as string | undefined;
  return pick ? `${name}: ${oneLine(pick, 160)}` : name;
}

/**
 * Progress lines for one streamed SDK message, like Claude Code shows them while it works:
 * the agent's text, each tool call (with what it acts on), failed tool results, and subagent work
 * (marked with ↳). Returns [] for messages with nothing to show.
 */
export function progressLines(msg: Record<string, unknown>): string[] {
  const sub =
    typeof msg.parent_tool_use_id === "string" && msg.parent_tool_use_id
      ? "  ↳ "
      : "";
  const content = (msg.message as { content?: unknown } | undefined)?.content;
  const blocks = Array.isArray(content)
    ? content as Record<string, unknown>[]
    : [];
  const out: string[] = [];
  if (msg.type === "assistant") {
    for (const b of blocks) {
      if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
        out.push(`${sub}💬 ${oneLine(b.text, 300)}`);
      }
      if (b.type === "tool_use" && typeof b.name === "string") {
        out.push(`${sub}→ ${toolSummary(b.name, b.input)}`);
      }
    }
  } else if (msg.type === "user") {
    for (const b of blocks) {
      if (b.type === "tool_result" && b.is_error === true) {
        const c = b.content;
        const text = typeof c === "string"
          ? c
          : Array.isArray(c)
          ? c.map((x) => (x as { text?: string }).text ?? "").join(" ")
          : "";
        out.push(`${sub}✗ ${oneLine(text || "tool error", 200)}`);
      }
    }
  }
  return out;
}

/**
 * Decides, from the streamed messages, when a turn is really over. With open input the session stays
 * alive after an answer: background tasks keep running, and their completion wakes the agent, which
 * answers again (as in an interactive session). The turn is over once the agent is idle and no real
 * (non-ambient) background task is running.
 */
export class TurnHolder {
  results: Record<string, unknown>[] = [];
  tasks = new Map<string, string>(); // task_id -> description
  wakeups = 0;
  /** From session_state_changed, the SDK's authoritative idle/running signal (undefined until seen). */
  state: string | undefined;
  /** Fallback for a CLI that sends no session_state_changed: busy until a result. */
  busy = true;

  private wake(notes: string[]) {
    if (this.results.length > 0) {
      this.wakeups++;
      notes.push("🔔 a background task finished; the agent continues");
    }
  }

  /** Updates the state; returns progress notes worth showing. */
  observe(msg: Record<string, unknown>): string[] {
    const notes: string[] = [];
    const subagent = typeof msg.parent_tool_use_id === "string" &&
      msg.parent_tool_use_id !== "";
    if (msg.type === "result") {
      this.results.push(msg);
      this.busy = false;
      if (this.tasks.size > 0) {
        notes.push(
          `⏳ waiting for ${this.tasks.size} background task(s): ${
            [...this.tasks.values()].map((d) => oneLine(d, 60)).join("; ")
          }`,
        );
      }
    } else if (
      msg.type === "system" && msg.subtype === "session_state_changed" &&
      typeof msg.state === "string"
    ) {
      if (msg.state === "running" && this.state === "idle") this.wake(notes);
      this.state = msg.state;
    } else if (
      msg.type === "system" && msg.subtype === "background_tasks_changed" &&
      Array.isArray(msg.tasks)
    ) {
      this.tasks = new Map(
        (msg.tasks as Record<string, unknown>[])
          .filter((t) => t.ambient !== true && typeof t.task_id === "string")
          .map((
            t,
          ) => [
            t.task_id as string,
            String(t.description ?? t.task_type ?? "task"),
          ]),
      );
    } else if (
      this.state === undefined && !this.busy && !subagent &&
      (msg.type === "assistant" ||
        (msg.type === "system" && msg.subtype === "task_notification"))
    ) {
      // fallback without the state signal: the main agent acts again after an answer
      this.busy = true;
      this.wake(notes);
    }
    return notes;
  }

  /** Idle with nothing running: the input may be closed (after a short grace period). */
  get idle(): boolean {
    const agentIdle = this.state !== undefined
      ? this.state === "idle"
      : !this.busy;
    return agentIdle && this.results.length > 0 && this.tasks.size === 0;
  }
}

export interface SdkRunOptions {
  binaryPath: string;
  prompt: string;
  apiKey: string;
  workingDir: string;
  additionalDirs: string[];
  readOnly: boolean;
  model?: string;
  effort?: RunResult["effort"];
  resumeSessionId?: string;
  outputSchema?: Record<string, unknown>;
  persistSession?: boolean;
  allowedTools?: string[];
  disallowedTools?: string[];
  promptCacheTtl?: "5m" | "1h";
  /** Longest a single shell command may run (Claude Code's BASH_MAX_TIMEOUT_MS); unset: its default. */
  maxCommandMinutes?: number;
  /** Longest the whole turn may run, background tasks included; then the input is closed. */
  maxWaitMinutes?: number;
  /** How long an idle agent with no running task is given before the input closes (ms). */
  graceMs?: number;
  /** Folder with the last reported running totals, one file per session (for each turn's own usage). */
  totalsDir?: string;
  signal?: AbortSignal;
  log?: (m: string) => void;
  /** Called with each progress line while the turn runs (see progressLines). */
  progress?: (line: string) => void;
}

/**
 * Builds the runResult from the answers collected so far. Used on the normal path and when the CLI
 * exits with an error after its (error) result, so session id, capacity flag and usage are kept.
 */
async function buildResult(
  o: SdkRunOptions,
  holder: TurnHolder,
  base: RestoredTotals | undefined,
  extra: { version?: string; timedOut: boolean; failure?: string },
): Promise<Omit<RunResult, "workingDir" | "effort">> {
  const clean = (t: string) => redact(t, o.apiKey);
  const result = holder.results.at(-1);
  if (!result) {
    const why = clean(extra.failure ?? "the agent ended without a result");
    return {
      output: why,
      exitCode: 1,
      ...(isCapacityText(why) ? { capacityStop: true } : {}),
      errors: [why],
      ...(extra.version ? { claudeCodeVersion: extra.version } : {}),
    };
  }
  const fields = resultFields(result);
  // A woken agent answers more than once: keep every answer, in order.
  if (holder.results.length > 1) {
    fields.output = holder.results.map((r) => resultFields(r).output).filter((
      s,
    ) => s).join("\n\n---\n\n");
    fields.wakeups = holder.wakeups;
  }
  const errors = [...(fields.errors ?? [])];
  if (extra.timedOut) {
    fields.exitCode = 1;
    errors.push(`stopped at the ${o.maxWaitMinutes ?? 240} minute limit`);
  }
  if (extra.failure) {
    fields.exitCode = 1;
    errors.push(extra.failure);
    if (isCapacityText(extra.failure)) fields.capacityStop = true;
  }
  // The reported usage is the session's running total. Subtract what this runner saw reported last
  // time for the session; for the first runner turn after an interactive session, subtract the totals
  // the interactive session saved. Only a baseline the report fully contains is subtracted.
  const sid = fields.sessionId;
  const reported = totalsFromUsage(fields.usage);
  const prev = sid && o.totalsDir
    ? await readSessionTotals(o.totalsDir, sid)
    : undefined;
  const baseline = prev && containsBaseline(fields.usage, prev)
    ? prev
    : base && containsBaseline(fields.usage, base)
    ? base
    : undefined;
  if (baseline) {
    fields.usage = subtractRestored(fields.usage, baseline);
    fields.restoredBaselineUsd = baseline.costUsd;
  } else if (prev) {
    errors.push(
      "usage could not be split per turn (the report does not contain the saved running totals); it may include earlier turns",
    );
  }
  if (sid && o.totalsDir && reported) {
    await writeSessionTotals(o.totalsDir, sid, reported).catch((e) =>
      o.log?.(`could not save session totals: ${e}`)
    );
  }
  fields.output = clean(fields.output);
  fields.errors = errors.length ? errors.map(clean) : undefined;
  return {
    ...fields,
    ...(extra.version ? { claudeCodeVersion: extra.version } : {}),
  };
}

/** Runs one turn and returns the runResult (without workingDir/effort, which the caller adds). */
export async function runOnce(
  o: SdkRunOptions,
): Promise<Omit<RunResult, "workingDir" | "effort">> {
  if (o.signal?.aborted) {
    return {
      output: "cancelled before the turn started",
      exitCode: 1,
      errors: ["cancelled"],
    };
  }
  if (o.resumeSessionId && !SESSION_ID.test(o.resumeSessionId)) {
    return {
      output: "invalid resumeSessionId",
      exitCode: 1,
      errors: [`resumeSessionId must match ${SESSION_ID}`],
    };
  }
  const abort = new AbortController();
  const onAbort = () => abort.abort();
  o.signal?.addEventListener("abort", onAbort, { once: true });
  let stderr = "";
  let version: string | undefined;
  const env = buildEnv(o.apiKey, o.readOnly, undefined, o.promptCacheTtl);
  // The agent's own shell commands do not get the API key (or other credentials) in their environment.
  env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB = "1";
  if (o.maxCommandMinutes) {
    env.BASH_MAX_TIMEOUT_MS = String(Math.round(o.maxCommandMinutes * 60_000));
  }
  // Open input: the prompt is sent, and the input stays open until the turn is really over, so
  // background tasks survive the first answer and wake the agent when they finish.
  let closeInput: () => void = () => {};
  const inputClosed = new Promise<void>((r) => (closeInput = r));
  const sessionForInput = o.resumeSessionId ?? "";
  async function* input() {
    yield {
      type: "user" as const,
      message: { role: "user" as const, content: o.prompt },
      parent_tool_use_id: null,
      session_id: sessionForInput,
    };
    await inputClosed;
  }
  const holder = new TurnHolder();
  let grace: ReturnType<typeof setTimeout> | undefined;
  let hardStop: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const limitMin = o.maxWaitMinutes ?? 240;
  const maxWait = setTimeout(() => {
    timedOut = true;
    o.log?.(
      `the turn reached its ${limitMin} minute limit; closing it and stopping running tasks`,
    );
    closeInput();
    // closing the input stops new prompts only; a still-busy agent is stopped shortly after
    hardStop = setTimeout(() => abort.abort(), 30_000);
  }, limitMin * 60_000);
  let base: RestoredTotals | undefined;
  if (o.resumeSessionId) {
    const p = claudeJsonPath(env);
    try {
      base = p
        ? restoredTotals(
          JSON.parse(await Deno.readTextFile(p)),
          o.workingDir,
          o.resumeSessionId,
        )
        : undefined;
    } catch {
      base = undefined; // no saved totals: nothing is restored
    }
  }
  try {
    const q = query({
      prompt: input(),
      options: {
        pathToClaudeCodeExecutable: o.binaryPath,
        cwd: o.workingDir,
        env,
        // Same behaviour as `claude -p`: Claude Code's own system prompt, and the user, project and
        // local settings (the user settings live in CLAUDE_CONFIG_DIR, which a recorded project sets).
        systemPrompt: { type: "preset", preset: "claude_code" },
        settingSources: ["user", "project", "local"],
        ...(o.model ? { model: o.model } : {}),
        ...(o.effort ? { effort: o.effort } : {}),
        ...(o.resumeSessionId ? { resume: o.resumeSessionId } : {}),
        ...(o.additionalDirs.length
          ? { additionalDirectories: o.additionalDirs }
          : {}),
        ...(o.outputSchema
          ? {
            outputFormat: {
              type: "json_schema" as const,
              schema: o.outputSchema,
            },
          }
          : {}),
        ...(o.persistSession === false ? { persistSession: false } : {}),
        ...(o.allowedTools?.length ? { allowedTools: o.allowedTools } : {}),
        ...(o.disallowedTools?.length
          ? { disallowedTools: o.disallowedTools }
          : {}),
        abortController: abort,
        stderr: (d: string) => {
          if (stderr.length < 20000) stderr += d;
        },
      },
    });
    for await (const m of q) {
      const msg = m as Record<string, unknown>;
      if (
        msg.type === "system" && msg.subtype === "init" &&
        typeof msg.claude_code_version === "string"
      ) {
        version = msg.claude_code_version;
      }
      const notes = holder.observe(msg);
      if (o.progress) {
        // shown relative to the project folder (the recording keeps full paths); never the key
        for (const line of [...notes, ...progressLines(msg)]) {
          o.progress(redact(line.split(o.workingDir).join("."), o.apiKey));
        }
      }
      // Close the input once the agent is idle with nothing running, after a short grace period in
      // which a just-finished task can still wake it; any new activity cancels the pending close.
      if (grace !== undefined && !holder.idle) {
        clearTimeout(grace);
        grace = undefined;
      }
      if (holder.idle && grace === undefined) {
        grace = setTimeout(() => closeInput(), o.graceMs ?? 15_000);
      }
    }
    return await buildResult(o, holder, base, { version, timedOut });
  } catch (e) {
    const why = redact(
      `${e instanceof Error ? e.message : String(e)}${
        stderr.trim() ? `\n${stderr.trim()}` : ""
      }`,
      o.apiKey,
    );
    o.log?.(`agent run failed: ${why.slice(0, 500)}`);
    // The CLI exits with an error after an error result: keep what it already reported.
    return await buildResult(o, holder, base, {
      version,
      timedOut,
      failure: why,
    });
  } finally {
    clearTimeout(maxWait);
    if (hardStop !== undefined) clearTimeout(hardStop);
    if (grace !== undefined) clearTimeout(grace);
    closeInput();
    o.signal?.removeEventListener("abort", onAbort);
  }
}
