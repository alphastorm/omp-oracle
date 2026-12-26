import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { OracleJob } from "../extensions/oracle/lib/jobs.ts";

const workerPath = fileURLToPath(new URL("../extensions/oracle/worker/run-job.mjs", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "oracle-worker-identity-"));
const seedProfileDir = join(root, "agent", "extensions", "oracle-auth-seed-profile");
await mkdir(join(root, "jobs"), { mode: 0o700 });
await mkdir(seedProfileDir, { recursive: true, mode: 0o700 });
await writeFile(join(seedProfileDir, ".oracle-seed-generation"), "fixture\n", { mode: 0o600 });
const driver = join(root, "agent-browser");
// Stands in for the browser, so that a worker which goes too far starts nothing real.
const chrome = join(root, "chrome");
await writeFile(chrome, "#!/bin/sh\nexec sleep 60\n", { mode: 0o700 });
Object.assign(process.env, {
  PI_ORACLE_JOBS_DIR: join(root, "jobs"),
  PI_ORACLE_STATE_DIR: join(root, "state"),
  PI_CODING_AGENT_DIR: join(root, "agent"),
  AGENT_BROWSER_PATH: driver,
  AGENT_BROWSER_SOCKET_DIR: join(root, "sockets"),
});
// These modules capture state roots at load time, so they load after the environment is set.
const { DEFAULT_CONFIG } = await import("../extensions/oracle/lib/config.ts");
const { cancelOracleJob, getJobDir, readJob, reconcileStaleOracleJobs, removeTerminalOracleJob, updateJob } = await import("../extensions/oracle/lib/jobs.ts");
const { listLeaseMetadata } = await import("../extensions/oracle/lib/locks.ts");
const { acquireRuntimeLease, countLiveRuntimeLeases } = await import("../extensions/oracle/lib/runtime.ts");
const { transitionOracleJobPhase } = await import("../extensions/oracle/shared/job-lifecycle-helpers.mjs");
const { createJobForTest, createTerminalJob, waitForJobState, waitForPath, withSignalsRefused, workerStandInArgs } = await import("./oracle-sanity-support.ts");
test.after(() => rm(root, { recursive: true, force: true }));

const NO_SUCH_PID = 2_147_483_647;
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
/** A worker that registered where its PID cannot be looked up from here, such as another container. */
const elsewhere = { workerPid: NO_SUCH_PID, workerPidView: { id: "linux:another-boot:pid:[4026532201]", pid: NO_SUCH_PID } };

async function createActiveJob(t: test.TestContext, patch: Partial<OracleJob>) {
  const id = await createJobForTest({ ...DEFAULT_CONFIG, browser: { ...DEFAULT_CONFIG.browser, executablePath: chrome } }, root, join(root, "session.jsonl"));
  t.after(() => rm(getJobDir(id), { recursive: true, force: true }));
  const job = await updateJob(id, (current) => ({ ...current, ...patch }));
  await acquireRuntimeLease(DEFAULT_CONFIG, { jobId: id, runtimeId: job.runtimeId, runtimeSessionName: job.runtimeSessionName, runtimeProfileDir: job.runtimeProfileDir,
    projectId: job.projectId, sessionId: job.sessionId, createdAt: job.createdAt });
  return { job, holdsLease: () => listLeaseMetadata<{ jobId: string }>("runtime").some((lease) => lease.jobId === id) };
}

test("a worker that cannot be checked keeps its job, archive and slot, however long it has been silent", async (t) => {
  const { job, holdsLease } = await createActiveJob(t, { ...elsewhere, heartbeatAt: minutesAgo(60), submittedAt: minutesAgo(60) });
  assert.deepEqual((await reconcileStaleOracleJobs()).filter((repaired) => repaired.id === job.id), []);
  assert.equal(readJob(job.id)?.status, "submitted");
  assert.ok(existsSync(job.archivePath));
  assert.ok(holdsLease());
  assert.equal(countLiveRuntimeLeases(), 1);
  await cancelOracleJob(job.id);
});

test("cancelling a worker that cannot be checked waits for it to end the job itself", async (t) => {
  const { job } = await createActiveJob(t, { ...elsewhere, heartbeatAt: new Date().toISOString() });
  const cancelling = cancelOracleJob(job.id);
  await waitForJobState(job.id, (current) => Boolean(current.cancelRequestedAt));
  await updateJob(job.id, (current) => transitionOracleJobPhase(current, "cancelled", { at: new Date().toISOString(), source: "oracle:worker", message: "Job cancelled: Cancelled by user" }));
  const cancelled = await cancelling;
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.lifecycleEvents?.at(-1)?.source, "oracle:worker", "the session must not record an outcome of its own over the worker's");
});

