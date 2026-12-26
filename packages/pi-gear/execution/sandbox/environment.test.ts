import assert from "node:assert/strict";
import test from "node:test";
import { commandEnvironment, commandShell } from "./environment.ts";

test("commandEnvironment retains safe runtime vars and strips secrets and shell hooks", () => {
  const baseEnv: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin",
    HOME: "/Users/test",
    SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
    ANTHROPIC_API_KEY: "sk-ant-secret",
    GITHUB_TOKEN: "ghp_secret",
    BASH_ENV: "/tmp/evil.sh",
    DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
  };
  const result = commandEnvironment(
    {
      TMPDIR: "/tmp/other",
      CUSTOM_API_KEY: "override-secret",
      NODE_OPTIONS: "--require /tmp/evil.js",
      GIT_SSH_COMMAND: "evil",
      AWS_ACCESS_KEY_ID: "AKIA123",
      SAFE_VAR: "ok",
    },
    baseEnv,
    { sessionTempDir: "/private/var/folders/scratch" },
  );

  assert.equal(result.PATH, "/usr/bin:/bin");
  assert.equal(result.HOME, "/Users/test");
  assert.equal(result.TMPDIR, "/private/var/folders/scratch");
  assert.equal(result.XDG_CACHE_HOME, "/private/var/folders/scratch");
  assert.equal(result.SAFE_VAR, "ok");
  assert.equal(result.SSH_AUTH_SOCK, undefined);
  assert.equal(result.ANTHROPIC_API_KEY, undefined);
  assert.equal(result.GITHUB_TOKEN, undefined);
  assert.equal(result.BASH_ENV, undefined);
  assert.equal(result.DYLD_INSERT_LIBRARIES, undefined);
  assert.equal(result.CUSTOM_API_KEY, undefined);
  assert.equal(result.NODE_OPTIONS, undefined);
  assert.equal(result.GIT_SSH_COMMAND, undefined);
  assert.equal(result.AWS_ACCESS_KEY_ID, undefined);

  const withSsh = commandEnvironment(undefined, baseEnv, { allowSshAuthSock: true });
  assert.equal(withSsh.SSH_AUTH_SOCK, "/tmp/ssh-agent.sock");
  assert.equal(commandShell(), "/bin/sh");
});
