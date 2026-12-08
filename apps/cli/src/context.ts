import { dirname, resolve } from "node:path";
import { existsSync } from "node:fs";
import { type LoadedConfig, loadConfig, AutConfig, readYaml, parseWith } from "@aut/core";
import { Store } from "@aut/store";
import { Llm } from "@aut/runtime";

export interface Ctx {
  loaded: LoadedConfig;
  store: Store;
  llm: Llm;
}

/** 設定を読み、保存先と LLM を用意する。 */
export function openContext(configPath: string | undefined, profile?: string): Ctx {
  const path = resolve(configPath ?? process.env.AUT_CONFIG ?? "aut.config.yaml");
  let loaded: LoadedConfig;
  if (existsSync(path)) loaded = loadConfig(path);
  else loaded = { path, dir: dirname(path), config: parseWith(AutConfig, {}, "(既定)"), targets: {} };
  if (profile) {
    // 名前の誤りで黙って既定の割り当てに戻らないよう、無いプロファイルは止める
    if (!loaded.config.llm.profiles[profile]) throw new Error(`LLM のプロファイル「${profile}」が設定に無い（llm.profiles: ${Object.keys(loaded.config.llm.profiles).join(", ") || "なし"}）`);
    loaded.config.profile = profile;
  }
  const store = new Store(process.env.AUT_STORAGE ?? loaded.config.storage.dir);
  const llm = new Llm(loaded.config, store);
  llm.onRateLimit((e) => {
    if (e.phase === "waiting") console.log(`利用枠・レート制限（${e.runtime}・${e.role}）: ${Math.round((e.waitMs ?? 0) / 1000)} 秒待ってから再開します${e.resetsAt ? `（回復予定 ${e.resetsAt}）` : ""}`);
    else if (e.phase === "resumed") console.log(`利用枠の待ちから再開しました（${e.runtime}・${e.role}）`);
    else console.log(`利用枠の回復を待ちきれないため止めます（${e.runtime}・${e.role}）${e.resetsAt ? `。回復予定 ${e.resetsAt}` : ""}`);
  });
  return { loaded, store, llm };
}

export function readDef<T>(schema: { safeParse: (d: unknown) => { success: boolean } } & import("zod").ZodTypeAny, file: string): T {
  return parseWith(schema, readYaml(resolve(file)), file) as T;
}
