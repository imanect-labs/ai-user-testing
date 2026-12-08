import { describe, expect, it } from "vitest";
import { findFixCommits, fixDeployment, refsFromComment, type FixSourceApi } from "../src/index.ts";

/** GitHub の読み取りの偽物（タイムライン・コメント・PR・compare） */
function fakeApi(o: {
  timeline?: any[];
  comments?: string[];
  pulls?: Record<string, { merged: boolean; merge_commit_sha?: string; base_repo?: string }>;
  /** `${base}...${head}` → status */
  compare?: Record<string, "ahead" | "behind" | "identical" | "diverged">;
}): FixSourceApi & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async timeline(repo, n) {
      calls.push(`timeline ${repo}#${n}`);
      return o.timeline ?? [];
    },
    async listComments(repo, n) {
      calls.push(`comments ${repo}#${n}`);
      return (o.comments ?? []).map((body) => ({ body }));
    },
    async pull(repo, n) {
      calls.push(`pull ${repo}#${n}`);
      const p = o.pulls?.[`${repo}#${n}`];
      return p ? { merged: p.merged, merge_commit_sha: p.merge_commit_sha, base_repo: p.base_repo ?? repo } : undefined;
    },
    async compare(repo, base, head) {
      calls.push(`compare ${repo} ${base}...${head}`);
      const st = o.compare?.[`${base}...${head}`];
      return st ? { status: st } : undefined;
    },
  };
}

const PATTERN = "(?<repo>[\\w.-]+/[\\w.-]+)#(?<number>\\d+) でマージしました";

describe("修正のコミットを集める", () => {
  it("close したコミット・取り込まれた PR・修正を報告するコメントから集め、重複を除く", async () => {
    const api = fakeApi({
      timeline: [
        { event: "closed", commit_id: "c1", commit_url: "https://api.github.com/repos/acme/app/commits/c1" },
        { event: "cross-referenced", source: { issue: { number: 12, pull_request: { merged_at: "2026-12-01T00:00:00Z" }, repository: { full_name: "acme/app" } } } },
        { event: "cross-referenced", source: { issue: { number: 13, pull_request: { merged_at: null }, repository: { full_name: "acme/app" } } } }, // 取り込まれていない PR
        { event: "commented" },
      ],
      comments: ["acme/app#12 でマージしました（検品: someone）", "acme/app#14 でマージしました", "関係ない話"],
      pulls: { "acme/app#12": { merged: true, merge_commit_sha: "m12" }, "acme/app#14": { merged: true, merge_commit_sha: "m14" } },
    });
    const fixes = await findFixCommits(api, "acme/feedback", 7, [PATTERN]);
    expect(fixes.map((f) => [f.repo, f.sha])).toEqual([
      ["acme/app", "c1"],
      ["acme/app", "m12"],
      ["acme/app", "m14"],
    ]);
    expect(fixes[2]!.via).toContain("修正を報告するコメント");
    expect(api.calls).not.toContain("pull acme/app#13");
  });

  it("コメントの書式はターゲット定義で決める（既定では何も拾わない・sha も指せる・不正な書式は無視）", () => {
    expect(refsFromComment("acme/app#12 でマージしました", [], "x/y")).toEqual([]);
    expect(refsFromComment("Fixed by acme/app@abc1234", ["(?<repo>[\\w.-]+/[\\w.-]+)@(?<sha>[0-9a-f]{7,40})"], "x/y")).toEqual([{ repo: "acme/app", sha: "abc1234" }]);
    expect(refsFromComment("fixed in #99", ["fixed in #(?<number>\\d+)", "(broken"], "acme/app")).toEqual([{ repo: "acme/app", number: 99 }]);
  });
});

describe("修正が動いている版に入っているか（isFixDeployed）", () => {
  const fix = (sha: string, repo = "acme/app") => ({ repo, sha, via: "テスト" });

  it("compare が ahead・identical なら入っている", async () => {
    const api = fakeApi({ compare: { "m1...live": "ahead", "m2...live": "identical" } });
    const r = await fixDeployment(api, [fix("m1"), fix("m2")], "acme/app", "live");
    expect(r.deployed).toBe(true);
    expect(r.detail).toContain("入っている");
  });

  it("behind・diverged のものがあれば入っていない", async () => {
    const api = fakeApi({ compare: { "m1...live": "ahead", "m2...live": "behind" } });
    expect((await fixDeployment(api, [fix("m1"), fix("m2")], "acme/app", "live")).deployed).toBe(false);
    expect((await fixDeployment(fakeApi({ compare: { "m1...live": "diverged" } }), [fix("m1")], "acme/app", "live")).deployed).toBe(false);
  });

  it("確かめられないとき（修正が無い・版が分からない・別のリポジトリ・compare が取れない）は undefined", async () => {
    const api = fakeApi({});
    expect((await fixDeployment(api, [], "acme/app", "live")).deployed).toBeUndefined();
    expect((await fixDeployment(api, [fix("m1")], "acme/app", undefined)).deployed).toBeUndefined();
    expect((await fixDeployment(api, [fix("m1")], undefined, "live")).deployed).toBeUndefined();
    expect((await fixDeployment(api, [fix("m1", "acme/other")], "acme/app", "live")).detail).toContain("以外のリポジトリ");
    expect((await fixDeployment(api, [fix("m1")], "acme/app", "live")).deployed).toBeUndefined();
  });
});
