import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { binaryName, detectPlatform, ensureClaudeBinary, sha256Hex } from "./binary.ts";
import {
  buildEnv,
  claudeJsonPath,
  isCapacityText,
  containsBaseline,
  progressLines,
  readSessionTotals,
  redact,
  restoredTotals,
  resultFields,
  subtractRestored,
  toolSummary,
  totalsFromUsage,
  TurnHolder,
  usageFromResult,
  writeSessionTotals,
} from "./sdk_run.ts";
import { GlobalArgsSchema, RunArgsSchema, RunResultSchema } from "./schemas.ts";

Deno.test("detectPlatform maps Deno names to Claude release names", () => {
  assertEquals(detectPlatform("darwin", "aarch64"), "darwin-arm64");
  assertEquals(detectPlatform("linux", "x86_64"), "linux-x64");
  assertEquals(detectPlatform("windows", "x86_64"), "win32-x64");
  assertEquals(binaryName("win32-x64"), "claude.exe");
  assertEquals(binaryName("linux-x64"), "claude");
});

Deno.test("buildEnv passes only the allow-listed variables plus the key", () => {
  const vars: Record<string, string> = {
    PATH: "/bin",
    HOME: "/h",
    CLAUDE_CONFIG_DIR: "/p/.agent-home/.claude",
    AWS_SECRET_ACCESS_KEY: "x",
    OPENAI_API_KEY: "y",
    GIT_AUTHOR_NAME: "me",
  };
  const ro = buildEnv("sk-test", true, (k) => vars[k]);
  assertEquals(ro, { ANTHROPIC_API_KEY: "sk-test", PATH: "/bin", HOME: "/h", CLAUDE_CONFIG_DIR: "/p/.agent-home/.claude" });
  const rw = buildEnv("sk-test", false, (k) => vars[k]);
  assertEquals(rw.GIT_AUTHOR_NAME, "me");
  assert(!("AWS_SECRET_ACCESS_KEY" in rw) && !("OPENAI_API_KEY" in rw));
  // the cache lifetime is set only when asked for
  assertEquals(buildEnv("sk", true, (k) => vars[k], "1h").CLAUDE_CODE_PROMPT_CACHE_TTL, "1h");
  assert(!("CLAUDE_CODE_PROMPT_CACHE_TTL" in ro));
  assertEquals(GlobalArgsSchema.parse({ version: "2.1.337", apiKey: "sk", promptCacheTtl: "1h" }).promptCacheTtl, "1h");
});

const success = {
  type: "result",
  subtype: "success",
  is_error: false,
  result: "done",
  session_id: "abc-123",
  num_turns: 3,
  duration_ms: 1200,
  duration_api_ms: 900,
  total_cost_usd: 0.0855,
  usage: { input_tokens: 2, output_tokens: 3486, cache_read_input_tokens: 6923, cache_creation_input_tokens: 2865 },
  modelUsage: {
    "claude-opus-5-5": { inputTokens: 2, outputTokens: 3400, cacheReadInputTokens: 6900, cacheCreationInputTokens: 2800, costUSD: 0.08 },
    "claude-haiku-5-5": { inputTokens: 10, outputTokens: 86, cacheReadInputTokens: 23, cacheCreationInputTokens: 65, costUSD: 0.0055 },
  },
};

Deno.test("resultFields maps a success into agent-runner's runResult shape", () => {
  const r = resultFields(success);
  assertEquals(r.output, "done");
  assertEquals(r.exitCode, 0);
  assertEquals(r.sessionId, "abc-123");
  assertEquals(r.capacityStop, undefined);
  assertEquals(r.usage?.model, "claude-opus-5-5");
  assertEquals(r.usage?.costUsd, 0.0855);
  assertEquals(r.usage?.outputTokens, 3486);
  assertEquals(r.usage?.numTurns, 3);
  // the result validates against the resource schema (plus the fields the behavior adds)
  RunResultSchema.parse({ ...r, workingDir: "/p" });
});

