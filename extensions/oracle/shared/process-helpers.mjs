// Purpose: Provide shared process-identity and termination helpers for oracle runtime, worker, and queue coordination.
// Responsibilities: Read stable process start identities, detect liveness, wait for freshly spawned processes, terminate tracked processes safely, and run and close agent-browser driver sessions.
// Scope: Local process coordination only; job-state mutation and queue semantics stay in higher-level helpers.
// Usage: Imported by lib/jobs.ts, lib/runtime.ts, worker/run-job.mjs, worker/auth-bootstrap.mjs, and shared state helpers.
// Invariants/Assumptions: The job store coordinates local processes. Wall-clock age cannot establish process identity.

import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, readlinkSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { sweetCookieSafeStoragePasswordScrubbedEnv } from "./browser-profile-helpers.mjs";
import { agentBrowserSpawnOptions } from "./agent-browser-env.mjs";
import { sleep } from "./time-helpers.mjs";

/** @typedef {import("./process-helpers.d.mts").OracleTrackedProcessOptions} OracleTrackedProcessOptions */
/** @typedef {import("./process-helpers.d.mts").OracleDetachedProcessHandle} OracleDetachedProcessHandle */
/** @typedef {import("./process-helpers.d.mts").OracleRunCommandOptions} OracleRunCommandOptions */
/** @typedef {import("./process-helpers.d.mts").OracleRunCommandResult} OracleRunCommandResult */

const DEFAULT_KILL_GRACE_MS = 2_000;

/**
 * Ask a child and its descendants to stop: SIGTERM, or `taskkill /t` on Windows where signals
 * do not reach a shell-spawned tree.
 * @param {import("node:child_process").ChildProcess} child
 */
export function killProcessTree(child) {
  if (process.platform === "win32" && child.pid) {
    spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true }).on("error", () => undefined);
    return;
  }
  child.kill("SIGTERM");
}

/**
 * Force a child to stop: SIGKILL, or `taskkill /f` on Windows.
 * @param {import("node:child_process").ChildProcess} child
 */
export function killProcess(child) {
  if (process.platform === "win32" && child.pid) {
    spawn("taskkill", ["/pid", String(child.pid), "/f"], { stdio: "ignore", windowsHide: true }).on("error", () => undefined);
    return;
  }
  child.kill("SIGKILL");
}

/** A timeout is distinct from a driver command's non-zero exit. */
export class CommandTimeoutError extends Error {
  /** @param {string} command @param {string[]} args @param {number} timeoutMs @param {string} stdout @param {string} stderr */
  constructor(command, args, timeoutMs, stdout, stderr) {
    super(`${basename(command)} ${args[0] || ""} timed out after ${timeoutMs}ms${stderr ? `: ${stderr}` : ""}`);
    this.name = "CommandTimeoutError";
    this.code = "ETIMEDOUT";
    this.command = command;
    this.args = args;
    this.timeoutMs = timeoutMs;
    this.stdout = stdout;
    this.stderr = stderr;
  }
}

/**
 * Run a child process to completion with a bounded lifetime. The environment is always scrubbed
 * of safe-storage passwords; on Windows the command runs through the shell. A `timeoutMs` first
 * terminates the process tree, then force-kills it after `killGraceMs`; the promise settles only
 * once the child has closed. A non-zero exit or timeout rejects unless `allowFailure` is set, in
 * which case the result carries the exit code and, for a timeout, the timeout message as stderr.
 * @param {string} command
 * @param {string[]} args
 * @param {OracleRunCommandOptions} [options]
 * @returns {Promise<OracleRunCommandResult>}
 */
export function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const { timeoutMs, killGraceMs = DEFAULT_KILL_GRACE_MS, input, allowFailure = false, ...spawnOptions } = options;
    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      ...spawnOptions,
      env: sweetCookieSafeStoragePasswordScrubbedEnv(spawnOptions.env),
      shell: spawnOptions.shell ?? process.platform === "win32",
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    /** @type {NodeJS.Timeout | undefined} */
    let killTimer;
    /** @type {NodeJS.Timeout | undefined} */
    let killGraceTimer;
    if (typeof timeoutMs === "number" && timeoutMs > 0) {
      killTimer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child);
        killGraceTimer = setTimeout(() => killProcess(child), killGraceMs);
        killGraceTimer.unref?.();
      }, timeoutMs);
      killTimer.unref?.();
    }
    if (input) child.stdin?.end(input);
    else child.stdin?.end();
    child.stdout?.on("data", (data) => { stdout += String(data); });
    child.stderr?.on("data", (data) => { stderr += String(data); });
    child.on("error", (error) => {
      clearTimeout(killTimer);
      clearTimeout(killGraceTimer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(killTimer);
      clearTimeout(killGraceTimer);
      if (timedOut) {
        const message = stderr || stdout || `${command} timed out after ${timeoutMs}ms`;
        if (allowFailure) resolve({ code, stdout: stdout.trim(), stderr: message, timedOut });
        else reject(new CommandTimeoutError(command, args, /** @type {number} */ (timeoutMs), stdout.trim(), stderr.trim()));
        return;
      }
      if (code === 0 || allowFailure) resolve({ code, stdout: stdout.trim(), stderr: stderr.trim(), timedOut });
      else reject(new Error(stderr || stdout || `${command} exited with code ${code}`));
    });
  });
}
export function resolveNodeExecutable() {
  const configured = process.env.PI_ORACLE_NODE_PATH?.trim();
  if (configured) return configured;
  return /^node(?:\.exe)?$/i.test(basename(process.execPath)) ? process.execPath : "node";
}

