// Purpose: Build provider-ready oracle context archives from selected project paths.
// Responsibilities: Expand archive inputs with default exclusions, apply whole-repo size pruning, and write .tar.zst or .tar.gz files safely.
// Scope: Archive construction only; tool orchestration, job admission, and worker execution live in sibling modules.
// Usage: Imported by oracle_submit and sanity tests to keep archive behavior provider-aware and regression-testable.
// Invariants/Assumptions: Archive entries are project-relative paths already validated through resolveArchiveInputs, and archive subprocesses must not inherit browser safe-storage secrets.
import { execFile, spawn } from "node:child_process";
import { addAbortListener, once } from "node:events";
import { createReadStream, createWriteStream, realpathSync } from "node:fs";
import { lstat, mkdtemp, readdir, readlink, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, posix, relative, sep } from "node:path";
import type { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { sweetCookieSafeStoragePasswordScrubbedEnv } from "../shared/browser-profile-helpers.mjs";
import { resolveOracleProviderArchivePlan, type OracleArchiveFormat } from "./provider-capabilities.js";
import { resolveArchiveInputs, sha256File } from "./jobs.js";
import { isPathInsideDirectory } from "./runtime.js";

const ARCHIVE_COMMAND_TIMEOUT_MS = 120_000;
const ARCHIVE_COMMAND_KILL_GRACE_MS = 2_000;
const ARCHIVE_PIPE_FAILURE_ERROR_CODES = new Set(["EPIPE", "ERR_STREAM_DESTROYED"]);
const DEFAULT_ARCHIVE_PLAN = resolveOracleProviderArchivePlan("chatgpt");
const DEFAULT_ARCHIVE_FORMAT = DEFAULT_ARCHIVE_PLAN.archiveFormat;
const DEFAULT_MAX_ARCHIVE_BYTES = DEFAULT_ARCHIVE_PLAN.maxArchiveBytes;
const BOUNDARY_SLACK = 0.10;
type ArchiveCompressionLevel = "normal" | "probe";
type ArchiveWriteOptions = {
  commandTimeoutMs?: number;
  archiveFormat?: OracleArchiveFormat;
  signal?: AbortSignal;
  sources?: ReadonlyMap<string, string>;
};

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted", "AbortError");
}

function linkAbortSignals(a: AbortSignal, b?: AbortSignal): { signal: AbortSignal; unlink?: () => void } {
  if (!b || a.aborted) return { signal: a };
  if (b.aborted) return { signal: b };
  const combined = new AbortController();
  const abortA = () => combined.abort(abortReason(a));
  const abortB = () => combined.abort(abortReason(b));
  a.addEventListener("abort", abortA, { once: true });
  b.addEventListener("abort", abortB, { once: true });
  return {
    signal: combined.signal,
    unlink: () => {
      a.removeEventListener("abort", abortA);
      b.removeEventListener("abort", abortB);
    },
  };
}

const DEFAULT_ARCHIVE_EXCLUDED_DIR_NAMES_ANYWHERE = new Set([
  ".git",
  ".hg",
  ".svn",
  ".pi",
  ".omp",
  ".oracle-context",
  ".cursor",
  ".artifacts",
  ".crabbox",
  "node_modules",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  ".nox",
  ".hypothesis",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".parcel-cache",
  ".cache",
  ".gradle",
  ".terraform",
  "DerivedData",
  ".build",
  ".pnpm-store",
  ".serverless",
  ".aws-sam",
  "secrets",
  ".secrets",
]);
const DEFAULT_ARCHIVE_EXCLUDED_DIR_NAMES_AT_REPO_ROOT = new Set(["coverage", "htmlcov", "tmp", "temp", ".tmp", "dist", "build", "out"]);
// File-name rules compare lowercase names: a case-insensitive filesystem serves KEY.PEM as key.pem.
const DEFAULT_ARCHIVE_EXCLUDED_FILES = new Set([
  ".coverage",
  ".git",
  ".ds_store",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".scratchpad.md",
  "thumbs.db",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "id_rsa",
]);
const DEFAULT_ARCHIVE_EXCLUDED_DATABASE_SUFFIXES = [".db", ".sqlite", ".sqlite3"];
// SQLite keeps recent database pages in its -wal and -journal sidecars, so they carry the database's data.
const DEFAULT_ARCHIVE_EXCLUDED_SUFFIXES = [
  ...DEFAULT_ARCHIVE_EXCLUDED_DATABASE_SUFFIXES,
  ...DEFAULT_ARCHIVE_EXCLUDED_DATABASE_SUFFIXES.flatMap((suffix) => ["-wal", "-shm", "-journal"].map((sidecar) => `${suffix}${sidecar}`)),
  ".jks", ".key", ".keychain", ".keychain-db", ".keystore", ".p12", ".pfx", ".pyc", ".pyd", ".pyo", ".pem", ".tsbuildinfo", ".tfstate",
];
const DEFAULT_ARCHIVE_EXCLUDED_SUBSTRINGS = [".tfstate."];
const DEFAULT_ARCHIVE_EXCLUDED_ENV_ALLOWLIST = new Set([".env.defaults", ".env.dist", ".env.example", ".env.sample", ".env.template"]);
const DEFAULT_ARCHIVE_EXCLUDED_PATH_SEQUENCES = [[".yarn", "cache"]] as const;
const ADAPTIVE_ARCHIVE_PRUNE_DIR_NAMES_ANYWHERE = new Set(["build", "dist", "out", "coverage", "htmlcov", "tmp", "temp", ".tmp"]);
const ADAPTIVE_ARCHIVE_PRUNE_PROTECTED_ANCESTOR_DIR_NAMES = new Set(["src", "source", "sources", "lib"]);

