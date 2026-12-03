import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReportConfig, type Cluster } from "@aut/core";
import { Store } from "@aut/store";
import { MockGithub, ReportService } from "@aut/report";
import { createApp } from "../src/index.ts";

function cluster(): Cluster {
  return { id: "c1", fingerprint: "autfp0123456789", title: "申請後に完了表示が出ない", category: "ux", route: "/expenses/new", element: "ボタン「申請する」", normalized: "/expenses/new 申請後に完了表示が出ない", finding_ids: [], representative: "f1", severity: 3, severity_spread: 0, confidence: 0.9, exposure_rate: 0.6, archetypes: ["a"], priority: 1, sources: ["llm"], deterministic: false };
}

describe("Web UI（承認待ち）", () => {
  it("承認するまで GitHub に書き込まず、承認で起票する", async () => {
    const store = new Store(mkdtempSync(join(tmpdir(), "aut-srv-")));
    store.append("r1", { type: "run.started", at: new Date().toISOString(), run_id: "r1", mode: "scenario", target: "mikan", seed: 1, config: {} });
    const c = cluster();
    store.append("r1", { type: "cluster", at: new Date().toISOString(), cluster: c });
    const gh = new MockGithub();
    gh.addRepo("o/test", { private: true });
    gh.seedIssue("o/test", { title: "既存の無関係な Issue", body: "x" });
    const config = ReportConfig.parse({ sinks: [{ type: "github", repo: "o/test", labels: { base: [] } }] });
    const report = new ReportService({ store, gh, config, sleep: async () => {} });
    await report.syncMirror();
    const out = await report.buildDrafts([c], { runId: "r1" });
    expect(out[0]?.result).toBe("created");
    const app = createApp({ store, report, approver: "tester" });
    // 一覧・実行ページが描画できる
    const home = await app.request("/");
    expect(home.status).toBe(200);
    const runPage = await app.request("/runs/r1");
    expect(await runPage.text()).toContain("申請後に完了表示が出ない");
    const page = await app.request("/approvals");
    const html = await page.text();
    expect(html).toContain("承認して起票");
    expect(gh.writes.filter((w) => w.op === "create_issue")).toHaveLength(0);
    // 承認 → 起票
    const id = out[0]!.draft!.id;
    const form = new FormData();
    form.set("title", "申請後に完了表示が出ない（編集済み）");
    form.set("body", out[0]!.draft!.body);
    const res = await app.request(`/approvals/${id}/approve`, { method: "POST", body: form });
    expect(res.status).toBe(302);
    const created = gh.writes.filter((w) => w.op === "create_issue");
    expect(created).toHaveLength(1);
    expect((created[0]!.payload as { title: string }).title).toBe("申請後に完了表示が出ない（編集済み）");
    expect(store.draft(id)?.status).toBe("published");
    // 成果物のパス走査は拒否
    expect((await app.request("/artifacts/..%2F..%2Fetc/passwd")).status).toBe(404);
  });
});
