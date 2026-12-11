#!/usr/bin/env node
// Opt-in CLI contract on a loopback fixture and a new Chrome profile only.
// AGENT_BROWSER_PATH=/absolute/path CHROME_BIN=/absolute/path node scripts/oracle-agent-browser-contract.mjs
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { agentBrowserSpawnOptions } from "../extensions/oracle/shared/agent-browser-env.mjs";
import { resolveAgentBrowserBinary, runCommand, closeAgentBrowserSession } from "../extensions/oracle/shared/process-helpers.mjs";
import { parseSnapshotEntries } from "../extensions/oracle/worker/artifact-heuristics.mjs";
import { batchInvocation, fillCommand, keepTabLiveCommand } from "../extensions/oracle/worker/agent-browser-helpers.mjs";
import { buildCookieSetArgs } from "../extensions/oracle/worker/auth-cookie-policy.mjs";

const chrome = process.env.CHROME_BIN || ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/chromium", "/usr/bin/google-chrome"].find(existsSync);
const binary = resolveAgentBrowserBinary();
if (!chrome || !existsSync(chrome) || (process.env.AGENT_BROWSER_PATH && !existsSync(process.env.AGENT_BROWSER_PATH))) {
  console.log("SKIP: supply an installed agent-browser and Chrome");
  process.exit(0);
}
const root = await mkdtemp(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "oabc-"));
const socket = join(root, "s");
const project = join(root, "project");
const profile = join(root, "profile");
const original = process.cwd();
const menuLabels = ["Add photos & files", "Web search", "Deep research"];
const server = createServer((req, res) => {
  res.setHeader("content-type", "text/html");
  if (req.url?.split("?", 1)[0] === "/background-menu") {
    res.end(`<title>Background menu fixture</title><div id="menu"></div><script>
      window.openMenu = () => {
        const menu = document.getElementById("menu");
        for (const label of ${JSON.stringify(menuLabels)}) {
          const row = document.createElement("button");
          menu.append(row);
          requestAnimationFrame(() => { row.textContent = label; });
        }
      };
    </script>`);
    return;
  }
  res.end(`<title>Oracle CLI fixture</title><p>Contract body string</p><textarea aria-label="Prompt"></textarea>
    <button data-testid="first" onclick="window.clicked=true">Copy</button><button data-testid="second">Copy</button>
    <input type="file"><a id="dl" download="probe.txt" href="data:text/plain,fixture">Download</a>`);
});
let sessions = [];
try {
  for (const path of [project, socket, join(root, ".agent-browser")]) await mkdir(path, { mode: 0o700 });
  await writeFile(join(project, "agent-browser.json"), '{"json":true}');
  await writeFile(join(root, ".agent-browser", "config.json"), '{"maxOutput":2,"json":true,"session":"wrong"}');
  Object.assign(process.env, { HOME: root, USERPROFILE: root, PI_ORACLE_STATE_DIR: join(root, "state"), AGENT_BROWSER_SOCKET_DIR: socket,
    AGENT_BROWSER_NAMESPACE: "", AGENT_BROWSER_CONFIG: join(project, "unreadable"), AGENT_BROWSER_ALLOWED_DOMAINS: "", AGENT_BROWSER_ENGINE: "firefox" });
  process.chdir(project);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  async function run(args, input, allowFailure = false) {
    const r = await runCommand(binary, args, { ...agentBrowserSpawnOptions(), input, allowFailure, timeoutMs: 20_000 });
    // JSON open/status results also contain the complete launch environment. Print
    // only the contract fields; never include credentials from proxy settings.
    let output = (r.stdout || r.stderr).slice(0, 320);
    if (args.includes("--json") && r.code === 0) {
      const { success, data } = JSON.parse(r.stdout);
      output = JSON.stringify({ success, targetId: data?.targetId, connected: data?.connected, tabs: data?.tabs?.map(({ active, targetId }) => ({ active, targetId })) });
    }
    console.log(`${args.join(" ")} -> [${r.code}] ${output}`);
    return r;
  }
  assert.match((await run(["--version"])).stdout, /agent-browser 0\.45\.0\b/);
  const launch = ["--session", "owner"];
  const connect = ["--session", "seed"];
  sessions = [launch, connect];
  const chromeArgs = "--disable-background-networking,--no-first-run,--disable-backgrounding-occluded-windows,--disable-renderer-backgrounding,--disable-background-timer-throttling";
  await run([...launch, "--profile", profile, "--headed", "--executable-path", chrome, "--args", chromeArgs, "--user-agent", "OracleContract", "open", url]);
  const endpoint = new URL((await run([...launch, "get", "cdp-url"])).stdout);
  await run([...connect, "connect", endpoint.href]);
  assert.ok(JSON.parse((await run([...connect, "--json", "open", url])).stdout).data.targetId);
  const pin = ["--cdp", `http://${endpoint.host}`, "--pin-tab"];
  const pinned = ["--session", "pinned", ...pin];
  sessions.push(pinned);
  const cmd = (...args) => run([...pinned, ...args]);
  const opened = JSON.parse((await cmd("--json", "open", url)).stdout).data.targetId;
  assert.ok(opened);
  assert.match((await run(["session", "list"])).stdout, /^\s*pinned\s*$/m);
  assert.equal(JSON.parse((await cmd("--json", "stream", "status")).stdout).data.connected, true);
  assert.equal((await cmd("get", "url")).stdout, url);
  assert.match((await cmd("get", "text", "body")).stdout, /Contract body string/);
  const snapshot = (await cmd("snapshot", "-i")).stdout;
  assert.match(snapshot, /hint="/);
  const entries = parseSnapshotEntries(snapshot);
  const prompt = entries.find((e) => e.kind === "textbox").ref;
  const evaluate = async (script) => JSON.parse((await run([...pinned, "eval", "--stdin"], script)).stdout);
  for (const text of ["--", "--verbose"]) {
    await run([...pinned, "batch"], JSON.stringify([fillCommand(prompt, text)]));
    assert.equal(await evaluate("document.querySelector('textarea').value"), text);
  }
  await cmd("click", entries.find((e) => e.label === "Copy").ref);
  assert.equal(await evaluate("window.clicked"), true);
  await cmd("press", "Escape");
  const path = join(root, "upload.txt");
  await writeFile(path, "fixture");
  await cmd("upload", "input[type=file]", path);
  assert.equal(await evaluate("document.querySelector('input').files[0].name"), "upload.txt");
  const png = join(root, "page.png");
  await cmd("screenshot", png);
  assert.ok((await stat(png)).size > 0);
  await cmd("reload");
  for (const value of ["-abc", "--json", "--"]) {
    const cookie = buildCookieSetArgs({ name: "fixture", value, domain: "127.0.0.1", path: "/", httpOnly: true, secure: true, sameSite: "Lax", expires: Math.floor(Date.now() / 1000) + 600 });
    const { args, input } = batchInvocation([cookie]);
    await run([...pinned, ...args], input);
    assert.equal((await cmd("cookies", "get")).stdout, `fixture=${value}`);
  }
  await cmd("cookies", "clear");
  assert.doesNotMatch((await cmd("cookies", "get")).stdout, /fixture=/);
  const refused = await run([...pinned, "download", "#dl", join(root, "never.txt")], undefined, true);
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr, /download is not supported over --cdp/);
  const tabs = JSON.parse((await cmd("--json", "tab", "list")).stdout).data.tabs;
  assert.ok(tabs.some((t) => t.active && t.targetId === opened));
  const closed = JSON.parse((await cmd("--json", "tab", "close")).stdout);
  assert.ok(closed.success && closed.data.targetId === opened);

  const menuUrl = `${url}background-menu`;
  // One observation window for both arms: rows are named within it under keep live and still unnamed at its end without.
  const observeMs = 3000;
  for (const keepLive of [false, true]) {
    const name = keepLive ? "live" : "control";
    const background = ["--session", name, ...pin];
    const foreground = ["--session", `${name}-foreground`, ...pin];
    sessions.push(background, foreground);
    const menuCmd = (...args) => run([...background, ...args]);
    const visibility = async (session) => JSON.parse((await run([...session, "eval", "document.visibilityState"])).stdout);
    const menuTab = JSON.parse((await menuCmd("--json", "open", "about:blank")).stdout).data.targetId;
    // Created second, the other session's tab is the one in front before the command runs.
    await run([...foreground, "open", "about:blank"]);
    assert.equal(await visibility(background), "hidden", "The menu tab must be in the background before the command");
    if (keepLive) {
      await menuCmd(...keepTabLiveCommand(menuTab));
      assert.equal(await visibility(foreground), "visible", "tab keep live must not bring its tab to the front");
    }
    // Navigated while in the background, as a job's tab is once another job's tab was created after it.
    assert.equal(JSON.parse((await menuCmd("--json", "open", menuUrl)).stdout).data.targetId, menuTab);

    async function menuRowLabels() {
      await menuCmd("eval", "window.openMenu()");
      const deadline = Date.now() + observeMs;
      let labels;
      do {
        // Frames arrive on the host clock; the background page's own timers may be throttled.
        await sleep(250);
        const snapshot = (await menuCmd("snapshot", "-i")).stdout;
        labels = parseSnapshotEntries(snapshot).filter(({ kind }) => kind === "button").map(({ label }) => label);
      } while (Date.now() < deadline && !(keepLive && labels.every(Boolean)));
      return labels;
    }

    if (!keepLive) {
      assert.deepEqual(await menuRowLabels(), menuLabels.map(() => undefined), "The background control menu rows must stay unnamed");
    } else {
      assert.deepEqual(await menuRowLabels(), menuLabels, "Kept-live background menu rows must have names");
      await menuCmd("open", `${menuUrl}?again=1`);
      assert.deepEqual(await menuRowLabels(), menuLabels, "Kept-live background menu rows must still have names after navigation");
    }
    assert.equal(await visibility(foreground), "visible", "The other pinned tab must stay visible");
  }
} catch (error) {
  if (sessions.length || error.code !== "ENOENT" || error.path !== binary) throw error;
  console.log("SKIP: agent-browser not installed");
} finally {
  try {
    for (const args of sessions.reverse()) {
      const closed = await closeAgentBrowserSession(binary, args, args[1], { timeoutMs: 10_000 });
      console.log(`${args.join(" ")} close -> ${closed ? "closed" : "absent"}`);
    }
    // The CLI acknowledges close before Chrome finishes releasing the profile.
    for (let i = 0; i < 50 && existsSync(join(profile, "SingletonLock")); i++) await sleep(100);
  } finally {
    server.close();
    process.chdir(original);
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
}