export type ArchiveSizeBreakdownRow = { relativePath: string; bytes: number };

export type ArchiveCreationResult = {
  sha256: string;
  archiveBytes: number;
  initialArchiveBytes?: number;
  autoPrunedPrefixes: ArchiveSizeBreakdownRow[];
  includedEntries: string[];
};

function appendArchiveEntries(target: string[], source: Iterable<string>): void {
  for (const entry of source) target.push(entry);
}

function getErrorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

function mergeArchiveEntryGroups(groups: Iterable<Iterable<string>>): string[] {
  const merged: string[] = [];
  for (const group of groups) appendArchiveEntries(merged, group);
  return merged;
}

export function mergeArchiveEntryGroupsForTesting(groups: Iterable<Iterable<string>>): string[] {
  return mergeArchiveEntryGroups(groups);
}

function pathContainsSequence(relativePath: string, sequence: readonly string[]): boolean {
  const segments = relativePath.split("/").filter(Boolean);
  if (sequence.length === 0 || segments.length < sequence.length) return false;
  for (let index = 0; index <= segments.length - sequence.length; index += 1) {
    if (sequence.every((segment, offset) => segments[index + offset] === segment)) return true;
  }
  return false;
}

function getRelativeDepth(relativePath: string): number {
  return relativePath.split("/").filter(Boolean).length;
}

function formatBytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function formatDirectoryLabel(relativePath: string): string {
  return relativePath.endsWith("/") ? relativePath : `${relativePath}/`;
}

function summarizeByKey(
  entrySizes: ArchiveSizeBreakdownRow[],
  keyForEntry: (relativePath: string) => string | undefined,
  limit = 7,
): ArchiveSizeBreakdownRow[] {
  const totals = new Map<string, number>();
  for (const entry of entrySizes) {
    const key = keyForEntry(entry.relativePath);
    if (!key) continue;
    totals.set(key, (totals.get(key) ?? 0) + entry.bytes);
  }
  return [...totals.entries()]
    .map(([relativePath, bytes]) => ({ relativePath, bytes }))
    .sort((left, right) => right.bytes - left.bytes || left.relativePath.localeCompare(right.relativePath))
    .slice(0, limit);
}

function summarizeTopLevelIncludedPaths(entrySizes: ArchiveSizeBreakdownRow[]): ArchiveSizeBreakdownRow[] {
  return summarizeByKey(entrySizes, (relativePath) => {
    const [topLevel, ...rest] = relativePath.split("/").filter(Boolean);
    if (!topLevel) return undefined;
    return rest.length > 0 ? `${topLevel}/` : topLevel;
  });
}

function getAdaptivePrunePrefix(relativePath: string): string | undefined {
  const segments = relativePath.split("/").filter(Boolean);
  for (let index = 0; index < segments.length - 1; index += 1) {
    const name = segments[index];
    if (!ADAPTIVE_ARCHIVE_PRUNE_DIR_NAMES_ANYWHERE.has(name)) continue;
    const ancestors = segments.slice(0, index);
    if (ancestors.some((segment) => ADAPTIVE_ARCHIVE_PRUNE_PROTECTED_ANCESTOR_DIR_NAMES.has(segment))) continue;
    return segments.slice(0, index + 1).join("/");
  }
  return undefined;
}

function summarizeAdaptivePruneCandidates(
  entrySizes: ArchiveSizeBreakdownRow[],
  minimumBytes = 0,
): ArchiveSizeBreakdownRow[] {
  return summarizeByKey(entrySizes, getAdaptivePrunePrefix, Number.POSITIVE_INFINITY).filter((entry) => entry.bytes >= minimumBytes);
}

function pruneEntriesByPrefix(entries: string[], prefix: string): string[] {
  return entries.filter((entry) => entry !== prefix && !entry.startsWith(`${prefix}/`));
}

