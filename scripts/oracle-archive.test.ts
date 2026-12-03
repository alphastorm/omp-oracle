import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

function incompressibleBytes(bytes: number, seed: string): Buffer {
  const result = Buffer.allocUnsafe(bytes);
  for (let offset = 0; offset < bytes; offset += 32) {
    createHash("sha256").update(`oracle-archive-fixture-${seed}-${offset}`).digest().copy(result, offset);
  }
  return result;
}

test("whole-repo pruning uses fast probes without dropping a boundary-fitting directory", { skip: process.platform === "win32", timeout: 30_000 }, async (t) => {
  const located = spawnSync("/bin/sh", ["-c", "command -v zstd"], { encoding: "utf8" });
  if (located.status !== 0) { t.skip("zstd is not installed"); return; }
  const realZstd = located.stdout.trim();
  const root = await mkdtemp(join(tmpdir(), "oracle-archive-probe-"));
  const cwd = join(root, "project");
  const log = join(root, "levels.jsonl");
  const wrapper = join(root, "zstd-wrapper");
  await mkdir(cwd, { mode: 0o700 });
  Object.assign(process.env, { PI_ORACLE_JOBS_DIR: join(root, "jobs"), PI_ORACLE_STATE_DIR: join(root, "state"),
    PI_CODING_AGENT_DIR: join(root, "agent"), AGENT_BROWSER_PATH: join(root, "unused-browser") });
  const oldZstd = process.env.PI_ORACLE_TEST_ZSTD_BIN;
  t.after(async () => {
    if (oldZstd === undefined) delete process.env.PI_ORACLE_TEST_ZSTD_BIN; else process.env.PI_ORACLE_TEST_ZSTD_BIN = oldZstd;
    await rm(root, { recursive: true, force: true });
  });
  // jobs.ts captures its state roots at load time; this boundary intentionally needs a dynamic import.
  const { createArchiveForTesting } = await import("../extensions/oracle/lib/archive.ts");
  for (const [path, bytes] of [["pkg1/dist/payload.bin", 300 * 1024], ["pkg2/build/payload.bin", 200 * 1024], ["pkg3/out/payload.bin", 100 * 1024]] as const) {
    const fullPath = join(cwd, path);
    await mkdir(dirname(fullPath), { recursive: true, mode: 0o700 });
    await writeFile(fullPath, incompressibleBytes(bytes, path), { mode: 0o600 });
    await utimes(fullPath, 1_700_000_000, 1_700_000_000);
  }
  await mkdir(join(cwd, "src"), { mode: 0o700 });
  await writeFile(join(cwd, "src/main.ts"), "export const answer = 42;\n", { mode: 0o600 });
  await utimes(join(cwd, "src/main.ts"), 1_700_000_000, 1_700_000_000);
  const baseline = await createArchiveForTesting(cwd, ["pkg3/out/payload.bin", "src/main.ts"], join(root, "baseline.tar.zst"), { maxBytes: 10_000_000, archiveFormat: "tar.zst" });
  await writeFile(wrapper, `#!${process.execPath}\nconst { appendFileSync } = require("node:fs");\nconst { spawnSync } = require("node:child_process");\nconst args = process.argv.slice(2);\nappendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");\nconst result = spawnSync(${JSON.stringify(realZstd)}, args, { stdio: "inherit" });\nprocess.exit(result.status ?? 1);\n`, { mode: 0o700 });
  await chmod(wrapper, 0o700);
  process.env.PI_ORACLE_TEST_ZSTD_BIN = wrapper;
  const archivePath = join(root, "context.tar.zst");
  const result = await createArchiveForTesting(cwd, ["."], archivePath, { maxBytes: baseline.archiveBytes, archiveFormat: "tar.zst" });
  assert.deepEqual(result.autoPrunedPrefixes.map((entry) => entry.relativePath), ["pkg1/dist", "pkg2/build"]);
  assert.ok(result.archiveBytes <= baseline.archiveBytes);
  assert.equal(result.archiveBytes, (await stat(archivePath)).size);
  assert.ok(result.initialArchiveBytes! > baseline.archiveBytes);
  assert.ok(result.includedEntries.includes("pkg3/out/payload.bin"));
  const invocations = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as string[]);
  assert.ok(invocations.filter((args) => args.includes("-19")).length <= 2, "only the initial and boundary-exact builds use -19");
  assert.ok(invocations.some((args) => args.includes("-3")), "pruning must use fast -3 probes");
  const probes = invocations.filter((args) => args.includes("-3")).map((args) => args[args.indexOf("-o") + 1]);
  assert.ok(probes.every((path) => path !== archivePath && dirname(path) !== dirname(archivePath)), "probe files live beside the temporary list, not the final archive");
});

