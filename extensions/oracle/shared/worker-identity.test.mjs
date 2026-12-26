import assert from "node:assert/strict";
import childProcess, { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";

// Patched before the helpers load, so the tests can count synchronous process-table reads and make command lines unreadable.
let synchronousReads = 0;
let commandLinesUnreadable = false;
const { execFileSync } = childProcess;
const { readFileSync } = fs;
childProcess.execFileSync = function (file, ...rest) {
  if (file === "ps" || file === "powershell.exe") {
    synchronousReads += 1;
    if (commandLinesUnreadable) throw new Error("process table unavailable");
  }
  return Reflect.apply(execFileSync, this, [file, ...rest]);
};
fs.readFileSync = function (path, ...rest) {
  if (commandLinesUnreadable && /^\/proc\/\d+\/cmdline$/.test(String(path))) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
  return Reflect.apply(readFileSync, this, [path, ...rest]);
};
syncBuiltinESMExports();
const helpers = await import("./process-helpers.mjs");
test.after(() => {
  Object.assign(childProcess, { execFileSync });
  Object.assign(fs, { readFileSync });
  syncBuiltinESMExports();
});

const NO_SUCH_PID = 2_147_483_647;
const IDLE = "setInterval(() => {}, 1000); process.stdout.write('ready');";

/** Starts a Node process whose command line ends in `args`, and returns it once its script runs. */
async function startProcess(t, args, script = IDLE) {
  const child = spawn(process.execPath, ["-e", script, ...args], { stdio: ["ignore", "pipe", "ignore"] });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
  });
  await once(child.stdout, "data");
  return child;
}

async function startWorker(t, script) {
  const id = randomUUID();
  const child = await startProcess(t, ["/worker/run-job.mjs", id], script);
  return { child, worker: { id, workerPid: child.pid } };
}

/** Records the signals `action` sends to `pid`. With `refuse`, the operating system rejects them. */
async function recordSignals(pid, action, { refuse = false } = {}) {
  const signals = [];
  const kill = process.kill;
  process.kill = (target, signal) => {
    if (target !== pid || signal === 0) return kill.call(process, target, signal);
    signals.push(signal);
    if (refuse) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    return kill.call(process, target, signal);
  };
  try { return { outcome: await action(), signals }; }
  finally { process.kill = kill; }
}

