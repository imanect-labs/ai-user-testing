import { describe, expect, it } from "vitest";
import { attachViaGh, MockGithub, ReportService, RestGithub, startMockGithubServer, type ExecFn } from "../src/index.ts";
import { judge, mkConfig, mkLlm, mkStore, seedRun } from "./fixtures.ts";

const noSleep = async () => {};

async function setup(o: { cfg?: ReturnType<typeof mkConfig>; repoPrivate?: boolean; dropLabels?: boolean; cluster?: Parameters<typeof seedRun>[1] } = {}) {
  const store = mkStore();
  const gh = new MockGithub().addRepo("acme/test", { private: o.repoPrivate ?? true, dropLabels: o.dropLabels }).addRepo("acme/platform");
  const { llm } = mkLlm(store, judge("different"));
  const attached: string[][] = [];
  const svc = new ReportService({
    store,
    gh,
    llm,
    config: o.cfg ?? mkConfig(),
    sleep: noSleep,
    attach: async (repo, n, files) => {
      gh.recordAttach(repo, n, files, "test-attach");
      attached.push(files);
      return { ok: true, method: "gh_attach" };
    },
  });
  await svc.syncMirror();
  const s = seedRun(store, o.cluster);
  const out = await svc.buildDrafts([s.cluster], { runId: s.runId });
  return { store, gh, svc, draft: out[0]!.draft!, attached, seeded: s };
}

