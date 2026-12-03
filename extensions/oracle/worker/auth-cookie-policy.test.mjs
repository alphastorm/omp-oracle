import assert from "node:assert/strict";
import test from "node:test";
import { buildCookieSetArgs } from "./auth-cookie-policy.mjs";

test("cookie attributes use canonical flags without discarding dash-prefixed values", () => {
  assert.deepEqual(buildCookieSetArgs({ name: "session", value: "-abc", domain: "localhost", path: "/", httpOnly: true, secure: true, sameSite: "Strict", expires: 123 }), [
    "cookies", "set", "session", "-abc", "--domain", "localhost", "--path", "/", "--http-only", "--secure", "--same-site", "Strict", "--expires", "123",
  ]);
});

test("a reserved cookie field cannot select the driver's file-import mode", () => {
  assert.throws(() => buildCookieSetArgs({ name: "_account", value: "--curl", domain: "localhost", path: "/" }), {
    message: "Unsupported cookie _account: the driver reserves one of its fields for file import.",
  });
});