Deno.test("usage falls back to the usage block without a per-model breakdown", () => {
  const u = usageFromResult({ ...success, modelUsage: {} });
  assertEquals(u?.inputTokens, 2);
  assertEquals(u?.cacheReadTokens, 6923);
  assertEquals(u?.byModel, undefined);
});

Deno.test("errors set exitCode 1; 429/529 and limit messages set capacityStop", () => {
  const err = resultFields({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["boom"], session_id: "s" });
  assertEquals(err.exitCode, 1);
  assertEquals(err.output, "boom");
  assertEquals(err.capacityStop, undefined);
  assertEquals(resultFields({ ...success, is_error: true, api_error_status: 429 }).capacityStop, true);
  assertEquals(
    resultFields({ ...success, is_error: true, result: "You have reached your specified API usage limits." }).capacityStop,
    true,
  );
  // a successful run that merely mentions a rate limit is not a capacity stop
  assertEquals(resultFields({ ...success, result: "the rate limit is 50/min" }).capacityStop, undefined);
  assert(isCapacityText("Credit balance is too low"));
});

Deno.test("a resumed interactive session: the restored totals are subtracted (real numbers, 2026-12-11)", () => {
  const claudeJson = {
    projects: {
      "/p/project": {
        lastSessionId: "session-a",
        lastCost: 21.8898455,
        lastTotalInputTokens: 5045,
        lastTotalOutputTokens: 251591,
        lastTotalCacheReadInputTokens: 21936128,
        lastTotalCacheCreationInputTokens: 2491106,
        lastAPIDuration: 2232905,
      },
    },
  };
  const base = restoredTotals(claudeJson, "/p/project", "session-a");
  assert(base);
  assertEquals(restoredTotals(claudeJson, "/p/project", "other-session"), undefined);
  assertEquals(restoredTotals(claudeJson, "/p/other", "session-a"), undefined);
  const reported = usageFromResult({
    total_cost_usd: 24.2716495,
    num_turns: 6,
    duration_api_ms: 2351158,
    modelUsage: {
      "claude-opus-5-5": {
        inputTokens: 3886,
        outputTokens: 263598,
        cacheReadInputTokens: 23446548,
        cacheCreationInputTokens: 2858942,
        costUSD: 24.2715236,
      },
    },
  });
  const turn = subtractRestored(reported, base);
  assertEquals(Math.round((turn?.costUsd ?? 0) * 100) / 100, 2.38); // the Console showed -2.39
  assertEquals(turn?.outputTokens, 263598 - 251591);
  assertEquals(turn?.cacheReadTokens, 23446548 - 21936128);
  assertEquals(turn?.byModel, undefined);
  assertEquals(claudeJsonPath({ CLAUDE_CONFIG_DIR: "/p/.agent-home/.claude", HOME: "/h" }), "/p/.agent-home/.claude/.claude.json");
  assertEquals(claudeJsonPath({ HOME: "/h" }), "/h/.claude.json");
});

Deno.test("progressLines shows text, tool calls, failures and subagent work", () => {
  assertEquals(
    progressLines({
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "Checking the   timing\nfirst." },
          { type: "tool_use", name: "Bash", input: { command: "Rscript analysis/x.R", description: "run x" } },
          { type: "tool_use", name: "Read", input: { file_path: "/p/a.md" } },
          { type: "tool_use", name: "TodoWrite", input: { todos: [] } },
          { type: "thinking", thinking: "" },
        ],
      },
    }),
    ["💬 Checking the timing first.", "→ Bash: Rscript analysis/x.R", "→ Read: /p/a.md", "→ TodoWrite"],
  );
  assertEquals(
    progressLines({
      type: "user",
      parent_tool_use_id: "toolu_1",
      message: { content: [{ type: "tool_result", is_error: true, content: [{ type: "text", text: "No such file" }] }] },
    }),
    ["  ↳ ✗ No such file"],
  );
  // successful results and other message types stay quiet
  assertEquals(progressLines({ type: "user", message: { content: [{ type: "tool_result", content: "ok" }] } }), []);
  assertEquals(progressLines({ type: "system", subtype: "init" }), []);
  assertEquals(toolSummary("Grep", { pattern: "x".repeat(400) }).length <= 166, true);
});

