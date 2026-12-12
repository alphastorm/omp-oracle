import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";

async function codemodeFixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "oracle-codemode-")));
  const agentDir = join(root, "agent");
  const jobsDir = join(root, "jobs");
  const isolatedEnv = {
    HOME: root, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1",
    PI_ORACLE_JOBS_DIR: jobsDir, PI_ORACLE_STATE_DIR: join(root, "state"),
    AGENT_BROWSER_PATH: join(root, "no-agent-browser"),
  };
  const oldEnv = Object.entries(isolatedEnv).map(([key]) => [key, process.env[key]]);
  t.after(async () => {
    for (const [key, value] of oldEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(agentDir, "extensions"), { recursive: true });
  Object.assign(process.env, isolatedEnv);
  return { root, agentDir, jobsDir };
}

async function runCodemode({ root, agentDir }, calls) {
  const code = [
    ...calls.map(([name, args], i) => `const out${i} = await tools.${name}(${JSON.stringify(args)});`),
    `text("oracle-results:" + JSON.stringify([${calls.map((_, i) => `out${i}`).join(", ")}]));`,
  ].join("\n");
  const settingsManager = SettingsManager.inMemory();
  const loader = new DefaultResourceLoader({ cwd: root, agentDir, settingsManager,
    noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true,
    extensionFactories: [createCodemodeExtension()],
    additionalExtensionPaths: [fileURLToPath(new URL("../", import.meta.url))],
  });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null,
    modelsStorePath: join(agentDir, "models-store.json"), allowModelNetwork: false });
  const faux = fauxProvider();
  const callId = "oracle-codemode";
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("codemode", { code }, { id: callId })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Codemode complete"),
  ]);
  modelRuntime.registerNativeProvider(faux.provider);
  const { session } = await createAgentSession({ cwd: root, agentDir, modelRuntime, resourceLoader: loader,
    model: faux.getModel(), settingsManager, sessionManager: SessionManager.create(root, join(root, "sessions")),
    tools: ["codemode", "oracle_*"],
  });
  try {
    await session.bindExtensions({ mode: "json", onError: (error) => assert.fail(JSON.stringify(error)) });
    await session.prompt("Check the Oracle codemode results.");
    const toolResult = session.agent.state.messages.find((entry) => entry.role === "toolResult" && entry.toolCallId === callId);
    assert.ok(toolResult);
    const text = toolResult.content.map((part) => part.type === "text" ? part.text : "").join("\n");
    assert.equal(toolResult.isError, false, text);
    const serialized = /^oracle-results:(.+)$/m.exec(text)?.[1];
    assert.ok(serialized, text);
    const results = JSON.parse(serialized);
    assert.equal(results.length, calls.length);
    const schemas = new Map(session.getAllTools().map(({ name, outputSchema }) => [name, outputSchema]));
    for (const [i, [name]] of calls.entries()) {
      const schema = schemas.get(name);
      assert.ok(schema, `${name} must advertise an output schema`);
      assert.ok(Check(schema, results[i]), `${name} returned a nonconforming result: ${JSON.stringify(results[i])}`);
    }
    return results;
  } finally {
    try {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    } finally {
      session.dispose();
    }
  }
}

