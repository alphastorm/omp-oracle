// Purpose: Provide shared process-identity and termination helpers for oracle runtime, worker, and queue coordination.
// Responsibilities: Tell whether a job's worker is alive, dead, or unverifiable, stop verified workers, spawn detached ones, and run and close agent-browser driver sessions.
// Scope: Local process coordination only; job-state mutation and queue semantics stay in higher-level helpers.
// Usage: Imported by lib/jobs.ts, lib/runtime.ts, worker/run-job.mjs, worker/auth-bootstrap.mjs, and shared state helpers.
// Invariants/Assumptions: A worker is its PID plus a command line that names its job; a worker that cannot be checked is "unknown", never dead.

import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, readlinkSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { sweetCookieSafeStoragePasswordScrubbedEnv } from "./browser-profile-helpers.mjs";
import { agentBrowserSpawnOptions } from "./agent-browser-env.mjs";
import { sleep } from "./time-helpers.mjs";

/** @typedef {import("./process-helpers.d.mts").OracleWorkerProcess} OracleWorkerProcess */
/** @typedef {import("./process-helpers.d.mts").OracleWorkerState} OracleWorkerState */
/** @typedef {import("./process-helpers.d.mts").OracleWorkerRegistration} OracleWorkerRegistration */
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

const PROCESS_COMMAND_CACHE_TTL_MS = 2_000;
/** @type {Map<number, { command: string; readAt: number }>} */
const processCommandCache = new Map();
/** Set once read: neither the running kernel nor this process's PID namespace can change. @type {string | undefined} */
let ownPidView;

/** @param {number | undefined} pid @returns {pid is number} */
function isValidProcessPid(pid) {
  return typeof pid === "number" && Number.isInteger(pid) && pid > 0;
}

/**
 * When a process started, as the process table prints it.
 * @param {number | undefined} pid
 * @param {NodeJS.ProcessEnv} [locale] variables that fix the text's language; by default it follows this process's own
 * @returns {string | undefined}
 */
function readProcessStartText(pid, locale = {}) {
  if (!isValidProcessPid(pid)) return undefined;
  const env = { ...sweetCookieSafeStoragePasswordScrubbedEnv(), ...locale };
  try {
    return (process.platform === "win32"
      ? execFileSync("powershell.exe", [
        "-NoLogo",
        "-NoProfile",
        "-Command",
        `$p = Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue; if ($p) { $p.StartTime.ToUniversalTime().ToString('o') }`,
      ], { encoding: "utf8", env })
      : execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env, stdio: ["ignore", "pipe", "ignore"] })).trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * @param {number | undefined} pid
 * @returns {number | undefined} when the process started, in epoch milliseconds
 */
export function readProcessStartMs(pid) {
  const startedAtMs = Date.parse(readProcessStartText(pid, { LC_ALL: "C" }) ?? "");
  return Number.isFinite(startedAtMs) ? startedAtMs : undefined;
}

/**
 * Names the set of processes this process can address by PID: on Linux the running kernel and the PID namespace,
 * elsewhere the platform, which has a single one.
 * @returns {string | undefined} undefined when Linux does not show it, or shows another namespace's /proc
 */
export function readPidView() {
  if (ownPidView) return ownPidView;
  if (process.platform !== "linux") return ownPidView = process.platform;
  try {
    if (readlinkSync("/proc/self") !== String(process.pid)) return undefined;
    return ownPidView = `linux:${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}:${readlinkSync("/proc/self/ns/pid")}`;
  } catch {
    return undefined;
  }
}

/**
 * The fields a worker writes to its job before it touches anything else. Releases through 0.4.19 identify a worker by
 * `workerStartedAt`, so it is still recorded for them. `workerPidView` repeats the PID and start time it describes: an
 * older release that takes the job over replaces those two and leaves the view behind, which then no longer applies.
 * @returns {OracleWorkerRegistration}
 */
export function describeOwnWorker() {
  const workerPid = process.pid;
  const workerStartedAt = readProcessStartText(workerPid);
  return { workerPid, workerStartedAt, workerPidView: { id: readPidView() ?? "unreadable", pid: workerPid, startedAt: workerStartedAt } };
}

/**
 * @param {number} pid
 * @param {boolean} fresh skip the short-lived cache
 * @returns {string | undefined} undefined when the command line cannot be read; empty for a Linux process that has exited but is not reaped
 */
function readProcessCommand(pid, fresh) {
  if (process.platform === "linux") {
    if (!readPidView()) return undefined;
    try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim(); }
    catch { return undefined; }
  }
  const cached = processCommandCache.get(pid);
  if (!fresh && cached && Date.now() - cached.readAt < PROCESS_COMMAND_CACHE_TTL_MS) return cached.command;
  processCommandCache.delete(pid);
  try {
    const { file, args } = processCommandQuery([pid]);
    const stdout = execFileSync(file, args, { encoding: "utf8", env: sweetCookieSafeStoragePasswordScrubbedEnv(), stdio: ["ignore", "pipe", "ignore"] });
    cacheProcessCommands(stdout, new Set([pid]));
  } catch {
    // An unavailable process table proves nothing about the process.
  }
  return processCommandCache.get(pid)?.command;
}