Deno.test("TurnHolder waits for real background tasks and counts wake-ups", () => {
  const h = new TurnHolder();
  assertEquals(h.idle, false); // nothing answered yet
  h.observe({ type: "system", subtype: "background_tasks_changed", tasks: [
    { task_id: "t1", task_type: "local_bash", description: "Rscript long-fit.R" },
    { task_id: "w1", task_type: "monitor", description: "watcher", ambient: true },
  ] });
  const notes = h.observe({ type: "result", subtype: "success", result: "started" });
  assertEquals(notes.length, 1); // "waiting for 1 background task(s)" (the ambient watcher does not count)
  assertEquals(h.idle, false);
  h.observe({ type: "system", subtype: "background_tasks_changed", tasks: [
    { task_id: "w1", task_type: "monitor", description: "watcher", ambient: true },
  ] });
  assertEquals(h.idle, true); // idle with nothing real running: the input may close after the grace period
  assertEquals(h.observe({ type: "assistant", message: { content: [] } }).length, 1); // woken
  assertEquals(h.idle, false);
  h.observe({ type: "result", subtype: "success", result: "results are in" });
  assertEquals(h.idle, true);
  assertEquals(h.wakeups, 1);
  assertEquals(h.results.length, 2);
  // fallback mode: a subagent's late message is not the main agent waking up
  h.observe({ type: "assistant", parent_tool_use_id: "toolu_9", message: { content: [] } });
  assertEquals(h.idle, true);
  assertEquals(h.wakeups, 1);
});

Deno.test("TurnHolder follows the SDK's idle/running signal when it is sent", () => {
  const h = new TurnHolder();
  h.observe({ type: "system", subtype: "session_state_changed", state: "running" });
  h.observe({ type: "result", subtype: "success", result: "started" });
  assertEquals(h.idle, false); // a result alone is not idle while the state says running
  h.observe({ type: "system", subtype: "session_state_changed", state: "idle" });
  assertEquals(h.idle, true);
  // a task finishes and the agent is woken: running again before any assistant text arrives
  assertEquals(h.observe({ type: "system", subtype: "session_state_changed", state: "running" }).length, 1);
  assertEquals(h.idle, false); // so a long think after a wake-up never closes the input early
  h.observe({ type: "assistant", parent_tool_use_id: "toolu_1", message: { content: [] } });
  h.observe({ type: "result", subtype: "success", result: "done" });
  h.observe({ type: "system", subtype: "session_state_changed", state: "idle" });
  assertEquals(h.idle, true);
  assertEquals(h.wakeups, 1);
});

Deno.test("redact removes the key; a baseline counts only if the report contains all of it", () => {
  assertEquals(redact("key=FAKE-KEY-0123456789 end", "FAKE-KEY-0123456789"), "key=[redacted] end");
  assertEquals(redact("short", "abc"), "short"); // too short to be a key: left alone
  const b = { costUsd: 1, inputTokens: 10, outputTokens: 10, cacheReadTokens: 100, cacheWriteTokens: 10, apiDurationMs: 0 };
  assertEquals(containsBaseline({ costUsd: 2, inputTokens: 11, outputTokens: 12, cacheReadTokens: 150, cacheWriteTokens: 10 }, b), true);
  // cost above the baseline but tokens below it: a per-turn report, never subtracted
  assertEquals(containsBaseline({ costUsd: 2, inputTokens: 1, outputTokens: 500, cacheReadTokens: 20, cacheWriteTokens: 5 }, b), false);
});

