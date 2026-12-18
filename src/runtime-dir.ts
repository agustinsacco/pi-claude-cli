/**
 * The private per-process directory every runtime artifact lives in.
 *
 * The handoff socket, the tool-schema file, each session's `--mcp-config` and
 * each spawn's system-prompt file all used to be written straight into
 * `os.tmpdir()` under names derived from the pid — `pi-claude-handoff-4213.sock`,
 * `pi-claude-mcp-config-4213-<session>.json` — with whatever the umask allowed.
 * On a typical `umask 022` Linux box that is a `0755` socket and `0644` files in
 * a world-readable `/tmp`, so any other local user could enumerate the paths,
 * read the CLI session ids out of the config, and connect to the broker.
 * (macOS was already safe by accident: `TMPDIR` there is a per-user `0700`
 * directory. Linux is the exposed platform, and it is the one CI runs on.)
 *
 * `mkdtempSync` gives us both halves of the fix at once: the name carries six
 * random characters, so it cannot be derived from the pid, and the directory is
 * created `0700`, so another user cannot even traverse into it. Files inside are
 * still written `0600` — defence in depth, and it keeps the guarantee if the
 * directory is ever made shareable on purpose.
 *
 * Created lazily: a pi session that never spawns the CLI leaves nothing behind.
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Owner-only permissions for every file staged inside the runtime directory. */
export const RUNTIME_FILE_MODE = 0o600;

let dir: string | undefined;

/** The private directory for this process, created on first use (mode 0700). */
export function runtimeDir(): string {
  if (!dir) dir = mkdtempSync(join(tmpdir(), "pi-claude-"));
  return dir;
}

/** Path to `name` inside the private directory. */
export function runtimeFile(name: string): string {
  return join(runtimeDir(), name);
}

/**
 * Make sure the private directory is still there and still private, before
 * anything is written into it. Returns its path.
 *
 * A pi process can outlive the OS temp cleaner: macOS removes items under
 * $TMPDIR it considers stale, and systemd-tmpfiles ages out `/tmp` on Linux.
 * The directory is recreated at the same path, because live CLI processes
 * already hold paths inside it.
 *
 * On Linux that path sits in a world-writable `/tmp`, and its name is visible
 * in the schema server's argv. Once the directory is gone, another local user
 * can create it first and own it; writing MCP configs (which name the command
 * the CLI runs) or the handoff secret into it would hand them this session.
 * So it is created without `recursive` (an existing directory is not taken
 * over silently) and then checked: a real directory, owned by this user, no
 * access for anyone else. Anything else throws, and nothing is written.
 */
export function ensureRuntimeDir(): string {
  const path = runtimeDir();
  if (!existsSync(path)) {
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
    }
  }
  assertPrivateDir(path);
  return path;
}

function assertPrivateDir(path: string): void {
  // Windows has no POSIX owner or mode bits; tmpdir() there is per-user.
  if (process.platform === "win32") return;
  const stat = lstatSync(path);
  const uid = process.getuid?.();
  const notPrivate =
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (uid !== undefined && stat.uid !== uid) ||
    (stat.mode & 0o077) !== 0;
  if (notPrivate) {
    throw new Error(
      `[pi-claude-cli] runtime directory ${path} is no longer private to this user; refusing to write into it. Restart pi to get a new one.`,
    );
  }
}

/**
 * Write a runtime file (mode 0600), restoring the private directory first if
 * it was removed. For files written on every change or every spawn.
 */
export function writeRuntimeFile(path: string, content: string): void {
  ensureRuntimeDir();
  writeFileSync(path, content, { encoding: "utf-8", mode: RUNTIME_FILE_MODE });
}

/**
 * Write `content` to `path` unless the file is already there, restoring the
 * private directory if it is gone. Returns true when it wrote.
 *
 * For files staged once per process and read again at every CLI spawn. A
 * deleted secret file turned every tool call into "unauthorized handoff
 * request: bad or missing secret" until pi restarted. The caller keeps the
 * content in memory, so restoring it is exact.
 */
export function ensureRuntimeFile(path: string, content: string): boolean {
  ensureRuntimeDir();
  if (existsSync(path)) return false;
  writeFileSync(path, content, { mode: RUNTIME_FILE_MODE });
  return true;
}

/**
 * Remove the directory and everything in it. Registered on `process.on("exit")`,
 * so it must stay synchronous. A SIGKILLed process still leaks the directory —
 * but it leaks a `0700` directory no other user can open.
 */
export function cleanupRuntimeDir(): void {
  if (!dir) return;
  const path = dir;
  dir = undefined;
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    /* already gone, or not ours to remove */
  }
}

/** Test seam: forget the current directory without removing it. */
export function resetRuntimeDirForTests(): void {
  dir = undefined;
}