test("archive cancellation prevents a compressor from starting and reaps a running compressor", { skip: process.platform === "win32", timeout: 8_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-archive-cancel-"));
  const temp = join(root, "temp");
  const pidFile = join(root, "pid");
  const archive = join(root, "context.tar.zst");
  const fakeZstd = join(root, "zstd");
  const previous = { TMPDIR: process.env.TMPDIR, PI_ORACLE_TEST_ZSTD_BIN: process.env.PI_ORACLE_TEST_ZSTD_BIN };
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(temp);
  await writeFile(join(root, "context.txt"), "fixture context\n");
  await writeFile(fakeZstd, `#!${process.execPath}
const { writeFileSync } = require("node:fs");
const output = process.argv[process.argv.indexOf("-o") + 1];
process.on("SIGTERM", () => {});
process.stdin.resume();
writeFileSync(output, "partial archive");
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setTimeout(() => process.exit(0), 3200);
`, { mode: 0o700 });
  process.env.TMPDIR = temp;
  process.env.PI_ORACLE_TEST_ZSTD_BIN = fakeZstd;
  const { createArchiveForTesting } = await import("../extensions/oracle/lib/archive.ts");

  await t.test("already aborted", async () => {
    await assert.rejects(createArchiveForTesting(root, ["context.txt"], archive, { signal: AbortSignal.abort() }), { name: "AbortError" });
    await assert.rejects(stat(pidFile), { code: "ENOENT" });
    await assert.rejects(stat(archive), { code: "ENOENT" });
    assert.deepEqual(await readdir(temp), []);
  });

  await t.test("aborted during compression", async () => {
    await rm(pidFile, { force: true });
    const controller = new AbortController();
    const building = createArchiveForTesting(root, ["context.txt"], archive, { signal: controller.signal });
    const rejected = assert.rejects(building, { name: "AbortError" });
    try {
      let pid = 0;
      for (let i = 0; i < 100 && !pid; i++) {
        pid = Number(await readFile(pidFile, "utf8").catch((error) => {
          if (error.code !== "ENOENT") throw error;
          return "";
        }));
        if (!pid) await sleep(10);
      }
      assert.ok(pid, "the slow compressor must have started");
      controller.abort();
      await rejected;
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      await assert.rejects(stat(archive), { code: "ENOENT" });
      assert.deepEqual(await readdir(temp), []);
    } finally {
      controller.abort();
      await rejected;
    }
  });
});

async function projectFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "oracle-archive-rules-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "project");
  await mkdir(cwd);
  const put = async (path: string, content = "fixture") => {
    await mkdir(dirname(join(cwd, path)), { recursive: true });
    await writeFile(join(cwd, path), content);
  };
  const git = (dir: string, ...args: string[]) => execFileSync("git", [
    "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgSign=false",
    "-c", "core.hooksPath=/dev/null", "-c", "protocol.file.allow=always", "-C", dir, ...args,
  ], { stdio: "pipe" });
  const { resolveExpandedArchiveEntries: expand } = await import("../extensions/oracle/lib/archive.ts");
  return { cwd, root, put, git, expand };
}