function shouldExcludeArchivePath(relativePath: string, isDirectory: boolean, options?: { forceInclude?: boolean }): boolean {
  const normalized = posix.normalize(relativePath).replace(/^\.\//, "");
  if (!normalized || normalized === ".") return false;
  if (options?.forceInclude) return false;
  const name = basename(normalized);
  if (DEFAULT_ARCHIVE_EXCLUDED_PATH_SEQUENCES.some((sequence) => pathContainsSequence(normalized, sequence))) return true;
  if (isDirectory) {
    if (DEFAULT_ARCHIVE_EXCLUDED_DIR_NAMES_ANYWHERE.has(name)) return true;
    if (getRelativeDepth(normalized) === 1 && DEFAULT_ARCHIVE_EXCLUDED_DIR_NAMES_AT_REPO_ROOT.has(name)) return true;
    return false;
  }
  const lower = name.toLowerCase();
  if (DEFAULT_ARCHIVE_EXCLUDED_FILES.has(lower)) return true;
  if (lower === ".env" || (lower.startsWith(".env.") && !DEFAULT_ARCHIVE_EXCLUDED_ENV_ALLOWLIST.has(lower))) return true;
  if (DEFAULT_ARCHIVE_EXCLUDED_SUFFIXES.some((suffix) => lower.endsWith(suffix))) return true;
  if (DEFAULT_ARCHIVE_EXCLUDED_SUBSTRINGS.some((needle) => lower.includes(needle))) return true;
  return false;
}

async function isSymlinkToDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function shouldExcludeArchiveChild(
  absolutePath: string,
  relativePath: string,
  child: { isDirectory(): boolean; isSymbolicLink(): boolean },
  options?: { forceInclude?: boolean },
): Promise<boolean> {
  const isDirectoryLike = child.isDirectory() || (child.isSymbolicLink() && await isSymlinkToDirectory(absolutePath));
  return shouldExcludeArchivePath(relativePath, isDirectoryLike, options);
}

async function archiveGit(cwd: string, args: string[], options?: ArchiveWriteOptions): Promise<string | undefined> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  const env = sweetCookieSafeStoragePasswordScrubbedEnv();
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_TERMINAL_PROMPT = "0";
  // Like the project-root walk, never adopt a repository at or above the home directory, such as a dotfiles checkout.
  const home = homedir();
  if (home) env.GIT_CEILING_DIRECTORIES = home;
  const listing = await new Promise<string | undefined>((resolve) => {
    let stdout: string | undefined;
    const child = execFile("git", ["-c", "core.fsmonitor=false", "-c", "core.quotePath=false", ...args], {
      cwd, env, killSignal: "SIGKILL", timeout: 60_000, maxBuffer: 64 * 1024 * 1024, encoding: "utf8",
    }, (error, output) => {
      if (!error) stdout = output;
    });
    // execFile's killSignal covers its timeout, not AbortSignal cancellation.
    const abort = signal && addAbortListener(signal, () => child.kill("SIGKILL"));
    child.once("close", () => {
      abort?.[Symbol.dispose]();
      resolve(stdout);
    });
  });
  signal?.throwIfAborted();
  return listing;
}

async function lstatIfPresent(path: string) {
  try { return await lstat(path); }
  catch (error) {
    if (getErrorCode(error) === "ENOENT" || getErrorCode(error) === "ENOTDIR") return undefined;
    throw error;
  }
}

async function awaitArchiveExpansion<T>(work: Promise<T>[], signal?: AbortSignal): Promise<T[]> {
  try {
    return await Promise.all(work);
  } catch (error) {
    if (signal?.aborted) {
      // Parallel named inputs and nested checkouts can each have a Git child.
      await Promise.allSettled(work);
      signal.throwIfAborted();
    }
    throw error;
  }
}

async function expandDirectory(cwd: string, input: string, forceInclude: boolean, options?: ArchiveWriteOptions): Promise<string[]> {
  const results: string[] = [];
  // Only the explicitly selected directory bypasses Git. A nested repository has its own index and ignores.
  const namedIgnored = !forceInclude && input !== "." && await archiveGit(dirname(join(cwd, input)), ["check-ignore", "-q", "--", `./${posix.basename(input)}`], options) !== undefined;
  async function walk(dir: string, tryGit: boolean): Promise<void> {
    options?.signal?.throwIfAborted();
    const absolute = join(cwd, dir);
    const listing = tryGit ? await archiveGit(absolute, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], options) : undefined;
    if (listing === undefined) {
      for (const child of await readdir(absolute, { withFileTypes: true })) {
        options?.signal?.throwIfAborted();
        const path = posix.join(dir, child.name);
        if (await shouldExcludeArchiveChild(join(cwd, path), path, child, { forceInclude })) continue;
        if (child.isDirectory()) await walk(path, !forceInclude && !!await lstatIfPresent(join(cwd, path, ".git")));
        else results.push(path);
      }
      return;
    }

    // The index can still name descendants of a deleted directory or one replaced by a link.
    // Check each distinct parent once; never descend through a link seen during expansion.
    const directories = new Map<string, Promise<boolean>>();
    function includedParent(dirPath: string): Promise<boolean> {
      if (dirPath === dir) return Promise.resolve(true);
      let included = directories.get(dirPath);
      if (!included) {
        included = (async () => !shouldExcludeArchivePath(dirPath, true)
          && await includedParent(posix.dirname(dirPath))
          && (await lstatIfPresent(join(cwd, dirPath)))?.isDirectory() === true)();
        directories.set(dirPath, included);
      }
      return included;
    }
    const names = listing.split("\0");
    async function collect(name: string) {
      if (!name) return;
      const path = posix.join(dir, name.replace(/\/$/, ""));
      if (!await includedParent(posix.dirname(path))) return;
      const absolutePath = join(cwd, path);
      const child = await lstatIfPresent(absolutePath);
      if (!child || await shouldExcludeArchiveChild(absolutePath, path, child)) return;
      if (!child.isDirectory()) results.push(path);
      else if (await lstatIfPresent(join(absolutePath, ".git"))) await walk(path, true);
    }
    for (let start = 0; start < names.length; start += 64) {
      options?.signal?.throwIfAborted();
      await awaitArchiveExpansion(names.slice(start, start + 64).map(collect), options?.signal);
    }
  }
  await walk(input, !forceInclude && !namedIgnored);
  return results;
}

