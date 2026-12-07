import { describe, expect, it } from "vitest";
import { buildDrafts, jobStoryOf, renderIssueTitle } from "../src/index.ts";
import { judge, mkConfig, mkLlm, mkStore, seedRun } from "./fixtures.ts";

const FEATURE = {
  cluster: { category: "feature_request" as const, title: "経費を下書きのまま保存したい" },
  finding: {
    category: "feature_request" as const,
    title: "経費を下書きのまま保存したい",
    symptom: "領収書が手元に揃わず、入力途中の申請を残せないので、メモ帳に書き写してあきらめた",
    job_story: "When 領収書が揃う前に申請を書き始めたとき, I want 下書きとして保存したい, so I can 揃ってから続きを書ける",
  },
};

async function draftOf(o: Parameters<typeof seedRun>[1], sinkOver: Record<string, unknown> = {}) {
  const store = mkStore();
  const { llm } = mkLlm(store, judge("different"));
  const s = seedRun(store, o);
  const r = await buildDrafts(store, llm, [s.cluster], mkConfig({}, sinkOver), { runId: s.runId });
  return r[0]!.draft!;
}

describe("新機能の提案の起票案", () => {
  it("題名に【要望】が付き、本文は求められている機能 → 困った場面 の順で始まる", async () => {
    const d = await draftOf(FEATURE);
    expect(d.title).toBe("【要望】経費を下書きのまま保存したい");
    const story = d.body.indexOf("## 求められている機能");
    const situation = d.body.indexOf("## 困った場面（回避策・あきらめた理由）");
    const repro = d.body.indexOf("## 再現（行動ログから自動生成）");
    expect(story).toBeGreaterThan(0);
    expect(situation).toBeGreaterThan(story);
    expect(repro).toBeGreaterThan(situation);
    expect(d.body).toContain("When 領収書が揃う前に申請を書き始めたとき");
    expect(d.body).toContain("メモ帳に書き写してあきらめた");
    expect(d.body).not.toContain("## 現象");
  });

  it("title_prefix を空にすれば付けない。不具合には付けない", async () => {
    expect((await draftOf(FEATURE, { title_prefix: {} })).title).toBe("経費を下書きのまま保存したい");
    const bug = await draftOf({});
    expect(bug.title).toBe("申請ボタンを押しても完了表示が出ない");
    expect(bug.body).toContain("## 現象");
  });

  it("再発なら【再発】【要望】の順。調査役の題名にも付き、二重には付けない", () => {
    const cluster = { category: "feature_request" as const, title: "下書き保存" };
    const prefix = { feature_request: "【要望】" };
    expect(renderIssueTitle({ cluster, verdict: { verdict: "recurrence", reason: "" } } as never, { prefix })).toBe("【再発】【要望】下書き保存");
    expect(renderIssueTitle({ cluster, verdict: { verdict: "new", reason: "" } } as never, { prefix, base: "【要望】申請を下書き保存できない" })).toBe("【要望】申請を下書き保存できない");
  });

  it("古い記録（symptom の末尾にジョブストーリー）からも求める機能を取り出す", () => {
    const js = jobStoryOf({ symptom: "途中で保存できない\nジョブストーリー: When A, I want B, so I can C" });
    expect(js).toEqual({ story: "When A, I want B, so I can C", situation: "途中で保存できない" });
    expect(jobStoryOf({ symptom: "x", job_story: "When D" }).story).toBe("When D");
  });
});
