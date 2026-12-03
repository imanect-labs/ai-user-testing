import { randomBytes } from "node:crypto";
import { type CompanyBlueprint, type CompanyDef, type DepartmentDef, type Employee, Persona, Rng } from "@aut/core";
import type { Llm } from "@aut/runtime";
import { sampleBehavior, writeNarrative } from "@aut/persona";

/** 部署キーの既定の表示名（会社定義に label が無いとき）。部署の意味（権限・業務）は持たない。 */
const DEPT_LABEL: Record<string, string> = {
  management: "経営",
  sales: "営業部",
  accounting: "経理部",
  hr: "人事部",
  engineering: "開発部",
  it: "情報システム部",
  general: "総務部",
};
const FAMILY = ["佐藤", "鈴木", "高橋", "田中", "伊藤", "渡辺", "山本", "中村", "小林", "加藤", "吉田", "山田", "佐々木", "山口", "松本", "井上", "木村", "林", "斎藤", "清水"];
const GIVEN = ["美咲", "浩一", "恵子", "誠", "さくら", "健太", "由美", "大輔", "陽子", "翔", "真理", "拓也", "彩", "直樹", "千尋", "亮", "奈々", "智子", "悠", "隆"];

/**
 * 会社の生成（design §5.2）: ①プログラムが人数・部署・階層・上長関係・属性値を決定的に決め、②LLM が語りだけを肉付けする。
 * 製品知識を使う肉付け（業務の利用実態・初期データ）は M6 のワールドビルダーで足す。
 */
export async function generateBlueprint(def: CompanyDef, seed: number, opts: { llm?: Llm; llmActiveRatio: number; narrative?: boolean }): Promise<CompanyBlueprint> {
  const rng = new Rng(seed);
  const slug = `${def.id.replace(/[^a-z0-9]/gi, "").slice(0, 8).toLowerCase()}${randomBytes(2).toString("hex")}`;
  const employees: Employee[] = [];
  let n = 0;
  const usedNames = new Set<string>();
  const pickName = () => {
    for (let i = 0; i < 100; i++) {
      const name = `${rng.pick(FAMILY)} ${rng.pick(GIVEN)}`;
      if (!usedNames.has(name)) {
        usedNames.add(name);
        return name;
      }
    }
    return `社員 ${n}`;
  };
  // 人数は departments の合計に従う（経営者は management を書いたときだけ置く。部長は経営者がいなければ上長なし）
  const makeEmployee = (dept: string, d: DepartmentDef, title: string, role: Employee["role"], manager?: string): Employee => {
    const id = `emp${++n}`;
    return buildEmployee({ def, slug, rng: rng.fork(id), id, name: pickName(), dept, d, title, role, manager });
  };
  for (const [dept, d] of Object.entries(def.departments)) {
    if (dept === "management") {
      for (let i = 0; i < d.employees; i++) employees.push(makeEmployee(dept, d, i === 0 ? "社長" : "役員", "executive"));
      continue;
    }
    const execId = employees.find((e) => e.role === "executive")?.id;
    const head = d.head ? makeEmployee(dept, d, "部長", "head", execId) : undefined;
    if (head) employees.push(head);
    const members = d.employees - (head ? 1 : 0);
    for (let i = 0; i < members; i++) employees.push(makeEmployee(dept, d, "一般社員", "member", head?.id ?? execId));
  }
  // LLM で動かす社員を選ぶ（部長と、会社定義の llm_priority が高い部署を優先。design §5.4）
  const score = (e: Employee) => (e.role === "head" ? 3 : 0) + (e.role === "executive" ? -1 : 0) + (def.departments[e.department_key ?? ""]?.llm_priority ?? 0) + e.persona.behavior.it_skill * 0.1;
  const ranked = [...employees].sort((a, b) => score(b) - score(a));
  const activeCount = Math.max(1, Math.round(employees.length * opts.llmActiveRatio));
  const active = new Set(ranked.slice(0, activeCount).map((e) => e.id));
  // 一般社員が 1 人も LLM で動かないと、申請する側の体験が観測できない。最低 1 人は入れる（承認者の次に優先）
  const firstMember = ranked.find((e) => e.role === "member" && !active.has(e.id));
  if (firstMember && ![...active].some((id) => employees.find((e) => e.id === id)?.role === "member")) {
    const drop = [...ranked.slice(0, activeCount)].reverse().find((e) => e.role !== "head");
    if (drop) active.delete(drop.id);
    active.add(firstMember.id);
  }
  for (const e of employees) e.llm_active = active.has(e.id);
  if (opts.llm && opts.narrative !== false) {
    for (const e of employees.filter((x) => x.llm_active)) {
      const nar = await writeNarrative(opts.llm, { job: e.persona.identity.job, department: e.department, title: e.title }, e.persona.behavior, { industry: def.industry, seed: seed + Number(e.id.slice(3)) }).catch(() => undefined);
      if (nar) {
        e.persona.narrative = { ...e.persona.narrative, job_story: nar.job_story, familiar_tools: nar.familiar_tools, mental_model: nar.mental_model, tone: nar.tone, katakana_comprehension: nar.katakana_comprehension, self_intro: nar.self_intro };
      }
    }
  }
  return { company: def, name: def.name ?? `${def.industry}の会社`, slug, employees, seed };
}