test("a worker is recognized in every time zone and locale", async (t) => {
  const { worker } = await startWorker(t);
  const { TZ, LC_ALL } = process.env;
  t.after(() => {
    for (const [name, value] of Object.entries({ TZ, LC_ALL })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  // What `ps -o lstart=` printed for one process in two sessions on the same Mac.
  for (const [zone, locale, workerStartedAt] of [["America/Los_Angeles", "en_US.UTF-8", "Sa. 26 Dez. 00:33:09 2026"], ["Europe/Berlin", "de_DE.UTF-8", "Fri Dec 25 15:33:09 2026"]]) {
    Object.assign(process.env, { TZ: zone, LC_ALL: locale });
    assert.equal(helpers.readWorkerState({ ...worker, workerStartedAt }, { fresh: true }), "alive");
  }
});

test("a PID that belongs to another process means the worker is gone, and is never signalled", async (t) => {
  const other = await startProcess(t, []);
  const worker = { id: randomUUID(), workerPid: other.pid };
  assert.equal(helpers.readWorkerState(worker), "dead");
  assert.deepEqual(await recordSignals(other.pid, () => helpers.stopWorkerProcess(worker)), { outcome: "stopped", signals: [] });
  assert.ok(helpers.isProcessAlive(other.pid));
});

test("a process that names the job without running it is unknown, and is never signalled", async (t) => {
  const id = randomUUID();
  // Someone reading the worker's log, someone searching for the worker, and the worker of a job whose id only starts the same.
  for (const args of [[`/tmp/oracle-${id}/logs/worker.log`], [`run-job.mjs ${id}`], ["/worker/run-job.mjs", `${id}-2`]]) {
    const other = await startProcess(t, args);
    const worker = { id, workerPid: other.pid };
    assert.equal(helpers.readWorkerState(worker), "unknown", args.join(" "));
    assert.deepEqual(await recordSignals(other.pid, () => helpers.stopWorkerProcess(worker)), { outcome: "unknown", signals: [] });
  }
});

test("an unreadable command line is unknown while the PID exists, and is never signalled", async (t) => {
  const { child, worker } = await startWorker(t);
  commandLinesUnreadable = true;
  t.after(() => { commandLinesUnreadable = false; });
  assert.equal(helpers.readWorkerState(worker, { fresh: true }), "unknown");
  assert.deepEqual(await recordSignals(child.pid, () => helpers.stopWorkerProcess(worker)), { outcome: "unknown", signals: [] });
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
  assert.equal(helpers.readWorkerState(worker, { fresh: true }), "dead", "a PID that no longer exists needs no command line");
});

test("a PID from another view proves nothing, but only about the worker that recorded the view", async (t) => {
  const workerStartedAt = "Fri Dec 25 15:33:09 2026";
  const elsewhere = { id: randomUUID(), workerPid: NO_SUCH_PID, workerStartedAt, workerPidView: { id: "linux:another-boot:pid:[4026532201]", pid: NO_SUCH_PID, startedAt: workerStartedAt } };
  assert.equal(helpers.readWorkerState(elsewhere), "unknown", "the PID may well exist where the worker runs");

  const unreadableThere = { ...elsewhere, workerPidView: { ...elsewhere.workerPidView, id: "unreadable" } };
  assert.equal(helpers.readWorkerState(unreadableThere), "unknown");

  // A release that knows nothing of views takes the job over: it replaces the PID and start time and leaves the view behind.
  const { worker } = await startWorker(t);
  assert.equal(helpers.readWorkerState({ ...elsewhere, id: worker.id, workerPid: worker.workerPid }), "alive");
  assert.equal(helpers.readWorkerState({ ...elsewhere, workerStartedAt: "Fri Dec 25 16:01:44 2026" }), "dead");

  const own = helpers.describeOwnWorker();
  assert.equal(own.workerPidView.id, helpers.readPidView());
  assert.deepEqual([own.workerPidView.pid, own.workerPidView.startedAt], [own.workerPid, own.workerStartedAt]);
});

test("a worker that has exited but is not reaped is dead", { skip: process.platform === "win32" }, () => {
  const id = randomUUID();
  const child = spawn(process.execPath, ["-e", "", "/worker/run-job.mjs", id], { stdio: "ignore" });
  // Node reaps children on its event loop, so blocking the thread past the exit leaves a zombie that still owns its PID.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_500);
  assert.ok(helpers.isProcessAlive(child.pid), "the zombie should still hold its PID");
  assert.equal(helpers.readWorkerState({ id, workerPid: child.pid }), "dead");
});

test("a job without a usable worker PID has no worker to signal", async () => {
  for (const workerPid of [undefined, 0, -1, NaN, Infinity, 1.5]) {
    assert.equal(helpers.readWorkerState({ id: randomUUID(), workerPid }), "dead");
    assert.deepEqual(await recordSignals(workerPid, () => helpers.stopWorkerProcess({ id: randomUUID(), workerPid })), { outcome: "stopped", signals: [] });
  }
});

test("stopping escalates to SIGKILL and reads the process table once per signal", { skip: process.platform === "win32" }, async (t) => {
  const { child, worker } = await startWorker(t, `process.on("SIGTERM", () => {}); ${IDLE}`);
  synchronousReads = 0;
  const stopped = await recordSignals(child.pid, () => helpers.stopWorkerProcess(worker, { termGraceMs: 900, killGraceMs: 5_000 }));
  assert.deepEqual(stopped, { outcome: "stopped", signals: ["SIGTERM", "SIGKILL"] });
  assert.ok(synchronousReads <= 2, `waiting must not poll the process table, saw ${synchronousReads} reads`);
});

test("a worker that cannot be signalled is reported as running", async (t) => {
  const { child, worker } = await startWorker(t);
  assert.deepEqual(await recordSignals(child.pid, () => helpers.stopWorkerProcess(worker), { refuse: true }), { outcome: "running", signals: ["SIGTERM"] });
});

test("checks share one process-table read, and only a fresh read declares a worker dead", { skip: !["darwin", "win32"].includes(process.platform) }, async (t) => {
  const { child, worker } = await startWorker(t);
  synchronousReads = 0;
  assert.equal(helpers.readWorkerState(worker), "alive");
  assert.equal(helpers.readWorkerState(worker), "alive");
  assert.equal(synchronousReads, 1);

  const now = Date.now;
  t.mock.method(Date, "now", () => now() + 2_050);
  synchronousReads = 0;
  await helpers.primeProcessCommands([child.pid, child.pid, undefined, -1]);
  assert.equal(helpers.readWorkerState(worker), "alive");
  assert.equal(synchronousReads, 0, "priming is asynchronous and serves the checks that follow");
  assert.equal(helpers.readWorkerState({ ...worker, id: randomUUID() }), "dead");
  assert.equal(synchronousReads, 1, "a cached line that names no worker of this job is read again before it counts");

  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
  synchronousReads = 0;
  assert.equal(helpers.readWorkerState(worker), "dead");
  assert.equal(synchronousReads, 0, "a PID that no longer exists needs neither the cache nor the process table");
});
