import { z } from "zod";
import { Persona } from "./persona.ts";

/**
 * 部署の定義。部署の意味（対象側の権限・担当業務・その部署だけが知っていること）はすべてここに書き、
 * コードには特定の業種・業務を前提にした既定値を持たせない。
 */
export const DepartmentDef = z.object({
  employees: z.number().int().min(1),
  head: z.boolean().default(true),
  /** 表示名（例: 経理部）。省略時は既定の対応表（sales→営業部 など）か、キーそのもの */
  label: z.string().optional(),
  /** 一般社員の対象側の権限ロール（ターゲット定義の work_catalog[].roles と同じ語彙）。省略時は member（management 部署は admin） */
  role: z.string().optional(),
  /** 部長の対象側の権限ロール。省略時は manager */
  head_role: z.string().optional(),
  /** 一般社員の担当業務（社員の判断のプロンプトに入る） */
  responsibilities: z.array(z.string()).default([]),
  /** 部長の担当業務 */
  head_responsibilities: z.array(z.string()).default([]),
  /** この部署の人だけが知っていること（情報の偏り。社員の判断・AI 被験者の「社内で聞いていること」・同僚への返事に使う） */
  knowledge: z.array(z.string()).default([]),
  /** LLM で動かす社員を選ぶときの優先度（部長は +3。大きいほど先に選ばれる） */
  llm_priority: z.number().default(0),
});
export type DepartmentDef = z.infer<typeof DepartmentDef>;

/** 会社定義（design §5.2）。操作シナリオは書かず、組織と環境だけを書く。 */
export const CompanyDef = z.object({
  kind: z.literal("company"),
  id: z.string(),
  name: z.string().optional(),
  industry: z.string(),
  employees: z.number().int().min(2),
  locale: z.string().default("ja-JP"),
  departments: z.record(z.string(), DepartmentDef),
  policies: z
    .object({
      working_hours: z.string().default("09:00-18:00"),
      remote_work: z.boolean().default(true),
    })
    .prefault({}),
  culture: z.object({ documentation: z.enum(["low", "mid", "high"]).default("mid") }).default({ documentation: "mid" }),
  persona_distribution: z
    .object({
      it_skill: z.record(z.string(), z.number()).default({ "1": 0.15, "2": 0.25, "3": 0.35, "4": 0.2, "5": 0.05 }),
      patience: z.record(z.string(), z.number()).default({ low: 0.3, mid: 0.5, high: 0.2 }),
      fallback_tool: z.record(z.string(), z.number()).default({ excel: 0.5, paper: 0.1, verbal: 0.2, none: 0.2 }),
    })
    .prefault({}),
  dynamics: z
    .object({
      base: z
        .object({
          separation_rate_per_year: z.number().default(0.114),
          hire_rate_per_year: z.number().default(0.12),
          paid_leave_days_per_year: z.number().default(12.1),
          transfers_per_year: z.number().default(0.1),
          work_items_per_person_day: z.number().default(1.5),
          incidents_per_month: z.number().default(0.3),
        })
        .prefault({}),
      stress_multiplier: z.record(z.string(), z.number()).default({}),
    })
    .prefault({}),
});
export type CompanyDef = z.infer<typeof CompanyDef>;

export const EmploymentStatus = z.enum(["active", "on_leave", "resigned"]);

export const Employee = z.object({
  id: z.string(),
  persona: Persona,
  department: z.string(), // 表示名
  department_key: z.string().optional(), // 会社定義の departments のキー
  /** 対象側の権限ロール（work_catalog[].roles と照合する） */
  target_role: z.string().default("member"),
  title: z.string(),
  role: z.enum(["executive", "head", "member"]),
  manager_id: z.string().optional(),
  username: z.string(),
  password: z.string().optional(),
  status: EmploymentStatus.default("active"),
  llm_active: z.boolean().default(true),
  hired_on: z.string().optional(),
  knowledge: z.array(z.string()).default([]), // この社員だけが知っている情報（情報の欠落の配置）
  responsibilities: z.array(z.string()).default([]),
});
export type Employee = z.infer<typeof Employee>;

export const CompanyBlueprint = z.object({
  company: CompanyDef,
  name: z.string(),
  slug: z.string(),
  employees: z.array(Employee),
  seed: z.number(),
});
export type CompanyBlueprint = z.infer<typeof CompanyBlueprint>;

export const SimulationDef = z.object({
  kind: z.literal("simulation"),
  target: z.string(),
  companies: z.array(z.union([z.object({ ref: z.string() }), z.object({ generate: z.object({ count: z.number().int().min(1), industry: z.string(), employees: z.number().int(), departments: z.record(z.string(), DepartmentDef).optional() }) })])),
  simulation: z.object({
    duration_bd: z.number().int().min(1),
    seed: z.number().default(42),
    start: z.string().default("2027-01-04T09:00:00+09:00"),
    max_concurrent_episodes: z.number().int().min(1).default(1),
    llm_active_ratio: z.number().min(0).max(1).default(0.6),
    max_steps_per_episode: z.number().int().default(25),
    max_episodes_per_employee_day: z.number().int().default(2),
    forced_events: z.array(z.object({ day: z.number().int(), kind: z.string(), employee: z.string().optional(), data: z.record(z.string(), z.unknown()).default({}) })).default([]),
    control_runs: z.boolean().default(true),
  }),
});
export type SimulationDef = z.infer<typeof SimulationDef>;
