# @vcjdeboer/agent-sdk-runner

Run Claude Code turns through the **Claude Agent SDK**, as a drop-in for the `run` method of
[`@swamp/agent-runner`](https://swamp-club.com).

- **Same interface.** `run` takes agent-runner's inputs (`prompt`, `model`, `effort`, `readOnly`,
  `workingDir`, `additionalDirs`, `resumeSessionId`, `outputSchema`, `persistSession`,
  `providerConfig.claude.allowedTools/disallowedTools`) and writes the same `runResult`
  (`output`, `exitCode`, `sessionId`, `usage`, `workingDir`, `capacityStop`), plus `errors` and
  `claudeCodeVersion`. Workflows written for agent-runner run unchanged with a behavior of this type
  as their runner, for example [`@vcjdeboer/session-agent`](https://github.com/vcjdeboer/session-agent)'s
  `start`/`ask` (`./ask`). The global arguments differ: only an API key is supported (`apiKey` is
  required; agent-runner's `auth` and `apiKeyEnvVar` do not exist here), and the provider is always
  claude.
- **One exact Claude Code version.** `version` is downloaded once into
  `.swamp/agent-sdk-runner/bin/claude/<version>/`, checked against the SHA-256 in that release's
  manifest (no checksum, no binary), and the SDK drives it (`pathToClaudeCodeExecutable`) instead of
  the binary it bundles. A turn that reports any other version is stored as failed. The SDK
  (0.3.341) needs Claude Code 2.1.326 or later; developed and tested with 2.1.337.
- **Billing (observed, not documented).** On our Console organization (December 2026), Agent SDK turns
  drew on promotional credits that list "Agent SDK" among the products they apply to, while the `claude`
  CLI started directly (agent-runner, an interactive session) was charged to purchased credits as Claude
  Code. Check your own Billing page before relying on this.
- **Same behaviour as `claude -p`.** Claude Code's own system prompt and the user, project and local
  settings are loaded; `CLAUDE_CONFIG_DIR` is passed through, so a project's own Claude profile (and
  session-agent's recording) stays in use. Only an allow-list of environment variables reaches the
  agent; git/ssh identity variables only when `readOnly` is false.
- **The key stays out of reach.** The agent's own shell commands run without credentials in their
  environment (`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`), and the key is removed from every stored or logged
  text.

## Use

```bash
swamp extension pull @vcjdeboer/agent-sdk-runner
swamp vault create local_encryption project-vault
swamp vault put project-vault anthropic-api-key          # prompts for the key
swamp behavior create @vcjdeboer/agent-sdk-runner sdkagent \
  --global-arg version=2.1.337 \
  --global-arg 'apiKey=${{ vault.get("project-vault", "anthropic-api-key") }}'
swamp behavior run sdkagent run --input prompt="Summarise README.md" --input workingDir=.
```

With session-agent, point a project's headless `./ask` at it:

```bash
swamp behavior run recorder setup --input claudeVersion=2.1.337 --input model=claude-opus-5-5 --input runner=sdkagent
```

Interactive `./agent-claude` sessions are not affected: they start the `claude` CLI directly.

## Prompt cache lifetime

With an API key Claude Code caches the conversation for 5 minutes, so a turn after a longer break writes
the whole conversation to the cache again. `--global-arg promptCacheTtl=1h` passes
`CLAUDE_CODE_PROMPT_CACHE_TTL=1h` (Claude Code 2.1.337 and later read it for `-p` and SDK turns): cache
writes then cost 2x the input price instead of 1.25x, but the cache survives breaks of up to an hour.

## Long work: background tasks and command limits

A turn keeps the session's input open. When the agent answers while a background task it started is
still running (a long fit, `run_in_background`), the turn waits; the finished task wakes the agent,
which continues, exactly as in an interactive session. The turn ends once the agent is idle with no
running task (ambient watchers do not count), or at `maxWaitMinutes` (default 240), after which running
tasks are stopped. `output` then holds every answer, and `wakeups` counts the wake-ups; session-agent
records each wake-up as its own step (trigger `notification`).

`--global-arg maxCommandMinutes=60` raises Claude Code's 10-minute limit for one foreground command
(`BASH_MAX_TIMEOUT_MS`).

## Usage and cost per turn

Claude Code reports a resumed session's running totals, not the turn alone. The runner keeps the last
reported totals per session in `.swamp/agent-sdk-runner/session-totals/<session>.json` and stores the difference,
so `usage` is the turn's own (`restoredBaselineUsd` is what was subtracted). For the first runner turn
after an interactive session, it subtracts the totals the interactive session saved. The very first turn
of a session already resumed headless before this bookkeeping existed still shows the running total once.

## Notes

- Claude Code treats paths under `~/.claude` as sensitive and refuses unattended writes there.

## Development

```bash
~/.swamp/deno/deno check extensions/models/agent_sdk_runner.ts
~/.swamp/deno/deno test --allow-read --allow-write --allow-env --allow-net --allow-run --allow-sys extensions/models/
```

MIT licence.
