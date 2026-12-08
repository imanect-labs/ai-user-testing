import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AutConfig } from "@aut/core";
import { Store, type Job } from "@aut/store";
import { Daemon, DaemonLock, createApp, dueOccurrence, type DaemonDeps, type JobOutcome } from "../src/index.ts";

/** 差し替えられる時計 */
function clock(iso: string) {
  const c = { t: Date.parse(iso), now: () => new Date(c.t), set: (s: string) => (c.t = Date.parse(s)), add: (ms: number) => (c.t += ms) };
  return c;
}

/** 外から終わらせられるジョブ */
function controllableRunner() {
  const pending: { job: Job; resolve: (o: JobOutcome) => void }[] = [];
  const runJob: DaemonDeps["runJob"] = (job) => new Promise((resolve) => pending.push({ job, resolve }));
  return { runJob, pending };
}

function setup(cfg: Record<string, unknown>, deps: Partial<DaemonDeps> = {}, at = "2026-12-07T00:00:00Z") {
  const store = new Store(mkdtempSync(join(tmpdir(), "aut-daemon-")));
  const config = AutConfig.parse(cfg);
  const c = clock(at);
  const d = new Daemon({ store, config, now: c.now, runJob: async () => ({ status: "done" }), versionOf: async () => undefined, ...deps });
  return { store, config, c, d };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("スケジュール（cron）", () => {
  const cfg = { schedules: [{ id: "weekday", cron: "0 10 * * 1-5", tz: "Asia/Tokyo", job: { scenario: "s.yaml" } }] };

  it("予定時刻を過ぎたら 1 回だけ積む。初回は今を起点にして過去の分は流さない", async () => {
    const { d, c } = setup(cfg, {}, "2026-12-07T00:59:00Z"); // 月曜 9:59 JST
    d.checkSchedules();
    expect(d.queue.list()).toHaveLength(0);
    c.set("2026-12-07T01:00:30Z"); // 10:00:30
    d.checkSchedules();
    const jobs = d.queue.list();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.trigger).toBe("schedule");
    expect(jobs[0]!.trigger_detail.scheduled_at).toBe("2026-12-07T01:00:00.000Z");
    c.set("2026-12-07T01:05:00Z");
    d.checkSchedules();
    expect(d.queue.list()).toHaveLength(1);
  });

  it("スリープで何回分も過ぎていても、復帰後に 1 回だけ（最後の予定時刻で）実行する", () => {
    const { d, c } = setup(cfg, {}, "2026-12-07T00:00:00Z"); // 月曜 9:00 JST
    d.checkSchedules();
    c.set("2026-12-09T02:00:00Z"); // 水曜 11:00 JST（月・火・水の 10:00 を過ぎた）
    d.checkSchedules();
    const jobs = d.queue.list();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.trigger_detail.scheduled_at).toBe("2026-12-09T01:00:00.000Z");
    expect(dueOccurrence("0 10 * * 1-5", "Asia/Tokyo", new Date("2026-12-12T00:00:00Z"), new Date("2026-12-13T05:00:00Z"))).toBeUndefined(); // 土日は無い
  });
});

describe("版の変化（deploy）", () => {
  const cfg = { triggers: [{ on: "deploy", target: "app", scenarios: ["a.yaml", "b.yaml"], poll_interval_sec: 300 }] };

  it("初回は記録だけ、変わったら回帰シナリオと再検証を積む。間隔より前は取りに行かない", async () => {
    const versions = ["v1", "v1", "v2"];
    let calls = 0;
    const { d, c, store } = setup(cfg, { versionOf: async () => versions[calls++] });
    await d.checkDeploys();
    expect(d.queue.list()).toHaveLength(0);
    c.add(60_000);
    await d.checkDeploys(); // 間隔の前
    expect(calls).toBe(1);
    c.add(300_000);
    await d.checkDeploys(); // v1 のまま
    expect(d.queue.list()).toHaveLength(0);
    c.add(300_000);
    await d.checkDeploys(); // v2
    const jobs = d.queue.list().sort((a, b) => a.idem_key.localeCompare(b.idem_key));
    expect(jobs.map((j) => j.spec)).toEqual([{ reverify: "app" }, { scenario: "a.yaml" }, { scenario: "b.yaml" }]);
    expect(jobs[0]!.trigger_detail).toMatchObject({ target: "app", from: "v1", to: "v2" });
    expect(store.getKv<{ version: string }>("daemon:deploy:app")?.version).toBe("v2");
  });

  it("版の取得に失敗したら「変化した」と見なさず、記録も変えない", async () => {
    const seq: (string | undefined | Error)[] = ["v1", undefined, new Error("接続できない"), "v1"];
    let i = 0;
    const { d, c, store } = setup(cfg, {
      versionOf: async () => {
        const v = seq[i++];
        if (v instanceof Error) throw v;
        return v;
      },
    });
    for (let k = 0; k < seq.length; k++) {
      await d.checkDeploys();
      c.add(301_000);
    }
    expect(i).toBe(4);
    expect(d.queue.list()).toHaveLength(0);
    expect(store.getKv<{ version: string }>("daemon:deploy:app")?.version).toBe("v1");
  });

  it("同じ版の変化を二度検知しても、冪等キーで 1 回分しか積まない", async () => {
    const { d } = setup(cfg);
    const a = d.enqueue({ scenario: "a.yaml" }, "deploy", "deploy:app:v2:scenario:a.yaml");
    const b = d.enqueue({ scenario: "a.yaml" }, "deploy", "deploy:app:v2:scenario:a.yaml");
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.job!.id).toBe(a.job!.id);
    expect(d.queue.list()).toHaveLength(1);
  });
});

