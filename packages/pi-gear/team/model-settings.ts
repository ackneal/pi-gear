import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getAgentDir, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

export type SubagentId = string;

export const LEGACY_SUBAGENT_IDS: Readonly<Record<string, string>> = Object.freeze({
  researcher: "gear:researcher",
  worker: "gear:worker",
  reviewer: "gear:reviewer",
});

export function canonicalSubagentId(id: string): string {
  return Object.hasOwn(LEGACY_SUBAGENT_IDS, id) ? LEGACY_SUBAGENT_IDS[id]! : id;
}

const ThinkingLevelSchema = Type.Union([
  Type.Literal("off"),
  Type.Literal("minimal"),
  Type.Literal("low"),
  Type.Literal("medium"),
  Type.Literal("high"),
  Type.Literal("xhigh"),
  Type.Literal("max"),
]);

const SubagentModelSettingSchema = Type.Union([
  Type.Object({ mode: Type.Literal("inherit") }, { additionalProperties: false }),
  Type.Object({
    mode: Type.Literal("override"),
    provider: Type.String({ minLength: 1 }),
    model: Type.String({ minLength: 1 }),
    thinkingLevel: ThinkingLevelSchema,
  }, { additionalProperties: false }),
]);

const LegacySubagentModelSettingsSchema = Type.Object({
  version: Type.Literal(1),
  subagents: Type.Optional(Type.Object({
    researcher: Type.Optional(SubagentModelSettingSchema),
    worker: Type.Optional(SubagentModelSettingSchema),
    reviewer: Type.Optional(SubagentModelSettingSchema),
  }, { additionalProperties: false })),
}, { additionalProperties: false });

const CanonicalSubagentModelSettingsSchema = Type.Object({
  version: Type.Literal(2),
  subagents: Type.Optional(Type.Record(Type.String({ minLength: 1 }), SubagentModelSettingSchema)),
}, { additionalProperties: false });

export type SubagentModelSetting = Static<typeof SubagentModelSettingSchema>;
export type SubagentModelSettings = Static<typeof CanonicalSubagentModelSettingsSchema>;

export function parseSubagentModelSetting(value: unknown): SubagentModelSetting | undefined {
  return Value.Check(SubagentModelSettingSchema, value) ? value : undefined;
}

export function parseModelSettings(value: unknown): SubagentModelSettings {
  if (Value.Check(CanonicalSubagentModelSettingsSchema, value)) {
    if (value.subagents && Object.keys(value.subagents).some((key) => !key.trim())) {
      throw new Error("runtime config subagents keys must be non-empty strings");
    }
    return value;
  }
  if (Value.Check(LegacySubagentModelSettingsSchema, value)) {
    const migrated: Record<string, SubagentModelSetting> = {};
    if (value.subagents) {
      for (const [legacyKey, setting] of Object.entries(value.subagents)) {
        if (setting !== undefined) {
          migrated[canonicalSubagentId(legacyKey)] = setting;
        }
      }
    }
    return {
      version: 2,
      ...(Object.keys(migrated).length > 0 ? { subagents: migrated } : {}),
    };
  }
  throw new Error("runtime config does not match version 1 or version 2 schema");
}

export class FileModelSettingsStore {
  public readonly path: string;
  private config: SubagentModelSettings = { version: 2 };
  private loaded = false;
  private loadError: string | undefined;

  constructor(path = join(getAgentDir(), "gear", "runtime.json")) {
    this.path = path;
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      this.config = parseModelSettings(JSON.parse(await readFile(this.path, "utf8")) as unknown);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      this.loadError = error instanceof Error ? error.message : String(error);
    }
  }

  error(): string | undefined {
    return this.loadError;
  }

  get(id: SubagentId): SubagentModelSetting | undefined {
    const canonical = canonicalSubagentId(id);
    return this.config.subagents && Object.hasOwn(this.config.subagents, canonical)
      ? this.config.subagents[canonical]
      : undefined;
  }

  async set(id: SubagentId, setting: SubagentModelSetting | undefined): Promise<void> {
    await this.load();
    if (this.loadError) throw new Error(`Invalid runtime config: ${this.loadError}`);

    const canonicalId = canonicalSubagentId(id);
    await withFileMutationQueue(this.path, async () => {
      const subagents = { ...this.config.subagents };
      if (setting) subagents[canonicalId] = setting;
      else delete subagents[canonicalId];
      const next: SubagentModelSettings = { version: 2, ...(Object.keys(subagents).length ? { subagents } : {}) };
      const serialized = `${JSON.stringify(next, null, 2)}\n`;

      await mkdir(dirname(this.path), { recursive: true });
      const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, serialized, { encoding: "utf8", mode: 0o600 });
        await rename(temporary, this.path);
        this.config = next;
      } finally {
        await rm(temporary, { force: true });
      }
    });
  }
}