async function resolveExpandedArchiveEntriesFromInputs(
  cwd: string,
  entries: Array<{ absolute: string; relative: string }>,
  options?: ArchiveWriteOptions,
) {
  const sources = new Map<string, string>();
  const guards = new Map<string, string>();
  const directoryLinks = new Set<string>();
  let realRoot: string | undefined;
  const expandedGroups = await awaitArchiveExpansion(entries.map(async (entry) => {
    options?.signal?.throwIfAborted();
    const statEntry = await lstat(entry.absolute);
    if (statEntry.isSymbolicLink()) {
      realRoot ??= realpathSync(cwd);
      const target = realpathSync(entry.absolute);
      if (!isPathInsideDirectory(realRoot, target)) {
        throw new Error(`Archive input must resolve inside the project cwd without symlink escapes: ${entry.relative}`);
      }
      guards.set(entry.relative, target);
      const info = await lstat(target);
      if (info.isFile()) {
        sources.set(entry.relative, target);
        return [entry.relative];
      }
      if (!info.isDirectory()) throw new Error(`Archive input symlink must point to a regular file or directory: ${entry.relative}`);
      const targetDir = relative(realRoot, target).split(sep).join("/") || ".";
      if (targetDir === ".") resolveArchiveInputs(cwd, ["."]); // Keep the whole-home guard through an alias.
      directoryLinks.add(entry.relative);
      const paths = await expandDirectory(cwd, targetDir, shouldExcludeArchivePath(entry.relative, true), options);
      return paths.map((path) => posix.join(entry.relative, posix.relative(targetDir, path)));
    }
    if (!statEntry.isDirectory()) return [entry.relative];
    return expandDirectory(cwd, entry.relative, shouldExcludeArchivePath(entry.relative, true), options);
  }), options?.signal);
  const names = new Set(mergeArchiveEntryGroups(expandedGroups));
  // If another input (e.g. ".") contributed the link, its entry must not coexist with its children.
  for (const dir of directoryLinks) names.delete(dir);
  for (const entry of entries) {
    for (let parent = posix.dirname(entry.relative); parent !== "."; parent = posix.dirname(parent)) names.delete(parent);
  }
  return { entries: Array.from(names).sort(), sources, guards };
}

export async function resolveExpandedArchiveEntries(cwd: string, files: string[]): Promise<string[]> {
  return (await resolveExpandedArchiveEntriesFromInputs(cwd, resolveArchiveInputs(cwd, files))).entries;
}

function isWholeRepoArchiveSelection(entries: Array<{ absolute: string; relative: string }>): boolean {
  return entries.length === 1 && entries[0]?.relative === ".";
}

async function measureArchiveEntrySizes(cwd: string, entries: string[], sources: ReadonlyMap<string, string>): Promise<ArchiveSizeBreakdownRow[]> {
  return Promise.all(entries.map(async (relativePath) => ({ relativePath, bytes: (await lstat(sources.get(relativePath) ?? join(cwd, relativePath))).size })));
}

function formatArchiveOversizeError(args: {
  archiveBytes: number;
  maxBytes: number;
  entrySizes: ArchiveSizeBreakdownRow[];
  autoPrunedPrefixes: ArchiveSizeBreakdownRow[];
  adaptivePruneMinBytes?: number;
}): string {
  const topLevel = summarizeTopLevelIncludedPaths(args.entrySizes);
  const adaptiveCandidates = summarizeAdaptivePruneCandidates(args.entrySizes, args.adaptivePruneMinBytes).slice(0, 7);
  return [
    `Oracle archive exceeds provider upload limit (${formatBytes(args.maxBytes)}, ${args.maxBytes} bytes) after default exclusions${args.autoPrunedPrefixes.length > 0 ? " and automatic generic generated-output-dir pruning" : ""}.`,
    `The local archive measured ${formatBytes(args.archiveBytes)} (${args.archiveBytes} bytes), so submission stopped before dispatch.`,
    args.autoPrunedPrefixes.length > 0 ? "Automatically pruned generic generated-output paths before failing:" : undefined,
    ...args.autoPrunedPrefixes.map((entry) => `- ${formatDirectoryLabel(entry.relativePath)} — ${formatBytes(entry.bytes)}`),
    topLevel.length > 0 ? "Approx top-level included sizes:" : undefined,
    ...topLevel.map((entry) => `- ${entry.relativePath} — ${formatBytes(entry.bytes)}`),
    adaptiveCandidates.length > 0 ? "Largest remaining generic generated-output-dir candidates:" : undefined,
    ...adaptiveCandidates.map((entry) => `- ${formatDirectoryLabel(entry.relativePath)} — ${formatBytes(entry.bytes)}`),
    "Recommended retry order: (1) remove the largest obviously irrelevant/generated/history/export content, (2) if it still does not fit, keep only the directly relevant subtrees plus adjacent docs/tests/config, (3) if it still does not fit, explain what was cut before asking the user.",
  ]
    .filter(Boolean)
    .join("\n");
}

