import { describe, expect, it } from "vitest";
import { Bm25Index, buildDrafts, extractFingerprint, fingerprintOf, judgeDedup, MockGithub, syncMirror, tokenize } from "../src/index.ts";
import { judge, mkConfig, mkLlm, mkStore, seedRun } from "./fixtures.ts";

describe("textsim", () => {
  it("日本語を文字 bigram と英数字の単語に分け、BM25 で近い文書を上位にする", () => {
    expect(tokenize("申請ボタン API500")).toEqual(expect.arrayContaining(["申請", "請ボ", "api500"]));
    const idx = new Bm25Index<string>();
    idx.add("a", "経費の申請ボタンを押しても完了表示が出ない", "a");
    idx.add("b", "ログイン画面でパスワードを忘れたリンクが見つからない", "b");
    idx.add("c", "Dark mode toggle missing", "c");
    expect(idx.search("申請ボタンで完了の表示が出ない", 3)[0]?.id).toBe("a");
  });

  it("指紋は autfp＋16 進 10 桁で、本文から取り出せる", () => {
    const fp = fingerprintOf({ fingerprint: "", route: "/x", element: '承認待ち (3)', normalized: "n", deterministic: false });
    expect(fp).toMatch(/^autfp[0-9a-f]{10}$/);
    expect(fingerprintOf({ fingerprint: "", route: "/x", element: '承認待ち (12)', normalized: "n", deterministic: false })).toBe(fp);
    expect(extractFingerprint(`- 指紋: ${fp}\n`)).toBe(fp);
    expect(extractFingerprint("指紋なし")).toBeUndefined();
  });
});

describe("Issue ミラー", () => {
  it("since＋ETag で差分取り込みし、状態の変化（close・state_reason）も反映する", async () => {
    const store = mkStore();
    const gh = new MockGithub().addRepo("acme/test");
    gh.seedIssue("acme/test", { title: "一件目", body: "b" });
    const r1 = await syncMirror(store, gh, ["acme/test"]);
    expect(r1[0]).toMatchObject({ fetched: 1, notModified: false });
    await syncMirror(store, gh, ["acme/test"]); // 境界の 1 件を取り直して ETag を保存
    const r3 = await syncMirror(store, gh, ["acme/test"]);
    expect(r3[0]?.notModified).toBe(true);
    gh.updateIssue("acme/test", 1, { state: "closed", state_reason: "not_planned", labels: ["wontfix"] });
    const r4 = await syncMirror(store, gh, ["acme/test"]);
    expect(r4[0]?.fetched).toBe(1);
    expect(store.mirrorIssues(["acme/test"])[0]).toMatchObject({ state: "closed", state_reason: "not_planned", labels: ["wontfix"] });
    const r5 = await syncMirror(store, gh, ["acme/unknown"]);
    expect(r5[0]?.error).toBeTruthy();
  });
});

