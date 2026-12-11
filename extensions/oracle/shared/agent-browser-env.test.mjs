import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, realpath, rm, stat, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { agentBrowserSpawnOptions } from "./agent-browser-env.mjs";
import { createAgentBrowserRunner } from "../worker/agent-browser-helpers.mjs";

test("driver ignores project, routing, policy and output settings; honors only trusted launch settings", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "oracle-driver-env-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const project = join(home, "project");
  const state = join(home, "state");
  const user = join(home, ".agent-browser", "config.json");
  await mkdir(join(home, ".agent-browser"));
  await mkdir(project);
  await writeFile(join(project, "agent-browser.json"), '{"json":true}');
  await writeFile(user, JSON.stringify({ proxy: "http://p", executablePath: "/trusted", session: "foreign", engine: "firefox", caCert: "ca.pem", json: true, allowedDomains: [] }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, PI_ORACLE_STATE_DIR: state, AGENT_BROWSER_SESSION: "foreign", AGENT_BROWSER_ENGINE: "firefox", AGENT_BROWSER_ALLOWED_DOMAINS: "", AGENT_BROWSER_MAX_OUTPUT: "8", AGENT_BROWSER_CONFIG: join(project, "agent-browser.json"), AGENT_BROWSER_SOCKET_DIR: join(home, "sockets") };
  const runner = createAgentBrowserRunner({ binary: process.execPath, baseArgs: () => [], connectionCheckEnabled: () => false, shuttingDown: () => false });
  const read = async () => JSON.parse((await runner.run(["-e", `
    const fs = require('node:fs'), env = process.env;
    console.log(JSON.stringify({ cwd: process.cwd(), project: fs.existsSync('agent-browser.json'), config: env.AGENT_BROWSER_CONFIG,
      socket: env.AGENT_BROWSER_SOCKET_DIR, maxOutput: env.AGENT_BROWSER_MAX_OUTPUT, session: env.AGENT_BROWSER_SESSION,
      engine: env.AGENT_BROWSER_ENGINE, domains: env.AGENT_BROWSER_ALLOWED_DOMAINS, web: env.AGENT_BROWSER_NO_WEBMCP }));
  `], { env })).stdout);
  const previous = process.cwd();
  process.chdir(project);
  let observed;
  try { observed = await read(); } finally { process.chdir(previous); }
  assert.equal(observed.project, false);
  assert.equal(observed.cwd, await realpath(join(state, "agent-browser")));
  assert.equal(observed.socket, env.AGENT_BROWSER_SOCKET_DIR);
  for (const key of ["maxOutput", "session", "engine", "domains"]) assert.equal(observed[key], undefined, key);
  assert.equal(observed.web, "1");
  assert.deepEqual(JSON.parse(await readFile(observed.config)), { proxy: "http://p", executablePath: "/trusted" });
  if (process.platform !== "win32") {
    assert.equal((await stat(observed.cwd)).mode & 0o777, 0o700);
    assert.equal((await stat(observed.config)).mode & 0o777, 0o600);
  }
  await writeFile(user, "{");
  assert.deepEqual(JSON.parse(await readFile((await read()).config)), {});
  await rm(user);
  assert.deepEqual(JSON.parse(await readFile((await read()).config)), {});
  if (process.platform !== "win32") {
    await rm(observed.cwd, { recursive: true });
    await symlink(project, observed.cwd);
    await assert.rejects(read, /private directory/);
  }
});

test("driver never receives a relative socket directory its private working directory would reinterpret", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "oracle-driver-socket-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, PI_ORACLE_STATE_DIR: join(home, "state"),
    AGENT_BROWSER_SOCKET_DIR: "sockets", XDG_RUNTIME_DIR: "run" };
  const runner = createAgentBrowserRunner({ binary: process.execPath, baseArgs: () => [], connectionCheckEnabled: () => false, shuttingDown: () => false });
  const observed = JSON.parse((await runner.run(["-e",
    "console.log(JSON.stringify({ socket: process.env.AGENT_BROWSER_SOCKET_DIR ?? null, runtime: process.env.XDG_RUNTIME_DIR ?? null }))",
  ], { env })).stdout);
  assert.deepEqual(observed, { socket: null, runtime: null });
});

test("mixed-case Windows spellings keep trusted launch settings without bypassing isolation", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "oracle-driver-case-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const socket = join(home, "sockets");
  const { env } = agentBrowserSpawnOptions({
    HOME: home, USERPROFILE: home, PI_ORACLE_STATE_DIR: join(home, "state"),
    agent_browser_proxy: "http://proxy.test", Agent_Browser_Socket_Dir: socket,
    Agent_Browser_Session: "foreign", agent_browser_no_webmcp: "0",
    Xdg_Runtime_Dir: "relative-runtime",
  });
  assert.equal(env.agent_browser_proxy, "http://proxy.test");
  assert.equal(env.Agent_Browser_Socket_Dir, socket);
  assert.equal(env.Agent_Browser_Session, undefined);
  assert.equal(env.agent_browser_no_webmcp, undefined);
  assert.equal(env.AGENT_BROWSER_NO_WEBMCP, "1");
  assert.equal(env.Xdg_Runtime_Dir, undefined);
  assert.equal(agentBrowserSpawnOptions({
    HOME: home, USERPROFILE: home, PI_ORACLE_STATE_DIR: join(home, "state"), Agent_Browser_Socket_Dir: "relative-sockets",
  }).env.Agent_Browser_Socket_Dir, undefined);
});
