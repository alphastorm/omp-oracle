import assert from "node:assert/strict";
import childProcess, { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs, { existsSync } from "node:fs";
import fsPromises, { chmod, mkdtemp, mkdir, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = await mkdtemp(join(tmpdir(), "oracle-host-core-"));
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const agentDir = join(root, "agent");
const fakeBinary = join(root, "agent-browser");
const driverLog = join(root, "driver.jsonl");
const driverState = join(root, "driver-state.json");
const fsReadFileSync = fs.readFileSync;
const execFileSync = childProcess.execFileSync;
let driverRevision = 0;
process.env.PI_ORACLE_STATE_DIR = join(root, "state");
process.env.PI_ORACLE_JOBS_DIR = join(root, "jobs");
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.AGENT_BROWSER_PATH = fakeBinary;
process.env.AGENT_BROWSER_SOCKET_DIR = join(root, "driver-sockets");
await Promise.all([
  mkdir(process.env.PI_ORACLE_STATE_DIR, { mode: 0o700 }),
  mkdir(process.env.PI_ORACLE_JOBS_DIR, { mode: 0o700 }),
  mkdir(process.env.AGENT_BROWSER_SOCKET_DIR, { mode: 0o700 }),
  mkdir(join(agentDir, "extensions"), { recursive: true, mode: 0o700 }),
]);
async function writeDriver(version: string, listed: string[] = []): Promise<void> {
  await writeFile(driverLog, "");
  await writeFile(driverState, JSON.stringify(listed));
  await writeFile(fakeBinary, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(driverLog)}, JSON.stringify(args) + "\\n");
if (args[0] === "--version") console.log(${JSON.stringify(version)});
else if (args.join(" ") === "session list") console.log(JSON.parse(fs.readFileSync(${JSON.stringify(driverState)}, "utf8")).join("\\n"));
else if (args.at(-1) === "close") fs.writeFileSync(${JSON.stringify(driverState)}, "[]");
else process.exitCode = 2;
`);
  await chmod(fakeBinary, 0o755);
  const modified = new Date(Date.now() + ++driverRevision * 2_000);
  await utimes(fakeBinary, modified, modified);
}
async function driverCommands(): Promise<string[][]> {
  return (await readFile(driverLog, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}
await writeDriver("agent-browser 0.45.0");
const { loadOracleConfig } = await import("../extensions/oracle/lib/config.js");
const { assertOracleSubmitPrerequisites, cleanupRuntimeArtifacts } = await import("../extensions/oracle/lib/runtime.js");
const { classifyOracleReadinessError } = await import("../extensions/oracle/lib/tools.js");
const { default: oracleExtension } = await import("../extensions/oracle/index.js");
const { createPiHarness, createExtensionCtx, createPersistedSessionManager } = await import("./oracle-sanity-support.js");
const config = loadOracleConfig(root, { projectConfigTrusted: false });
config.browser.executablePath = process.execPath;
config.browser.cloneStrategy = "copy";
await mkdir(config.browser.authSeedProfileDir, { recursive: true, mode: 0o700 });
await writeFile(join(config.browser.authSeedProfileDir, ".oracle-seed-generation"), "test-seed\n");
after(() => rm(root, { recursive: true, force: true }));

test("npm pack excludes tests and retains the extension and worker", async (t) => {
  const { stdout } = await promisify(execFile)(process.platform === "win32" ? "npm.cmd" : "npm", ["pack", "--dry-run", "--json"], {
    cwd: repoRoot,
    shell: process.platform === "win32",
    maxBuffer: 4 * 1024 * 1024,
  });
  const [pack] = JSON.parse(stdout) as Array<{ files: Array<{ path: string }> }>;
  const paths = pack.files.map((file) => file.path);
  assert.deepEqual(paths.filter((path) => /\.test\.(mjs|ts)$/.test(path)), []);
  assert.ok(paths.includes("extensions/oracle/index.ts"));
  assert.ok(paths.includes("extensions/oracle/worker/run-job.mjs"));
  t.diagnostic(`npm pack file count: ${paths.length}`);
});

test("preflight rejects unsupported or unknown driver versions and caches each binary verdict", { skip: process.platform === "win32" }, async () => {
  for (const version of ["agent-browser 0.41.2", "garbage"]) {
    await writeDriver(version);
    for (let tick = 0; tick < 3; tick++) {
      await assert.rejects(() => assertOracleSubmitPrerequisites(config, "grok"), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, version === "garbage" ? /could not be determined/ : /too old: found 0\.41\.2/);
        assert.match(error.message, /0\.45\.0 or newer/);
        const readiness = classifyOracleReadinessError(error);
        assert.equal(readiness.readiness, classifyOracleReadinessError(new Error("Oracle prerequisite not found on PATH: agent-browser. Install agent-browser and retry.")).readiness);
        assert.equal(readiness.message, error.message);
        return true;
      });
    }
    assert.deepEqual(await driverCommands(), [["--version"]]);
  }
  for (const version of ["agent-browser 0.45.0", "0.46.0-beta.1"]) {
    await writeDriver(version);
    await Promise.all(Array.from({ length: 3 }, () => assertOracleSubmitPrerequisites(config, "grok")));
    await assertOracleSubmitPrerequisites(config, "grok");
    assert.deepEqual(await driverCommands(), [["--version"]]);
  }
});

test("the shared version gate accepts supported releases and rejects old or unreadable versions", { skip: process.platform === "win32" }, async () => {
  const { assertAgentBrowserVersionSupported } = await import("../extensions/oracle/shared/agent-browser-version.mjs");
  for (const [output, expected] of [
    ["agent-browser 0.39.1", /too old: found 0\.39\.1.*need 0\.45\.0 or newer/],
    ["agent-browser 0.40.0", /too old: found 0\.40\.0/],
    ["agent-browser 0.41.1", /too old: found 0\.41\.1/],
    ["garbage", /version could not be determined/],
    ["agent-browser 0.44.9", /too old: found 0\.44\.9/],
    ["agent-browser 0.45.0", "0.45.0"],
    ["0.46.0-beta.1", "0.46.0"],
    ["agent-browser 1.0.0", "1.0.0"],
  ] as const) {
    await writeDriver(output);
    if (typeof expected === "string") assert.equal(await assertAgentBrowserVersionSupported(fakeBinary), expected);
    else await assert.rejects(() => assertAgentBrowserVersionSupported(fakeBinary), expected);
  }
});

test("config rejects driver-invalid session prefixes while retaining Unicode letters and digits", async () => {
  const configPath = join(agentDir, "extensions", "oracle.json");
  try {
    for (const prefix of ["oracle.dev", "oracle/name", "oracle name", "", 42]) {
      await writeFile(configPath, JSON.stringify({ browser: { sessionPrefix: prefix } }));
      assert.throws(() => loadOracleConfig(root, { projectConfigTrusted: false }), /browser\.sessionPrefix must contain only letters, digits, '-' and '_'/);
    }
    for (const prefix of ["oracle_dev-2", "оракул", "神託２"]) {
      await writeFile(configPath, JSON.stringify({ browser: { sessionPrefix: prefix } }));
      assert.equal(loadOracleConfig(root, { projectConfigTrusted: false }).browser.sessionPrefix, prefix);
    }
  } finally {
    await rm(configPath, { force: true });
  }
});

test("runtime cleanup closes listed sessions only", { skip: process.platform === "win32" }, async () => {
  for (const listed of [[], ["oracle-x"]]) {
    await writeDriver("agent-browser 0.45.0", listed);
    const report = await cleanupRuntimeArtifacts({ runtimeSessionName: "oracle-x" });
    assert.deepEqual(report.warnings, []);
    assert.deepEqual(await driverCommands(), listed.length
      ? [["session", "list"], ["--session", "oracle-x", "close"], ["session", "list"]]
      : [["session", "list"]]);
  }
});

test("oracle auth and clean suggest only matching argument values", () => {
  const harness = createPiHarness();
  oracleExtension(harness);

  for (const [command, prefix, expected] of [
    ["oracle-auth", "", ["chatgpt", "grok"]],
    ["oracle-auth", "ch", ["chatgpt"]],
    ["oracle-auth", " G ", ["grok"]],
    ["oracle-auth", "x", null],
    ["oracle-auth", "grok extra", null],
    ["oracle-clean", "a", ["all"]],
    ["oracle-clean", "job-id", null],
  ] as const) {
    const suggest = harness.commands.get(command)?.getArgumentCompletions;
    assert.ok(typeof suggest === "function", `/${command} should offer argument completions`);
    const choices = suggest(prefix);
    assert.deepEqual(
      choices && choices.map(({ value, label }: { value: string; label: string }) => [value, label]),
      expected && expected.map((value) => [value, value]),
      `/${command} with argument prefix ${JSON.stringify(prefix)}`,
    );
  }
});

test("job archive cleanup stops retaining unuploaded context", { skip: process.platform === "win32", timeout: 10_000 }, async (t) => {
  const { cancelOracleJob, cleanupJobResources, getJobDir, ORACLE_MISSING_WORKER_GRACE_MS, readJob, reconcileStaleOracleJobs, updateJob } = await import("../extensions/oracle/lib/jobs.js");
  const { completeJob, createJobForTest } = await import("./oracle-sanity-support.js");
  const worker = join(repoRoot, "extensions/oracle/worker/run-job.mjs");
  const fakeChrome = join(root, "fake-chrome");
  const chromeReady = join(root, "fake-chrome-ready");
  const sessionFile = join(root, "worker-archive-session.jsonl");
  const fixtureConfig = { ...config, browser: { ...config.browser, executablePath: fakeChrome } };
  await writeDriver("agent-browser 0.45.0");
  await writeFile(sessionFile, "");
  await writeFile(fakeChrome, `#!${process.execPath}
const marker = process.env.ORACLE_FIXTURE_CHROME_READY;
if (!marker) process.exit(71);
require("node:fs").writeFileSync(marker, "");
setTimeout(() => process.exit(71), 4000);
`, { mode: 0o700 });
  const create = async (subtest: import("node:test").TestContext) => {
    const id = await createJobForTest(fixtureConfig, root, sessionFile);
    subtest.after(() => rm(getJobDir(id), { recursive: true, force: true }));
    const job = readJob(id);
    assert.ok(job?.submittedAt);
    return job;
  };

  await t.test("failed worker cleans up before upload", async (subtest) => {
    const job = await create(subtest);
    await assert.rejects(promisify(execFile)(process.execPath, [worker, job.id], { timeout: 4000 }), { code: 1 });
    const failed = readJob(job.id);
    assert.equal(failed?.status, "failed");
    assert.equal(failed.promptSendState, "not_sent");
    assert.match(failed.error ?? "", /Chrome exited before DevTools became available \(exit code 71\)/);
    await assert.rejects(readFile(job.archivePath), { code: "ENOENT" });
  });

  await t.test("worker SIGTERM cleans up with a recorded cancel intent", async (subtest) => {
    const job = await create(subtest);
    const child = spawn(process.execPath, [worker, job.id], {
      env: { ...process.env, ORACLE_FIXTURE_CHROME_READY: chromeReady },
      stdio: "ignore",
    });
    const exited = once(child, "close");
    let ready = false;
    try {
      for (let i = 0; i < 150 && !ready; i++) {
        ready = await readFile(chromeReady).then(() => true, (error) => {
          if (error.code !== "ENOENT") throw error;
          return false;
        });
        if (!ready) await sleep(10);
      }
      assert.ok(ready, "the worker must have reached its fake browser");
      await updateJob(job.id, (current) => ({ ...current, cancelRequestedAt: new Date().toISOString(), cancelReason: "fixture cancel" }));
      assert.equal(child.kill("SIGTERM"), true);
      assert.deepEqual(await exited, [0, null]);
      await assert.rejects(readFile(job.archivePath), { code: "ENOENT" });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      await exited;
    }
  });

  await t.test("cancelling a submitted job removes its local archive", async (subtest) => {
    const job = await create(subtest);
    const cancelled = await cancelOracleJob(job.id);
    assert.equal(cancelled.status, "cancelled");
    await assert.rejects(readFile(job.archivePath), { code: "ENOENT" });
  });

  await t.test("reconcile removes the archive of a submitted job whose worker is gone", async (subtest) => {
    const job = await create(subtest);
    const staleAt = new Date(Date.now() - ORACLE_MISSING_WORKER_GRACE_MS - 1000).toISOString();
    await updateJob(job.id, (current) => ({ ...current, createdAt: staleAt, submittedAt: staleAt }));
    const repaired = await reconcileStaleOracleJobs();
    assert.equal(repaired.find((entry) => entry.id === job.id)?.status, "failed");
    await assert.rejects(readFile(job.archivePath), { code: "ENOENT" });
  });

  await t.test("cleanup skips an archive already removed after confirmed upload", async (subtest) => {
    const job = await create(subtest);
    await completeJob(job.id, "failed");
    const uploaded = await updateJob(job.id, (current) => ({ ...current, archiveDeletedAfterUpload: true }));
    // A file restored at the old path makes a repeated deletion observable.
    const report = await cleanupJobResources(uploaded);
    assert.equal(report.attempted.includes("archive"), false);
    assert.equal(await readFile(uploaded.archivePath, "utf8"), "sanity archive\n");
  });
});

test("interactive oracle input consumes rejected and throwing host submissions without unhandled rejections", async (t) => {
  for (const variant of ["throw", "reject", "void", "stale-ui"] as const) {
    await t.test(variant, async () => {
      const harness = createPiHarness();
      const manager = createPersistedSessionManager(`host-input-${variant}`);
      const ctx = createExtensionCtx(manager, undefined, root);
      const unhandled: unknown[] = [];
      const recordUnhandled = (error: unknown) => { unhandled.push(error); };
      process.on("unhandledRejection", recordUnhandled);
      let calls = 0;
      harness.sendUserMessage = () => {
        calls++;
        if (variant === "void") return;
        const error = Object.assign(new Error("Prompt dropped"), { name: "PromptDroppedError" });
        if (variant === "throw") throw error;
        if (variant === "stale-ui") {
          ctx.ui.notify = () => { throw new Error("Context is stale"); };
        }
        return Promise.reject(error);
      };
      try {
        oracleExtension(harness);
        const input = harness.handlers.get("input");
        assert.ok(input);
        assert.deepEqual(await input({ text: "/oracle review", source: "interactive" }, ctx), { action: "handled", handled: true });
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(calls, 1);
        assert.deepEqual(unhandled, []);
        const warnings = ctx.ui.notifications.filter((entry) => entry.level === "warning");
        if (variant === "void" || variant === "stale-ui") assert.deepEqual(warnings, []);
        else assert.equal(warnings[0]?.message, "Oracle request was not submitted by the host: Prompt dropped. Re-enter /oracle when the agent can accept it.");
      } finally {
        process.off("unhandledRejection", recordUnhandled);
        const sessionFile = manager.getSessionFile();
        if (sessionFile) await rm(dirname(sessionFile), { recursive: true, force: true });
      }
    });
  }
});

async function waitForFile(path: string): Promise<void> {
  for (let i = 0; i < 150; i++) {
    if (existsSync(path)) return;
    await sleep(10);
  }
  assert.fail(`fixture did not reach ${basename(path)}`);
}

test("oracle_submit honours cancellation before handoff", { skip: process.platform === "win32", timeout: 12_000 }, async (t) => {
  const { registerOracleTools } = await import("../extensions/oracle/lib/tools.js");
  const { getJobDir, readJob } = await import("../extensions/oracle/lib/jobs.js");
  const { acquireLock, listLeaseMetadata, releaseLock } = await import("../extensions/oracle/lib/locks.js");
  const project = join(root, "submit-project");
  const temp = join(root, "submit-temp");
  const bin = join(root, "submit-bin");
  const ready = join(root, "compressor-ready");
  const hold = join(root, "hold-compressor");
  const workerLog = join(root, "worker-started");
  const worker = join(bin, "worker.mjs");
  const sessionFile = join(root, "submit-session.jsonl");
  const configPath = join(agentDir, "extensions", "oracle.json");
  const jobsDir = process.env.PI_ORACLE_JOBS_DIR!;
  const previous = { TMPDIR: process.env.TMPDIR, PATH: process.env.PATH, PI_ORACLE_TEST_ZSTD_BIN: process.env.PI_ORACLE_TEST_ZSTD_BIN };
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(configPath, { force: true });
  });
  await Promise.all([mkdir(join(project, ".git"), { recursive: true }), mkdir(temp), mkdir(bin)]);
  await Promise.all([
    writeFile(join(project, "context.txt"), "fixture context\n"),
    writeFile(configPath, JSON.stringify({ browser: { executablePath: process.execPath } })),
    writeFile(sessionFile, ""),
    writeFile(worker, `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(workerLog)}, process.argv[2] + "\\n");`),
    writeFile(join(bin, "zstd"), `#!${process.execPath}