describe("重複判定（内部＋GitHub）", () => {
  it("内部だけにある承認待ちの起票案と指紋が同じなら、新しい起票案を積まず件数だけ更新する", async () => {
    const store = mkStore();
    const cfg = mkConfig();
    const first = seedRun(store, { cluster: { deterministic: true, sources: ["deterministic"] } });
    const r1 = await buildDrafts(store, undefined, [first.cluster], cfg, { runId: first.runId });
    expect(r1[0]?.result).toBe("created");
    const second = seedRun(store, { cluster: { deterministic: true, sources: ["deterministic"] } });
    const r2 = await buildDrafts(store, undefined, [second.cluster], cfg, { runId: second.runId });
    expect(r2[0]?.result).toBe("bumped");
    const pending = store.drafts({ status: "pending" });
    expect(pending).toHaveLength(1);
    expect(pending[0]?.seen_count).toBe(2);
  });

  it("非決定的な所見の指紋一致は LLM で判定し、同一なら件数だけ更新する", async () => {
    const store = mkStore();
    const { llm, rt } = mkLlm(store, judge("same"));
    const cfg = mkConfig();
    const a = seedRun(store);
    await buildDrafts(store, llm, [a.cluster], cfg, { runId: a.runId });
    const b = seedRun(store);
    const r = await buildDrafts(store, llm, [b.cluster], cfg, { runId: b.runId });
    expect(r[0]?.result).toBe("bumped");
    expect(rt.calls.length).toBeGreaterThanOrEqual(2);
    expect(rt.calls.every((c) => c.role === "dedup")).toBe(true);
    expect(store.drafts({ status: "pending" })).toHaveLength(1);
  });

  it("人が立てた open の Issue（日本語の似た文面）と同一なら duplicate_open で、コメント案を作る", async () => {
    const store = mkStore();
    const gh = new MockGithub().addRepo("acme/test").addRepo("acme/platform");
    gh.seedIssue("acme/platform", { title: "経費申請で申請ボタンを押しても何も表示されない", body: "申請ボタンを押したあと完了の表示が出ず、二重申請してしまう" });
    gh.seedIssue("acme/platform", { title: "ダッシュボードのグラフが崩れる", body: "幅が狭いとグラフがはみ出す" });
    await syncMirror(store, gh, ["acme/test", "acme/platform"]);
    const { llm } = mkLlm(store, (req) => ({ verdict: req.prompt.includes("申請ボタン") && req.prompt.includes("二重申請") ? "same" : "different", reason: "同じ症状" }));
    const s = seedRun(store, { cluster: { fingerprint: "autfpaaaaaaaaaa" } });
    const r = await buildDrafts(store, llm, [s.cluster], mkConfig(), { runId: s.runId });
    expect(r[0]?.verdict).toBe("duplicate_open");
    const d = r[0]?.draft;
    expect(d?.kind).toBe("comment");
    expect(d?.sink).toBe("acme/platform");
    expect(d?.target_issue).toBe(1);
    expect(d?.body.split("\n")[0]).toContain("AI 被験者");
    expect(gh.writes).toHaveLength(0); // 起票案を作るだけで書き込まない
  });

  it("comment_on_reproduce が無効なら open の重複は記録のみ", async () => {
    const store = mkStore();
    const gh = new MockGithub().addRepo("acme/test").addRepo("acme/platform");
    gh.seedIssue("acme/test", { title: "申請ボタンを押しても完了表示が出ない", body: "経費申請" });
    await syncMirror(store, gh, ["acme/test"]);
    const { llm } = mkLlm(store, judge("same"));
    const s = seedRun(store);
    const r = await buildDrafts(store, llm, [s.cluster], mkConfig({}, { comment_on_reproduce: false }), { runId: s.runId });
    expect(r[0]?.result).toBe("suppressed");
    expect(r[0]?.draft?.status).toBe("suppressed");
  });

  it("closed/completed は、版で確かめられなければ unverified_recurrence、反映済みなら recurrence", async () => {
    const store = mkStore();
    const gh = new MockGithub().addRepo("acme/test").addRepo("acme/platform");
    gh.seedIssue("acme/test", { title: "申請ボタンを押しても完了表示が出ない", body: "経費申請画面", state: "closed", state_reason: "completed", closed_at: "2026-11-20T00:00:00Z" });
    await syncMirror(store, gh, ["acme/test"]);
    const { llm } = mkLlm(store, judge("same"));
    const a = seedRun(store);
    const r1 = await buildDrafts(store, llm, [a.cluster], mkConfig(), { runId: a.runId });
    expect(r1[0]?.verdict).toBe("unverified_recurrence");
    const d1 = r1[0]!.draft!;
    expect(d1.status).toBe("pending");
    expect(d1.title.startsWith("【再発】")).toBe(true);
    expect(d1.target_issue).toBe(1);
    expect(d1.body).toContain("元 Issue: acme/test#1");
    expect(d1.caution.some((c) => c.startsWith("再発か未確認"))).toBe(true);

    const store2 = mkStore();
    await syncMirror(store2, gh, ["acme/test"]);
    const b = seedRun(store2);
    const { llm: llm2 } = mkLlm(store2, judge("same"));
    const r2 = await buildDrafts(store2, llm2, [b.cluster], mkConfig({}, { labels: { base: [], by_category: { regression: ["regression"] } } }), { runId: b.runId, isFixDeployed: () => true });
    expect(r2[0]?.verdict).toBe("recurrence");
    expect(r2[0]?.draft?.labels).toContain("regression");
    expect(r2[0]?.draft?.caution.some((c) => c.startsWith("再発か未確認"))).toBe(false);
  });

  it("not_planned・wontfix と同一なら起票案にしない（suppressed）", async () => {
    for (const issue of [
      { state: "closed" as const, state_reason: "not_planned" },
      { state: "closed" as const, state_reason: "completed", labels: ["wontfix"] },
    ]) {
      const store = mkStore();
      const gh = new MockGithub().addRepo("acme/test").addRepo("acme/platform");
      gh.seedIssue("acme/platform", { title: "申請ボタンを押しても完了表示が出ない", body: "仕様です", ...issue });
      await syncMirror(store, gh, ["acme/platform"]);
      const { llm } = mkLlm(store, judge("same"));
      const s = seedRun(store);
      const r = await buildDrafts(store, llm, [s.cluster], mkConfig(), { runId: s.runId });
      expect(r[0]?.verdict).toBe("not_planned");
      expect(r[0]?.draft?.status).toBe("suppressed");
      expect(store.drafts({ status: "pending" })).toHaveLength(0);
    }
  });

  it("重複として閉じた Issue は重複先をたどって判定し直す", async () => {
    const store = mkStore();
    const gh = new MockGithub().addRepo("acme/test").addRepo("acme/platform");
    gh.seedIssue("acme/platform", { title: "完了表示が出ない（親）", body: "親 Issue" });
    gh.seedIssue("acme/test", { title: "申請ボタンを押しても完了表示が出ない", body: "Duplicate of acme/platform#1", state: "closed", state_reason: "duplicate" });
    await syncMirror(store, gh, ["acme/test", "acme/platform"]);
    const { llm } = mkLlm(store, (req) => ({ verdict: req.prompt.includes("Duplicate of") ? "same" : "different", reason: "r" }));
    const s = seedRun(store);
    const r = await judgeDedup(store, llm, s.cluster, { sinkRepo: "acme/test", dedupAgainst: ["acme/platform"] });
    expect(r.verdict).toBe("duplicate_open");
    expect(r.targetIssue?.repo).toBe("acme/platform");
    expect(r.targetIssue?.number).toBe(1);
  });

  it("提示順を入れ替えた 2 回の判定が割れたら ambiguous（要注意つきで承認待ちへ）", async () => {
    const store = mkStore();
    const gh = new MockGithub().addRepo("acme/test").addRepo("acme/platform");
    gh.seedIssue("acme/test", { title: "申請ボタンを押しても完了表示が出ない", body: "経費申請" });
    await syncMirror(store, gh, ["acme/test"]);
    const { llm, rt } = mkLlm(store, (_req, call) => ({ verdict: call % 2 === 0 ? "same" : "different", reason: `call ${call}` }));
    const s = seedRun(store);
    const r = await buildDrafts(store, llm, [s.cluster], mkConfig(), { runId: s.runId });
    expect(r[0]?.verdict).toBe("ambiguous");
    expect(r[0]?.draft?.status).toBe("pending");
    expect(r[0]?.draft?.caution).toContain("重複の可能性（判定が曖昧）");
    // 2 回目の呼び出しは報告 X/Y が入れ替わっている
    const [c0, c1] = rt.calls;
    const x0 = c0!.prompt.split("## 報告 Y")[0];
    const y1 = c1!.prompt.split("## 報告 Y")[1];
    expect(x0?.replace("## 報告 X", "").trim()).toBe(y1?.split("報告 X と報告 Y は")[0]?.trim());
  });

  it("過去に却下した起票案と同一なら rejected_before で再提示しない（件数は更新）", async () => {
    const store = mkStore();
    const cfg = mkConfig();
    const { llm } = mkLlm(store, judge("same"));
    const a = seedRun(store);
    const [o] = await buildDrafts(store, llm, [a.cluster], cfg, { runId: a.runId });
    const rejected = { ...o!.draft!, status: "rejected" as const, reject_reason: "仕様" };
    store.putDraft(rejected);
    const b = seedRun(store);
    const r = await buildDrafts(store, llm, [b.cluster], cfg, { runId: b.runId });
    expect(r[0]?.verdict).toBe("rejected_before");
    expect(r[0]?.draft?.status).toBe("suppressed");
    expect(store.draft(rejected.id)?.seen_count).toBe(2);
    expect(store.drafts({ status: "pending" })).toHaveLength(0);
  });

  it("候補が無ければ new、承認待ちの上限を超える分は積まない", async () => {
    const store = mkStore();
    const { llm } = mkLlm(store, judge("different"));
    const a = seedRun(store, { cluster: { fingerprint: "autfp1111111111", title: "A", normalized: "検索結果の並び順が変" } });
    const b = seedRun(store, { runId: a.runId, cluster: { fingerprint: "autfp2222222222", title: "B", normalized: "ヘルプのリンク切れ", priority: 0 } });
    const r = await buildDrafts(store, llm, [a.cluster, b.cluster], mkConfig({}, { limits: { per_day: 10, queue_max: 1, min_interval_ms: 0 } }), { runId: a.runId });
    expect(r.map((x) => x.result)).toEqual(["created", "skipped"]);
    expect(r[0]?.verdict).toBe("new");
  });
});