Deno.test("session running totals: saved per session, the next turn gets the difference (real test numbers)", async () => {
  const dir = await Deno.makeTempDir();
  const f = `${dir}/session-totals`;
  assertEquals(await readSessionTotals(f, "s1"), undefined);
  const r1 = totalsFromUsage({ costUsd: 0.01142, cacheReadTokens: 239431, outputTokens: 1978 })!;
  await writeSessionTotals(f, "s1", r1);
  const prev = await readSessionTotals(f, "s1");
  const turn = subtractRestored({ costUsd: 0.01506, cacheReadTokens: 330711, outputTokens: 2246 }, prev!);
  assertEquals(Math.round((turn?.costUsd ?? 0) * 1e5) / 1e5, 0.00364);
  assertEquals(turn?.cacheReadTokens, 91280);
  assertEquals(turn?.outputTokens, 268);
  await writeSessionTotals(f, "s2", r1);
  assertEquals((await readSessionTotals(f, "s1"))?.costUsd, 0.01142); // other sessions kept
  await Deno.remove(dir, { recursive: true });
});

Deno.test("structured_output wins over the closing text", () => {
  assertEquals(resultFields({ ...success, structured_output: { ok: true } }).output, '{"ok":true}');
});

Deno.test("schemas accept agent-runner's create and run inputs", () => {
  const g = GlobalArgsSchema.parse({ provider: "claude", version: "2.1.337", apiKey: "sk" });
  assertEquals(g.provider, "claude");
  const a = RunArgsSchema.parse({
    prompt: "hi",
    readOnly: false,
    workingDir: "/p",
    resumeSessionId: "s",
    providerConfig: { claude: { allowedTools: ["Bash"] } },
  });
  assertEquals(a.readOnly, false);
});

function fakeFetch(files: Record<string, Uint8Array | string | undefined>): typeof fetch {
  return ((input: string | URL | Request) => {
    const url = String(input);
    const body = files[url];
    return Promise.resolve(
      body === undefined ? new Response("nope", { status: 404 }) : new Response(body as BodyInit),
    );
  }) as typeof fetch;
}

const BASE = "https://downloads.claude.ai/claude-code-releases";

Deno.test("ensureClaudeBinary downloads, verifies and caches", async () => {
  const dir = await Deno.makeTempDir();
  const bin = new TextEncoder().encode("#!/bin/sh\necho fake\n");
  const sum = await sha256Hex(bin);
  const fetcher = fakeFetch({
    [`${BASE}/9.9.9/manifest.json`]: JSON.stringify({ platforms: { "linux-x64": { checksum: sum } } }),
    [`${BASE}/9.9.9/linux-x64/claude`]: bin,
  });
  const p = await ensureClaudeBinary("9.9.9", dir, { platform: "linux-x64", fetcher });
  assertEquals(p, `${dir}/9.9.9/claude`);
  assertEquals(await Deno.readFile(p), bin);
  // second call: served from the cache, no network
  const p2 = await ensureClaudeBinary("9.9.9", dir, { platform: "linux-x64", fetcher: fakeFetch({}) });
  assertEquals(p2, p);
  await Deno.remove(dir, { recursive: true });
});

Deno.test("ensureClaudeBinary refuses a checksum mismatch and a missing checksum", async () => {
  const dir = await Deno.makeTempDir();
  const bin = new TextEncoder().encode("tampered");
  await assertRejects(
    () =>
      ensureClaudeBinary("9.9.8", dir, {
        platform: "linux-x64",
        fetcher: fakeFetch({
          [`${BASE}/9.9.8/manifest.json`]: JSON.stringify({ platforms: { "linux-x64": { checksum: "0".repeat(64) } } }),
          [`${BASE}/9.9.8/linux-x64/claude`]: bin,
        }),
      }),
    Error,
    "checksum mismatch",
  );
  await assertRejects(
    () => ensureClaudeBinary("9.9.7", dir, { platform: "linux-x64", fetcher: fakeFetch({}) }),
    Error,
    "no checksum",
  );
  // nothing left behind
  assertEquals([...Deno.readDirSync(dir)].length, 0);
  await Deno.remove(dir, { recursive: true });
});