describe("承認と起票（唯一の書き込み経路）", () => {
  it("approveAndPublish を呼ぶまで GitHub には何も書かない", async () => {
    const { gh, svc, draft, store } = await setup();
    expect(draft.status).toBe("pending");
    svc.editDraft(draft.id, { title: "編集した題名" }, "alice");
    svc.snooze(draft.id, "alice");
    svc.restore(draft.id, "alice");
    await svc.syncMirror();
    expect(gh.writes).toHaveLength(0);

    const r = await svc.approveAndPublish(draft.id, { approver: "alice", editedBody: draft.body + "\n追記" });
    expect(r.status).toBe("published");
    if (r.status !== "published") return;
    expect(gh.writes.filter((w) => w.op === "create_issue")).toHaveLength(1);
    expect(gh.writes[0]?.caller).toBe("report.approval:alice");
    const issue = (await gh.getIssue("acme/test", r.number))!;
    expect(issue.title).toBe("編集した題名");
    expect(issue.body).toContain("追記");
    expect(issue.body).toContain(draft.fingerprint);
    // スクリーンショットは承認後に添付
    expect(r.screenshots).toBe("gh_attach");
    expect(gh.writes.some((w) => w.op === "attach")).toBe(true);
    const saved = store.draft(draft.id)!;
    expect(saved.status).toBe("published");
    expect(saved.published?.number).toBe(r.number);
    expect(saved.decided_by).toBe("alice");
    expect(store.auditLog().some((a) => a.action === "github.issue_created")).toBe(true);
    // 起票済みは再承認できない
    expect((await svc.approveAndPublish(draft.id, { approver: "alice" })).status).toBe("refused");
  });

  it("却下・統合・分割も書き込まない", async () => {
    const { gh, svc, store, draft } = await setup();
    const s2 = seedRun(store, { cluster: { fingerprint: "autfpbbbbbbbbbb", title: "別の問題", normalized: "検索が遅い" } });
    const [o2] = await svc.buildDrafts([s2.cluster], { runId: s2.runId });
    const primary = svc.merge([draft.id, o2!.draft!.id], "bob");
    expect(primary.seen_count).toBe(2);
    expect(store.draft(o2!.draft!.id)?.status).toBe("merged");
    svc.unmerge(o2!.draft!.id, "bob");
    expect(store.draft(o2!.draft!.id)?.status).toBe("pending");
    svc.reject(draft.id, "誤検知", "bob");
    expect(store.draft(draft.id)?.reject_reason).toBe("誤検知");
    expect(gh.writes).toHaveLength(0);
  });

  it("セキュリティ所見は public のリポジトリには起票しない", async () => {
    const { gh, svc, draft, store } = await setup({ repoPrivate: false, cluster: { cluster: { category: "security" }, finding: { category: "security", tags: ["security"] } } });
    expect(draft.caution.some((c) => c.startsWith("セキュリティ関連"))).toBe(true);
    const r = await svc.approveAndPublish(draft.id, { approver: "alice" });
    expect(r.status).toBe("refused");
    expect(gh.writes).toHaveLength(0);
    expect(store.draft(draft.id)?.status).toBe("pending");
  });

  it("セキュリティ所見は、private でも security_ok を付けていない起票先には起票しない", async () => {
    const sec = { cluster: { category: "security" as const }, finding: { category: "security" as const, tags: ["security"] } };
    const a = await setup({ repoPrivate: true, cluster: sec });
    const r = await a.svc.approveAndPublish(a.draft.id, { approver: "alice" });
    expect(r.status).toBe("refused");
    expect(r.status === "refused" && r.reason).toMatch(/security_ok/);
    expect(a.gh.writes).toHaveLength(0);
    const b = await setup({ repoPrivate: true, cluster: sec, cfg: mkConfig({}, { security_ok: true }) });
    expect((await b.svc.approveAndPublish(b.draft.id, { approver: "alice" })).status).toBe("published");
  });

  it("1 日の上限を超える分は承認済みのまま翌日に回す", async () => {
    const cfg = mkConfig({}, { limits: { per_day: 1, queue_max: 100, min_interval_ms: 0 } });
    const { gh, svc, draft, store } = await setup({ cfg });
    const s2 = seedRun(store, { cluster: { fingerprint: "autfpcccccccccc", title: "別の問題", normalized: "検索が遅い" } });
    const [o2] = await svc.buildDrafts([s2.cluster], { runId: s2.runId });
    expect((await svc.approveAndPublish(draft.id, { approver: "alice" })).status).toBe("published");
    const r2 = await svc.approveAndPublish(o2!.draft!.id, { approver: "alice" });
    expect(r2.status).toBe("deferred");
    expect(store.draft(o2!.draft!.id)?.status).toBe("approved");
    expect(gh.writes.filter((w) => w.op === "create_issue")).toHaveLength(1);
  });

  it("作成後にタイムアウトしても、ミラーで作成済みを確かめて二重に作らない", async () => {
    const { gh, svc, draft } = await setup();
    gh.failNext("timeout_after_create");
    const r = await svc.approveAndPublish(draft.id, { approver: "alice" });
    expect(r.status).toBe("published");
    if (r.status === "published") expect(r.recovered).toBe(true);
    expect(gh.repos.get("acme/test")!.issues).toHaveLength(1);
  });

  it("作成前に失敗したら failed にし、再試行で 1 件だけ作る", async () => {
    const { gh, svc, draft, store } = await setup();
    gh.failNext("timeout_before_create");
    const r1 = await svc.approveAndPublish(draft.id, { approver: "alice" });
    expect(r1.status).toBe("failed");
    expect(store.draft(draft.id)?.status).toBe("failed");
    const r2 = await svc.approveAndPublish(draft.id, { approver: "alice" });
    expect(r2.status).toBe("published");
    const r3 = await svc.approveAndPublish(draft.id, { approver: "alice" });
    expect(r3.status).toBe("refused");
    expect(gh.repos.get("acme/test")!.issues).toHaveLength(1);
  });

  it("承認直前のミラー更新で人が立てた重複が見つかれば、起票せず承認待ちに戻す", async () => {
    const store = mkStore();
    const gh = new MockGithub().addRepo("acme/test").addRepo("acme/platform");
    const { llm } = mkLlm(store, (req) => ({ verdict: req.prompt.includes("人が報告") ? "same" : "different", reason: "r" }));
    const svc = new ReportService({ store, gh, llm, config: mkConfig(), sleep: noSleep, attach: async () => ({ ok: false, reason: "x" }) });
    await svc.syncMirror();
    const s = seedRun(store);
    const [o] = await svc.buildDrafts([s.cluster], { runId: s.runId });
    gh.seedIssue("acme/test", { title: "申請ボタンで完了表示が出ない（人が報告）", body: "人が報告した" });
    const r = await svc.approveAndPublish(o!.draft!.id, { approver: "alice" });
    expect(r.status).toBe("needs_review");
    expect(r.draft.status).toBe("pending");
    expect(r.draft.dedup.verdict).toBe("duplicate_open");
    expect(gh.writes).toHaveLength(0);
  });

  it("添付に失敗したら link_only、捨てられたラベルを検知する、コメント案はコメントとして書く", async () => {
    const store = mkStore();
    const gh = new MockGithub().addRepo("acme/test", { dropLabels: true }).addRepo("acme/platform");
    const { llm } = mkLlm(store, judge("same"));
    const cfg = mkConfig({}, { labels: { base: ["source:ai-user-test"], by_category: { bug: ["bug"] } } });
    const svc = new ReportService({ store, gh, llm, config: cfg, sleep: noSleep, attach: async () => ({ ok: false, reason: "gh 2.89.0 は --attach に未対応" }) });
    await svc.syncMirror();
    const s = seedRun(store);
    const [o] = await svc.buildDrafts([s.cluster], { runId: s.runId });
    expect(o!.draft!.labels).toEqual(["source:ai-user-test", "bug"]);
    const r = await svc.approveAndPublish(o!.draft!.id, { approver: "alice" });
    expect(r.status).toBe("published");
    if (r.status !== "published") return;
    expect(r.screenshots).toBe("link_only");
    expect(r.screenshotReason).toContain("未対応");
    expect(r.missingLabels).toEqual(["source:ai-user-test", "bug"]);

    // 次の実行で同じ問題 → open の自分の Issue へのコメント案
    const s2 = seedRun(store);
    const [o2] = await svc.buildDrafts([s2.cluster], { runId: s2.runId });
    expect(o2!.draft!.kind).toBe("comment");
    expect(o2!.draft!.target_issue).toBe(r.number);
    const rc = await svc.approveAndPublish(o2!.draft!.id, { approver: "bob" });
    expect(rc.status).toBe("published");
    expect(gh.writes.map((w) => `${w.op}:${w.caller}`)).toEqual(["create_issue:report.approval:alice", "create_comment:report.approval:bob"]);
  });
});