test("directory expansion uses Git's index and nested ignore rules; named paths override ignores", async (t) => {
  const { cwd, root, put, git, expand } = await projectFixture(t);
  git(cwd, "init", "-q");
  await put(".gitignore", "generated/\n*.local\n");
  await put("src/.gitignore", "*.bin\n!keep.bin\n");
  for (const name of ["generated/work", "generated/secret.key", "notes.local", "tracked.local", "removed",
    "src/skip.bin", "src/keep.bin", "src/live.txt", "src/node_modules/pkg/index.js"]) await put(name);
  git(cwd, "add", "-f", "tracked.local", "removed");
  await rm(join(cwd, "removed"));
  // Neither an inherited index nor a worktree fsmonitor command may change what is selected.
  const marker = join(root, "fsmonitor-ran");
  const monitor = join(root, "monitor");
  await writeFile(monitor, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o700 });
  git(cwd, "config", "core.fsmonitor", monitor);
  const old = process.env.GIT_DIR;
  process.env.GIT_DIR = join(root, "not-the-repo");
  t.after(() => { if (old === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = old; });
  assert.deepEqual(await expand(cwd, ["."]), [".gitignore", "src/.gitignore", "src/keep.bin", "src/live.txt", "tracked.local"]);
  assert.deepEqual(await expand(cwd, ["src"]), ["src/.gitignore", "src/keep.bin", "src/live.txt"]);
  assert.deepEqual(await expand(cwd, ["generated", "notes.local"]), ["generated/work", "notes.local"]);
  await assert.rejects(stat(marker), { code: "ENOENT" });
});

test("nested repositories use their own ignores in Git and non-Git projects", async (t) => {
  const { cwd, put, git, expand } = await projectFixture(t);
  await put("outer.txt");
  await put("vendor/sub/.gitignore", "ignored.bin\n");
  await put("vendor/sub/src.txt");
  await put("vendor/sub/ignored.bin");
  const nested = join(cwd, "vendor/sub");
  git(nested, "init", "-q");
  const expected = ["outer.txt", "vendor/sub/.gitignore", "vendor/sub/src.txt"];
  assert.deepEqual(await expand(cwd, ["."]), expected);
  git(cwd, "init", "-q");
  assert.deepEqual(await expand(cwd, ["."]), expected);
});

test("initialized submodules use their index; uninitialized gitlinks add no entries", async (t) => {
  const { cwd, root, git, expand } = await projectFixture(t);
  const origin = join(root, "origin");
  await mkdir(origin);
  git(origin, "init", "-q");
  await writeFile(join(origin, ".gitignore"), "ignored.bin\n");
  await writeFile(join(origin, "kept.txt"), "tracked");
  git(origin, "add", ".");
  git(origin, "commit", "-qm", "fixture");
  git(cwd, "init", "-q");
  git(cwd, "submodule", "add", "-q", origin, "deps/mod");
  git(cwd, "commit", "-qm", "fixture");
  await writeFile(join(cwd, "deps/mod/ignored.bin"), "private");
  assert.deepEqual(await expand(cwd, ["."]), [".gitmodules", "deps/mod/.gitignore", "deps/mod/kept.txt"]);
  const clone = join(root, "without-submodule");
  git(root, "clone", "-q", "--no-recurse-submodules", cwd, clone);
  assert.deepEqual(await expand(clone, ["."]), [".gitmodules"]);
});

test("Git index paths do not traverse directories replaced by symlinks", { skip: process.platform === "win32" }, async (t) => {
  const { cwd, root, git, put, expand } = await projectFixture(t);
  git(cwd, "init", "-q");
  await put("docs/notes.txt");
  git(cwd, "add", "docs");
  await rm(join(cwd, "docs"), { recursive: true });
  await writeFile(join(root, "notes.txt"), "not project content");
  await symlink(root, join(cwd, "docs"));
  assert.deepEqual(await expand(cwd, ["."]), ["docs"]);
});