function writeOctal(value: number, width: number): Buffer {
  const text = Math.max(0, Math.floor(value)).toString(8).slice(-(width - 1)).padStart(width - 1, "0") + "\0";
  return Buffer.from(text, "ascii");
}

function writeTarName(header: Buffer, normalized: string): void {
  const nameBytes = Buffer.byteLength(normalized);
  if (nameBytes <= 100) {
    header.write(normalized, 0, 100, "utf8");
    return;
  }
  const parts = normalized.split("/");
  const fileName = parts.pop() || "";
  const prefix = parts.join("/");
  if (Buffer.byteLength(fileName) > 100 || Buffer.byteLength(prefix) > 155) {
    throw new Error(`archive path is too long for portable tar header: ${normalized}`);
  }
  header.write(fileName, 0, 100, "utf8");
  header.write(prefix, 345, 155, "utf8");
}

function buildTarHeader(name: string, options: { mode: number; size: number; mtimeMs: number; type: "file" | "directory" | "symlink"; linkName?: string }): Buffer {
  const header = Buffer.alloc(512);
  writeTarName(header, options.type === "directory" && !name.endsWith("/") ? `${name}/` : name);
  writeOctal(options.mode & 0o7777, 8).copy(header, 100);
  writeOctal(0, 8).copy(header, 108);
  writeOctal(0, 8).copy(header, 116);
  writeOctal(options.size, 12).copy(header, 124);
  writeOctal(Math.floor(options.mtimeMs / 1000), 12).copy(header, 136);
  Buffer.from("        ", "ascii").copy(header, 148);
  header[156] = options.type === "directory" ? 53 : options.type === "symlink" ? 50 : 48;
  if (options.linkName) {
    const linkName = sep === "\\" ? options.linkName.replaceAll("\\", "/") : options.linkName;
    if (Buffer.byteLength(linkName) > 100) throw new Error(`symlink target is too long for portable tar header: ${name}`);
    header.write(linkName, 157, 100, "utf8");
  }
  header.write("ustar", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  const checksumText = checksum.toString(8).padStart(6, "0");
  header.write(`${checksumText}\0 `, 148, 8, "ascii");
  return header;
}

async function writeChunk(stream: Writable, chunk: Buffer, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (stream.destroyed) throw stream.errored ?? new Error("Archive compression stream closed before writing finished");
  if (!stream.write(chunk)) await once(stream, "drain", { signal });
}

function formatArchiveTimeoutMessage(commandTimeoutMs?: number): string {
  return `Oracle archive subprocess timed out after ${commandTimeoutMs ?? ARCHIVE_COMMAND_TIMEOUT_MS}ms`;
}

async function writePortableTarArchiveToStream(
  cwd: string,
  entries: string[],
  stream: Writable,
  signal: AbortSignal,
  options?: ArchiveWriteOptions,
): Promise<void> {
  for (const normalizedEntry of entries) {
    signal.throwIfAborted();
    const absolutePath = options?.sources?.get(normalizedEntry) ?? join(cwd, normalizedEntry);
    const info = await lstat(absolutePath);
    if (info.isSymbolicLink()) {
      await writeChunk(stream, buildTarHeader(normalizedEntry, { mode: info.mode, size: 0, mtimeMs: info.mtimeMs, type: "symlink", linkName: await readlink(absolutePath) }), signal);
      continue;
    }
    if (info.isDirectory()) {
      await writeChunk(stream, buildTarHeader(normalizedEntry, { mode: info.mode, size: 0, mtimeMs: info.mtimeMs, type: "directory" }), signal);
      continue;
    }
    if (!info.isFile()) continue;
    await writeChunk(stream, buildTarHeader(normalizedEntry, { mode: info.mode, size: info.size, mtimeMs: info.mtimeMs, type: "file" }), signal);
    for await (const chunk of createReadStream(absolutePath, { signal })) {
      await writeChunk(stream, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk), signal);
    }
    const padding = info.size % 512 === 0 ? 0 : 512 - (info.size % 512);
    if (padding > 0) await writeChunk(stream, Buffer.alloc(padding), signal);
  }
  await writeChunk(stream, Buffer.alloc(1024), signal);
}

async function writePortableTarArchiveToZstd(cwd: string, entries: string[], archivePath: string, level: ArchiveCompressionLevel, signal: AbortSignal, options?: ArchiveWriteOptions): Promise<void> {
  signal.throwIfAborted();
  const scrubbedEnv = sweetCookieSafeStoragePasswordScrubbedEnv(process.env);
  const zstd = spawn(process.env.PI_ORACLE_TEST_ZSTD_BIN ?? "zstd", [level === "normal" ? "-19" : "-3", "-T0", "-f", "-o", archivePath], {
    cwd,
    env: scrubbedEnv,
    stdio: ["pipe", "ignore", "pipe"],
  });
  // The extension's TypeScript lib predates Promise.withResolvers.
  const closed = new Promise<number | null>((resolve) => zstd.once("close", resolve));
  let killTimer: NodeJS.Timeout | undefined;
  // Same escalation as the system-tar writer: a compressor that ignores SIGTERM is killed after the grace period.
  const terminate = () => {
    if (killTimer) return;
    zstd.kill("SIGTERM");
    killTimer = setTimeout(() => zstd.kill("SIGKILL"), ARCHIVE_COMMAND_KILL_GRACE_MS);
    killTimer.unref?.();
  };
  const abort = addAbortListener(signal, terminate);
  let compressionError: Error | undefined;
  zstd.on("error", (error) => {
    compressionError = error;
    zstd.stdin.destroy(error);
  });
  zstd.stdin.on("error", (error) => { compressionError ??= error; });
  let stderr = "";
  zstd.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  try {
    try {
      await writePortableTarArchiveToStream(cwd, entries, zstd.stdin, signal, options);
      zstd.stdin.end();
    } catch (error) {
      zstd.stdin.destroy();
      terminate();
      await closed;
      throw error;
    }
    const code = await closed;
    signal.throwIfAborted();
    if (compressionError) throw compressionError;
    if (code !== 0) throw new Error(`zstd archive compression failed with status ${code}: ${stderr.trim()}`);
  } finally {
    abort[Symbol.dispose]();
    clearTimeout(killTimer);
  }
}

