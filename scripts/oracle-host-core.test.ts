import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, type PathLike } from "node:fs";
import fs, { chmod, cp, mkdtemp, mkdir, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Check } from "typebox/value";

const root = await mkdtemp(join(tmpdir(), "oracle-host-core-"));
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const agentDir = join(root, "agent");
const fakeBinary = join(root, "agent-browser");
const driverLog = join(root, "driver.jsonl");
const driverState = join(root, "driver-state.json");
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

test("a session whose files an update removed asks for a restart and leaves queued jobs alone", { skip: process.platform === "win32" }, async () => {
  const installed = join(root, "installed");
  await cp(join(repoRoot, "extensions"), join(installed, "extensions"), { recursive: true });
  await symlink(join(repoRoot, "node_modules"), join(installed, "node_modules"));
  await writeFile(join(installed, "package.json"), JSON.stringify({ name: "omp-oracle", version: "0.0.0", type: "module" }));
  const session = await import(pathToFileURL(join(installed, "extensions/oracle/lib/runtime.ts")).href);
  await writeDriver("agent-browser 0.45.0");
  await session.assertOracleSubmitPrerequisites(config, "grok");

  const workerPath = join(installed, "extensions/oracle/worker/run-job.mjs");
  await rm(workerPath);
  await assert.rejects(() => session.assertOracleSubmitPrerequisites(config, "grok"), /Restart the session/);

  const { promoteQueuedJobs } = await import("../extensions/oracle/lib/queue.js");
  const { getJobDir, readJob } = await import("../extensions/oracle/lib/jobs.js");
  const { createJobForTest } = await import("./oracle-sanity-support.js");
  const queuedId = await createJobForTest(config, root, join(root, "outdated-session.jsonl"), { initialState: "queued" });
  assert.deepEqual(await promoteQueuedJobs({ workerPath, source: "outdated-session" }), { promotedJobIds: [] });
  assert.equal(readJob(queuedId)?.status, "queued");
  await rm(getJobDir(queuedId), { recursive: true, force: true });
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
    const report = await cleanupRuntimeArtifacts({ jobId: "x", runtimeSessionName: "oracle-x" });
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
  const { SUBMIT_OUTPUT } = await import("../extensions/oracle/lib/tool-output.js");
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
  ) as Promise<{
    details: { error?: { code: string; message: string }; job?: { id: string; status: string } };
    structuredContent?: unknown;
  }>;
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
      // Observe the real lock collision; filesystem watchers can miss the short-lived contender.
      let entered!: () => void;
      const waiting = new Promise<void>((resolve) => { entered = resolve; });
      const rename = fs.rename;
      const renameSpy = subtest.mock.method(fs, "rename", async (from: PathLike, to: PathLike) => {
        try {
          await rename(from, to);
        } catch (error) {
          if (to === holder.path) entered();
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
        renameSpy.mock.restore();
        syncBuiltinESMExports();
        await releaseLock(holder);
        await result;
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
    const { details, structuredContent } = await result;
    assert.equal(details.error?.code, "submit_aborted");
    assert.match(details.error!.message, /before the worker started/);
    assert.equal(details.job?.id, jobId);
    assert.equal(details.job?.status, "cancelled");
    assert.ok(Check(SUBMIT_OUTPUT, structuredContent), "aborted submit must return a schema-valid result");
    assert.ok("code" in structuredContent);
    assert.equal(structuredContent.code, "submit_aborted");
    assert.equal(structuredContent.jobId, details.job?.id);
    assert.equal(structuredContent.status, details.job?.status);
    const job = readJob(jobId);
    assert.equal(job?.status, "cancelled");
    assert.equal(job.workerPid, undefined);
    assert.equal(existsSync(job.archivePath), false);
    assert.equal(existsSync(workerLog), false);
    assert.deepEqual(listLeaseMetadata("runtime"), []);
    assert.deepEqual(await readdir(temp), []);
  });
});