const { existsSync, renameSync, writeFileSync } = require("node:fs");
const out = process.argv[process.argv.indexOf("-o") + 1];
process.stdin.resume();
process.stdin.on("end", () => {
  writeFileSync(out, "fixture archive");
  const ready = ${JSON.stringify(ready)};
  writeFileSync(ready + ".tmp", out);
  renameSync(ready + ".tmp", ready);
  if (!existsSync(${JSON.stringify(hold)})) return;
  const gate = setInterval(() => { if (!existsSync(${JSON.stringify(hold)})) clearInterval(gate); }, 10);
  setTimeout(() => process.exit(0), 2200).unref();
});
`, { mode: 0o700 }),
  ]);
  process.env.TMPDIR = temp;
  process.env.PATH = `${bin}:${previous.PATH}`;
  process.env.PI_ORACLE_TEST_ZSTD_BIN = join(bin, "zstd");
  const harness = createPiHarness();
  registerOracleTools(harness, worker);
  const ctx = createExtensionCtx({ getSessionFile: () => sessionFile } as Parameters<typeof createExtensionCtx>[0], undefined, project, "print");
  const submit = (signal: AbortSignal) => harness.tools.get("oracle_submit")!.execute!(
    "abort-test", { prompt: "Fixture. Do not send.", files: ["context.txt"], preset: "instant" }, signal, undefined, ctx,
  ) as Promise<{ details: { error?: { code: string; message: string }; job?: { id: string; status: string } } }>;
  const reset = async () => {
    await Promise.all([ready, hold, workerLog].map((path) => rm(path, { force: true })));
    for (const name of await readdir(jobsDir)) await rm(join(jobsDir, name), { recursive: true, force: true });
  };
  const assertNotDispatched = async (result: Awaited<ReturnType<typeof submit>>, stage: RegExp) => {
    assert.equal(result.details.error?.code, "submit_aborted");
    assert.match(result.details.error!.message, stage);
    assert.equal(result.details.job, undefined);
    assert.deepEqual(await readdir(jobsDir), []);
    assert.deepEqual(await readdir(temp), []);
    assert.equal(existsSync(workerLog), false);
  };

  await t.test("before validation", async (subtest) => {
    subtest.after(reset);
    await assertNotDispatched(await submit(AbortSignal.abort("caller cancelled")), /validating/);
    assert.equal(existsSync(ready), false);
  });

  await t.test("while building the archive", async (subtest) => {
    subtest.after(reset);
    await writeFile(hold, "");
    const controller = new AbortController();
    const result = submit(controller.signal);
    try {
      await waitForFile(ready);
      controller.abort();
      await assertNotDispatched(await result, /building the archive/);
    } finally {
      await rm(hold, { force: true });
      await result;
    }
  });

  for (const kind of ["reconcile", "admission"] as const) {
    await t.test(`while waiting for the ${kind} lock`, async (subtest) => {
      subtest.after(reset);
      const holder = await acquireLock(kind, "global", { processPid: process.pid, owner: "fixture" });
      const controller = new AbortController();
      // Observe the failed atomic rename itself; fs.watch can miss short-lived contender directories.
      let entered!: () => void;
      const waiting = new Promise<void>((resolve) => { entered = resolve; });
      const rename = fsPromises.rename;
      const contender = subtest.mock.method(fsPromises, "rename", async (...args: Parameters<typeof rename>) => {
        try { await rename(...args); }
        catch (error) {
          if (args[1] === holder.path) entered();
          throw error;
        }
      });
      syncBuiltinESMExports();
      const result = submit(controller.signal);
      try {
        assert.equal(await Promise.race([waiting.then(() => "waiting"), sleep(1_800, "not waiting", { ref: false })]), "waiting");
        controller.abort();
        const aborted = await Promise.race([result, sleep(1_000, undefined, { ref: false })]);
        assert.ok(aborted, "the submit must stop while the lock is still held");
        await assertNotDispatched(aborted, kind === "admission" ? /admission/ : /validating/);
        assert.equal(existsSync(ready), kind === "admission");
        assert.equal(JSON.parse(await readFile(join(holder.path, "metadata.json"), "utf8")).owner, "fixture");
      } finally {
        controller.abort();
        try { await result; }
        finally {
          contender.mock.restore();
          syncBuiltinESMExports();
          await releaseLock(holder);
        }
      }
    });
  }

  await t.test("after job creation but before worker launch", async (subtest) => {
    subtest.after(reset);
    await writeFile(hold, "");
    const controller = new AbortController();
    const result = submit(controller.signal);
    let jobId: string;
    try {
      await waitForFile(ready);
      jobId = basename(await readFile(ready, "utf8"), ".tar.zst").slice("oracle-archive-".length);
      const holder = await acquireLock("job", jobId, { processPid: process.pid });
      try {
        await rm(hold);
        await waitForFile(join(getJobDir(jobId), "prompt.md"));
        controller.abort();
      } finally {
        await releaseLock(holder);
      }
    } finally {
      await rm(hold, { force: true });
      await result;
    }
    const { details } = await result;
    assert.equal(details.error?.code, "submit_aborted");
    assert.match(details.error!.message, /before the worker started/);
    assert.equal(details.job?.id, jobId);
    assert.equal(details.job?.status, "cancelled");
    const job = readJob(jobId);
    assert.equal(job?.status, "cancelled");
    assert.equal(job.workerPid, undefined);
    assert.equal(existsSync(job.archivePath), false);
    assert.equal(existsSync(workerLog), false);
    assert.deepEqual(listLeaseMetadata("runtime"), []);
    assert.deepEqual(await readdir(temp), []);
  });
});

test("reconciliation frees a proven reused PID but keeps a legacy worker or recollector", { skip: process.platform === "win32" }, async (t) => {
  const jobs = await import("../extensions/oracle/lib/jobs.js");
  const { readLegacyProcessStartedAt, waitForProcessStartedAt } = await import("../extensions/oracle/shared/process-helpers.mjs");
  const { mergeWorkerHandoff } = await import("../extensions/oracle/shared/job-coordination-helpers.mjs");
  const { countLiveRuntimeLeases } = await import("../extensions/oracle/lib/runtime.js");
  const { listLeaseMetadata, writeLeaseMetadata, releaseLease } = await import("../extensions/oracle/lib/locks.js");
  const { createJobForTest, completeJob } = await import("./oracle-sanity-support.js");
  const prior = spawn(process.execPath, ["-e", "process.stdin.resume()"]);
  const priorExited = once(prior, "exit");
  await once(prior, "spawn");
  let legacyToken: string | undefined, priorToken: string | undefined;
  try {
    legacyToken = readLegacyProcessStartedAt(prior.pid);
    priorToken = await waitForProcessStartedAt(prior.pid);
  } finally {
    prior.stdin.end();
    await priorExited;
  }
  assert.ok(legacyToken && priorToken);
  await sleep(process.platform === "darwin" ? 1_050 : 25);
  const occupant = spawn(process.execPath, ["-e", "process.stdin.resume()"]);
  const exited = once(occupant, "exit");
  t.after(async () => { occupant.stdin.end(); await exited; });
  await once(occupant, "spawn");
  assert.ok(occupant.pid);
  const occupantPid = occupant.pid;
  const lastSeen = "2001-01-01T00:00:00.000Z";
  const ids = await Promise.all(["active", "pending", "clean", "legacy", "recollected"].map(async (kind) => {
    const id = await createJobForTest(config, root, join(root, `reused-${kind}.jsonl`));
    if (kind !== "active") await completeJob(id, "failed");
    const job = await jobs.updateJob(id, (job) => {
      // Represent the old PID with today's occupant, but retain the prior worker's start evidence.
      const recorded = kind === "legacy" ? { ...job, workerPid: occupantPid, workerStartedAt: legacyToken }
        : mergeWorkerHandoff(job, { pid: occupantPid, legacyStartedAt: kind === "pending" ? undefined : legacyToken, startedAt: priorToken });
      return {
        ...recorded,
        // Even if PID and the second-resolution legacy token repeat, an old recollector replaces the session.
        runtimeSessionName: kind === "recollected" ? `recollection-${job.runtimeSessionName}` : job.runtimeSessionName,
        heartbeatAt: lastSeen,
        cleanupPending: kind === "pending" || kind === "recollected",
      };
    });
    t.after(async () => {
      await releaseLease("runtime", job.runtimeId);
      await rm(jobs.getJobDir(id), { recursive: true, force: true });
    });
    await writeLeaseMetadata("runtime", job.runtimeId, { ...job, jobId: id });
    return id;
  }));
  const kill = process.kill;
  const signals: string[] = [];
  const observeSignal = t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
    if (pid === occupant.pid && signal !== 0) {
      signals.push(String(signal));
      return true;
    }
    return kill(pid, signal);
  });
  try {
    const repaired = await jobs.reconcileStaleOracleJobs();
    assert.equal(repaired.find((job) => job.id === ids[0])?.status, "failed");
    assert.equal(jobs.readJob(ids[1]!)?.cleanupPending, false);
    assert.equal(jobs.readJob(ids[4]!)?.cleanupPending, true);
    assert.ok(existsSync(jobs.readJob(ids[4]!)!.archivePath));
    assert.equal(countLiveRuntimeLeases(), 2);
    assert.equal(listLeaseMetadata<{ jobId: string }>("runtime").filter((lease) => ids.slice(0, 2).includes(lease.jobId)).length, 0);
    assert.deepEqual(signals, []);
  } finally {
    observeSignal.mock.restore();
  }
});

test("a clock step cannot clean up or cancel a live tokenless worker", { skip: process.platform === "win32" }, async (t) => {
  const jobs = await import("../extensions/oracle/lib/jobs.js");
  const { listLeaseMetadata, writeLeaseMetadata, releaseLease } = await import("../extensions/oracle/lib/locks.js");
  const { jobWorkerState } = await import("../extensions/oracle/shared/job-coordination-helpers.mjs");
  const { createJobForTest } = await import("./oracle-sanity-support.js");
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"]);
  const exited = once(child, "exit");
  t.after(async () => { child.stdin.end(); await exited; });
  await once(child, "spawn");

  const observedAt = "2026-01-02T00:00:02.000Z";
  const [active, requested] = await Promise.all(["active", "cancel"].map(async (kind) => {
    const id = await createJobForTest(config, root, join(root, `clock-step-${kind}.jsonl`));
    const job = await jobs.updateJob(id, (current) => ({ ...current, workerPid: child.pid, heartbeatAt: observedAt }));
    await writeLeaseMetadata("runtime", job.runtimeId, { ...job, jobId: id });
    t.after(async () => {
      await releaseLease("runtime", job.runtimeId);
      await rm(jobs.getJobDir(id), { recursive: true, force: true });
    });
    return job;
  }));

  let shifted = false;
  const exec = childProcess.execFileSync;
  const probe = t.mock.method(childProcess, "execFileSync", (file: string, ...args: unknown[]) => {
    if (file === "ps" && Array.isArray(args[0]) && args[0].includes(String(child.pid))) {
      return shifted ? "Fri Jan  2 00:00:03 2026\n" : "Fri Jan  2 00:00:01 2026\n";
    }
    return Reflect.apply(exec, childProcess, [file, ...args]);
  });
  const kill = process.kill;
  const signals: string[] = [];
  const observe = t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
    if (pid === child.pid && signal !== 0) { signals.push(String(signal)); return true; }
    return kill(pid, signal);
  });
  const now = Date.now;
  const clock = t.mock.method(Date, "now", () => now() + (shifted ? 2_100 : 0));
  syncBuiltinESMExports();
  try {
    assert.notEqual(jobWorkerState(active), "dead");
    shifted = true;
    const worker = jobWorkerState(active);
    const explicit = await jobs.cancelOracleJob(requested.id, "fixture cancellation");
    await jobs.reconcileStaleOracleJobs();
    const leases = listLeaseMetadata<{ jobId: string }>("runtime");
    assert.deepEqual({
      claimedDead: worker === "dead",
      explicit: explicit.status,
      pendingIntent: Boolean(explicit.cancelRequestedAt),
      active: jobs.readJob(active.id)?.status,
      retried: jobs.readJob(requested.id)?.status,
      archive: [active, requested].map((job) => existsSync(job.archivePath)),
      lease: [active, requested].map((job) => leases.some((lease) => lease.jobId === job.id)),
      signals,
    }, {
      claimedDead: false,
      explicit: "submitted",
      pendingIntent: true,
      active: "submitted",
      retried: "submitted",
      archive: [true, true],
      lease: [true, true],
      signals: [],
    });
  } finally {
    clock.mock.restore();
    observe.mock.restore();
    probe.mock.restore();
    syncBuiltinESMExports();
  }
});

test("reconciliation retries a requested cancellation despite a fresh heartbeat", { skip: process.platform === "win32" }, async (t) => {
  const jobs = await import("../extensions/oracle/lib/jobs.js");
  const { readLegacyProcessStartedAt, waitForProcessStartedAt } = await import("../extensions/oracle/shared/process-helpers.mjs");
  const { mergeWorkerHandoff } = await import("../extensions/oracle/shared/job-coordination-helpers.mjs");
  const { createJobForTest } = await import("./oracle-sanity-support.js");
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"]);
  const exited = once(child, "exit");
  await once(child, "spawn");
  const token = await waitForProcessStartedAt(child.pid);
  const pid = child.pid;
  assert.ok(token && pid);
  const id = await createJobForTest(config, root, join(root, "retry-cancel.jsonl"));
  t.after(async () => {
    child.stdin.end();
    await exited;
    await rm(jobs.getJobDir(id), { recursive: true, force: true });
  });
  const job = await jobs.updateJob(id, (current) => ({
    ...mergeWorkerHandoff(current, { pid, legacyStartedAt: readLegacyProcessStartedAt(pid), startedAt: token }), heartbeatAt: new Date().toISOString(),
  }));
  const unavailable = () => { throw Object.assign(new Error("injected identity timeout"), { code: "ETIMEDOUT" }); };
  const failed = process.platform === "linux"
    ? t.mock.method(fs, "readFileSync", (file: unknown, ...args: unknown[]) =>
      file === `/proc/${pid}/stat` ? unavailable() : Reflect.apply(fsReadFileSync, fs, [file, ...args]))
    : t.mock.method(childProcess, "execFileSync", (file: string, ...args: unknown[]) =>
      file === "ps" ? unavailable() : Reflect.apply(execFileSync, childProcess, [file, ...args]));
  syncBuiltinESMExports();
  try {
    const pending = await jobs.cancelOracleJob(id, "fixture cancellation");
    assert.ok(pending.cancelRequestedAt);
    assert.equal(pending.status, "submitted");
    assert.ok(existsSync(job.archivePath));
  } finally {
    failed.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal((await jobs.reconcileStaleOracleJobs()).find((entry) => entry.id === id)?.status, "cancelled");
  assert.deepEqual(await exited, [null, "SIGTERM"]);
  assert.equal(existsSync(job.archivePath), false);
});

test("worker ownership survives a failed submit or queue handoff write", { skip: process.platform === "win32", timeout: 15_000 }, async (t) => {
  const jobs = await import("../extensions/oracle/lib/jobs.js");
  const { promoteQueuedJobs } = await import("../extensions/oracle/lib/queue.js");
  const { registerOracleTools } = await import("../extensions/oracle/lib/tools.js");
  const { listLeaseMetadata, releaseLease } = await import("../extensions/oracle/lib/locks.js");
  const { createJobForTest } = await import("./oracle-sanity-support.js");
  const workerPath = join(repoRoot, "extensions/oracle/worker/run-job.mjs");
  const project = join(root, "handoff-project");
  const session = join(project, "session.jsonl");
  const configPath = join(agentDir, "extensions", "oracle.json");
  await mkdir(join(project, ".git"), { recursive: true });
  await writeFile(join(project, "context.txt"), "context\n");
  await writeFile(session, "");
  await writeFile(configPath, JSON.stringify({ browser: { executablePath: process.execPath, cloneStrategy: "copy" } }));
  t.after(() => rm(configPath, { force: true }));
  const harness = createPiHarness();
  registerOracleTools(harness, workerPath);
  const ctx = createExtensionCtx({ getSessionFile: () => session } as Parameters<typeof createExtensionCtx>[0], undefined, project, "print");
  for (const kind of ["submit", "queue"] as const) {
    await t.test(kind, async (subtest) => {
      const driverEntered = join(root, `handoff-inventory-${kind}`);
      // Block the worker's first inventory call; subsequent cleanup inventories complete immediately.
      await writeFile(fakeBinary, `#!${process.execPath}