async function writePortableTarArchiveToGzip(cwd: string, entries: string[], archivePath: string, level: ArchiveCompressionLevel, signal: AbortSignal, options?: ArchiveWriteOptions): Promise<void> {
  signal.throwIfAborted();
  const gzip = createGzip({ level: level === "normal" ? 9 : 1 });
  const output = createWriteStream(archivePath, { mode: 0o600 });
  const completion = pipeline(gzip, output, { signal });
  const writing = writePortableTarArchiveToStream(cwd, entries, gzip, signal, options).then(() => { gzip.end(); });
  try {
    await Promise.all([writing, completion]);
  } catch (error) {
    gzip.destroy();
    output.destroy();
    await Promise.allSettled([writing, completion]);
    throw error;
  }
}

type ArchiveCompressionTarget = {
  name: string;
  input: NodeJS.WritableStream;
  done: Promise<number | null | undefined>;
  pipe?: NodeJS.ReadableStream;
  terminate: () => void;
  kill: () => void;
  unpipe: (tarStdout: NodeJS.ReadableStream) => void;
};

function createGzipCompressionTarget(archivePath: string, level: ArchiveCompressionLevel): ArchiveCompressionTarget {
  const gzip = createGzip({ level: level === "normal" ? 9 : 1 });
  const output = createWriteStream(archivePath, { mode: 0o600 });
  return {
    name: "gzip",
    input: gzip,
    done: pipeline(gzip, output).then(() => undefined),
    terminate: () => {
      gzip.destroy();
      output.destroy();
    },
    kill: () => {
      gzip.destroy();
      output.destroy();
    },
    unpipe: (tarStdout) => tarStdout.unpipe(gzip),
  };
}

function createZstdCompressionTarget(archivePath: string, env: NodeJS.ProcessEnv, level: ArchiveCompressionLevel): ArchiveCompressionTarget {
  const zstd = spawn(process.env.PI_ORACLE_TEST_ZSTD_BIN ?? "zstd", [level === "normal" ? "-19" : "-3", "-T0", "-f", "-o", archivePath], {
    env,
    stdio: ["pipe", "ignore", "pipe"],
  });
  return {
    name: "zstd",
    input: zstd.stdin,
    pipe: zstd.stderr,
    done: new Promise<number | null>((resolve, reject) => {
      let error: Error | undefined;
      zstd.on("error", (cause) => { error = cause; });
      zstd.once("close", (code) => error ? reject(error) : resolve(code));
    }),
    terminate: () => zstd.kill("SIGTERM"),
    kill: () => zstd.kill("SIGKILL"),
    unpipe: (tarStdout) => tarStdout.unpipe(zstd.stdin),
  };
}

