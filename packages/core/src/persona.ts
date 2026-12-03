import { z } from "zod";

/**
 * ペルソナ（requirements FR-1、research/05 §8.1）。
 * A 層（身元）は表示と業務の割当に使い、アクターには B 層（行動パラメータ）と C 層（語り）だけを渡す。
 */
export const PersonaIdentity = z.object({
  name: z.string(),
  reading: z.string().optional(),
  age_band: z.string().optional(), // 表示用。アクターには渡さない
  job: z.string(),
  title: z.string().optional(),
  department: z.string().optional(),
  approval_role: z.enum(["requester", "approver", "admin", "occasional"]).default("requester"),
  usage_frequency: z.enum(["daily", "weekly", "monthly", "rare"]).default("daily"),
});

export const InputMode = z.enum(["mouse", "touch", "keyboard_only", "screen_reader", "zoom"]);
export const FrustrationStyle = z.enum(["blame_system", "persevere", "resign", "self_blame"]);
export const FallbackTool = z.enum(["excel", "paper", "verbal", "colleague", "none"]);

export const PersonaBehavior = z.object({
  it_skill: z.number().int().min(1).max(5).default(3),
  product_familiarity: z.number().min(0).max(1).default(0.2),
  reading: z.enum(["skim", "normal", "thorough"]).default("normal"),
  motor_sigma: z.number().positive().default(1),
  input: InputMode.default("mouse"),
  typing: z
    .object({
      error_rate: z.number().min(0).max(0.2).default(0.012),
      ime_error_rate: z.number().min(0).max(0.2).default(0.01),
    })
    .default({ error_rate: 0.012, ime_error_rate: 0.01 }),
  patience_base: z.number().positive().default(100),
  self_efficacy: z.number().positive().default(1),
  frustration_style: FrustrationStyle.default("blame_system"),
  help_seeking: z.enum(["colleague", "manual", "give_up"]).default("colleague"),
  fallback_tool: FallbackTool.default("excel"),
  haste: z.number().min(0).max(1).default(0.2),
  visual: z.boolean().default(false),
  population_weight: z.number().positive().default(1),
});

export const PersonaNarrative = z.object({
  job_story: z.string().default(""), // When … I want … so I can …
  familiar_tools: z.array(z.string()).default([]),
  mental_model: z.string().default(""),
  tone: z.string().default(""),
  katakana_comprehension: z.enum(["low", "mid", "high"]).default("mid"),
  self_intro: z.string().default(""), // 一人称の自己紹介（面接形式で生成）
});

export const Persona = z.object({
  id: z.string(),
  archetype: z.string().default("default"), // 類型（集計・網羅の単位）
  identity: PersonaIdentity,
  behavior: PersonaBehavior.default(PersonaBehavior.parse({})),
  narrative: PersonaNarrative.default(PersonaNarrative.parse({})),
  bookmarks: z.array(z.string()).default([]),
  generated: z.boolean().default(false), // LLM 生成の proto ペルソナか
});
export type Persona = z.infer<typeof Persona>;
export type PersonaBehavior = z.infer<typeof PersonaBehavior>;

/** アクターに渡してよい部分だけを取り出す（人口統計は渡さない）。 */
export function actorView(p: Persona) {
  return {
    name: p.identity.name,
    job: p.identity.job,
    title: p.identity.title,
    department: p.identity.department,
    behavior: p.behavior,
    narrative: p.narrative,
  };
}
