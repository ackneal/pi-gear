import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { readFileSync } from "node:fs";
import { getGlobalConfigPath } from "../../../config/loader.ts";
import { parseExtensionConfig } from "../../../config/parse.ts";
import type { SecretSource } from "../../../config/types.ts";

interface FirecrawlConfigOptions {
  agentDir?: string | undefined;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  exec?: (file: string, args: string[], options: ExecFileSyncOptionsWithStringEncoding) => string;
  warn?: (message: string) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function loadFirecrawlApiKey({
  agentDir, env = process.env, platform = process.platform, exec = execFileSync, warn = console.warn,
}: FirecrawlConfigOptions = {}): string | undefined {
  const unavailable = (reason: string): undefined => {
    warn(`Gear: Firecrawl disabled (${reason}); using Exa.`);
    return undefined;
  };

  let text: string;
  try {
    text = readFileSync(getGlobalConfigPath(agentDir), "utf8");
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return undefined;
    return unavailable("could not read gear/config.json");
  }

  let source: SecretSource | undefined;
  try {
    source = parseExtensionConfig(JSON.parse(text)).firecrawl?.apiKey;
  } catch {
    return unavailable("invalid gear/config.json");
  }
  if (source === undefined) return undefined;

  let key: string | undefined;
  if (source.source === "env") {
    key = Object.hasOwn(env, source.name) ? env[source.name] : undefined;
  } else {
    if (platform !== "darwin") return unavailable("Keychain requires macOS");
    try {
      key = exec("/usr/bin/security", ["find-generic-password", "-w", "-s", source.service], {
        encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5_000,
      });
    } catch {
      return unavailable("Keychain lookup failed");
    }
  }

  const token = key?.trim();
  // Accept bearer tokens only, not Pi's MCP header interpolation syntax or control characters.
  return token && /^[A-Za-z0-9._~+/-]+=*$/.test(token) ? token : unavailable("missing or invalid API key");
}