describe("実行の制御", () => {
  it("同時実行の上限を超えて始めない", async () => {
    for (const limit of [1, 2]) {
      const r = controllableRunner();
      const { d } = setup({ daemon: { max_concurrent_jobs: limit } }, { runJob: r.runJob });
      for (const s of ["a", "b", "c"]) d.enqueueManual({ scenario: s }, s);
      await d.tick();
      expect(r.pending).toHaveLength(limit);
      expect(d.queue.list({ status: ["running"] })).toHaveLength(limit);
      r.pending.shift()!.resolve({ status: "done" });
      await flush();
      await d.tick();
      expect(d.queue.list({ status: ["running"] })).toHaveLength(Math.min(limit, 2));
      for (const p of r.pending) p.resolve({ status: "done" });
      await d.idle();
    }
  });

  it("予算: 超えていれば投入しない。開始の時点で超えていれば止める", async () => {
    let over: string | undefined;
    const r = controllableRunner();
    const { d } = setup({}, { runJob: r.runJob, budgetExceeded: () => over });
    d.enqueueManual({ scenario: "a" }, "1");
    over = "日次予算 $8 に達した";
    expect(d.enqueueManual({ scenario: "b" }, "2").skipped).toMatch(/日次予算/);
    await d.tick();
    expect(r.pending).toHaveLength(0);
    expect(d.state().paused).toMatchObject({ kind: "budget", reason: "日次予算 $8 に達した" });
    expect(d.queue.list({ status: ["queued"] })).toHaveLength(1); // 積んだものは残る
  });

  it("連続エラーで止まり、再開すると続きを流す", async () => {
    const { d } = setup({ daemon: { max_consecutive_errors: 3 } }, { runJob: async () => ({ status: "failed", error: "壊れた" }) });
    for (const s of ["a", "b", "c", "d"]) d.enqueueManual({ scenario: s }, s);
    for (let i = 0; i < 4; i++) {
      await d.tick();
      await d.idle();
    }
    expect(d.queue.list({ status: ["failed"] })).toHaveLength(3);
    expect(d.state().paused).toMatchObject({ kind: "errors" });
    expect(d.queue.list({ status: ["queued"] })).toHaveLength(1);
    d.resume("テスト");
    expect(d.state().consecutive_errors).toBe(0);
    expect(d.state().history.map((h) => h.event)).toEqual(["resumed", "paused"]);
  });

  it("利用枠切れで止まり、回復時刻を過ぎたら自動で再開して、止めたジョブをやり直す", async () => {
    let n = 0;
    const { d, c } = setup({}, {
      runJob: async () => (n++ === 0 ? { status: "failed", error: "利用枠", pause: { kind: "rate_limit", reason: "Claude の利用枠", resume_at: "2026-12-07T01:00:00.000Z" } } : { status: "done" }),
    });
    d.enqueueManual({ scenario: "a" }, "a");
    await d.tick();
    await d.idle();
    expect(d.state().paused).toMatchObject({ kind: "rate_limit", resume_at: "2026-12-07T01:00:00.000Z" });
    expect(d.queue.list({ status: ["paused"] })).toHaveLength(1);
    c.set("2026-12-07T00:30:00Z");
    await d.tick();
    expect(d.state().paused).toBeDefined();
    c.set("2026-12-07T01:00:01Z");
    await d.tick();
    await d.idle();
    expect(d.state().paused).toBeUndefined();
    expect(d.queue.list({ status: ["done"] })).toHaveLength(1);
    expect(n).toBe(2);
  });

  it("対象の健康チェックに失敗したら止め、間隔を置いて確かめ直す", async () => {
    let healthy = false;
    const { d, c } = setup({ daemon: { health_check: { retry_sec: 600 } } }, { healthCheck: async () => (healthy ? undefined : "対象 app が応答しない（502）") });
    d.enqueueManual({ scenario: "a" }, "a");
    await d.tick();
    expect(d.state().paused).toMatchObject({ kind: "health", resume_at: "2026-12-07T00:10:00.000Z" });
    healthy = true;
    c.add(601_000);
    await d.tick();
    await d.idle();
    expect(d.queue.list({ status: ["done"] })).toHaveLength(1);
  });

  it("再起動時: 続けられるもの（調査など）は続け、単発実行は失敗として記録してやり直しを積む", () => {
    const { store, config, c } = setup({});
    const q = store.jobs(c.now);
    const sc = q.enqueue({ kind: "scenario", spec: { scenario: "a" }, trigger: "deploy", idem_key: "deploy:app:v2:scenario:a" }).job;
    const inv = q.enqueue({ kind: "investigate", spec: { investigate: "run_1" }, trigger: "manual", idem_key: "m1" }).job;
    q.start(sc.id);
    q.start(inv.id);
    const d2 = new Daemon({ store, config, now: c.now, runJob: async () => ({ status: "done" }), versionOf: async () => undefined });
    const r = d2.recover();
    expect(r.resumed).toEqual([inv.id]);
    expect(q.get(inv.id)!.status).toBe("queued");
    expect(q.get(sc.id)!.status).toBe("failed");
    const retry = q.get(r.retried[0]!)!;
    expect(retry).toMatchObject({ status: "queued", attempt: 2, trigger: "retry", idem_key: "deploy:app:v2:scenario:a:retry2", spec: { scenario: "a" } });
    expect(retry.trigger_detail.retry_of).toBe(sc.id);
  });

  it("終了するとき、走っているジョブを中断して待ち、中断したジョブを片付ける", async () => {
    let aborted = false;
    const { d } = setup({}, {
      runJob: (_j, { signal }) =>
        new Promise((resolve) =>
          signal.addEventListener("abort", () => {
            aborted = true;
            resolve({ status: "failed", error: "中断" });
          }),
        ),
    });
    d.enqueueManual({ investigate: "run_1" }, "x");
    await d.tick();
    expect(d.active).toBe(1);
    await d.stop(5_000);
    expect(aborted).toBe(true);
    expect(d.queue.list({ status: ["queued"] })).toHaveLength(1); // 調査は続けられるので戻す
  });
});

