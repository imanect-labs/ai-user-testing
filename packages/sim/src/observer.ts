import { z } from "zod";
import { type Employee, type Finding, type TargetDef, newId } from "@aut/core";
import type { Llm } from "@aut/runtime";
import { type Target, type ApiSession, runHttp } from "@aut/target";
import type { World } from "./world.ts";
import { toIsoJst } from "./clock.ts";

/**
 * 業務監視（design §5.8）。状態プローブ（決定的）・主張と状態の突合・業務 KPI。
 * プローブ（決定的）由来と LLM 判定由来は source で区別して記録する。
 */
export class Observer {
  readonly findings: Finding[] = [];
  private seen = new Set<string>();

  constructor(private readonly runId: string, private readonly target: Target, private readonly company: string) {}

  private add(f: Omit<Finding, "id" | "run_id" | "verification" | "severity_votes" | "labels" | "tags" | "persona_id" | "archetype"> & Partial<Finding>, key: string): void {
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.findings.push({ id: newId("f"), run_id: this.runId, verification: {}, severity_votes: [], labels: [], tags: [], persona_id: `company:${this.company}`, archetype: "company", ...f });
  }

  /** 状態プローブを実行し、違反を所見にする。 */
  async runProbes(ctx: Record<string, unknown>, now: number): Promise<number> {
    let n = 0;
    for (const p of this.target.def.probes) {
      try {
        const vs = await this.target.probe(p, { ...ctx, sim_now: toIsoJst(now) });
        for (const v of vs) {
          n++;
          this.add(
            {
              episode_id: "observer",
              source: "probe",
              category: v.category === "security" ? "security" : v.category,
              uaf: "outcome",
              title: v.message.split("\n")[0]!.slice(0, 80),
              symptom: `${v.message}（状態プローブ ${p.name}、仮想時刻 ${toIsoJst(now)}）`,
              route: "/",
              evidence_steps: [0],
              expected: "業務の不変条件が保たれている",
              suggestion: "",
              severity: v.severity,
              confidence: 0.95,
              tags: [`probe:${p.name}`],
            },
            `${p.name}:${JSON.stringify(v.item)}`,
          );
        }
      } catch {
        /* プローブ失敗は記録だけ（対象側の都合） */
      }
    }
    return n;
  }

  /** 主張と状態の突合（TheAgentCompany の「自己欺瞞」対策）。 */
  async checkClaims(llm: Llm | undefined, def: TargetDef, e: Employee, episodeId: string, claims: string[], ctx: Record<string, unknown>, session?: ApiSession): Promise<void> {
    if (!def.claims_source || !claims.length || !llm) return;
    const c: Record<string, unknown> = { ...ctx, employee: { username: e.username } };
    let state: unknown;
    try {
      const r = await runHttp(def.claims_source, def, c, session ? { anon: session, self: session } : this.target.sessions);
      state = r?.json;
    } catch {
      return;
    }
    const Check = z.object({ consistent: z.boolean(), mismatch: z.string() });
    const r = await llm.complete({
      role: "verifier",
      system: "社員が業務システムで「やった」と主張していることが、システムの実際の状態（一覧）と一致しているかを判定します。一致しない主張があれば mismatch に具体的に書きます。",
      prompt: `## 主張\n${claims.map((x) => `- ${x}`).join("\n")}\n\n## システム上の状態（${e.persona.identity.name} に関する記録）\n${JSON.stringify(state).slice(0, 4000)}`,
      schema: Check,
      schemaName: "claims_check",
      runId: this.runId,
      allocation: "analysis",
      temperature: 0,
      maxOutputTokens: 300,
    });
    if (!r.data.consistent) {
      this.add(
        {
          episode_id: episodeId,
          source: "llm",
          category: "ux",
          uaf: "assessment",
          title: "社員がやったと思った操作がシステムに反映されていない",
          symptom: `${e.persona.identity.name} は「${claims.join("、")}」と考えたが、実際の状態と一致しない: ${r.data.mismatch}（操作結果のフィードバック不足か、社員の思い込み）`,
          route: "/",
          evidence_steps: [0],
          expected: "操作の結果が利用者に明確に伝わり、状態と一致する",
          suggestion: "完了・失敗を明示し、状態を一覧に即時反映する",
          severity: 3,
          confidence: 0.6,
          persona_id: e.persona.id,
          archetype: e.persona.archetype,
          tags: ["claims-mismatch"],
        },
        `claims:${episodeId}`,
      );
    }
  }

  /** 業務 KPI（仮想時刻で測る）。異常は所見候補にする。 */
  kpis(w: World, endMs: number): Record<string, unknown> {
    const executed = w.work.filter((x) => x.end && x.end !== "deferred"); // 翌日に回しただけの意図は数えない
    const done = executed.filter((x) => x.end === "done");
    const lead = done.filter((x) => x.finished_at).map((x) => (x.finished_at! - x.requested_at) / 3600_000);
    const stalled = [...w.inbox.entries()].flatMap(([id, ms]) => ms.filter((m) => !m.read && m.kind === "request" && endMs - m.at > 24 * 3600_000).map((m) => ({ to: id, from: m.from, text: m.text })));
    const k = {
      work_total: executed.length,
      work_done: done.length,
      work_deferred: w.work.filter((x) => x.end === "deferred").length,
      success_rate: executed.length ? done.length / executed.length : 0,
      mean_lead_hours: lead.length ? lead.reduce((a, b) => a + b, 0) / lead.length : null,
      fallbacks: w.fallbacks.length,
      stalled_requests: stalled.length,
      by_end: w.work.reduce<Record<string, number>>((a, x) => ((a[x.end ?? "pending"] = (a[x.end ?? "pending"] ?? 0) + 1), a), {}),
    };
    if (w.fallbacks.length >= 2) {
      this.add(
        {
          episode_id: "observer",
          source: "probe",
          category: "business_flow",
          uaf: "planning",
          title: "社員がシステムを使わずに回避策（Excel・口頭など）へ切り替えている",
          symptom: w.fallbacks.map((f) => `${w.employees.get(f.employee)?.persona.identity.name}: ${f.channel}（${f.reason}）`).join(" / "),
          route: "/",
          evidence_steps: [0],
          expected: "業務がシステム内で完結する",
          suggestion: "回避策の理由になっている不足を解消する",
          severity: 3,
          confidence: 0.7,
          tags: ["kpi:fallback"],
        },
        "kpi:fallback",
      );
    }
    for (const s of stalled.slice(0, 5)) {
      const to = w.employees.get(s.to);
      this.add(
        {
          episode_id: "observer",
          source: "probe",
          category: "business_flow",
          uaf: "planning",
          title: `依頼が ${to?.persona.identity.name ?? s.to} のところで止まっている`,
          symptom: `「${s.text.slice(0, 80)}」の依頼が 1 日以上未対応（${to?.status === "on_leave" || (w.leaveUntil.get(s.to) ?? 0) > endMs ? "休暇中" : "未読"}）。代理や督促の手段が無い可能性`,
          route: "/",
          evidence_steps: [0],
          expected: "担当者不在でも業務が進む（代理・エスカレーション）",
          suggestion: "代理・不在設定・督促の手段を用意する",
          severity: 3,
          confidence: 0.6,
          tags: ["kpi:stall"],
        },
        `stall:${s.to}:${s.text.slice(0, 20)}`,
      );
    }
    return k;
  }
}
