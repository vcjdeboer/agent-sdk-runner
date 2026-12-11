// Behavior-level tests: the definition's shape (what swamp and agent-runner-style workflows rely on)
// and the failure paths that end before any download or API call. The SDK-driving code paths are
// tested in _lib/lib_test.ts.
import { assertEquals, assertRejects } from "jsr:@std/assert@1";
import { model } from "./agent_sdk_runner.ts";

Deno.test("the behavior exposes run and a runResult resource like agent-runner", () => {
  assertEquals(model.type, "@vcjdeboer/agent-sdk-runner");
  assertEquals(Object.keys(model.methods), ["run"]);
  assertEquals(Object.keys(model.resources), ["runResult"]);
  // the inputs session-agent's start/ask workflows send
  const args = model.methods.run.arguments.parse({
    prompt: "hi",
    model: "claude-haiku-5-5",
    effort: "medium",
    readOnly: false,
    workingDir: "/tmp",
    resumeSessionId: "8d8a2b0d-1031-402c-8cec-16f60d15bc7b",
    providerConfig: { claude: { allowedTools: ["Bash", "Read"] } },
  });
  assertEquals(args.readOnly, false);
});

Deno.test("a resumeSessionId that looks like a flag is refused by the schema", () => {
  const r = model.methods.run.arguments.safeParse({ prompt: "hi", resumeSessionId: "--dangerously-skip-permissions" });
  assertEquals(r.success, false);
});

Deno.test("global arguments need a version and a key; versions cannot start with a dot", () => {
  assertEquals(model.globalArguments.safeParse({ version: "2.1.337" }).success, false);
  assertEquals(model.globalArguments.safeParse({ version: "../x", apiKey: "k" }).success, false);
  const g = model.globalArguments.parse({ version: "2.1.337", apiKey: "k" });
  assertEquals(g.maxWaitMinutes, 240);
  assertEquals(g.progress, true);
});

Deno.test("run fails on a missing workingDir before any download or API call", async () => {
  const written: unknown[] = [];
  const ctx = {
    globalArgs: { version: "2.1.337", apiKey: "k" },
    repoDir: await Deno.makeTempDir(),
    logger: { info: () => {}, warn: () => {} },
    writeResource: (...a: unknown[]) => {
      written.push(a);
      return Promise.resolve({ name: "x" });
    },
  };
  await assertRejects(
    () => model.methods.run.execute({ prompt: "hi", readOnly: true, workingDir: "does-not-exist" }, ctx),
    Error,
    "workingDir does not exist",
  );
  assertEquals(written.length, 0);
  await Deno.remove(ctx.repoDir, { recursive: true });
});