describe("RestGithub（モック HTTP サーバ）", () => {
  it("一覧・作成・コメントと ETag の 304、二次レート制限のバックオフ", async () => {
    const srv = await startMockGithubServer(new MockGithub().addRepo("acme/test"));
    try {
      srv.mock.seedIssue("acme/test", { title: "既存", body: "人が立てた" });
      const slept: number[] = [];
      const gh = new RestGithub({ baseUrl: srv.url, token: "t0ken", minIntervalMs: 0, sendCallerHeader: true, sleep: async (ms) => void slept.push(ms) });
      const l1 = await gh.listIssues("acme/test");
      expect(l1.items.map((i) => i.title)).toEqual(["既存"]);
      expect(l1.etag).toBeTruthy();
      const l2 = await gh.listIssues("acme/test", { etag: l1.etag });
      expect(l2.notModified).toBe(true);
      expect(srv.requests.at(-1)?.ifNoneMatch).toBe(l1.etag);

      const created = await gh.createIssue("acme/test", { title: "新規", body: "本文", labels: ["bug"] }, { caller: "report.approval:alice" });
      expect(created.number).toBe(2);
      expect(created.labels).toEqual(["bug"]);
      const c = await gh.createComment("acme/test", 2, "再現しました", { caller: "report.approval:alice" });
      expect(c.html_url).toContain("issuecomment");
      expect((await gh.listComments("acme/test", 2))[0]?.body).toBe("再現しました");
      expect(srv.mock.writes.map((w) => w.caller)).toEqual(["report.approval:alice", "report.approval:alice"]);
      const l3 = await gh.listIssues("acme/test", { etag: l1.etag });
      expect(l3.notModified).toBe(false);
      expect(l3.items).toHaveLength(2);
      expect((await gh.getRepo("acme/test")).private).toBe(true);
      expect(await gh.getIssue("acme/test", 99)).toBeUndefined();

      srv.rateLimitNext(1, 2);
      const l4 = await gh.listIssues("acme/test");
      expect(l4.items).toHaveLength(2);
      expect(slept).toContain(2000);
      // トークンはリクエストにだけ載り、例外メッセージに出ない
      await expect(gh.listIssues("acme/nope")).rejects.not.toThrow(/t0ken/);
    } finally {
      await srv.close();
    }
  });

  it("書き込みは直列で min_interval_ms 以上空ける", async () => {
    const srv = await startMockGithubServer(new MockGithub().addRepo("acme/test"));
    try {
      const gh = new RestGithub({ baseUrl: srv.url, token: "t", minIntervalMs: 50 });
      const t0 = Date.now();
      await Promise.all([gh.createIssue("acme/test", { title: "a", body: "" }), gh.createIssue("acme/test", { title: "b", body: "" }), gh.createIssue("acme/test", { title: "c", body: "" })]);
      expect(Date.now() - t0).toBeGreaterThanOrEqual(95);
      expect(srv.mock.repos.get("acme/test")!.issues.map((i) => i.title)).toEqual(["a", "b", "c"]);
    } finally {
      await srv.close();
    }
  });
});

describe("attachViaGh", () => {
  const files = ["/tmp/a.png"];
  const exists = () => true;
  it("gh が古い・無いときは失敗を返して link_only に回す", async () => {
    const old: ExecFn = async () => ({ code: 0, stdout: "gh version 2.89.0 (2026-03-26)\n", stderr: "" });
    expect(await attachViaGh("acme/test", 1, files, { exec: old, fileExists: exists })).toEqual({ ok: false, reason: expect.stringContaining("2.99.0") });
    const missing: ExecFn = async () => {
      throw Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" });
    };
    expect((await attachViaGh("acme/test", 1, files, { exec: missing, fileExists: exists })).ok).toBe(false);
    expect((await attachViaGh("acme/test", 1, files, { apiBase: "https://ghe.example.com/api/v3", fileExists: exists })).ok).toBe(false);
  });

  it("gh 2.99 以降なら issue comment --attach を呼ぶ", async () => {
    const calls: string[][] = [];
    const exec: ExecFn = async (_cmd, args) => {
      calls.push(args);
      return args[0] === "--version"
        ? { code: 0, stdout: "gh version 2.99.1 (2026-09-10)\n", stderr: "" }
        : { code: 0, stdout: "https://github.com/acme/test/issues/1#issuecomment-9\n", stderr: "" };
    };
    const r = await attachViaGh("acme/test", 1, files, { exec, fileExists: exists });
    expect(r).toEqual({ ok: true, method: "gh_attach", url: "https://github.com/acme/test/issues/1#issuecomment-9" });
    expect(calls[1]).toEqual(["issue", "comment", "1", "--repo", "acme/test", "--body", expect.any(String), "--attach", "/tmp/a.png"]);
  });
});