describe("ジョブの取り消し", () => {
  it("待ちのジョブは取り消せ、走っているものは取り消せない", async () => {
    const r = controllableRunner();
    const { d } = setup({}, { runJob: r.runJob });
    const a = d.enqueueManual({ scenario: "a" }, "a").job!;
    const b = d.enqueueManual({ scenario: "b" }, "b").job!;
    await d.tick();
    expect(d.queue.cancel(a.id, "テスト")).toBe(false); // 走っている
    expect(d.queue.cancel(b.id, "誤投入")).toBe(true);
    expect(d.queue.get(b.id)).toMatchObject({ status: "failed", error: "取り消し: 誤投入" });
    r.pending[0]!.resolve({ status: "done" });
    await d.idle();
    await d.tick();
    expect(r.pending).toHaveLength(1); // b は走らない
  });
});

describe("二重起動の防止", () => {
  it("動いている daemon があれば取れない。持ち主のいないロックは取り直す", () => {
    const p = join(mkdtempSync(join(tmpdir(), "aut-lock-")), "daemon.lock");
    const a = new DaemonLock(p);
    expect(a.acquire().ok).toBe(true);
    writeFileSync(p, String(process.ppid)); // 生きている別のプロセス
    const b = new DaemonLock(p);
    expect(b.acquire()).toEqual({ ok: false, pid: process.ppid });
    writeFileSync(p, "999999"); // もういないプロセス
    expect(b.acquire().ok).toBe(true);
    b.release();
  });
});

describe("Web UI の自律モードの画面", () => {
  it("停止の理由と再開ボタン・承認待ちの件数・キューを出し、再開できる", async () => {
    const { d, store } = setup({ schedules: [{ id: "nightly", cron: "0 2 * * *", tz: "Asia/Tokyo", job: { scenario: "s.yaml" } }] });
    d.enqueueManual({ scenario: "s.yaml" }, "1");
    d.pause("budget", "日次予算 $8 に達した");
    const app = createApp({ store, daemon: d });
    const html = await (await app.request("/autonomous")).text();
    expect(html).toContain("停止中: 予算の上限");
    expect(html).toContain("日次予算 $8 に達した");
    expect(html).toContain("再開する");
    expect(html).toContain("nightly");
    expect(html).toContain("単発実行 s.yaml");
    expect(html).toContain("承認待ちの起票案");
    const res = await app.request("/autonomous/resume", { method: "POST" });
    expect(res.status).toBe(303);
    expect(d.state().paused).toBeUndefined();
    // やり直しのジョブには元のきっかけ（版の変化）も出す
    d.queue.enqueue({ kind: "scenario", spec: { scenario: "r.yaml" }, trigger: "retry", trigger_detail: { target: "app", from: "aaaaaaa1", to: "bbbbbbb2", reason: "YAML を直した" }, idem_key: "deploy:app:b:retry2", attempt: 2 });
    expect(await (await app.request("/autonomous")).text()).toContain("やり直し: 版の変化（app aaaaaaa → bbbbbbb）（YAML を直した）");
    const enq = await app.request("/autonomous/enqueue", { method: "POST", body: new URLSearchParams({ kind: "reverify", value: "app" }) });
    expect(enq.status).toBe(303);
    expect(d.queue.list().some((j) => (j.spec as { reverify?: string }).reverify === "app")).toBe(true);
  });
});
