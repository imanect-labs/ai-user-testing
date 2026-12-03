import { describe, expect, it } from "vitest";
import { CompanyDef } from "@aut/core";
import { departmentLabel, findDepartment, generateBlueprint, targetRoleOf } from "../src/index.ts";

/** 会社の生成は、部署の意味（権限ロール・担当業務・知識・優先度）を会社定義からだけ取る。 */
describe("会社の生成（部署の定義）", () => {
  const company = CompanyDef.parse({
    kind: "company",
    id: "clinic",
    industry: "医療",
    employees: 7,
    departments: {
      management: { employees: 1 },
      nursing: { label: "看護部", employees: 3, head: true, role: "nurse", head_role: "chief", responsibilities: ["患者の記録"], head_responsibilities: ["シフトの承認"], knowledge: ["夜勤明けは記録の締切が翌朝"] },
      reception: { label: "受付", employees: 2, head: false, role: "clerk", llm_priority: 5 },
      sales: { employees: 1, head: false },
    },
  });

  it("表示名・対象側のロール・担当業務・知識を部署の定義どおりに割り当てる", async () => {
    const bp = await generateBlueprint(company, 1, { llmActiveRatio: 0.5, narrative: false });
    expect(bp.employees).toHaveLength(7);
    const exec = bp.employees.find((e) => e.role === "executive")!;
    expect(exec.target_role).toBe("admin");
    const head = bp.employees.find((e) => e.department_key === "nursing" && e.role === "head")!;
    expect(head.department).toBe("看護部");
    expect(head.target_role).toBe("chief");
    expect(head.responsibilities).toEqual(["シフトの承認"]);
    expect(head.manager_id).toBe(exec.id);
    const nurses = bp.employees.filter((e) => e.department_key === "nursing" && e.role === "member");
    expect(nurses).toHaveLength(2);
    for (const n of nurses) {
      expect(n.target_role).toBe("nurse");
      expect(n.responsibilities).toEqual(["患者の記録"]);
      expect(n.knowledge).toEqual(["夜勤明けは記録の締切が翌朝"]);
      expect(n.manager_id).toBe(head.id);
    }
    // 知識は持ち主の部署の人だけ（情報の偏り）
    expect(bp.employees.filter((e) => e.department_key !== "nursing").every((e) => e.knowledge.length === 0)).toBe(true);
    // 既定: キー sales の表示名は「営業部」、ロールは member、担当業務は空（業種を仮定しない）
    const sales = bp.employees.find((e) => e.department_key === "sales")!;
    expect(sales.department).toBe("営業部");
    expect(sales.target_role).toBe("member");
    expect(sales.responsibilities).toEqual([]);
  });

  it("LLM で動かす社員は部長と llm_priority の高い部署から選び、一般社員を最低 1 人含める", async () => {
    const bp = await generateBlueprint(company, 1, { llmActiveRatio: 0.5, narrative: false });
    const active = bp.employees.filter((e) => e.llm_active);
    expect(active).toHaveLength(4); // round(7 × 0.5)
    expect(active.filter((e) => e.department_key === "reception")).toHaveLength(2); // llm_priority 5
    expect(active.some((e) => e.role === "head")).toBe(true);
    expect(active.some((e) => e.role === "member")).toBe(true);
  });

  it("部署はキーでも表示名でも引け、ロールの既定値が決まっている", () => {
    expect(findDepartment(company, "看護部")?.key).toBe("nursing");
    expect(findDepartment(company, "reception")?.label).toBe("受付");
    expect(findDepartment(company, "存在しない")).toBeUndefined();
    expect(departmentLabel("unknown_key")).toBe("unknown_key");
    expect(targetRoleOf("x", {}, "member")).toBe("member");
    expect(targetRoleOf("x", {}, "head")).toBe("manager");
    expect(targetRoleOf("management", {}, "member")).toBe("admin");
  });
});
