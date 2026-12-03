import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve, isAbsolute } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { AutConfig } from "./config.ts";
import { TargetDef } from "./target.ts";
import { Persona } from "./persona.ts";

export class ConfigError extends Error {}

export function readYaml(path: string): unknown {
  if (!existsSync(path)) throw new ConfigError(`設定ファイルが見つかりません: ${path}`);
  return parseYaml(readFileSync(path, "utf8"));
}

export function parseWith<T extends z.ZodTypeAny>(schema: T, data: unknown, where: string): z.infer<T> {
  const r = schema.safeParse(data);
  if (!r.success) {
    const msg = r.error.issues.map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n");
    throw new ConfigError(`${where} のスキーマ検証に失敗しました:\n${msg}`);
  }
  return r.data;
}

export interface LoadedConfig {
  path: string;
  dir: string;
  config: AutConfig;
  targets: Record<string, TargetDef & { __dir: string }>;
}

/** aut.config.yaml と、そこから参照されるターゲット定義を読む。 */
export function loadConfig(path: string): LoadedConfig {
  const abs = resolve(path);
  const dir = dirname(abs);
  const config = parseWith(AutConfig, readYaml(abs) ?? {}, abs);
  const targets: LoadedConfig["targets"] = {};
  for (const t of config.targets) {
    const tp = isAbsolute(t) ? t : resolve(dir, t);
    const def = loadTarget(tp);
    targets[def.id] = def;
  }
  return { path: abs, dir, config, targets };
}

export function loadTarget(path: string): TargetDef & { __dir: string } {
  const abs = resolve(path);
  const def = parseWith(TargetDef, readYaml(abs), abs);
  return { ...def, __dir: dirname(abs) };
}

export function loadPersonas(path: string): Persona[] {
  const data = readYaml(resolve(path));
  const arr = Array.isArray(data) ? data : (data as { personas?: unknown[] })?.personas ?? [data];
  return arr.map((p, i) => parseWith(Persona, p, `${path}[${i}]`));
}

export function jsonSchemaOf(schema: z.ZodTypeAny): unknown {
  return z.toJSONSchema(schema, { io: "input", unrepresentable: "any" });
}
