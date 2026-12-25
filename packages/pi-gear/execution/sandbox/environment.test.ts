import assert from "node:assert/strict";
import test from "node:test";
import { commandEnvironment } from "./environment.ts";

test("commandEnvironment retains safe runtime vars and strips secrets and shell hooks", () => {
  const baseEnv: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin",
    HOME: "/Users/test",
    ANTHROPIC_API_KEY: "sk-ant-secret",
    GITHUB_TOKEN: "ghp_secret",
    BASH_ENV: "/tmp/evil.sh",
    DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
  };
  const result = commandEnvironment(
    { TMPDIR: "/tmp/scratch", CUSTOM_API_KEY: "override-secret", SAFE_VAR: "ok" },
    baseEnv,
  );

  assert.equal(result.PATH, "/usr/bin:/bin");
  assert.equal(result.HOME, "/Users/test");
  assert.equal(result.TMPDIR, "/tmp/scratch");
  assert.equal(result.SAFE_VAR, "ok");
  assert.equal(result.ANTHROPIC_API_KEY, undefined);
  assert.equal(result.GITHUB_TOKEN, undefined);
  assert.equal(result.BASH_ENV, undefined);
  assert.equal(result.DYLD_INSERT_LIBRARIES, undefined);
  assert.equal(result.CUSTOM_API_KEY, undefined);
});
