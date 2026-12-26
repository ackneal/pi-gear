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
];

const BLOCKED_ENV_PATTERN = /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|AUTH_KEY|PRIVATE_KEY|PAT|CREDENTIAL|CREDENTIALS)$|^(?:AWS_ACCESS_KEY_ID|DATABASE_URL|BASH_ENV|ENV|ZDOTDIR|CDPATH|IFS|DYLD_|LD_|NODE_OPTIONS|PYTHONSTARTUP|PYTHONPATH|GIT_SSH_COMMAND|PROMPT_COMMAND|SHELLOPTS|BASH_FUNC_)/i;

export interface CommandEnvironmentOptions {
  readonly sessionTempDir?: string | undefined;
  readonly allowSshAuthSock?: boolean | undefined;
}

export const commandEnvironment = (
  overrides: NodeJS.ProcessEnv | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
  options: CommandEnvironmentOptions = {},
): NodeJS.ProcessEnv => {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const key of SAFE_RUNTIME_ENV_KEYS) {
    const value = baseEnv[key];
    if (value !== undefined) sanitized[key] = value;
  }
  if (options.allowSshAuthSock && baseEnv.SSH_AUTH_SOCK !== undefined) {
    sanitized.SSH_AUTH_SOCK = baseEnv.SSH_AUTH_SOCK;
  }
  if (overrides !== undefined) {
    for (const [key, value] of Object.entries(overrides)) {
      if (value !== undefined && !BLOCKED_ENV_PATTERN.test(key)) {
        sanitized[key] = value;
      }
    }
  }
  if (options.sessionTempDir !== undefined) {
    sanitized.TMPDIR = options.sessionTempDir;
    sanitized.XDG_CACHE_HOME = options.sessionTempDir;
  }
  return sanitized;
};

/** Fixed POSIX shell for launching SRT-wrapped commands without sourcing ~/.zshenv or user rc files. */
export const commandShell = (): string => "/bin/sh";