async function writeNonWindowsTarArchiveFile(
  cwd: string,
  archivePath: string,
  listPath: string,
  createCompressionTarget: (env: NodeJS.ProcessEnv) => ArchiveCompressionTarget,
  options?: ArchiveWriteOptions,
): Promise<number> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const scrubbedEnv = sweetCookieSafeStoragePasswordScrubbedEnv();
    // GNU tar prepends TAR_OPTIONS to its arguments; an inherited --dereference would archive link targets.
    delete scrubbedEnv.TAR_OPTIONS;
    const tarArgs = ["--null", "--no-recursion", "-cf", "-", "-C", cwd, "-T", basename(listPath)];
    const tar = spawn(process.env.PI_ORACLE_TEST_TAR_BIN ?? "tar", tarArgs, {
      cwd: dirname(listPath),
      env: scrubbedEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const target = createCompressionTarget(scrubbedEnv);

    let stderr = "";
    let timedOut = false;
    let terminating = false;
    let targetDone = false;
    let targetCode: number | null | undefined;
    let targetError: Error | undefined;
    let pipeError: Error | undefined;
    let timeout: NodeJS.Timeout | undefined;
    let killGraceTimer: NodeJS.Timeout | undefined;
    let tarCode: number | null | undefined;

    const commandTimeoutMs = options?.commandTimeoutMs ?? ARCHIVE_COMMAND_TIMEOUT_MS;
    const clearTimers = () => {
      if (timeout) clearTimeout(timeout);
      if (killGraceTimer) clearTimeout(killGraceTimer);
      signal?.removeEventListener("abort", onAbort);
    };

    const terminateChildren = () => {
      if (terminating) return;
      terminating = true;
      target.unpipe(tar.stdout);
      if (tarCode === undefined) tar.kill("SIGTERM");
      if (!targetDone) target.terminate();
      killGraceTimer = setTimeout(() => {
        if (tarCode === undefined) tar.kill("SIGKILL");
        if (!targetDone) target.kill();
      }, ARCHIVE_COMMAND_KILL_GRACE_MS);
      killGraceTimer.unref?.();
    };

    const onAbort = () => terminateChildren();

    const finish = () => {
      if (tarCode === undefined || !targetDone) return;
      clearTimers();
      if (signal?.aborted) {
        rejectPromise(abortReason(signal));
        return;
      }
      if (timedOut) {
        rejectPromise(new Error(stderr || formatArchiveTimeoutMessage(commandTimeoutMs)));
        return;
      }
      if (targetError) {
        rejectPromise(targetError);
        return;
      }
      if (pipeError) {
        rejectPromise(pipeError);
        return;
      }
      if (tarCode === 0 && (targetCode === undefined || targetCode === 0)) {
        resolvePromise();
        return;
      }
      const compressionStatus = targetCode === undefined ? "" : `, ${target.name}=${targetCode}`;
      rejectPromise(new Error(stderr || `archive command failed (tar=${tarCode}${compressionStatus})`));
    };

    const handlePipeError = (error: unknown) => {
      const normalized = error instanceof Error ? error : new Error(String(error));
      if (ARCHIVE_PIPE_FAILURE_ERROR_CODES.has(getErrorCode(normalized) ?? "")) {
        stderr = `${stderr}${stderr ? "\n" : ""}${normalized.message}`;
      } else {
        pipeError ??= normalized;
      }
      terminateChildren();
    };

    if (commandTimeoutMs > 0) {
      timeout = setTimeout(() => {
        timedOut = true;
        stderr = `${stderr}${stderr ? "\n" : ""}${formatArchiveTimeoutMessage(commandTimeoutMs)}`;
        terminateChildren();
      }, commandTimeoutMs);
      timeout.unref?.();
    }

    tar.stderr.on("data", (data) => {
      stderr += String(data);
    });
    target.pipe?.on("data", (data) => {
      stderr += String(data);
    });
    tar.on("error", handlePipeError);
    tar.stdout.on("error", handlePipeError);
    target.input.on("error", handlePipeError);
    tar.on("close", (code) => {
      tarCode = code;
      finish();
    });
    target.done.then(
      (code) => {
        targetCode = code;
        targetDone = true;
        if (code !== undefined && code !== 0 && tarCode === undefined) terminateChildren();
        finish();
      },
      (error) => {
        targetError = error instanceof Error ? error : new Error(String(error));
        targetDone = true;
        if (tarCode === undefined) terminateChildren();
        finish();
      },
    );
    signal?.addEventListener("abort", onAbort, { once: true });
    tar.stdout.pipe(target.input);
  });

  return (await stat(archivePath)).size;
}

async function writePortableArchiveFile(
  cwd: string,
  entries: string[],
  archivePath: string,
  level: ArchiveCompressionLevel,
  write: typeof writePortableTarArchiveToZstd,
  options?: ArchiveWriteOptions,
): Promise<number> {
  const timeoutController = new AbortController();
  const timeout = setTimeout(() => timeoutController.abort(), options?.commandTimeoutMs ?? ARCHIVE_COMMAND_TIMEOUT_MS);
  const combined = linkAbortSignals(timeoutController.signal, options?.signal);
  try {
    await write(cwd, entries, archivePath, level, combined.signal, options);
    return (await stat(archivePath)).size;
  } catch (error) {
    if (options?.signal?.aborted) throw abortReason(options.signal);
    if (timeoutController.signal.aborted) throw new Error(formatArchiveTimeoutMessage(options?.commandTimeoutMs));
    throw error;
  } finally {
    clearTimeout(timeout);
    combined.unlink?.();
  }
}

async function writeTarGzipArchiveFile(
  cwd: string,
  entries: string[],
  archivePath: string,
  listPath: string,
  level: ArchiveCompressionLevel,
  options?: ArchiveWriteOptions,
): Promise<number> {
  if (process.platform === "win32" || options?.sources?.size) {
    return writePortableArchiveFile(cwd, entries, archivePath, level, writePortableTarArchiveToGzip, options);
  }

  return writeNonWindowsTarArchiveFile(cwd, archivePath, listPath, () => createGzipCompressionTarget(archivePath, level), options);
}

async function writeZstdArchiveFile(
  cwd: string,
  entries: string[],
  archivePath: string,
  listPath: string,
  level: ArchiveCompressionLevel,
  options?: ArchiveWriteOptions,
): Promise<number> {
  if (process.platform === "win32" || options?.sources?.size) {
    return writePortableArchiveFile(cwd, entries, archivePath, level, writePortableTarArchiveToZstd, options);
  }

  return writeNonWindowsTarArchiveFile(cwd, archivePath, listPath, (env) => createZstdCompressionTarget(archivePath, env, level), options);
}