const fs = require("node:fs");
if (process.argv[2] === "--version") console.log("agent-browser 0.45.0");
if (process.argv.slice(2).join(" ") === "session list") {
  try { fs.writeFileSync(${JSON.stringify(driverEntered)}, "", { flag: "wx" }); }
  catch (error) { if (error.code !== "EEXIST") throw error; process.exit(0); }
  setTimeout(() => process.exit(1), 4000);
}`);
      const modified = new Date(Date.now() + ++driverRevision * 2_000);
      await utimes(fakeBinary, modified, modified);
      let child: ChildProcess | undefined;
      let exited: Promise<unknown[]> | undefined;
      let id = kind === "queue" ? await createJobForTest(config, project, session, { initialState: "queued" }) : undefined;
      let handoffFailed = false;
      const realSpawn = childProcess.spawn;
      const realExec = childProcess.execFileSync;
      const realRename = fsPromises.rename;
      const spawning = subtest.mock.method(childProcess, "spawn", (...args: Parameters<typeof realSpawn>) => {
        const spawned = Reflect.apply(realSpawn, childProcess, args) as ChildProcess;
        const argv = args[1];
        if (Array.isArray(argv) && argv[0] === workerPath) {
          child = spawned;
          id = argv[1];
          exited = once(spawned, "exit");
        }
        return spawned;
      });
      const probing = subtest.mock.method(childProcess, "execFileSync", (file: string, ...args: unknown[]) => {
        if (file === "ps" && Array.isArray(args[0]) && child?.pid && args[0].includes(String(child.pid))) return "";
        return Reflect.apply(realExec, childProcess, [file, ...args]);
      });
      const procfs = process.platform === "linux" ? subtest.mock.method(fs, "readFileSync", (file: unknown, ...args: unknown[]) =>
        child?.pid && file === `/proc/${child.pid}/stat` ? "" : Reflect.apply(fsReadFileSync, fs, [file, ...args])) : undefined;
      const renaming = subtest.mock.method(fsPromises, "rename", async (...args: Parameters<typeof realRename>) => {
        if (id && args[1] === join(jobs.getJobDir(id), "job.json") && child &&
          JSON.parse(await readFile(args[0], "utf8")).workerPid === child.pid && !handoffFailed) {
          handoffFailed = true;
          throw Object.assign(new Error("injected PID handoff rename failure"), { code: "ENOSPC" });
        }
        return realRename(...args);
      });
      syncBuiltinESMExports();
      try {
        if (kind === "queue") await promoteQueuedJobs({ workerPath, source: "handoff-test" });
        else await harness.tools.get("oracle_submit")!.execute!(
          "handoff-test", { prompt: "Fixture; do not send.", files: ["context.txt"], preset: "instant" }, undefined, undefined, ctx,
        );
        assert.ok(id && child?.pid && handoffFailed, "the real worker was spawned and the host PID write failed");
        child.ref();
        await waitForFile(driverEntered);
        const before = jobs.readJob(id)!;
        assert.ok(jobs.isActiveOracleJob(before));
        const pending = await jobs.cancelOracleJob(id);
        assert.equal(pending.status, before.status, "do not finalize cancellation while the running worker cannot be verified");
        assert.equal(pending.workerPid, child.pid, "a worker reaching the driver must have durable ownership even if the host write failed");
        if (kind === "submit") assert.match(pending.archiveSha256 ?? "", /^[0-9a-f]{64}$/);
        assert.ok(existsSync(before.archivePath));
        assert.ok(listLeaseMetadata<{ jobId: string }>("runtime").some((lease) => lease.jobId === id));
      } finally {
        spawning.mock.restore();
        probing.mock.restore();
        procfs?.mock.restore();
        renaming.mock.restore();
        syncBuiltinESMExports();
        if (child && child.exitCode === null && child.signalCode === null) { child.ref(); child.kill("SIGTERM"); }
        await exited;
        const job = id && jobs.readJob(id);
        if (job) {
          await releaseLease("runtime", job.runtimeId);
          await rm(jobs.getJobDir(job.id), { recursive: true, force: true });
        }
      }
    });
  }
});