/** @param {number[]} pids @returns {{ file: string; args: string[] }} a query that prints `<pid> <command line>` per process */
function processCommandQuery(pids) {
  return process.platform === "win32"
    ? { file: "powershell.exe", args: ["-NoLogo", "-NoProfile", "-Command", `Get-CimInstance Win32_Process -Filter "${pids.map((pid) => `ProcessId=${pid}`).join(" OR ")}" | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }`] }
    : { file: "ps", args: ["-ww", "-o", "pid=,command=", "-p", pids.join(",")] };
}

/** @param {string} stdout @param {Set<number>} pids */
function cacheProcessCommands(stdout, pids) {
  const readAt = Date.now();
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
    // `(node)` is what ps prints for a process whose arguments it could not read.
    if (match && pids.has(Number(match[1])) && !/^\(.*\)$/.test(match[2])) processCommandCache.set(Number(match[1]), { command: match[2], readAt });
  }
}

/**
 * Read several command lines in one asynchronous process-table query, so the checks that follow do not block the host.
 * @param {Iterable<number | undefined>} pids
 * @returns {Promise<void>}
 */
export async function primeProcessCommands(pids) {
  if (process.platform === "linux") return;
  const now = Date.now();
  /** @type {Set<number>} */
  const pending = new Set();
  for (const pid of pids) {
    if (!isValidProcessPid(pid) || !isProcessAlive(pid)) continue;
    const cached = processCommandCache.get(pid);
    if (!cached || now - cached.readAt >= PROCESS_COMMAND_CACHE_TTL_MS) pending.add(pid);
  }
  if (pending.size === 0) return;
  const { file, args } = processCommandQuery([...pending]);
  await new Promise((resolve) => {
    execFile(file, args, { encoding: "utf8", timeout: 5_000, env: sweetCookieSafeStoragePasswordScrubbedEnv() }, (error, stdout) => {
      if (!error) cacheProcessCommands(stdout, pending);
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
      processCommandCache.delete(pid);
      return false;
    }
    return true;
  }
}

/** Every release starts a worker as `<node> <path>/run-job.mjs <job id> [...]`. @param {string} command @param {string} jobId */
function commandRunsWorker(command, jobId) {
  return command.split("run-job.mjs").slice(1).some((rest) => {
    const [gap, firstArgument] = rest.split(/["'\s]+/);
    return gap === "" && firstArgument === jobId;
  });
}

/**
 * Whether the process recorded for a job is still that job's worker. Its command line names the job, which holds in any
 * time zone, locale, or clock and for workers of every release. "unknown" means the process could not be checked: its
 * command line is unreadable, or it recorded a PID view that is not this process's. Callers must not treat that as dead.
 * @param {OracleWorkerProcess} worker
 * @param {{ fresh?: boolean }} [options] `fresh` skips the short-lived cache; use it before signalling a worker that is "alive"
 * @returns {OracleWorkerState}
 */
export function readWorkerState(worker, { fresh = false } = {}) {
  const { id, workerPid: pid, workerPidView: view } = worker;
  if (!isValidProcessPid(pid)) return "dead";
  const describesThisWorker = view?.pid === pid && view.startedAt === worker.workerStartedAt;
  if (describesThisWorker && view.id !== readPidView()) return "unknown";
  if (!isProcessAlive(pid)) return "dead";
  let command = readProcessCommand(pid, fresh);
  // A cached line may describe whichever process had this PID before: only a fresh read can say the worker is gone.
  if (!fresh && command !== undefined && !command.includes(id)) command = readProcessCommand(pid, true);
  if (command === undefined) return isProcessAlive(pid) ? "unknown" : "dead";
  if (!command.includes(id)) return "dead";
  return commandRunsWorker(command, id) ? "alive" : "unknown";
}

/**
 * Stop a job's worker: SIGTERM, then SIGKILL. Each signal follows a fresh identity check in the same tick. macOS and Linux
 * hand out PIDs in ascending order and wrap around, so a worker that exits in between cannot have its PID reused by then.
 * Waiting polls only for the PID, not the process table.
 * @param {OracleWorkerProcess} worker
 * @param {{ termGraceMs?: number; killGraceMs?: number }} [options]
 * @returns {Promise<"stopped" | "running" | "unknown">} "unknown" means nothing was signalled, or the worker became unverifiable
 */
export async function stopWorkerProcess(worker, options = {}) {
  const pid = worker.workerPid;
  /** @type {[NodeJS.Signals, number][]} */
  const steps = [["SIGTERM", options.termGraceMs ?? 5_000], ["SIGKILL", options.killGraceMs ?? 2_000]];
  for (const [signal, graceMs] of steps) {
    const state = readWorkerState(worker, { fresh: true });
    if (state !== "alive") return state === "dead" ? "stopped" : "unknown";
    try { process.kill(/** @type {number} */ (pid), signal); }
    catch { break; }
    const deadline = Date.now() + graceMs;
    while (isProcessAlive(pid) && Date.now() < deadline) await sleep(100);
  }
  const state = readWorkerState(worker, { fresh: true });
  if (state === "alive") return "running";
  return state === "dead" ? "stopped" : "unknown";
}

/**
 * @param {string} scriptPath
 * @param {string[]} args
 * @returns {Promise<number | undefined>} the PID, once the process has started; rejects when it cannot start
 */
export async function spawnDetachedNodeProcess(scriptPath, args = []) {
  const child = spawn(resolveNodeExecutable(), [scriptPath, ...args], {
    detached: true,
    env: sweetCookieSafeStoragePasswordScrubbedEnv(),
    stdio: "ignore",
  });
  child.unref();
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  return child.pid;
}