/**
 * The agent-browser driver binary: an explicit AGENT_BROWSER_PATH, then the Homebrew and /usr/local
 * installs, else the bare name for PATH lookup by the spawner.
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function resolveAgentBrowserBinary(env = process.env) {
  return [env.AGENT_BROWSER_PATH && resolve(env.AGENT_BROWSER_PATH), "/opt/homebrew/bin/agent-browser", "/usr/local/bin/agent-browser"].find(
    (candidate) => typeof candidate === "string" && candidate && existsSync(candidate),
  ) || "agent-browser";
}

/** Resolve as agent-browser v0.45.0's get_socket_dir does for the environment agentBrowserSpawnOptions
 * gives it, including namespaces. That environment withholds relative directories, so they are ignored here.
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ platform?: string; homedir?: () => string; tmpdir?: () => string }} [options]
 */
export function resolveAgentBrowserSocketDir(env = process.env, options = {}) {
  const home = (options.homedir || homedir)();
  const absolute = (/** @type {string | undefined} */ value) => value && isAbsolute(value) ? value : undefined;
  const runtimeDir = absolute(env.XDG_RUNTIME_DIR);
  const base = absolute(env.AGENT_BROWSER_SOCKET_DIR) || (runtimeDir ? join(runtimeDir, "agent-browser")
    : home ? join(home, ".agent-browser") : join((options.tmpdir || tmpdir)(), "agent-browser"));
  // Rust sanitizes each character before lowercasing; retain that order for Unicode.
  let namespace = "";
  let separator = false;
  for (const c of env.AGENT_BROWSER_NAMESPACE || "") {
    if (/[\p{L}\p{N}]/u.test(c)) { namespace += c.toLowerCase(); separator = false; }
    else if (namespace && !separator) { namespace += c === "_" ? "_" : "-"; separator = true; }
  }
  namespace = namespace.replace(/[-_]+$/, "");
  return namespace ? join(base, "namespaces", namespace, "run") : base;
}

/** Remove only known private sidecars, after the caller proves the session is absent.
 * @param {string} sessionName @param {NodeJS.ProcessEnv} [env] @returns {Promise<string[]>}
 */
