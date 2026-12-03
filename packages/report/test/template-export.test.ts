import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AI_NOTICE, buildDrafts, exportRun, extractFingerprint, renderIssueBody, type TemplateInput } from "../src/index.ts";
import { mkConfig, mkStore, seedRun } from "./fixtures.ts";

function input(): TemplateInput {
  const store = mkStore();
  const s = seedRun(store);
  const steps = new Map([[s.finding.episode_id, store.steps(s.runId)]]);
  return {
    cluster: s.cluster,
    findings: store.findings(s.runId),
    steps,
    episodes: store.episodes(s.runId),
    fingerprint: s.cluster.fingerprint,
    runId: s.runId,
    verdict: { verdict: "unverified_recurrence", reason: "r", targetIssue: { repo: "acme/test", number: 123, state: "closed", state_reason: "completed", title: "t", labels: [], updated_at: "x", closed_at: "2026-11-20T03:00:00Z", html_url: "https://github.com/acme/test/issues/123" } },
    screenshots: ["/tmp/x.png"],
    now: new Date("2026-12-01T01:00:00Z"),
    envLabel: "mikan-preview",
    accountOf: () => "一般社員（営業部）",
  };
}

describe("テンプレート ja-default", () => {
  it("先頭は AI 被験者の注記、再現手順が先、根拠と再現スクリプトは折りたたみ、指紋を含む", () => {
    const body = renderIssueBody(input());
    const lines = body.split("\n");
    expect(lines[0]).toBe(AI_NOTICE);
    const order = ["## 現象", "## 再現（行動ログから自動生成）", "## 実際の結果", "## 期待動作", "## スクリーンショット", "## 修正案", "<details><summary>根拠", "<details><summary>再現スクリプト（Playwright）", "## 関連"];
    const idx = order.map((h) => body.indexOf(h));
    expect(idx.every((i) => i >= 0)).toBe(true);
    expect([...idx].sort((a, b) => a - b)).toEqual(idx);
    expect(body).toContain("1. 権限: 一般社員（営業部）でログイン");
    expect(body).toContain("「button \"申請する\"」をクリック → 期待: 申請完了の表示が出る");
    expect(body).toContain("- 決定的再生: 未実施");
    expect(body).toContain("`POST /api/expenses` 500");
    expect(body).toContain("TypeError: x is undefined");
    expect(body).toContain("> step 2「申請ボタンを押したのに何も変わらない。保存されたのか不安」");
    expect(body).toContain("重大度 3（3 回の判定の中央値");
    expect(body).toContain("await page.getByRole('button', { name: '申請する' }).click();");
    expect(body).toContain(`await page.getByRole('textbox', { name: '件名' }).fill("交通費");`);
    expect(body).toContain("- 元 Issue: acme/test#123（クローズ: 2026-11-20 12:00 JST）");
    expect(body).toContain("反映済みかを確認してください");
    expect(extractFingerprint(body)).toBe("autfp0123456789");
    expect(body).not.toContain("慎重な新人でログイン"); // 再現手順はペルソナ名で書かない
  });
});

describe("エクスポート（承認不要のローカル出力）", () => {
  it("reports/<run-id>.md と .json を書く", async () => {
    const store = mkStore();
    const s = seedRun(store);
    await buildDrafts(store, undefined, [s.cluster], mkConfig(), { runId: s.runId });
    const base = mkdtempSync(join(tmpdir(), "aut-export-"));
    const out = exportRun(store, s.runId, mkConfig(), { baseDir: base });
    expect(out.markdown).toBe(join(base, "reports", `${s.runId}.md`));
    expect(existsSync(out.markdown!)).toBe(true);
    const md = readFileSync(out.markdown!, "utf8");
    expect(md).toContain(`# 実行報告 ${s.runId}`);
    expect(md).toContain("申請ボタンを押しても完了表示が出ない");
    expect(md).toContain("## 費用");
    const json = JSON.parse(readFileSync(out.json!, "utf8"));
    expect(json.clusters).toHaveLength(1);
    expect(json.findings).toHaveLength(1);
    expect(json.drafts).toHaveLength(1);
    expect(json.episodes_summary.total).toBe(1);
    expect(json.cost).toHaveProperty("usd");
  });
});