async function writeArchiveFile(
  cwd: string,
  entries: string[],
  archivePath: string,
  listPath: string,
  level: ArchiveCompressionLevel,
  options?: ArchiveWriteOptions,
): Promise<number> {
  options?.signal?.throwIfAborted();
  await writeFile(listPath, Buffer.from(`${entries.join("\0")}\0`), { mode: 0o600, signal: options?.signal });
  await rm(archivePath, { force: true }).catch(() => undefined);

  const archiveFormat = options?.archiveFormat ?? DEFAULT_ARCHIVE_FORMAT;
  return archiveFormat === "tar.gz"
    ? writeTarGzipArchiveFile(cwd, entries, archivePath, listPath, level, options)
    : writeZstdArchiveFile(cwd, entries, archivePath, listPath, level, options);
}

export async function createArchiveForTesting(
  cwd: string,
  files: string[],
  archivePath: string,
  options?: ArchiveWriteOptions & { maxBytes?: number; adaptivePruneMinBytes?: number },
): Promise<ArchiveCreationResult> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  const archiveInputs = resolveArchiveInputs(cwd, files);
  const wholeRepoSelection = isWholeRepoArchiveSelection(archiveInputs);
  const expansion = await resolveExpandedArchiveEntriesFromInputs(cwd, archiveInputs, options);
  let expandedEntries = expansion.entries;
  signal?.throwIfAborted();
  if (expandedEntries.length === 0) {
    throw new Error("Oracle archive inputs are empty after default exclusions");
  }

  const listDir = await mkdtemp(join(tmpdir(), "oracle-filelist-"));
  const listPath = join(listDir, "files.list");
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_ARCHIVE_BYTES;
  const adaptivePruneMinBytes = options?.adaptivePruneMinBytes ?? 0;
  const autoPrunedPrefixes: ArchiveSizeBreakdownRow[] = [];
  let initialArchiveBytes: number | undefined;
  const probePath = join(listDir, `probe.${options?.archiveFormat ?? DEFAULT_ARCHIVE_FORMAT}`);
  const writeOptions = { ...options, sources: expansion.sources };
  const checkTargets = () => {
    for (const [name, target] of expansion.guards) {
      if (realpathSync(join(cwd, name)) !== target) throw new Error(`Archive input symlink changed during archiving: ${name}`);
    }
  };
  const build = async (level: ArchiveCompressionLevel) => {
    signal?.throwIfAborted();
    checkTargets();
    const bytes = await writeArchiveFile(cwd, expandedEntries, level === "normal" ? archivePath : probePath, listPath, level, writeOptions);
    signal?.throwIfAborted();
    checkTargets();
    return bytes;
  };

  try {
    let archiveBytes = await build("normal");
    if (archiveBytes > maxBytes) {
      initialArchiveBytes = archiveBytes;
      const entrySizes = await measureArchiveEntrySizes(cwd, expandedEntries, expansion.sources);
      if (!wholeRepoSelection) {
        throw new Error(formatArchiveOversizeError({ archiveBytes, maxBytes, entrySizes, autoPrunedPrefixes, adaptivePruneMinBytes }));
      }

      let ratio = archiveBytes / await build("probe");
      let needsExactBuild = false;
      for (const nextCandidate of summarizeAdaptivePruneCandidates(entrySizes, adaptivePruneMinBytes)) {
        autoPrunedPrefixes.push(nextCandidate);
        expandedEntries = pruneEntriesByPrefix(expandedEntries, nextCandidate.relativePath);
        if (expandedEntries.length === 0) {
          throw new Error("Oracle archive inputs are empty after default exclusions and automatic size pruning");
        }
        const probeBytes = await build("probe");
        needsExactBuild = true;
        if (probeBytes * ratio > maxBytes * (1 + BOUNDARY_SLACK)) continue;

        archiveBytes = await build("normal");
        ratio = archiveBytes / probeBytes;
        needsExactBuild = false;
        if (archiveBytes <= maxBytes) break;
      }

      if (needsExactBuild) archiveBytes = await build("normal");
      if (archiveBytes > maxBytes) {
        const included = new Set(expandedEntries);
        throw new Error(formatArchiveOversizeError({ archiveBytes, maxBytes, entrySizes: entrySizes.filter((entry) => included.has(entry.relativePath)), autoPrunedPrefixes, adaptivePruneMinBytes }));
      }
    }
    signal?.throwIfAborted();
    const sha256 = await sha256File(archivePath);
    signal?.throwIfAborted();
    return {
      sha256,
      archiveBytes,
      initialArchiveBytes,
      autoPrunedPrefixes,
      includedEntries: [...expandedEntries],
    };
  } catch (error) {
    if (signal?.aborted) {
      await rm(archivePath, { force: true }).catch(() => undefined);
      throw abortReason(signal);
    }
    throw error;
  } finally {
    await rm(listDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function createArchive(
  cwd: string,
  files: string[],
  archivePath: string,
  maxBytes = DEFAULT_MAX_ARCHIVE_BYTES,
  archiveFormat: OracleArchiveFormat = DEFAULT_ARCHIVE_FORMAT,
  options?: { signal?: AbortSignal },
): Promise<ArchiveCreationResult> {
  return createArchiveForTesting(cwd, files, archivePath, { maxBytes, archiveFormat, signal: options?.signal });
}