export async function removeAgentBrowserSessionSidecars(sessionName, env = process.env) {
  if (!/^[\p{L}\p{N}_-]+$/u.test(sessionName)) return [];
  const removed = [];
  for (const suffix of ["config", "target"]) {
    const path = join(resolveAgentBrowserSocketDir(env), `${sessionName}.${suffix}`);
    try { await rm(path); removed.push(path); }
    catch (error) { if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") throw error; }
  }
  return removed;
}

/**
 * Whether the driver lists `sessionName` as an active session. An unreadable inventory is an
 * error, never evidence of absence.
 * @param {string} binary
 * @param {string} sessionName
 * @returns {Promise<boolean>}
 */
async function agentBrowserSessionListed(binary, sessionName) {
  const result = await runCommand(binary, ["session", "list"], { allowFailure: true, timeoutMs: 5_000, ...agentBrowserSpawnOptions() });
  if (result.code !== 0) throw new Error(`agent-browser session inventory is unavailable: ${result.stderr || result.stdout || `exit code ${result.code}`}`);
  return result.stdout.split("\n").some((line) => line.trim() === sessionName);
}

/**
 * Close a session the driver lists, and return only once it no longer lists it. `close` returns
 * before the session daemon exits, and a command sent on the same session name in that window
 * reaches the dying daemon: its tab is orphaned, the command fails to connect, or (agent-browser
 * 0.39) it is dropped as "may or may not have run". A session the driver does not list is never
 * closed, since `close` would spawn a daemon for it.
 * @param {string} binary
 * @param {string[]} sessionArgs `--session <name>` plus the session's connection flags
 * @param {string} sessionName
 * @param {{ timeoutMs: number; killGraceMs?: number }} options bounds both the close command and the wait for teardown
 * @returns {Promise<boolean>} whether a listed session was closed
 */
export async function closeAgentBrowserSession(binary, sessionArgs, sessionName, { timeoutMs, killGraceMs }) {
  if (!(await agentBrowserSessionListed(binary, sessionName))) {
    await removeAgentBrowserSessionSidecars(sessionName);
    return false;
  }
  const result = await runCommand(binary, [...sessionArgs, "close"], { allowFailure: true, timeoutMs, killGraceMs, ...agentBrowserSpawnOptions() });
  if (result.code !== 0) throw new Error(result.stderr || result.stdout || `agent-browser close exited with code ${result.code}`);
  const deadline = Date.now() + timeoutMs;
  while (await agentBrowserSessionListed(binary, sessionName)) {
    if (Date.now() >= deadline) throw new Error(`agent-browser session ${sessionName} is still active after close`);
    await sleep(50);
  }
  await removeAgentBrowserSessionSidecars(sessionName);
  return true;
}

const PROCESS_START_TIME_CACHE_TTL_MS = 2_000;
const PS_START_TOKEN_PREFIX = "ps-utc:";
const BOOT_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const PROCFS_START_TOKEN = /^procfs:([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}):(\d+):(\d+):\d+$/;
/** @type {Map<number, { startedAt: string; readAt: number }>} */
const processStartTimeCache = new Map();
/** @type {string | undefined} */
let ownLegacyStartToken;
/** @type {{ bootId: string; pidNamespace: string; timeNamespace: string } | undefined} */
let linuxProcessScope;

function processStartProbeEnv() {
  const env = sweetCookieSafeStoragePasswordScrubbedEnv();
  if (process.platform !== "win32") {
    env.TZ = "UTC";
    env.LC_ALL = "C";
  }
  return env;
}

/** @param {string} raw */
function formatProcessStartToken(raw) {
  if (process.platform === "win32") return /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}Z$/.test(raw) ? raw : undefined;
  // Darwin ps renders the kernel's saved fork time, not boot epoch plus elapsed ticks.
  return process.platform === "darwin" && /^[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d\d:\d\d:\d\d \d{4}$/.test(raw)
    ? `${PS_START_TOKEN_PREFIX}${raw}` : undefined;
}

function readLinuxProcessScope() {
  if (linuxProcessScope) return linuxProcessScope;
  try {
    const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    // procfs must enumerate the PIDs this reader can signal, not an ancestor namespace's PIDs.
    const self = readFileSync("/proc/self/status", "utf8");
    if (!BOOT_ID.test(bootId) || /^NSpid:\s+(\d+)$/m.exec(self)?.[1] !== String(process.pid)) return undefined;
    const pidNamespace = /^pid:\[(\d+)\]$/.exec(readlinkSync("/proc/self/ns/pid"))?.[1];
    // procfs stat applies the reader's time namespace offset to field 22.
    const timeNamespace = /^time:\[(\d+)\]$/.exec(readlinkSync("/proc/self/ns/time"))?.[1];
    if (pidNamespace && timeNamespace) linuxProcessScope = { bootId, pidNamespace, timeNamespace };
  } catch {
    // No trustworthy procfs view.
  }
  return linuxProcessScope;
}

/** @param {number} pid @param {string} stat @param {NonNullable<typeof linuxProcessScope>} scope */
function linuxProcessStartToken(pid, stat, scope) {
  // comm (field 2) can contain spaces, newlines, and parentheses.
  const end = stat.lastIndexOf(") ");
  if (end === -1 || !stat.startsWith(`${pid} (`)) return undefined;
  const ticks = stat.slice(end + 2).split(" ", 20)[19];
  if (!ticks || !/^\d+$/.test(ticks)) return undefined;
  return `procfs:${scope.bootId}:${scope.pidNamespace}:${scope.timeNamespace}:${ticks}`;
}

/** @param {number} pid @param {string | undefined} startedAt */
function cacheProcessStartToken(pid, startedAt) {
  if (startedAt) processStartTimeCache.set(pid, { startedAt, readAt: Date.now() });
  else processStartTimeCache.delete(pid);
  return startedAt;
}

/** @param {number | undefined} pid @returns {pid is number} */
function isValidProcessPid(pid) {
  return typeof pid === "number" && Number.isInteger(pid) && pid > 0;
}

/** @param {number} pid @returns {string | undefined} */
function readProcessStartedAtSynchronously(pid) {
  try {
    if (process.platform === "linux") {
      const scope = readLinuxProcessScope();
      return cacheProcessStartToken(pid, scope && linuxProcessStartToken(pid, readFileSync(`/proc/${pid}/stat`, "utf8"), scope));
    }
    if (process.platform !== "darwin" && process.platform !== "win32") return undefined;
    const options = { encoding: /** @type {const} */ ("utf8"), env: processStartProbeEnv(), timeout: 5_000 };
    const raw = (process.platform === "win32"
      ? execFileSync("powershell.exe", [
        "-NoLogo",
        "-NoProfile",
        "-Command",
        `$p = Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue; if ($p) { $p.StartTime.ToUniversalTime().ToString('o') }`,
      ], options)
      : execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], options)).trim();
    return cacheProcessStartToken(pid, formatProcessStartToken(raw));
  } catch {
    // An unavailable process table leaves callers free to retry on the next read.
  }
  processStartTimeCache.delete(pid);
  return undefined;
}

