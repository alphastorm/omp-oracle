import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sweetCookieSafeStoragePasswordScrubbedEnv } from "./browser-profile-helpers.mjs";
import { getOracleStateDir } from "./state-path-helpers.mjs";

const emptyConfig = fileURLToPath(new URL("./agent-browser.json", import.meta.url));
const allowedEnv = new Set(["AGENT_BROWSER_PATH", "AGENT_BROWSER_SOCKET_DIR", "AGENT_BROWSER_NAMESPACE",
  "AGENT_BROWSER_PROXY", "AGENT_BROWSER_PROXY_BYPASS", "AGENT_BROWSER_EXECUTABLE_PATH"]);
// --ca-cert cannot be combined with the persistent --profile used by auth bootstrap.
// OS trust and conventional proxy/CA environment settings are untouched.
const allowedConfig = ["proxy", "proxyBypass", "executablePath"];

/** @type {{ key: string; path: string } | undefined} */
let cached;

/** @param {string} userPath @param {string} cwd */
function trustedConfig(userPath, cwd) {
  let raw;
  let key;
  try {
    const stat = statSync(userPath);
    key = `${userPath}\0${cwd}\0${stat.ino}:${stat.ctimeMs}:${stat.size}`;
    if (key === cached?.key && (cached.path === emptyConfig || lstatSync(cached.path, { throwIfNoEntry: false })?.isFile())) return cached.path;
    raw = JSON.parse(readFileSync(userPath, "utf8"));
  } catch { return emptyConfig; }
  const entries = allowedConfig.flatMap((k) => typeof raw?.[k] === "string" && raw[k] ? [[k, raw[k]]] : []);
  let path = emptyConfig;
  if (entries.length) {
    const bytes = JSON.stringify(Object.fromEntries(entries));
    // Different home configurations can share an Oracle state root. A child must
    // still read the exact configuration its spawning process chose.
    path = join(cwd, `config-${createHash("sha256").update(bytes).digest("hex")}.json`);
    const temp = join(cwd, `.config-${randomUUID()}.tmp`);
    try {
      writeFileSync(temp, bytes, { flag: "wx", mode: 0o600 });
      renameSync(temp, path);
    } finally { rmSync(temp, { force: true }); }
  }
  cached = { key, path };
  return path;
}

/** Every driver invocation, including --version and cleanup, uses these options.
 * @param {NodeJS.ProcessEnv} [baseEnv] */
export function agentBrowserSpawnOptions(baseEnv = process.env) {
  const cwd = resolve(getOracleStateDir(baseEnv), "agent-browser");
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const dir = lstatSync(cwd);
  if (!dir.isDirectory() || (process.getuid && (dir.uid !== process.getuid() || (dir.mode & 0o077) !== 0))) {
    throw new Error(`Oracle needs an owned private directory for agent-browser isolation: ${cwd}`);
  }
  const home = (process.platform === "win32" ? baseEnv.USERPROFILE : baseEnv.HOME) || homedir();
  const env = sweetCookieSafeStoragePasswordScrubbedEnv(baseEnv);
  // The driver runs from the private directory, so a relative socket directory would name a different
  // place for it than for Oracle's own sidecar cleanup (resolveAgentBrowserSocketDir ignores them too).
  for (const key of Object.keys(env)) {
    const name = key.toUpperCase();
    if ((name.startsWith("AGENT_BROWSER_") && !allowedEnv.has(name)) ||
        ((name === "AGENT_BROWSER_SOCKET_DIR" || name === "XDG_RUNTIME_DIR") && env[key] && !isAbsolute(env[key]))) {
      delete env[key];
    }
  }
  env.AGENT_BROWSER_CONFIG = trustedConfig(join(home, ".agent-browser", "config.json"), cwd);
  env.AGENT_BROWSER_NO_WEBMCP = "1";
  env.AGENT_BROWSER_NO_VERSION_CHECK = "1";
  return { cwd, env };
}
