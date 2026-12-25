import { isAbsolute } from "node:path";

const SAFE_RUNTIME_ENV_KEYS: readonly string[] = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TERM",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "SHELL",
  "COLORTERM",
  "FORCE_COLOR",
  "NO_COLOR",
  "CI",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "SSH_AUTH_SOCK",
];

const BLOCKED_ENV_PATTERN = /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|AUTH_KEY|PRIVATE_KEY)$|^(?:BASH_ENV|ENV|ZDOTDIR|CDPATH|IFS|DYLD_|LD_)/i;

export const commandEnvironment = (
  overrides: NodeJS.ProcessEnv | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv => {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const key of SAFE_RUNTIME_ENV_KEYS) {
    const value = baseEnv[key];
    if (value !== undefined) sanitized[key] = value;
  }
  if (overrides !== undefined) {
    for (const [key, value] of Object.entries(overrides)) {
      if (value !== undefined && !BLOCKED_ENV_PATTERN.test(key)) {
        sanitized[key] = value;
      }
    }
  }
  return sanitized;
};

export const commandShell = (): string => {
  const shell = process.env.SHELL;
  if (shell === undefined || shell === "") return "/bin/bash";
  if (!isAbsolute(shell)) throw new Error("SHELL must be an absolute path");
  return shell;
};
