import assert from "node:assert/strict";
import childProcess, { spawn } from "node:child_process";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";

// Import after patching the built-in so the test observes synchronous process-table reads.
let synchronousReads = 0;
let replacement;
const originalExecFileSync = childProcess.execFileSync;
childProcess.execFileSync = function (file, args, ...rest) {
  if (file === "ps" || file === "powershell.exe") {
    synchronousReads += 1;
    if (replacement && args.includes(String(replacement.pid))) return `${replacement.value ?? ""}\n`;
  }
  return Reflect.apply(originalExecFileSync, this, [file, args, ...rest]);
};
syncBuiltinESMExports();
const helpers = await import("./process-helpers.mjs");

test("process start identities are cached, batch-primed, and fresh before signals", async (t) => {
  t.after(() => { childProcess.execFileSync = originalExecFileSync; syncBuiltinESMExports(); });
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
  await once(child, "spawn");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const exited = once(child, "exit"); child.kill(); await exited; }
  });
  const pid = child.pid;
  let startedAt;

  await t.test("repeated live reads do not synchronously invoke ps twice", () => {
    synchronousReads = 0;
    startedAt = helpers.readProcessStartedAt(pid);
    assert.ok(startedAt);
    assert.equal(helpers.readProcessStartedAt(pid), startedAt);
    assert.equal(synchronousReads, 1);
    synchronousReads = 0;
    assert.ok(helpers.readProcessStartedAt(process.pid));
    assert.ok(helpers.readProcessStartedAt(process.pid));
    assert.equal(synchronousReads, 1, "own identity is cached for the process lifetime");
    for (const invalid of [undefined, 0, -1, NaN, Infinity, 1.5]) assert.equal(helpers.readProcessStartedAt(invalid), undefined);
  });

  await t.test("single and batched start tokens agree across timezones", { skip: !["darwin", "linux"].includes(process.platform) }, async () => {
    const now = Date.now;
    const clock = t.mock.method(Date, "now", () => now() + 2_050);
    const originalTZ = process.env.TZ;
    try {
      process.env.TZ = "Pacific/Honolulu";
      synchronousReads = 0;
      await helpers.primeProcessStartedAt([pid, pid, process.pid, undefined, -1]);
      assert.equal(helpers.readProcessStartedAt(pid), startedAt);
      assert.equal(synchronousReads, 0, "priming and the subsequent cache hit are asynchronous");
      process.env.TZ = "Asia/Tokyo";
      assert.equal(helpers.readProcessStartedAtFresh(pid), startedAt);
      assert.equal(synchronousReads, 1, "fresh reads bypass the cache");
      const utcStart = originalExecFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
        encoding: "utf8", env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
      }).trim();
      assert.equal(helpers.readProcessStartedAtMillis(pid), Date.parse(`${utcStart} UTC`));
    } finally {
      if (originalTZ === undefined) delete process.env.TZ;
      else process.env.TZ = originalTZ;
      clock.mock.restore();
    }
  });

  await t.test("cached identities cannot authorize a signal to a reused pid", { skip: process.platform === "win32" }, async () => {
    assert.equal(helpers.readProcessStartedAt(pid), startedAt);
    replacement = { pid, value: "Mon Jan  1 00:00:00 2001" };
    const signals = [];
    const kill = process.kill;
    process.kill = function (target, signal) {
      if (signal && signal !== 0) { signals.push(signal); return true; }
      return kill(target, signal);
    };
    try {
      assert.equal(await helpers.terminateTrackedProcess(pid, startedAt), true, "the recorded worker is gone");
      assert.deepEqual(signals, []);
    } finally { process.kill = kill; replacement = undefined; }
  });

  await t.test("an unavailable probe, malformed token, or legacy token cannot authorize a signal", { skip: process.platform === "win32" }, async () => {
    const signals = [];
    const kill = process.kill;
    process.kill = function (target, signal) {
      if (target === pid && signal !== 0) { signals.push(signal); return true; }
      return kill(target, signal);
    };
    try {
      replacement = { pid };
      assert.equal(helpers.trackedProcessState(pid, startedAt, true), "unknown");
      assert.equal(await helpers.terminateTrackedProcess(pid, startedAt), false);
      replacement = undefined;
      for (const token of [undefined, 17, "ps-utc:invalid", startedAt.slice("ps-utc:".length)]) {
        assert.equal(helpers.trackedProcessState(pid, token), "unknown");
        assert.equal(await helpers.terminateTrackedProcess(pid, token), false);
      }
      assert.deepEqual(signals, []);
    } finally { process.kill = kill; replacement = undefined; }
  });

  await t.test("termination polls liveness and rechecks identity once before escalation", { skip: process.platform === "win32" }, async () => {
    const signals = [];
    const kill = process.kill;
    process.kill = function (target, signal) {
      if (target !== pid || signal === 0) return kill(target, signal);
      signals.push(signal);
      if (signal === "SIGTERM") replacement = { pid, value: "Mon Jan  1 00:00:00 2001" };
      return true;
    };
    try {
      synchronousReads = 0;
      assert.equal(await helpers.terminateTrackedProcess(pid, startedAt, { termGraceMs: 275 }), true);
      assert.deepEqual(signals, ["SIGTERM"], "the replacement process must not receive SIGKILL");
      assert.equal(synchronousReads, 2, "query process identity only before TERM and before KILL");
    } finally { process.kill = kill; replacement = undefined; }
  });

  await t.test("a dead process evicts a primed identity immediately", async () => {
    await helpers.primeProcessStartedAt([pid]);
    const exited = once(child, "exit");
    child.kill();
    await exited;
    synchronousReads = 0;
    assert.equal(helpers.readProcessStartedAt(pid), undefined);
    assert.equal(synchronousReads, 0, "kill(pid, 0) rejects a dead pid before consulting the cache or ps");
  });
});
