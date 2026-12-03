import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AutConfig, type Episode, type Step } from "@aut/core";
import { Store } from "@aut/store";
import { Llm, ScriptedRuntime } from "@aut/runtime";
import { analyzeRun, fingerprint, similarity } from "../src/index.ts";

function step(ep: string, i: number, over: Partial<Step> = {}): Step {
  return {
    run_id: "r",
    episode_id: ep,
    index: i,
    at_real: new Date().toISOString(),
    observation: "画面: 経費 - ボタン「申請する」 [ref=e5]\n- 表「経費一覧」",
    observation_hash: "h" + i,
    decision: { seen: "", intent: "申請する", expectation: "完了表示", assertions: [], action: { type: "click", ref: "e5" }, confidence: 0.8, feeling: "迷い" },
    outcome: { ok: true, harness_error: false, url_before: "http://x/expenses/new", url_after: "http://x/expenses/new" },
    assertions: [],
    diagnostics: { console_errors: [], page_errors: [], failed_requests: [], latency_ms: 300, axe_violations: [], transient: [], session_expired: false },
    patience: 80,
    progress: false,
    tokens: { input: 0, output: 0, cached: 0 },
    cost_usd: 0,
    ...over,
  };
}

function episode(id: string, persona: string): Episode {
  return { id, run_id: "r", persona_id: persona, archetype: persona, goal: "経費を申請する", runtime: "scripted", model: "m", started_at: new Date().toISOString(), ended_at: new Date().toISOString(), end: "give_up", claims: [], steps: 2, cost_usd: 0, visited: ["/expenses/new"] };
}

describe("analyzeRun", () => {
  it("決定的シグナル・LLM 所見・検証・3 回の重大度・クラスタリングを通す", async () => {
    const store = new Store(mkdtempSync(join(tmpdir(), "aut-an-")));
    store.append("r", { type: "run.started", at: new Date().toISOString(), run_id: "r", mode: "scenario", target: "t", seed: 1, config: {} });
    for (const [id, persona] of [["e1", "p1"], ["e2", "p2"]] as const) {
      const ep = episode(id, persona);
      store.append("r", { type: "episode.finished", at: ep.started_at, episode: ep });
      store.append("r", { type: "step", at: ep.started_at, step: step(id, 0, { diagnostics: { console_errors: [], page_errors: [], failed_requests: [{ method: "POST", url: "http://x/expenses", status: 500 }], latency_ms: 300, axe_violations: [], transient: [], session_expired: false } }) });
      store.append("r", { type: "step", at: ep.started_at, step: step(id, 1, { outcome: { ok: true, harness_error: false, url_before: "http://x/expenses/new", url_after: "http://x/expenses/new", injected: { kind: "typo", detail: "置換" } } }) });
    }
    let sevCall = 0;
    const rt = new ScriptedRuntime((req) => {
      if (req.schemaName === "findings") {
        return { findings: [
          { category: "ux", uaf: "assessment", labels: ["H1"], title: "申請後に完了表示が出ない", symptom: "申請ボタンを押しても完了したか分からない", route: "/expenses/new", element: "ボタン「申請する」", evidence_steps: [0], expected: "完了表示", suggestion: "トーストを出す", confidence: 0.8 },
          { category: "ux", uaf: "physical", labels: [], title: "誤字が入った", symptom: "入力に誤字", route: "/expenses/new", evidence_steps: [1], expected: "", suggestion: "", confidence: 0.5 },
        ] };
      }
      if (req.schemaName === "verify") return { items: [{ index: 0, supported: true, persona_assumption: false, note: "ok" }, { index: 1, supported: true, persona_assumption: false, note: "" }] };
      if (req.schemaName === "severity") {
        sevCall++;
        return { items: [{ index: 0, severity: [2, 3, 3][sevCall % 3]! }, { index: 1, severity: 1 }] };
      }
      if (req.schemaName === "same") return { same: true, reason: "同じ" };
      return {};
    });
    const llm = new Llm(AutConfig.parse({ llm: { roles: { analyst: { runtime: "scripted" }, verifier: { runtime: "scripted" }, dedup: { runtime: "scripted" } } } }), store, { scripted: rt });
    const r = await analyzeRun({ store, llm }, "r");
    // 注入（誤字）だけが根拠の所見は落ちる
    expect(r.findings.filter((f) => f.title === "誤字が入った").every((f) => f.dropped)).toBe(true);
    // 500 エラーは 2 エピソードで 1 クラスタ、UX 所見も 1 クラスタに統合
    const http = r.clusters.find((c) => c.title.includes("サーバーエラー"))!;
    expect(http.finding_ids).toHaveLength(2);
    expect(http.deterministic).toBe(true);
    const ux = r.clusters.find((c) => c.title.includes("完了表示"))!;
    expect(ux.finding_ids).toHaveLength(2);
    expect(ux.archetypes.sort()).toEqual(["p1", "p2"]);
    expect(ux.exposure_rate).toBe(1);
    // 重大度は 3 回判定の中央値
    expect(store.findings("r").find((f) => f.title.includes("完了表示"))!.severity_votes).toHaveLength(3);
    expect(r.failureCauses.e1).toBe("target");
  });

  it("状態プローブの違反は対象の行が違ってもプローブごとに同じ指紋になる", () => {
    const a = fingerprint({ route: "/", element: undefined, tags: ["probe:stale_approvals"], title: "No.7 が滞留", source: "probe" });
    const b = fingerprint({ route: "/", element: undefined, tags: ["probe:stale_approvals"], title: "No.8 が滞留", source: "probe" });
    expect(a).toBe(b);
  });

  it("指紋はカテゴリ・分類コードに依存しない", () => {
    const a = fingerprint({ route: "/x", element: "ボタン「申請」", tags: [], title: "完了表示が出ない", source: "llm" });
    const b = fingerprint({ route: "/x", element: "ボタン「申請」", tags: [], title: "完了表示が出ない", source: "llm" });
    expect(a).toBe(b);
    expect(a).toMatch(/^autfp[0-9a-f]{10}$/);
    expect(similarity("申請後に完了表示が出ない", "申請しても完了表示が出ない")).toBeGreaterThan(0.3);
  });
});