test("Pi codemode receives schema-valid results from all five Oracle tools", { timeout: 30_000 }, async (t) => {
  const fixture = await codemodeFixture(t);
  const { root, agentDir, jobsDir } = fixture;
  const jobId = "saved-fixture";
  const jobDir = join(jobsDir, `oracle-${jobId}`);
  const responsePath = join(jobDir, "response.md");
  const response = "Saved reply from the fixture.\n";
  const at = new Date().toISOString();
  await mkdir(jobDir, { recursive: true, mode: 0o700 });
  // Relay auth refuses locally, before any browser or auth subprocess can start.
  await writeFile(join(agentDir, "extensions", "oracle.json"), JSON.stringify({
    browser: { chatGptRelayEndpoint: "http://127.0.0.1:1", executablePath: join(root, "no-chrome") },
    auth: { chromeCookiePath: join(root, "no-browser-data", "Default", "Network", "Cookies") },
  }));
  await writeFile(responsePath, response);
  await writeFile(join(jobDir, "job.json"), JSON.stringify({
    id: jobId, projectId: root, cwd: root, sessionId: join(root, "origin.jsonl"),
    status: "complete", phase: "complete", createdAt: at, completedAt: at, responsePath, artifactPaths: [],
    selection: { provider: "chatgpt", preset: "instant", modelFamily: "instant" },
    collectionStatus: "partial",
    collectionRequiredMissing: ["source-links"],
    collectionOptionalMissing: ["artifact:optional"],
  }), { mode: 0o600 });
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("Codemode fixture must not access the network"); });

  // Thread-target conflict and missing archive input both fail before browser preflight.
  const [preflight, auth, submit, read, cancel, missingRead, missingCancel] = await runCodemode(fixture, [
    ["oracle_preflight", { followUpJobId: jobId, chatGptConversationId: "fixture-thread" }],
    ["oracle_auth", { provider: "chatgpt" }],
    ["oracle_submit", { prompt: "Must not dispatch", files: ["absent.md"], preset: "Instant" }],
    ["oracle_read", { jobId }],
    ["oracle_cancel", { jobId }],
    ["oracle_read", { jobId: "missing" }],
    ["oracle_cancel", { jobId: "missing" }],
  ]);
  assert.equal(preflight.ready, false);
  assert.equal(preflight.error.code, "oracle_thread_target_conflict", preflight.error.message);
  assert.equal(auth.code, "oracle_auth_failed");
  assert.match(auth.message, /will not import cookies in relay mode/);
  assert.equal(submit.code, "archive_input_missing");
  assert.equal(submit.rejectedValue, "absent.md");
  assert.deepEqual([read.jobId, read.responsePath, read.responseText, read.responseTruncated], [jobId, responsePath, response, false]);
  assert.equal(read.status, "complete");
  assert.equal(read.responseAvailable, true);
  assert.equal(read.collectionStatus, "partial");
  assert.deepEqual(read.collectionRequiredMissing, ["source-links"]);
  assert.deepEqual(read.collectionOptionalMissing, ["artifact:optional"]);
  assert.deepEqual(cancel, { jobId, status: "complete", cancelled: false, completedAt: at });
  assert.equal(missingRead.code, "job_not_found");
  assert.equal(missingCancel.code, "job_not_found");
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await readdir(jobsDir), [`oracle-${jobId}`], "codemode must not spawn an external job");
});

for (const [signedIn, outcome] of [[true, "already_signed_in"], [false, "sign_in_required"]]) {
  test(`Pi codemode oracle_auth reports ${outcome} for managed ChatGPT`, { timeout: 30_000 }, async (t) => {
    const fixture = await codemodeFixture(t);
    const { root, agentDir } = fixture;
    const profileDir = join(root, "managed-profile");
    const port = 1;
    const browserPath = "/devtools/browser/fixture";
    const browserUrl = `ws://127.0.0.1:${port}${browserPath}`;
    const targetId = "sign-in-tab";
    const sessionId = "sign-in-session";
    // Model an already-running managed browser; neither a real browser nor a socket is opened.
    await mkdir(profileDir);
    await writeFile(join(profileDir, "DevToolsActivePort"), `${port}\n${browserPath}\n`);
    await writeFile(join(agentDir, "extensions", "oracle.json"), JSON.stringify({
      browser: { chatGptManagedProfileDir: profileDir, executablePath: join(root, "no-chrome") },
    }));

    t.mock.method(globalThis, "fetch", async (url, options) => {
      assert.equal(url.origin, `http://127.0.0.1:${port}`);
      if (url.pathname === "/json/version") return Response.json({ webSocketDebuggerUrl: browserUrl });
      if (url.pathname === "/json/new" && options?.method === "PUT") return Response.json({ id: targetId });
      if (url.pathname === `/json/close/${targetId}`) return Response.json({});
      assert.fail(`Unexpected browser request: ${url}`);
    });
    t.mock.method(globalThis, "WebSocket", function openFixtureSocket(url) {
      assert.equal(url, browserUrl);
      const socket = new EventTarget();
      socket.readyState = WebSocket.OPEN;
      let clock;
      socket.send = (payload) => {
        const { id, method, params, sessionId: targetSession } = JSON.parse(payload);
        let result;
        if (method === "Target.attachToTarget") {
          assert.equal(params.targetId, targetId);
          result = { sessionId };
        } else if (method === "Runtime.evaluate") {
          assert.equal(targetSession, sessionId);
          result = { result: { type: "boolean", value: signedIn } };
          if (!signedIn) {
            // Let the signed-out probe exhaust the sign-in wait without ten seconds of polling.
            const expiredAt = Date.now() + 60_000;
            clock = t.mock.method(Date, "now", () => expiredAt);
          }
        } else {
          assert.fail(`Unexpected CDP command: ${method}`);
        }
        socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id, result }) }));
      };
      socket.close = () => clock?.mock.restore();
      queueMicrotask(() => socket.dispatchEvent(new Event("open")));
      return socket;
    });

    const [auth] = await runCodemode(fixture, [["oracle_auth", { provider: "chatgpt" }]]);
    assert.equal(auth.outcome, outcome);
    assert.ok(!Object.hasOwn(auth, "refreshed"), "managed auth must not report a seed refresh");
    assert.ok(!Object.hasOwn(auth, "authSeedProfileDir"), "managed auth must not report a seed profile path");
  });
}