test("cancelling a job whose uncheckable worker stopped reporting releases it", async (t) => {
  const { job, holdsLease } = await createActiveJob(t, { ...elsewhere, heartbeatAt: minutesAgo(4) });
  const cancelled = await cancelOracleJob(job.id);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.cleanupPending, false);
  assert.ok(!existsSync(job.archivePath));
  assert.ok(!holdsLease());
});

test("a finished job whose worker cannot be checked is kept only while that worker may still be cleaning up", async (t) => {
  const id = await createTerminalJob(DEFAULT_CONFIG, root, join(root, "session.jsonl"));
  t.after(() => rm(getJobDir(id), { recursive: true, force: true }));
  const cleaning = await updateJob(id, (current) => ({ ...current, ...elsewhere, cleanupPending: true, heartbeatAt: new Date().toISOString() }));
  await reconcileStaleOracleJobs();
  assert.equal(readJob(id)?.cleanupPending, true, "reconciliation must not finish a cleanup it cannot see");
  const refused = await removeTerminalOracleJob(cleaning);
  assert.equal(refused.removed, false);
  assert.match(refused.cleanupReport.warnings.join("\n"), /cannot be checked/);

  const abandoned = await updateJob(id, (current) => ({ ...current, heartbeatAt: minutesAgo(4), completedAt: minutesAgo(4), phaseAt: minutesAgo(4) }));
  assert.equal((await removeTerminalOracleJob(abandoned)).removed, true, "asking to remove the job is what releases an abandoned cleanup");
});

test("a cancellation its worker ignored is retried, even while the worker still reports", async (t) => {
  const { job } = await createActiveJob(t, {});
  const worker = spawn(process.execPath, workerStandInArgs(job.id), { stdio: "ignore" });
  const exited = once(worker, "exit");
  t.after(() => { worker.kill("SIGKILL"); });
  await once(worker, "spawn");
  const requestedAt = (secondsAgo: number) => updateJob(job.id, (current) => ({ ...current, workerPid: worker.pid, heartbeatAt: new Date().toISOString(),
    cancelRequestedAt: new Date(Date.now() - secondsAgo * 1000).toISOString(), cancelReason: "Cancelled by user" }));

  await requestedAt(5);
  await reconcileStaleOracleJobs();
  assert.equal(readJob(job.id)?.status, "submitted", "the session that cancelled is still waiting for its own signal to work");

  await requestedAt(60);
  await reconcileStaleOracleJobs();
  assert.equal(readJob(job.id)?.status, "cancelled");
  await exited;
});

test("a job whose worker cannot be stopped is left alone until it is cancelled", { skip: process.platform === "win32" }, async (t) => {
  const { job, holdsLease } = await createActiveJob(t, {});
  const worker = spawn(process.execPath, workerStandInArgs(job.id), { stdio: "ignore" });
  t.after(() => { worker.kill("SIGKILL"); });
  await withSignalsRefused(worker.pid!, async () => {
    for (const cancelRequestedAt of [undefined, minutesAgo(5)]) {
      await updateJob(job.id, (current) => ({ ...current, workerPid: worker.pid, heartbeatAt: minutesAgo(5), cancelRequestedAt }));
      await reconcileStaleOracleJobs();
      assert.equal(readJob(job.id)?.status, "submitted", "a session that cannot stop the worker must not end its job");
      assert.ok(holdsLease());
    }
    assert.equal((await cancelOracleJob(job.id)).status, "cancelled", "cancelling releases the job of a worker that has been silent for long enough");
    assert.ok(!holdsLease());
  });
});