export interface BuildEmployeeArgs {
  def: CompanyDef;
  slug: string;
  rng: Rng;
  id: string;
  name: string;
  dept: string;
  d: DepartmentDef;
  title: string;
  role: Employee["role"];
  manager?: string;
}

/** 社員を 1 人作る（会社の生成と、シミュレーション中の入社で共通）。部署の意味は会社定義の部署から写す。 */
export function buildEmployee(a: BuildEmployeeArgs): Employee {
  const behavior = sampleBehavior({ it_skill: a.def.persona_distribution.it_skill, patience: a.def.persona_distribution.patience, fallback_tool: a.def.persona_distribution.fallback_tool }, a.rng);
  const label = departmentLabel(a.dept, a.d);
  const persona = Persona.parse({
    id: `${a.slug}-${a.id}`,
    archetype: `${label}/${a.role}/IT${behavior.it_skill}`,
    identity: { name: a.name, job: label, title: a.title, department: label, approval_role: a.role === "member" ? "requester" : "approver" },
    behavior,
    generated: true,
  });
  return {
    id: a.id,
    persona,
    department: label,
    department_key: a.dept,
    target_role: targetRoleOf(a.dept, a.d, a.role),
    title: a.title,
    role: a.role,
    manager_id: a.manager,
    username: `${a.slug}${a.id}`,
    password: `Pw-${randomBytes(6).toString("hex")}`,
    status: "active",
    llm_active: true,
    // 情報の偏り: その部署の人だけが知っていること
    knowledge: [...a.d.knowledge],
    responsibilities: [...(a.role === "head" ? a.d.head_responsibilities : a.d.responsibilities)],
  };
}

/** 部署の表示名（会社定義の label → 既定の対応表 → キー）。 */
export function departmentLabel(key: string, d?: Pick<DepartmentDef, "label">): string {
  return d?.label ?? DEPT_LABEL[key] ?? key;
}

/** 対象側の権限ロール（会社定義の role / head_role。既定は executive→admin・head→manager・member→member）。 */
export function targetRoleOf(key: string, d: Pick<DepartmentDef, "role" | "head_role">, role: Employee["role"]): string {
  if (role === "executive") return d.role ?? "admin";
  if (role === "head") return d.head_role ?? "manager";
  return d.role ?? (key === "management" ? "admin" : "member");
}

/** 部署をキーか表示名で探す（強制イベントの異動先など）。 */
export function findDepartment(def: CompanyDef, name: string): { key: string; def: DepartmentDef; label: string } | undefined {
  for (const [key, d] of Object.entries(def.departments)) {
    const label = departmentLabel(key, d);
    if (key === name || label === name) return { key, def: d, label };
  }
  return undefined;
}