/** @param {number} pid */
function cachedProcessStartToken(pid) {
  const cached = processStartTimeCache.get(pid);
  if (cached && (pid === process.pid || Date.now() - cached.readAt < PROCESS_START_TIME_CACHE_TTL_MS)) return cached.startedAt;
}

/**
 * @param {number | undefined} pid
 * @returns {string | undefined}
 */
export function readProcessStartedAt(pid) {
  if (!isValidProcessPid(pid)) return undefined;
  if (pid !== process.pid && !isProcessAlive(pid)) return undefined;
  return cachedProcessStartToken(pid) ?? readProcessStartedAtSynchronously(pid);
}

/**
 * The previous release compares its persisted token against `ps` byte for byte. Keep its
 * original environment and spacing for that field; never use this read to authorize a signal.
 * @param {number | undefined} pid
 * @returns {string | undefined}
 */
export function readLegacyProcessStartedAt(pid) {
  if (process.platform === "win32") return readProcessStartedAt(pid);
  if (!isValidProcessPid(pid)) return undefined;
  if (pid === process.pid && ownLegacyStartToken !== undefined) return ownLegacyStartToken;
  if (pid !== process.pid && !isProcessAlive(pid)) return undefined;
  try {
    const token = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8", env: sweetCookieSafeStoragePasswordScrubbedEnv(), timeout: 5_000,
    }).trim() || undefined;
    if (pid === process.pid) ownLegacyStartToken = token;
    return token;
  } catch {
    return undefined;
  }
}

/**
 * Bypass the short-lived cache before any signal-sending identity decision.
 * @param {number | undefined} pid
 * @returns {string | undefined}
 */
export function readProcessStartedAtFresh(pid) {
  if (!isValidProcessPid(pid)) return undefined;
  if (pid === process.pid) return readProcessStartedAt(pid);
  if (!isProcessAlive(pid)) return undefined;
  return readProcessStartedAtSynchronously(pid);
}

/**
 * Prime process identities asynchronously: procfs on Linux, one process-table read on macOS and Windows.
 * @param {Iterable<number | undefined>} pids
 * @returns {Promise<void>}
 */
export async function primeProcessStartedAt(pids) {
  const now = Date.now();
  const pending = new Set();
  for (const pid of pids) {
    if (!isValidProcessPid(pid) || !isProcessAlive(pid)) continue;
    const cached = processStartTimeCache.get(pid);
    if (cached && (pid === process.pid || now - cached.readAt < PROCESS_START_TIME_CACHE_TTL_MS)) continue;
    pending.add(pid);
  }
  if (pending.size === 0) return;
  if (process.platform === "linux") {
    const scope = readLinuxProcessScope();
    if (!scope) return;
    await Promise.all(Array.from(pending, async (pid) => {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => undefined);
      cacheProcessStartToken(pid, stat && linuxProcessStartToken(pid, stat, scope));
    }));
    return;
  }
  if (process.platform !== "darwin" && process.platform !== "win32") return;
  const ids = [...pending].join(",");
  const windows = process.platform === "win32";
  const args = windows
    ? ["-NoLogo", "-NoProfile", "-Command", `Get-Process -Id ${ids} -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id) $($_.StartTime.ToUniversalTime().ToString('o'))" }`]
    : ["-o", "pid=,lstart=", "-p", ids];
  await new Promise((resolve) => {
    execFile(windows ? "powershell.exe" : "ps", args, {
      encoding: "utf8",
      timeout: 5_000,
      env: processStartProbeEnv(),
    }, (error, stdout) => {
      if (!error) {
        const readAt = Date.now();
        for (const line of stdout.split(/\r?\n/)) {
          const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
          if (!match) continue;
          const pid = Number(match[1]);
          const startedAt = formatProcessStartToken(match[2]);
          if (pending.has(pid) && startedAt) processStartTimeCache.set(pid, { startedAt, readAt });
        }
      }
      resolve(undefined);
    });
  });
}

