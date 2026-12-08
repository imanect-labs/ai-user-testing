import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AutConfig, TargetDef, type Cluster, type IssueDraft } from "@aut/core";
import { Store } from "@aut/store";
import type { FixSourceApi, ReportService } from "@aut/report";
import { reverifyClosed, reverifyLatestKey, type Reproducer, type ReverifyRecord } from "../src/index.ts";

const target = TargetDef.parse({
  kind: "target",
  id: "app",
  base_url: "http://127.0.0.1:1",
  version: { repo: "acme/app" },
  fix_detection: { comment_patterns: ["(?<repo>[\\w.-]+/[\\w.-]+)#(?<number>\\d+) でマージしました"] },
  auth: { login: { form_login: { start: "/", selectors: { username: "#u", password: "#p", submit: "#s" }, success: { role: "button", name: "x" } } } },
});

/** 本ツールが起票して閉じられた課題（#7）と、その元になった実行の記録を作る。 */
function seed(deterministic: boolean) {
  const store = new Store(mkdtempSync(join(tmpdir(), "aut-reverify-")));
  const at = "2026-12-01T00:00:00Z";
  store.append("run_a", { type: "run.started", at, run_id: "run_a", mode: "scenario", target: "app", seed: 1, config: {} });
  store.append("run_a", {
    type: "episode.finished",
    at,
    episode: { id: "ep1", run_id: "run_a", persona_id: "p1", archetype: "a", goal: "経費を申請したい", runtime: "scripted", model: "m", started_at: at, end: "done", claims: [], steps: 3, cost_usd: 0, visited: [] },
  });
  store.append("run_a", {
    type: "finding",
    at,
    finding: { id: "f1", run_id: "run_a", episode_id: "ep1", source: deterministic ? "deterministic" : "llm", category: "bug", labels: [], title: "申請で 500", symptom: "500 が出る", route: "/expenses", evidence_steps: [2], expected: "", suggestion: "", severity_votes: [], severity: 3, confidence: 0.9, verification: {}, persona_id: "p1", archetype: "a", tags: [] },
  });
  const cluster: Cluster = { id: "cl1", fingerprint: "autfp0123456789", title: "申請で 500", category: "bug", route: "/expenses", normalized: "申請 500", finding_ids: ["f1"], representative: "f1", severity: 3, severity_spread: 0, confidence: 0.9, exposure_rate: 1, archetypes: ["a"], priority: 3, sources: [deterministic ? "deterministic" : "llm"], deterministic, reproduced: true };
  store.append("run_a", { type: "cluster", at, cluster });
  const draft: IssueDraft = { id: "d1", cluster_id: "cl1", fingerprint: cluster.fingerprint, sink: "acme/feedback", kind: "issue", title: "申請で 500", body: `本文 ${cluster.fingerprint}`, labels: [], screenshots: [], dedup: { verdict: "new", candidates: [], reason: "" }, caution: [], status: "published", created_at: at, published: { number: 7, url: "https://github.com/acme/feedback/issues/7" }, seen_count: 1 };
  store.putDraft(draft);
  store.upsertMirrorIssue("acme/feedback", { number: 7, state: "closed", state_reason: "completed", title: "申請で 500", body: draft.body, labels: [], updated_at: at, closed_at: at, html_url: draft.published!.url });
  return { store, cluster };
}

/** #7 は acme/app#12（m12）で直したことになっている。live に入っているかは compare で決める */
function gh(status: "ahead" | "behind"): FixSourceApi & { getIssue: (r: string, n: number) => Promise<any> } {
  return {
    timeline: async () => [],
    listComments: async (_r, n) => (n === 7 || n === 116 ? [{ body: "acme/app#12 でマージしました" }] : []),
    pull: async () => ({ merged: true, merge_commit_sha: "m12", base_repo: "acme/app" }),
    compare: async () => ({ status }),
    getIssue: async (repo, n) => (n === 116 ? { number: 116, title: "表が読み上げで読めない", body: "canvas で描かれている", state: "closed", state_reason: "completed", labels: [], updated_at: "x", html_url: `https://github.com/${repo}/issues/116` } : undefined),
  };
}

function reproducer(o: Partial<Reproducer> = {}) {
  const calls: string[] = [];
  const base: Reproducer = {
    replay: async () => ({ reproduced: true, reached: true, detail: "同じ症状が再現した" }),
    actor: async () => ({ runId: "run_b", clusters: [] }),
    investigate: async () => ({ runId: "run_inv", investigation: { verdict: "false_positive", confidence: 0.9, summary: "直っている", reproduced: false, checks: [], root_cause: null, cause_of_doubt: "none", issue: null, cluster_id: "x", fingerprint: "", title: "t", at: "x", usd: 0 } }),
    ...o,
  };
  // どれが呼ばれたかを記録する
  const r: Reproducer = {
    replay: (c) => (calls.push("replay"), base.replay(c)),
    actor: (c, s) => (calls.push("actor"), base.actor(c, s)),
    investigate: (i, f, s) => (calls.push("investigate"), base.investigate(i, f, s)),
  };
  return { r, calls };
}

