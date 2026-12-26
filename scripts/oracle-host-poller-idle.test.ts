import assert from "node:assert/strict";
import childProcess, { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

test("polls judge other sessions' wake-up targets without reading the process table", { skip: process.platform === "win32", timeout: 15_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-poller-idle-"));
  await mkdir(join(root, "jobs"), { mode: 0o700 });
  Object.assign(process.env, { PI_ORACLE_JOBS_DIR: join(root, "jobs"), PI_ORACLE_STATE_DIR: join(root, "state"),
    PI_CODING_AGENT_DIR: join(root, "agent"), AGENT_BROWSER_PATH: join(root, "unused-browser") });
  const tableReads: string[] = [];
  const original = childProcess.execFile;
  childProcess.execFile = ((file: string, args: readonly string[], ...rest: unknown[]) => {
    if (file === "ps") tableReads.push(args.at(-1) ?? "");
    return Reflect.apply(original, childProcess, [file, args, ...rest]);
  }) as typeof original;
  syncBuiltinESMExports();
  // These modules capture env and built-in bindings at load time, so static imports cannot isolate this test.
  const poller = await import("../extensions/oracle/lib/poller.ts");
  const jobs = await import("../extensions/oracle/lib/jobs.ts");
  const { listLeaseMetadata, writeLeaseMetadata } = await import("../extensions/oracle/lib/locks.ts");
  const { DEFAULT_CONFIG } = await import("../extensions/oracle/lib/config.ts");
  const { getProjectId } = await import("../extensions/oracle/lib/runtime.ts");
  const { createPiHarness, createPollerCtx, createPersistedSessionManager, createTerminalJob } = await import("./oracle-sanity-support.ts");
  const other = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
  t.after(async () => {
    childProcess.execFile = original;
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

  // Another live session of this project holds a wake-up target.
  const projectId = getProjectId(root);
  await writeLeaseMetadata("wakeup-target", "other-live-session", { leaseKey: "other-live-session", projectId, sessionId: otherSessionFile,
    processPid: other.pid, updatedAt: new Date().toISOString() });
  // One session died without releasing its target. Two more hold the same missing PID in another PID view, where it may be alive:
  // one refreshes its lease, the other stopped long ago.
  const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await once(gone, "exit");
  for (const [leaseKey, pidView, minutesOld] of [["dead-session", undefined, 0], ["elsewhere-live-session", "linux:another-boot:pid:[4026532201]", 0], ["elsewhere-stale-session", "linux:another-boot:pid:[4026532201]", 3]] as const) {
    await writeLeaseMetadata("wakeup-target", leaseKey, { leaseKey, projectId, sessionId: join(root, `${leaseKey}.jsonl`),
      processPid: gone.pid, pidView, updatedAt: new Date(Date.now() - minutesOld * 60_000).toISOString() });
  }
  await poller.scanOracleJobsOnce(pi, ctx, "unused-worker.mjs");
  assert.deepEqual(listLeaseMetadata<{ leaseKey: string }>("wakeup-target").map((lease) => lease.leaseKey).filter((key) => key.endsWith("-session")).sort(),
    ["elsewhere-live-session", "other-live-session"], "a poll keeps live sessions' targets and releases dead or silent ones");

  // A finished job of the other live session is left to that session.
  const id = await createTerminalJob(DEFAULT_CONFIG, root, otherSessionFile);
  assert.equal(jobs.readJob(id)?.projectId, projectId);
  await poller.scanOracleJobsOnce(pi, ctx, "unused-worker.mjs");
  assert.deepEqual(tableReads, [], "other sessions' leases need no process-table read");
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
