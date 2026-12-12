import assert from "node:assert/strict";
import childProcess, { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";

// Import after patching the built-in so the test observes synchronous process-table reads.
let synchronousReads = 0;
let replacement;
const originalExecFileSync = childProcess.execFileSync;
const originalReadFileSync = fs.readFileSync;
childProcess.execFileSync = function (file, args, ...rest) {
  if (file === "ps" || file === "powershell.exe") {
    synchronousReads += 1;
    if (replacement && args.includes(String(replacement.pid))) return `${replacement.value ?? ""}\n`;
  }
  return Reflect.apply(originalExecFileSync, this, [file, args, ...rest]);
};
fs.readFileSync = function (file, ...rest) {
  const pid = typeof file === "string" ? /^\/proc\/(\d+)\/stat$/.exec(file)?.[1] : undefined;
  if (!pid) return Reflect.apply(originalReadFileSync, this, [file, ...rest]);
  synchronousReads += 1;
  if (!replacement || pid !== String(replacement.pid)) return Reflect.apply(originalReadFileSync, this, [file, ...rest]);
  if (!replacement.value) throw Object.assign(new Error("injected procfs failure"), { code: "EIO" });
  const original = originalReadFileSync(file, "utf8");
  const offset = original.lastIndexOf(") ") + 2;
  const fields = original.slice(offset).split(" ");
  fields[19] = String(BigInt(fields[19]) + 1n);
  return original.slice(0, offset) + fields.join(" ");
};
syncBuiltinESMExports();
const helpers = await import("./process-helpers.mjs");

test("process start identities are cached, batch-primed, and fresh before signals", async (t) => {
  t.after(() => { childProcess.execFileSync = originalExecFileSync; fs.readFileSync = originalReadFileSync; syncBuiltinESMExports(); });
  const child = spawn(process.execPath, ["-e", "process.title = 'proc) name\\n'; process.stdin.resume(); process.send('ready')"],
    { stdio: ["pipe", "ignore", "ignore", "ipc"] });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const exited = once(child, "exit"); child.kill(); await exited; }
  });
  await once(child, "message");
  const pid = child.pid;
  let startedAt;

  await t.test("repeated live reads do not synchronously probe twice", () => {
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
      if (process.platform === "darwin") {
        const utcStart = originalExecFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
          encoding: "utf8", env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
        }).trim();
        assert.equal(startedAt, `ps-utc:${utcStart}`);
      }
    } finally {
      if (originalTZ === undefined) delete process.env.TZ;
      else process.env.TZ = originalTZ;
      clock.mock.restore();
    }
  });

  await t.test("Linux compares kernel ticks only within a shared namespace view", { skip: process.platform !== "linux" }, async () => {
    const boot = originalReadFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const stat = originalReadFileSync(`/proc/${pid}/stat`, "utf8");
    const ticks = /^\d+ \([\s\S]*\) (?:[^ ]+ ){19}(\d+) /.exec(stat)?.[1];
    const pidScope = /\d+/.exec(fs.readlinkSync("/proc/self/ns/pid"))?.[0];
    const timeScope = /\d+/.exec(fs.readlinkSync("/proc/self/ns/time"))?.[0];
    assert.ok(ticks && pidScope && timeScope);
    assert.equal(startedAt, `procfs:${boot}:${pidScope}:${timeScope}:${ticks}`);
    const differentView = `procfs:${boot}:${pidScope}:${BigInt(timeScope) + 1n}:${BigInt(ticks) + 1n}`;
    assert.equal(helpers.trackedProcessState(pid, differentView, true), "unknown");
    assert.equal(await helpers.terminateTrackedProcess(pid, differentView), false);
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
      for (const token of [undefined, 17, "ps-utc:invalid", helpers.readLegacyProcessStartedAt(pid)]) {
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