/** buildDrafts の偽物: 渡されたクラスタが元の課題と同じなら「再発」の起票案を作る */
function fakeReport(sameFingerprint?: string) {
  const built: Cluster[][] = [];
  const svc = {
    syncMirror: async () => [],
    buildDrafts: async (clusters: Cluster[]) => {
      built.push(clusters);
      return clusters.map((c) =>
        c.fingerprint === sameFingerprint
          ? { cluster_id: c.id, verdict: "recurrence" as const, result: "created" as const, reason: "acme/feedback#7 は修正済みで…再発", draft: { id: `draft_${c.id}`, target_issue: 7 } as IssueDraft }
          : { cluster_id: c.id, verdict: "new" as const, result: "created" as const, reason: "新規", draft: { id: `draft_${c.id}` } as IssueDraft },
      );
    },
  } as unknown as ReportService;
  return { svc, built };
}

const config = AutConfig.parse({});

describe("closed 課題の再検証", () => {
  it("修正が反映済みで、決定的再生で再現したら、再発の起票案を積む", async () => {
    const { store, cluster } = seed(true);
    const { r, calls } = reproducer();
    const rep = fakeReport(cluster.fingerprint);
    const recs = await reverifyClosed({ store, config, targetDef: target, gh: gh("ahead"), report: rep.svc, version: async () => "live", reproducer: r });
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ issue: "acme/feedback#7", deployed: true, outcome: "reproduced", method: "replay", draft_ids: ["draft_cl1"] });
    expect(calls).toEqual(["replay"]);
    expect(store.getKv<ReverifyRecord>(reverifyLatestKey("acme/feedback#7"))?.outcome).toBe("reproduced");
  });

  it("再生で同じ症状が出なければ「直った」。同じ版では確かめ直さない", async () => {
    const { store } = seed(true);
    const { r, calls } = reproducer({ replay: async () => ({ reproduced: false, reached: true, detail: "同じ症状は再現しなかった" }) });
    const first = await reverifyClosed({ store, config, targetDef: target, gh: gh("ahead"), version: async () => "live", reproducer: r });
    expect(first[0]).toMatchObject({ outcome: "fixed", method: "replay" });
    const again = await reverifyClosed({ store, config, targetDef: target, gh: gh("ahead"), version: async () => "live", reproducer: r });
    expect(again[0]!.outcome).toBe("fixed");
    expect(calls).toEqual(["replay"]);
  });

  it("LLM が見つけた課題・再生が途中で止まったものは、アクターでやり直して同じ課題が出るかで決める", async () => {
    const { store } = seed(false);
    const { r, calls } = reproducer({ actor: async () => ({ runId: "run_b", clusters: [{ id: "cl_b", fingerprint: "autfpother" } as Cluster] }) });
    const rep = fakeReport("autfp0123456789");
    const recs = await reverifyClosed({ store, config, targetDef: target, gh: gh("ahead"), report: rep.svc, version: async () => "live", reproducer: r });
    expect(calls).toEqual(["actor"]); // 決定的でない課題は再生しない
    expect(recs[0]).toMatchObject({ outcome: "fixed", method: "actor", run_id: "run_b" });

    const { store: s2 } = seed(true);
    const r2 = reproducer({
      replay: async () => ({ reproduced: false, reached: false, detail: "再生できなかった: 要素が無い" }),
      actor: async () => ({ runId: "run_c", clusters: [{ id: "cl_c", fingerprint: "autfp0123456789" } as Cluster] }),
    });
    const recs2 = await reverifyClosed({ store: s2, config, targetDef: target, gh: gh("ahead"), report: fakeReport("autfp0123456789").svc, version: async () => "live", reproducer: r2.r });
    expect(recs2[0]).toMatchObject({ outcome: "reproduced", method: "actor", run_id: "run_c" });
  });

  it("修正が今の版に入っていなければ、再現を試みずに「未反映」と記録する", async () => {
    const { store } = seed(true);
    const { r, calls } = reproducer();
    const recs = await reverifyClosed({ store, config, targetDef: target, gh: gh("behind"), version: async () => "live", reproducer: r });
    expect(recs[0]).toMatchObject({ deployed: false, outcome: "not_deployed" });
    expect(calls).toEqual([]);
  });

  it("手元に記録が無い課題（指定したもの）は、調査役で確かめる", async () => {
    const { store } = seed(true);
    const { r, calls } = reproducer();
    const recs = await reverifyClosed({ store, config, targetDef: target, gh: gh("ahead"), version: async () => "live", reproducer: r }, ["acme/feedback#116"]);
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ issue: "acme/feedback#116", outcome: "fixed", method: "investigator" });
    expect(calls).toEqual(["investigate"]);
  });
});
