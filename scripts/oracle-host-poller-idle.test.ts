import assert from "node:assert/strict";
import childProcess, { spawn } from "node:child_process";
import { once } from "node:events";
import fsPromises, { mkdir, mkdtemp, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

test("idle polls release dead sessions' targets and read no process table until another session's finished job needs one", { skip: process.platform === "win32", timeout: 15_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-poller-idle-"));
  await mkdir(join(root, "jobs"), { mode: 0o700 });
  Object.assign(process.env, { PI_ORACLE_JOBS_DIR: join(root, "jobs"), PI_ORACLE_STATE_DIR: join(root, "state"),
    PI_CODING_AGENT_DIR: join(root, "agent"), AGENT_BROWSER_PATH: join(root, "unused-browser") });
  const tableReads: string[] = [];
  const original = childProcess.execFile;
  const originalReadFile = fsPromises.readFile;
  childProcess.execFile = ((file: string, args: readonly string[], ...rest: unknown[]) => {
    if (file === "ps") tableReads.push(args.at(-1) ?? "");
    return Reflect.apply(original, childProcess, [file, args, ...rest]);
  }) as typeof original;
  fsPromises.readFile = ((file: unknown, ...args: unknown[]) => {
    const pid = typeof file === "string" ? /^\/proc\/(\d+)\/stat$/.exec(file)?.[1] : undefined;
    if (pid) tableReads.push(pid);
    return Reflect.apply(originalReadFile, fsPromises, [file, ...args]);
  }) as typeof originalReadFile;
  syncBuiltinESMExports();
  // These modules capture env and built-in bindings at load time, so static imports cannot isolate this test.
  const poller = await import("../extensions/oracle/lib/poller.ts");
  const jobs = await import("../extensions/oracle/lib/jobs.ts");
  const { listLeaseMetadata, writeLeaseMetadata } = await import("../extensions/oracle/lib/locks.ts");
  const { DEFAULT_CONFIG } = await import("../extensions/oracle/lib/config.ts");
  const { getProjectId } = await import("../extensions/oracle/lib/runtime.ts");
  const { readLegacyProcessStartedAt, readProcessStartedAt } = await import("../extensions/oracle/shared/process-helpers.mjs");
  const { createPiHarness, createPollerCtx, createPersistedSessionManager, createTerminalJob } = await import("./oracle-sanity-support.ts");
  const other = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
  t.after(async () => {
    childProcess.execFile = original;
    fsPromises.readFile = originalReadFile;
    syncBuiltinESMExports();
    if (other.exitCode === null && other.signalCode === null) { const exited = once(other, "exit"); other.kill(); await exited; }
    await rm(root, { recursive: true, force: true });
  });
  await once(other, "spawn");
  const session = createPersistedSessionManager("poller-idle");
  const otherSession = createPersistedSessionManager("poller-idle-other");
  const sessionFile = session.getSessionFile()!;
  const otherSessionFile = otherSession.getSessionFile()!;
  t.after(() => Promise.all([sessionFile, otherSessionFile].map((file) => rm(dirname(file), { recursive: true, force: true }))));
  const ctx = createPollerCtx(session, root);
  const pi = createPiHarness();

  // Another live session of this project holds a wake-up target; the first scan learns this host's own identity.
  const projectId = getProjectId(root);
  const otherStartedAt = readProcessStartedAt(other.pid);
  assert.ok(otherStartedAt);
  const otherLegacyStartedAt = readLegacyProcessStartedAt(other.pid);
  await writeLeaseMetadata("wakeup-target", "other-live-session", { leaseKey: "other-live-session", projectId, sessionId: otherSessionFile,
    processPid: other.pid, processStartedAt: otherLegacyStartedAt,
    processIdentity: { pid: other.pid, legacyStartedAt: otherLegacyStartedAt, startedAt: otherStartedAt }, updatedAt: new Date().toISOString() });
  await poller.scanOracleJobsOnce(pi, ctx, "unused-worker.mjs");
  // A session that died without releasing its target, recorded without a start time, is released by the next idle poll.
  const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await once(gone, "exit");
  await writeLeaseMetadata("wakeup-target", "dead-session", { leaseKey: "dead-session", projectId, sessionId: join(root, "dead.jsonl"),
    processPid: gone.pid, updatedAt: new Date().toISOString() });
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + 2_050);
  tableReads.length = 0;
  await poller.scanOracleJobsOnce(pi, ctx, "unused-worker.mjs");
  assert.deepEqual([...tableReads], [], "a poll with nothing to deliver must not read other sessions' process identities");
  assert.deepEqual(listLeaseMetadata<{ leaseKey: string }>("wakeup-target").map((lease) => lease.leaseKey).filter((key) => key.endsWith("-session")).sort(),
    ["other-live-session"], "the idle poll keeps the live session's target and releases the dead one");

  // A finished job of that live session needs its target: the poll reads it and leaves the job to its own session.
  const id = await createTerminalJob(DEFAULT_CONFIG, root, otherSessionFile);
  assert.equal(jobs.readJob(id)?.projectId, projectId);
  await poller.scanOracleJobsOnce(pi, ctx, "unused-worker.mjs");
  assert.ok(tableReads.some((ids) => ids.split(",").includes(String(other.pid))), "the delivery decision must check the other session's identity");
  assert.equal(pi.sentMessages.length, 0);
  assert.equal(jobs.readJob(id)?.notifiedAt, undefined);

  // Once that session's process is gone, this session of the same project delivers the wake-up instead.
  const exited = once(other, "exit");
  other.kill();
  await exited;
  await poller.scanOracleJobsOnce(pi, ctx, "unused-worker.mjs");
  assert.equal(pi.sentMessages.length, 1);
  assert.ok(jobs.readJob(id)?.notifiedAt);
});