test("the real worker", { skip: process.platform === "win32" }, async (t) => {
  await t.test("does not start a job that ended or was cancelled before it got there", async (t) => {
    const calls = join(root, "unwanted-calls.log");
    await writeFile(driver, `#!/bin/sh\necho "$*" >> '${calls}'\nexit 1\n`, { mode: 0o700 });
    for (const [name, end] of Object.entries<(id: string) => Promise<unknown>>({
      failed: (id) => updateJob(id, (job) => transitionOracleJobPhase(job, "failed", { at: minutesAgo(1), source: "oracle:reconcile", patch: { error: "no worker appeared" } })),
      cancelled: (id) => updateJob(id, (job) => transitionOracleJobPhase(job, "cancelled", { at: minutesAgo(1), source: "oracle:cancel" })),
      "being cancelled": (id) => updateJob(id, (job) => ({ ...job, cancelRequestedAt: minutesAgo(1), cancelReason: "Cancelled by user" })),
    })) {
      const { job } = await createActiveJob(t, {});
      await end(job.id);
      const before = readJob(job.id);
      const worker = spawnSync(process.execPath, [workerPath, job.id], { env: process.env, encoding: "utf8", timeout: 30_000 });
      assert.equal(worker.status, 0, `${name}: ${worker.stderr}`);
      assert.deepEqual(readJob(job.id), before, `${name}: the late worker must leave the record alone`);
      assert.ok(existsSync(job.archivePath), `${name}: the late worker must leave the archive to whoever ended the job`);
      await rm(getJobDir(job.id), { recursive: true, force: true });
    }
    assert.ok(!existsSync(calls), "a worker without a job must not touch the browser driver");
  });

  await t.test("is on record before it touches the browser driver", async (t) => {
    const { job } = await createActiveJob(t, {});
    const atFirstCall = join(root, "job-at-first-driver-call.json");
    // Too old a driver, so the job then fails without a browser.
    await writeFile(driver, `#!/bin/sh\n[ -e '${atFirstCall}' ] || cp '${getJobDir(job.id)}/job.json' '${atFirstCall}'\n[ "$1" = --version ] && echo "agent-browser 0.44.9"\nexit 0\n`, { mode: 0o700 });
    const worker = spawnSync(process.execPath, [workerPath, job.id], { env: process.env, encoding: "utf8", timeout: 30_000 });
    const recorded = JSON.parse(await readFile(atFirstCall, "utf8"));
    assert.deepEqual([recorded.workerPid, recorded.workerPidView?.pid, recorded.phase], [worker.pid, worker.pid, "cloning_runtime"], worker.stderr);
  });

  /** Starts a worker that the driver, slow to answer, holds between two of its writes to the job. */
  async function startHeldWorker(t: test.TestContext, driverVersion: string) {
    const { job } = await createActiveJob(t, {});
    const probed = join(root, `driver-probed-${job.id}`);
    await writeFile(driver, `#!/bin/sh\nif [ "$1" = --version ]; then touch '${probed}'; sleep 1; echo "agent-browser ${driverVersion}"; fi\nexit 0\n`, { mode: 0o700 });
    const worker = spawn(process.execPath, [workerPath, job.id], { env: process.env, stdio: "ignore" });
    t.after(() => { worker.kill("SIGKILL"); });
    const exited = once(worker, "exit");
    assert.ok(await waitForPath(probed, 20_000));
    return { job, pid: worker.pid!, exited };
  }

  await t.test("is cancelled through its job record when it cannot be signalled", async (t) => {
    // A signed-in profile has thousands of files. Removing its copy takes long enough for a browser to start in the meantime.
    const cache = join(seedProfileDir, "Cache");
    await mkdir(cache);
    t.after(() => rm(cache, { recursive: true, force: true }));
    await Promise.all(Array.from({ length: 3_000 }, (_, index) => writeFile(join(cache, String(index)), "")));
    const { job, pid, exited } = await startHeldWorker(t, "0.45.0");
    const cancelled = await withSignalsRefused(pid, () => cancelOracleJob(job.id, "Changed my mind"));
    assert.deepEqual([cancelled.status, cancelled.error, cancelled.cleanupPending], ["cancelled", "Changed my mind", false]);
    assert.deepEqual(await exited, [0, null]);
    assert.ok(!existsSync(job.archivePath), "a cancelled job's unsent archive must be removed");
    assert.doesNotMatch(await readFile(job.workerLogPath, "utf8"), /Launching isolated Chrome/, "a worker that has been told to stop must not start a browser");
    assert.ok(!existsSync(job.runtimeProfileDir), "a cancelled job must not leave a copy of the signed-in profile behind");
  });

  await t.test("records its cleanup for a session that cancelled the job without one", async (t) => {
    const { job, exited } = await startHeldWorker(t, "0.45.0");
    // What a cancelling session leaves behind when it ends between its verdict and its own cleanup.
    await updateJob(job.id, (current) => transitionOracleJobPhase(current, "cancelled", { source: "oracle:cancel", patch: { cleanupPending: true } }));
    await exited;
    assert.deepEqual([readJob(job.id)?.status, readJob(job.id)?.cleanupPending], ["cancelled", false]);
  });

  await t.test("keeps the result of a job that ended just before it saw the cancellation, and records its cleanup", async (t) => {
    const { job, pid, exited } = await startHeldWorker(t, "0.44.9");
    await withSignalsRefused(pid, () => cancelOracleJob(job.id));
    await exited;
    const failed = readJob(job.id);
    assert.deepEqual([failed?.status, failed?.errorCode, failed?.cleanupPending], ["failed", "agent_browser_unsupported", false]);
  });

  await t.test("records its own end when reconciliation stops it", async (t) => {
    const { job, exited } = await startHeldWorker(t, "0.45.0");
    await updateJob(job.id, (current) => ({ ...current, cancelRequestedAt: minutesAgo(1), cancelReason: "Changed my mind" }));
    await reconcileStaleOracleJobs();
    assert.deepEqual(await exited, [0, null], "it must not wait for the reconciling session until it is killed");
    const cancelled = readJob(job.id);
    assert.deepEqual([cancelled?.status, cancelled?.cleanupPending], ["cancelled", false]);
    assert.equal(cancelled?.lifecycleEvents?.filter((event) => event.kind === "phase").at(-1)?.source, "oracle:worker");
  });
});
