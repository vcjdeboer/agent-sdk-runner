// Downloads one exact Claude Code version and verifies it against the SHA-256 in that release's
// manifest. The Agent SDK then drives this binary (pathToClaudeCodeExecutable) instead of the one it
// bundles, so a recorded project keeps the Claude Code version it was set up with.

const DOWNLOAD_BASE = "https://downloads.claude.ai/claude-code-releases";

/** Claude's release names: darwin-arm64, linux-x64, win32-x64, ... */
export function detectPlatform(
  os: string = Deno.build.os,
  arch: string = Deno.build.arch,
): string {
  const osKey =
    ({ darwin: "darwin", linux: "linux", windows: "win32" } as Record<
      string,
      string
    >)[os];
  const archKey =
    ({ aarch64: "arm64", x86_64: "x64" } as Record<string, string>)[arch];
  if (!osKey) throw new Error(`unsupported operating system: ${os}`);
  if (!archKey) throw new Error(`unsupported architecture: ${arch}`);
  return `${osKey}-${archKey}`;
}

export function binaryName(platform: string): string {
  return platform.startsWith("win32-") ? "claude.exe" : "claude";
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    data as Uint8Array<ArrayBuffer>,
  );
  return Array.from(
    new Uint8Array(digest),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}

/** The checksum the release manifest records for this platform; undefined when it records none. */
export async function expectedChecksum(
  version: string,
  platform: string,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const resp = await fetcher(`${DOWNLOAD_BASE}/${version}/manifest.json`, {
    signal,
  });
  if (!resp.ok) {
    await resp.body?.cancel();
    return undefined;
  }
  const manifest = await resp.json() as {
    platforms?: Record<string, { checksum?: unknown }>;
  };
  const sum = manifest.platforms?.[platform]?.checksum;
  return typeof sum === "string" && /^[0-9a-f]{64}$/i.test(sum)
    ? sum.toLowerCase()
    : undefined;
}

/**
 * Path of the verified binary, downloading it into `<cacheDir>/<version>/` on first use.
 * A manifest without a checksum for this platform is refused: an unverified binary is never run.
 */
export async function ensureClaudeBinary(
  version: string,
  cacheDir: string,
  opts: {
    platform?: string;
    fetcher?: typeof fetch;
    signal?: AbortSignal;
    log?: (m: string) => void;
  } = {},
): Promise<string> {
  const platform = opts.platform ?? detectPlatform();
  const fetcher = opts.fetcher ?? fetch;
  const dir = `${cacheDir}/${version}`;
  const path = `${dir}/${binaryName(platform)}`;
  try {
    if ((await Deno.stat(path)).isFile) return path;
  } catch {
    // not cached yet
  }
  const expected = await expectedChecksum(
    version,
    platform,
    fetcher,
    opts.signal,
  );
  if (!expected) {
    throw new Error(
      `Claude Code ${version}: the release manifest has no checksum for ${platform}; not downloading an unverifiable binary`,
    );
  }
  opts.log?.(`downloading Claude Code ${version} for ${platform}`);
  const resp = await fetcher(
    `${DOWNLOAD_BASE}/${version}/${platform}/${binaryName(platform)}`,
    { signal: opts.signal },
  );
  if (!resp.ok) {
    await resp.body?.cancel();
    throw new Error(
      `Claude Code ${version} for ${platform}: download failed (${resp.status} ${resp.statusText})`,
    );
  }
  const data = new Uint8Array(await resp.arrayBuffer());
  const actual = await sha256Hex(data);
  if (actual !== expected) {
    throw new Error(
      `Claude Code ${version} for ${platform}: checksum mismatch (expected ${expected}, got ${actual})`,
    );
  }
  await Deno.mkdir(dir, { recursive: true });
  // Written under a temporary name, then renamed: a concurrent run never sees a partial file.
  const tmp = `${dir}/.download-${crypto.randomUUID()}`;
  try {
    await Deno.writeFile(tmp, data, { mode: 0o755 });
    await Deno.rename(tmp, path);
  } catch (e) {
    await Deno.remove(tmp).catch(() => {});
    throw e;
  }
  return path;
}
