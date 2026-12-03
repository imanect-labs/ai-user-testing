import { z } from "zod";
import { Persona } from "./persona.ts";

/** 単発モードの定義（requirements FR-3）。手順ではなく「目的」を与える。 */
export const ScenarioGoal = z.object({
  id: z.string(),
  goal: z.string(),
  importance: z.number().min(0).max(1).default(0.5),
  start_url: z.string().optional(),
  detailed_steps: z.array(z.string()).default([]), // 対照実行用
  /** この件についてペルソナ本人が知っている事実（例: 出張日、金額の内訳、領収書が手元にある）。手順は書かない */
  facts: z.array(z.string()).default([]),
});
export type ScenarioGoal = z.infer<typeof ScenarioGoal>;

export const ScenarioDef = z.object({
  kind: z.literal("scenario"),
  id: z.string(),
  target: z.string(),
  personas: z.array(z.union([z.string(), Persona])), // ファイルパス or インライン
  goals: z.array(ScenarioGoal).min(1),
  repeat: z.number().int().min(1).default(1),
  seeds: z.array(z.number()).default([1]),
  max_steps: z.number().int().default(25),
  max_seconds: z.number().int().default(900),
  concurrency: z.number().int().min(1).default(1),
  accounts: z.enum(["provision", "fixed"]).default("provision"),
  role: z.string().default("member"), // プロビジョニング時の権限ロール
  control_runs: z.boolean().default(false), // 失敗した目的を詳細手順つきで再実行
  analyze: z.boolean().default(true),
  user_knowledge: z.array(z.string()).default([]),
});
export type ScenarioDef = z.infer<typeof ScenarioDef>;