/**
 * @param {number | undefined} pid
 * @returns {boolean}
 */
export function isProcessAlive(pid) {
  if (!isValidProcessPid(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ESRCH") {
      processStartTimeCache.delete(pid);
      return false;
    }
    return true;
  }
}

/**
 * A live PID with no comparable evidence is held. Neither a wall-clock start estimate
 * nor a heartbeat timestamp can prove that the PID no longer belongs to the worker.
 * @param {number | undefined} pid
 * @param {unknown} startedAt
 * @param {boolean} [fresh]
 * @returns {"alive" | "dead" | "unknown"}
 */
export function trackedProcessState(pid, startedAt, fresh = false) {
  if (!isValidProcessPid(pid)) return "unknown";
  let comparable = false;
  if (typeof startedAt === "string") {
    if (process.platform === "linux") {
      const recorded = PROCFS_START_TOKEN.exec(startedAt);
      if (recorded) {
        const scope = readLinuxProcessScope();
        if (scope && recorded[1] === scope.bootId &&
          (recorded[2] !== scope.pidNamespace || recorded[3] !== scope.timeNamespace)) return "unknown";
        comparable = scope !== undefined;
      }
    } else if (process.platform === "win32") {
      comparable = formatProcessStartToken(startedAt) !== undefined;
    } else if (startedAt.startsWith(PS_START_TOKEN_PREFIX)) {
      comparable = formatProcessStartToken(startedAt.slice(PS_START_TOKEN_PREFIX.length)) !== undefined;
    }
  }
  if (!isProcessAlive(pid)) return "dead";
  if (!comparable) return "unknown";
  if (!fresh && cachedProcessStartToken(pid) === startedAt) return "alive";
  // A cached mismatch can predate the tracked process. Recheck before releasing ownership.
  const actual = readProcessStartedAtSynchronously(pid);
  if (!actual) return isProcessAlive(pid) ? "unknown" : "dead";
  if (actual === startedAt) return "alive";
  return process.platform === "win32" ? "unknown" : "dead";
}

/** @param {number} pid @param {number} graceMs */
async function waitForProcessExit(pid, graceMs) {
  const deadline = Date.now() + graceMs;
  while (isProcessAlive(pid)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await sleep(Math.min(250, remaining));
  }
  return true;
}

/**
 * @param {number | undefined} pid
 * @param {number} [timeoutMs]
 * @returns {Promise<string | undefined>}
 */
export async function waitForProcessStartedAt(pid, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const startedAt = readProcessStartedAtFresh(pid);
    if (startedAt) return startedAt;
    await sleep(100);
  }
  return readProcessStartedAtFresh(pid);
}

/**
 * True only when the recorded process no longer owns this PID.
 * @param {number | undefined} pid
 * @param {unknown} startedAt
 * @param {OracleTrackedProcessOptions} [options]
 * @returns {Promise<boolean>}
 */
export async function terminateTrackedProcess(pid, startedAt, options = {}) {
  if (!isValidProcessPid(pid)) return false;
  const beforeTerm = trackedProcessState(pid, startedAt, true);
  if (beforeTerm !== "alive") return beforeTerm === "dead";

  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return !isProcessAlive(pid);
  }
  if (await waitForProcessExit(pid, options.termGraceMs ?? 5_000)) return true;

  const beforeKill = trackedProcessState(pid, startedAt, true);
  if (beforeKill !== "alive") return beforeKill === "dead";
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    return !isProcessAlive(pid);
  }
  return waitForProcessExit(pid, options.killGraceMs ?? 2_000);
}

/**
 * @param {string} scriptPath
 * @param {string[]} args
 * @returns {Promise<OracleDetachedProcessHandle>}
 */
export async function spawnDetachedNodeProcess(scriptPath, args = []) {
  const child = spawn(resolveNodeExecutable(), [scriptPath, ...args], {
    detached: true,
    env: sweetCookieSafeStoragePasswordScrubbedEnv(),
    stdio: "ignore",
  });
  await once(child, "spawn");
  const pid = /** @type {number} */ (child.pid);
  child.unref();
  const startedAt = await waitForProcessStartedAt(pid);
  if (child.exitCode !== null || child.signalCode !== null) return { pid };
  return {
    pid,
    startedAt,
    legacyStartedAt: readLegacyProcessStartedAt(pid),
  };
}