test("aborting an in-flight Git listing reaps the child and leaves no archive", { skip: process.platform === "win32", timeout: 8_000 }, async (t) => {
  const { cwd, root, git, put } = await projectFixture(t);
  git(cwd, "init", "-q");
  await put("kept.txt");
  const pidFile = join(root, "git-pid");
  const finished = join(root, "git-finished");
  const archive = join(root, "context.tar.gz");
  await writeFile(join(root, "git"), `#!${process.execPath}
const { writeFileSync } = require("node:fs");
if (!process.argv.includes("ls-files")) process.exit(1);
process.on("SIGTERM", () => {});
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setTimeout(() => {
  writeFileSync(${JSON.stringify(finished)}, "");
  process.stdout.write("kept.txt\\0");
}, 2000);
`, { mode: 0o700 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${root}${delimiter}${oldPath ?? ""}`;
  t.after(() => { if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath; });
  const { createArchive } = await import("../extensions/oracle/lib/archive.ts");
  const controller = new AbortController();
  const reason = new Error("stop during Git listing");
  const rejected = assert.rejects(createArchive(cwd, ["."], archive, undefined, "tar.gz", { signal: controller.signal }),
    (error) => error === reason);
  void rejected.catch(() => undefined);
  let pid = 0;
  try {
    for (let i = 0; i < 200 && !pid; i++) {
      pid = Number(await readFile(pidFile, "utf8").catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return "";
      }));
      if (!pid) await sleep(10);
    }
    assert.ok(pid, "the slow Git listing must have started");
    controller.abort(reason);
    await rejected;
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    pid = 0;
    await assert.rejects(stat(finished), { code: "ENOENT" });
    await assert.rejects(stat(archive), { code: "ENOENT" });
  } finally {
    controller.abort(reason);
    if (pid) {
      try { process.kill(pid, "SIGKILL"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
    await rejected;
  }
});

test("an aborted Git listing does not fall back to archiving ignored files", async (t) => {
  const { cwd, root, git, put } = await projectFixture(t);
  git(cwd, "init", "-q");
  await put("kept.txt");
  const { createArchiveForTesting } = await import("../extensions/oracle/lib/archive.ts");
  const error = new Error("stop before listing");
  await assert.rejects(createArchiveForTesting(cwd, ["."], join(root, "out.tar.gz"), {
    archiveFormat: "tar.gz", signal: AbortSignal.abort(error),
  }), (reason) => reason === error);
});

test("file-name exclusions ignore letter case while env templates in any case survive", async (t) => {
  const { cwd, git, put, expand } = await projectFixture(t);
  git(cwd, "init", "-q");
  for (const file of ["a.jks", "b.keystore", "SAMPLE.JKS", "login.keychain-db", "Legacy.Keychain", "legacy.KEY", "ID_RSA", ".NPMRC",
    ".ENV", ".Env.Local", ".env.defaults", ".ENV.EXAMPLE", "notes.md"]) await put(file);
  git(cwd, "add", "-f", ".");
  assert.deepEqual(await expand(cwd, ["."]), [".ENV.EXAMPLE", ".env.defaults", "notes.md"]);
  assert.deepEqual(await expand(cwd, ["a.jks", ".Env.Local", "SAMPLE.JKS"]), [".Env.Local", "SAMPLE.JKS", "a.jks"]);
});

test("Grok's compressed upload ceiling uses decimal megabytes", async () => {
  const { resolveOracleProviderArchivePlan } = await import("../extensions/oracle/lib/provider-capabilities.ts");
  assert.equal(resolveOracleProviderArchivePlan("grok").maxArchiveBytes, 150_000_000);
});

test("named relative and absolute file links extract as regular files containing their target", { skip: process.platform === "win32" }, async (t) => {
  const { cwd, root, git, put } = await projectFixture(t);
  git(cwd, "init", "-q");
  await put("pkg/notes.md", "the requested notes\n");
  await put("pkg/name\\with-backslash", "literal name");
  await symlink("pkg/notes.md", join(cwd, "relative.md"));
  await symlink(join(cwd, "pkg/notes.md"), join(cwd, "absolute.md"));
  const { createArchiveForTesting } = await import("../extensions/oracle/lib/archive.ts");
  const archive = join(root, "context.tar.gz");
  const extracted = join(root, "extracted");
  await mkdir(extracted);
  await createArchiveForTesting(cwd, ["relative.md", "absolute.md", "pkg/name\\with-backslash"], archive, { archiveFormat: "tar.gz" });
  execFileSync("tar", ["-xf", archive, "-C", extracted]);
  for (const file of ["absolute.md", "relative.md"]) {
    assert.ok((await lstat(join(extracted, file))).isFile());
    assert.equal(await readFile(join(extracted, file), "utf8"), "the requested notes\n");
  }
  assert.equal(await readFile(join(extracted, "pkg/name\\with-backslash"), "utf8"), "literal name");
});

test("named directory links expand under their own name without dereferencing inner links", { skip: process.platform === "win32" }, async (t) => {
  const { cwd, root, git, put } = await projectFixture(t);
  git(cwd, "init", "-q");
  await put("pkg/.gitignore", "private.txt\n");
  await put("pkg/notes.md", "notes");
  await put("pkg/private.txt");
  await put("pkg/.env.local");
  await symlink("private.txt", join(cwd, "pkg/inner"));
  await symlink("pkg", join(cwd, "alias"));
  const { createArchiveForTesting } = await import("../extensions/oracle/lib/archive.ts");
  for (const selection of [["alias"], [".", "alias"]]) {
    const archive = join(root, "dir.tar.gz");
    const extracted = join(root, `extracted-${selection.length}`);
    await mkdir(extracted);
    const { includedEntries } = await createArchiveForTesting(cwd, selection, archive, { archiveFormat: "tar.gz" });
    assert.deepEqual(includedEntries.filter((p) => p === "alias" || p.startsWith("alias/")), ["alias/.gitignore", "alias/inner", "alias/notes.md"]);
    execFileSync("tar", ["-xf", archive, "-C", extracted]);
    assert.ok((await lstat(join(extracted, "alias"))).isDirectory());
    assert.equal(await readFile(join(extracted, "alias/notes.md"), "utf8"), "notes");
    assert.equal(await readlink(join(extracted, "alias/inner")), "private.txt");
    await assert.rejects(lstat(join(extracted, "alias/private.txt")), { code: "ENOENT" });
  }
});

test("replacing a named directory link during packing rejects the archive", { skip: process.platform === "win32" }, async (t) => {
  const { cwd, root, put } = await projectFixture(t);
  await put("first/notes.md", "first");
  await put("second/notes.md", "second");
  const link = join(cwd, "alias");
  await symlink("first", link);
  const wrapper = join(root, "retarget-then-tar");
  await writeFile(wrapper, `#!${process.execPath}\nconst fs = require("node:fs"); const link = ${JSON.stringify(link)};\nfs.unlinkSync(link); fs.symlinkSync("second", link);\nprocess.exit(require("node:child_process").spawnSync("tar", process.argv.slice(2), { stdio: "inherit" }).status ?? 1);\n`, { mode: 0o700 });
  const old = process.env.PI_ORACLE_TEST_TAR_BIN;
  process.env.PI_ORACLE_TEST_TAR_BIN = wrapper;
  t.after(() => { if (old === undefined) delete process.env.PI_ORACLE_TEST_TAR_BIN; else process.env.PI_ORACLE_TEST_TAR_BIN = old; });
  const { createArchiveForTesting } = await import("../extensions/oracle/lib/archive.ts");
  await assert.rejects(createArchiveForTesting(cwd, ["alias"], join(root, "fixture.tar.gz"), { archiveFormat: "tar.gz" }),
    /Archive input symlink changed during archiving: alias/);
});

test("archive tar never inherits TAR_OPTIONS", { skip: process.platform === "win32" }, async (t) => {
  const { cwd, root, put } = await projectFixture(t);
  await put("kept.txt");
  const seen = join(root, "tar-env.json");
  const wrapper = join(root, "record-env-then-tar");
  await writeFile(wrapper, `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ options: process.env.TAR_OPTIONS ?? null }));\nprocess.exit(require("node:child_process").spawnSync("tar", process.argv.slice(2), { stdio: "inherit" }).status ?? 1);\n`, { mode: 0o700 });
  const old = { PI_ORACLE_TEST_TAR_BIN: process.env.PI_ORACLE_TEST_TAR_BIN, TAR_OPTIONS: process.env.TAR_OPTIONS };
  Object.assign(process.env, { PI_ORACLE_TEST_TAR_BIN: wrapper, TAR_OPTIONS: "--dereference" });
  t.after(() => {
    for (const [key, value] of Object.entries(old)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });
  const { createArchiveForTesting } = await import("../extensions/oracle/lib/archive.ts");
  await createArchiveForTesting(cwd, ["kept.txt"], join(root, "fixture.tar.gz"), { archiveFormat: "tar.gz" });
  assert.deepEqual(JSON.parse(await readFile(seen, "utf8")), { options: null });
});

test("a repository at the home directory never selects files for a project below it", async (t) => {
  const { cwd, root, put, git, expand } = await projectFixture(t);
  // A dotfiles-style home repository that ignores everything would otherwise empty the selection.
  git(root, "init", "-q");
  await writeFile(join(root, ".gitignore"), "*\n");
  await put("notes.md");
  const old = process.env.HOME;
  process.env.HOME = root;
  t.after(() => { if (old === undefined) delete process.env.HOME; else process.env.HOME = old; });
  assert.deepEqual(await expand(cwd, ["."]), ["notes.md"]);
});

test("a named file link's zstd archive force-kills a compressor that ignores SIGTERM", { skip: process.platform === "win32", timeout: 8_000 }, async (t) => {
  const { cwd, root, put } = await projectFixture(t);
  await put("notes.md", "notes\n");
  await symlink("notes.md", join(cwd, "link.md"));
  const pidFile = join(root, "zstd-pid");
  const fakeZstd = join(root, "zstd");
  // Readiness is published only after the SIGTERM handler is installed and a partial archive exists.
  await writeFile(fakeZstd, `#!${process.execPath}
const { writeFileSync } = require("node:fs");
process.on("SIGTERM", () => {});
process.stdin.resume();
writeFileSync(process.argv[process.argv.indexOf("-o") + 1], "partial archive");
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`, { mode: 0o700 });
  const old = process.env.PI_ORACLE_TEST_ZSTD_BIN;
  process.env.PI_ORACLE_TEST_ZSTD_BIN = fakeZstd;
  t.after(() => { if (old === undefined) delete process.env.PI_ORACLE_TEST_ZSTD_BIN; else process.env.PI_ORACLE_TEST_ZSTD_BIN = old; });
  const { createArchiveForTesting } = await import("../extensions/oracle/lib/archive.ts");
  const archive = join(root, "context.tar.zst");
  const controller = new AbortController();
  const rejected = assert.rejects(createArchiveForTesting(cwd, ["link.md"], archive, { signal: controller.signal, archiveFormat: "tar.zst" }),
    { name: "AbortError" });
  void rejected.catch(() => undefined);
  let pid = 0;
  try {
    for (let i = 0; i < 200 && !pid; i++) {
      pid = Number(await readFile(pidFile, "utf8").catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return "";
      }));
      if (!pid) await sleep(10);
    }
    assert.ok(pid, "the compressor must have started");
    controller.abort();
    await rejected;
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    pid = 0;
    await assert.rejects(stat(archive), { code: "ENOENT" });
  } finally {
    controller.abort();
    if (pid) {
      try { process.kill(pid, "SIGKILL"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
    await rejected;
  }
});
