import { describe, expect, it, afterAll } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AutConfig, ReportConfig, ScenarioDef, loadTarget, type Persona } from "@aut/core";
import { Store } from "@aut/store";
import { Llm, ScriptedRuntime } from "@aut/runtime";
import { closeSharedBrowser } from "@aut/browser";
import { analyzeRun } from "@aut/analysis";
import { MockGithub, ReportService } from "@aut/report";
import { startMikan } from "../../../fixtures/mikan-works/src/index.ts";
import { runScenario } from "../src/index.ts";

afterAll(async () => closeSharedBrowser());

function refOf(prompt: string, re: RegExp): string {
  const line = prompt.split("\n").find((l) => re.test(l) && l.includes("[ref="));
  return line?.match(/\[ref=([a-z0-9]+)\]/)?.[1] ?? "e0";
}

describe("単発モードの通し（mikan-works・台本ランタイム・費用ゼロ）", () => {
  it("実行 → 決定的シグナル → 決定的再生 → 起票案 → 承認で起票", async () => {
    const mikan = await startMikan({ port: 0, defects: ["BUG-01"], testToken: "tt" });
    try {
      const store = new Store(mkdtempSync(join(tmpdir(), "aut-e2e-")));
      const rt = new ScriptedRuntime((req, n) => {
        if (req.schemaName === "step_decision") {
          const p = req.prompt;
          if (/画面: .*（\/）/.test(p) || /ダッシュボード/.test(p.split("\n").find((l) => l.startsWith("画面:")) ?? "")) {
            return { seen: "ダッシュボード", intent: "経費を申請する画面へ", expectation: "申請画面が開く", assertions: [], action: { type: "click", ref: refOf(p, /リンク「経費を申請する」|新規申請/) }, confidence: 0.8, feeling: "順調" };
          }
          if (/金額/.test(p) && !/入力済み: 1,200/.test(p)) {
            return { seen: "申請フォーム", intent: "金額を入れる", expectation: "入力される", assertions: [], action: { type: "type", ref: refOf(p, /入力欄「金額/), text: "1,200" }, confidence: 0.8, feeling: "順調" };
          }
          if (/入力済み: 1,200/.test(p) && !/エラー/.test(p)) {
            return { seen: "入力した", intent: "申請する", expectation: "申請が完了する", assertions: [{ kind: "text_appears", text: "申請しました" }], action: { type: "click", ref: refOf(p, /ボタン「申請する」/) }, confidence: 0.8, feeling: "順調" };
          }
          return { seen: "エラー", intent: "やめる", expectation: "", assertions: [], action: { type: "give_up", reason: "エラーで申請できない" }, confidence: 0.9, feeling: "諦め" };
        }
        if (req.schemaName === "findings") return { findings: [] };
        if (req.schemaName === "quit_reason") return { reason: "エラー" };
        void n;
        return {};
      });
      const roles = Object.fromEntries(["actor", "analyst", "verifier", "dedup"].map((r) => [r, { runtime: "scripted" }]));
      const config = AutConfig.parse({ llm: { roles } });
      const llm = new Llm(config, store, { scripted: rt });
      const base = loadTarget(resolve(__dirname, "../../../examples/targets/mikan.yaml"));
      const targetDef = { ...base, base_url: mikan.url, allowed_origins: [mikan.url] };
      const persona = { id: "p1", archetype: "経理", identity: { name: "鈴木 恵子", job: "経理", department: "経理部" }, behavior: { input: "keyboard_only", typing: { error_rate: 0, ime_error_rate: 0 } } };
      const def = ScenarioDef.parse({ kind: "scenario", id: "e2e", target: "mikan", personas: [persona], goals: [{ id: "g", goal: "経費を申請したい", facts: ["金額は 1,200 円"] }], max_steps: 6, accounts: "provision" });
      const res = await runScenario(
        { config, store, llm, targetDef, secrets: { test_token: "tt" }, analyze: (runId, replay, personas) => analyzeRun({ store, llm, targetDef, personas: personas as Persona[], replay }, runId) },
        def,
      );
      expect(res.episodes).toHaveLength(1);
      const steps = store.steps(res.runId);
      expect(steps.some((s) => s.diagnostics.failed_requests.some((f) => f.status === 500))).toBe(true);
      // 500 は決定的シグナルとして課題になり、決定的再生で再現する
      const cluster = store.clusters(res.runId).find((c) => c.title.includes("サーバーエラー"));
      expect(cluster).toBeDefined();
      expect(cluster!.reproduced).toBe(true);
      // 起票案は承認待ちに積まれ、承認するまで GitHub に書き込まない
      const gh = new MockGithub().addRepo("o/test", { private: true });
      const report = new ReportService({ store, gh, config: ReportConfig.parse({ sinks: [{ type: "github", repo: "o/test" }] }), llm, sleep: async () => {} });
      await report.syncMirror();
      const out = await report.buildDrafts([cluster!], { runId: res.runId });
      expect(out[0]?.result).toBe("created");
      expect(gh.writes).toHaveLength(0);
      const pub = await report.approveAndPublish(out[0]!.draft!.id, { approver: "tester" });
      expect(pub.status).toBe("published");
      expect(gh.writes.filter((w) => w.op === "create_issue")).toHaveLength(1);
      const body = (gh.writes[0]!.payload as { body: string }).body;
      expect(body).toContain("AI 被験者");
      expect(body).toContain("500");
    } finally {
      await mikan.close();
    }
  }, 180_000);
});
