// Purpose: Keep the Oh My Pi marketplace on the newest release.
// Responsibilities: The catalog's one plugin is this package, and it installs the newest release recorded in the evidence
//   ledger, from that release's tag.
// Scope: Static checks of .omp-plugin/marketplace.json; no network. Installing from the public catalog is a step of the
//   release sequence in docs/RELEASE.md.
// Usage: pnpm run test:oracle-helpers (part of pnpm run verify:oracle).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("the marketplace installs the newest recorded release of this package", () => {
  const { plugins } = JSON.parse(read(".omp-plugin/marketplace.json"));
  const newestRelease = /^#### (\d+\.\d+\.\d+) \(/mu.exec(read("docs/RELEASE.md"))?.[1];
  assert.deepEqual(
    plugins.map(({ name, version, source }) => [name, version, source.ref]),
    [[JSON.parse(read("package.json")).name, newestRelease, `v${newestRelease}`]],
    "set the catalog's version and ref in the commit that records a release",
  );
});
