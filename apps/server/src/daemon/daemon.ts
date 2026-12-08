import type { AutConfig, JobSpec } from "@aut/core";
import type { Job, JobKind, JobQueue, JobTrigger, Store } from "@aut/store";
import { dueOccurrence, nextOccurrence } from "./schedule.ts";

/**
 * 自律モードの常駐プロセスの中核（design §8・requirements FR-9）。
 * - きっかけ: schedule（cron）・deploy（ターゲットの版の変化）・manual（Web UI・CLI）
 * - ジョブは SQLite の永続キュー（JobQueue）。同じきっかけは冪等キーで 1 件にする
 * - 同時実行の上限・予算を、投入時と開始時の両方で確かめる
 * - 予算・連続エラー・対象の健康チェックの失敗・提供元の利用枠切れで一時停止し、理由と時刻を残す
 *   （回復時刻が分かるものはその後に自動で再開する）
 * - 再起動時: running のまま残ったジョブのうち、続けられるもの（分析・調査・再検証）は続け、
 *   続けられないもの（単発実行）は失敗として記録してやり直しを積む
 * GitHub へは書き込まない（起票案を承認待ちに積むところまで。起票は Web UI での承認後だけ）。
 */

export type PauseKind = "budget" | "errors" | "health" | "rate_limit" | "manual";

export interface PauseState {
  kind: PauseKind;
  reason: string;
  at: string;
  /** この時刻を過ぎたら自動で再開する（無ければ人が再開するまで止まったまま） */
  resume_at?: string;
}

export interface DaemonState {
  paused?: PauseState;
  consecutive_errors: number;
  /** 停止・再開の記録（新しい順・最大 50 件） */
  history: { at: string; event: "paused" | "resumed"; kind?: PauseKind; reason?: string }[];
  /** 利用枠の回復待ち（ジョブの中で待っている間。止めてはいない） */
  waiting_rate_limit?: { since: string; resets_at?: string; message: string };
}

/** ジョブを走らせた結果。pause を返すと、ジョブを paused にして daemon を止める。 */
export interface JobOutcome {
  status: "done" | "failed";
  runId?: string;
  result?: Record<string, unknown>;
  error?: string;
  pause?: { kind: PauseKind; reason: string; resume_at?: string };
}

export interface DaemonDeps {
  store: Store;
  config: AutConfig;
  now?: () => Date;
  /** ジョブを走らせる（本番は runner.ts。テストでは差し替える） */
  runJob: (job: Job, ctx: { signal: AbortSignal }) => Promise<JobOutcome>;
  /** ターゲットの版。取れなければ undefined（「変化した」と見なさない） */
  versionOf: (targetId: string) => Promise<string | undefined>;
  /** ジョブの対象の健康チェック。問題があれば理由 */
  healthCheck?: (job: Job) => Promise<string | undefined>;
  /** 予算の上限を超えていれば理由 */
  budgetExceeded?: () => string | undefined;
  log?: (m: string) => void;
}

const STATE_KEY = "daemon:state";
const SCHED_KEY = (id: string) => `daemon:schedule:${id}:last_check`;
const DEPLOY_KEY = (target: string) => `daemon:deploy:${target}`;
/** 再起動で中断しても、もう一度流せば続きから進むジョブ（済んだ分は飛ばす） */
const RESUMABLE: readonly JobKind[] = ["analyze", "investigate", "reverify"];

export function jobKindOf(spec: JobSpec | Record<string, unknown>): JobKind {
  if ("scenario" in spec) return "scenario";
  if ("analyze" in spec) return "analyze";
  if ("investigate" in spec) return "investigate";
  if ("reverify" in spec) return "reverify";
  throw new Error(`ジョブの種類が分からない: ${JSON.stringify(spec)}`);
}

export class Daemon {
  readonly queue: JobQueue;
  private readonly now: () => Date;
  private readonly running = new Map<string, { abort: AbortController; done: Promise<void> }>();
  private readonly lastPoll = new Map<string, number>();
  private timer?: NodeJS.Timeout;
  private ticking = false;
  private stopping = false;

  constructor(private readonly deps: DaemonDeps) {
    this.now = deps.now ?? (() => new Date());
    this.queue = deps.store.jobs(this.now);
  }

  private log(m: string): void {
    this.deps.log?.(m);
  }

  // ---- 状態 ----

  state(): DaemonState {
    return this.deps.store.getKv<DaemonState>(STATE_KEY) ?? { consecutive_errors: 0, history: [] };
  }

  private saveState(s: DaemonState): void {
    this.deps.store.putKv(STATE_KEY, s);
  }

  pause(kind: PauseKind, reason: string, resumeAt?: string): void {
    const s = this.state();
    const at = this.now().toISOString();
    s.paused = { kind, reason, at, ...(resumeAt ? { resume_at: resumeAt } : {}) };
    s.history = [{ at, event: "paused" as const, kind, reason }, ...s.history].slice(0, 50);
    this.saveState(s);
    this.log(`一時停止（${kind}）: ${reason}${resumeAt ? `（${resumeAt} に自動で再開）` : ""}`);
  }

  /** 再開する（Web UI の再開ボタン・CLI・回復時刻の到来）。止めたときに paused にしたジョブはキューへ戻す。 */
  resume(by = "manual"): void {
    const s = this.state();
    if (!s.paused) return;
    const at = this.now().toISOString();
    s.history = [{ at, event: "resumed" as const, kind: s.paused.kind, reason: `再開（${by}）` }, ...s.history].slice(0, 50);
    s.paused = undefined;
    s.consecutive_errors = 0;
    this.saveState(s);
    for (const j of this.queue.list({ status: ["paused"] })) this.queue.requeue(j.id);
    this.log(`再開（${by}）`);
  }

  setRateLimitWait(w: DaemonState["waiting_rate_limit"]): void {
    const s = this.state();
    s.waiting_rate_limit = w;
    this.saveState(s);
  }

  // ---- 投入 ----

  /** ジョブを積む（予算を超えていれば積まない）。同じ冪等キーがあれば積まずに既存を返す。 */
  enqueue(spec: JobSpec, trigger: JobTrigger, idemKey: string, detail: Record<string, unknown> = {}): { job?: Job; created: boolean; skipped?: string } {
    const over = this.deps.budgetExceeded?.();
    if (over) {
      this.log(`投入しない（予算）: ${idemKey} — ${over}`);
      return { created: false, skipped: `予算: ${over}` };
    }
    const r = this.queue.enqueue({ kind: jobKindOf(spec), spec: spec as Record<string, unknown>, trigger, trigger_detail: detail, idem_key: idemKey });
    if (r.created) this.log(`投入: ${r.job.kind} ${JSON.stringify(spec)}（${trigger}）`);
    return r;
  }

  /** 手動の投入（Web UI・CLI）。同じものを何度でも積めるよう、時刻を冪等キーに入れる */
  enqueueManual(spec: JobSpec, requestId?: string): { job?: Job; created: boolean; skipped?: string } {
    return this.enqueue(spec, "manual", `manual:${requestId ?? this.now().toISOString()}:${JSON.stringify(spec)}`, { by: "manual" });
  }

  // ---- きっかけ ----

  /** スケジュール: 前回確かめた時刻から今までに予定時刻があれば 1 回だけ積む。初回は今を起点にする（過去の分は流さない）。 */
  checkSchedules(): void {
    const now = this.now();
    for (const s of this.deps.config.schedules) {
      const key = SCHED_KEY(s.id);
      const last = this.deps.store.getKv<string>(key);
      if (last) {
        const due = dueOccurrence(s.cron, s.tz, new Date(last), now);
        if (due) this.enqueue(s.job, "schedule", `schedule:${s.id}:${due.toISOString()}`, { schedule: s.id, scheduled_at: due.toISOString(), late_ms: now.getTime() - due.getTime() });
      }
      this.deps.store.putKv(key, now.toISOString());
    }
  }

  /** 版の変化: 間隔ごとに版を取り、前回と違えば回帰シナリオと再検証を積む。取れなければ何もしない。 */
  async checkDeploys(): Promise<void> {
    const now = this.now().getTime();
    for (const t of this.deps.config.triggers) {
      if (t.on !== "deploy") continue;
      const prevPoll = this.lastPoll.get(t.target) ?? 0;
      if (now - prevPoll < t.poll_interval_sec * 1000) continue;
      this.lastPoll.set(t.target, now);
      let version: string | undefined;
      try {
        version = await this.deps.versionOf(t.target);
      } catch (e) {
        this.log(`版の取得に失敗（${t.target}）: ${(e as Error).message}`);
      }
      if (!version) continue;
      const key = DEPLOY_KEY(t.target);
      const prev = this.deps.store.getKv<{ version: string; at: string }>(key);
      this.deps.store.putKv(key, { version, at: this.now().toISOString(), previous: prev?.version });
      if (!prev) {
        this.log(`版を記録（${t.target}）: ${version}（初回は流さない）`);
        continue;
      }
      if (prev.version === version) continue;
      this.log(`版の変化を検知（${t.target}）: ${prev.version} → ${version}`);
      const detail = { target: t.target, from: prev.version, to: version };
      if (t.action.includes("regression"))
        for (const sc of t.scenarios) this.enqueue({ scenario: sc }, "deploy", `deploy:${t.target}:${version}:scenario:${sc}`, detail);
      if (t.action.includes("reverify_closed")) this.enqueue({ reverify: t.target }, "deploy", `deploy:${t.target}:${version}:reverify`, detail);
    }
  }

  // ---- 実行 ----

  /** 1 回分の処理: 自動再開 → きっかけ → 空きがあればジョブを始める。 */
  async tick(): Promise<void> {
    if (this.ticking || this.stopping) return;
    this.ticking = true;
    try {
      const s = this.state();
      if (s.paused?.resume_at && Date.parse(s.paused.resume_at) <= this.now().getTime()) this.resume("回復時刻の到来");
      this.checkSchedules();
      await this.checkDeploys();
      await this.dispatch();
    } finally {
      this.ticking = false;
    }
  }

  private async dispatch(): Promise<void> {
    const limit = this.deps.config.daemon.max_concurrent_jobs;
    while (!this.stopping && !this.state().paused && this.running.size < limit) {
      const job = this.queue.nextQueued();
      if (!job) return;
      const over = this.deps.budgetExceeded?.();
      if (over) return this.pause("budget", over);
      const unhealthy = await this.deps.healthCheck?.(job);
      if (unhealthy) {
        const retry = this.deps.config.daemon.health_check.retry_sec;
        return this.pause("health", unhealthy, new Date(this.now().getTime() + retry * 1000).toISOString());
      }
      if (!this.queue.start(job.id)) continue;
      const abort = new AbortController();
      const done = this.execute(job, abort.signal).finally(() => this.running.delete(job.id));
      this.running.set(job.id, { abort, done });
    }
  }

  private async execute(job: Job, signal: AbortSignal): Promise<void> {
    this.log(`開始: ${job.kind} ${JSON.stringify(job.spec)}`);
    let out: JobOutcome;
    try {
      out = await this.deps.runJob(job, { signal });
    } catch (e) {
      out = { status: "failed", error: String((e as Error).message ?? e).slice(0, 500) };
    }
    if (this.stopping) return; // 終了中の中断は recover が扱う
    if (out.pause) {
      this.queue.finish(job.id, "paused", { error: out.pause.reason, runId: out.runId, result: out.result });
      this.pause(out.pause.kind, out.pause.reason, out.pause.resume_at);
      return;
    }
    this.queue.finish(job.id, out.status, { error: out.error, runId: out.runId, result: out.result });
    const s = this.state();
    if (out.status === "done") {
      s.consecutive_errors = 0;
      this.saveState(s);
      this.log(`完了: ${job.kind}${out.runId ? ` ${out.runId}` : ""}`);
      return;
    }
    s.consecutive_errors += 1;
    this.saveState(s);
    this.log(`失敗: ${job.kind} — ${out.error ?? ""}（連続 ${s.consecutive_errors} 回）`);
    const max = this.deps.config.daemon.max_consecutive_errors;
    if (s.consecutive_errors >= max) this.pause("errors", `ジョブが ${max} 回続けて失敗した（最後: ${out.error ?? job.kind}）`);
  }

  /**
   * 再起動時（と終了時）に、running のまま残ったジョブを片付ける。続けられるものはキューへ戻し、
   * 続けられないもの（単発実行）は失敗として記録してやり直しを積む。
   */
  recover(reason = "前回のプロセスが途中で終わった"): { resumed: string[]; retried: string[] } {
    const resumed: string[] = [];
    const retried: string[] = [];
    for (const j of this.queue.list({ status: ["running"] })) {
      if (RESUMABLE.includes(j.kind)) {
        this.queue.requeue(j.id);
        resumed.push(j.id);
        continue;
      }
      this.queue.finish(j.id, "failed", { error: `${reason}（途中から続けられないので、やり直しを積んだ）` });
      const r = this.queue.enqueue({
        kind: j.kind,
        spec: j.spec,
        trigger: "retry",
        trigger_detail: { ...j.trigger_detail, retry_of: j.id, reason },
        idem_key: `${j.idem_key.replace(/:retry\d+$/, "")}:retry${j.attempt + 1}`,
        attempt: j.attempt + 1,
      });
      retried.push(r.job.id);
    }
    if (resumed.length || retried.length) this.log(`再開時の片付け: 続ける ${resumed.length} 件・やり直す ${retried.length} 件`);
    return { resumed, retried };
  }

  /** 常駐を始める（tick を一定間隔で回す）。 */
  start(): void {
    this.recover();
    const every = this.deps.config.daemon.tick_sec * 1000;
    const loop = () => {
      void this.tick().catch((e) => this.log(`tick の失敗: ${(e as Error).message}`));
    };
    loop();
    this.timer = setInterval(loop, every);
  }

  /** 止める: 走っているジョブを中断して待ち（ブラウザ・子プロセスはジョブ側の後片付けで閉じる）、中断したジョブを片付ける。 */
  async stop(timeoutMs = 60_000): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    for (const r of this.running.values()) r.abort.abort(new Error("daemon を終了します"));
    const all = Promise.allSettled([...this.running.values()].map((r) => r.done));
    await Promise.race([all, new Promise((r) => setTimeout(r, timeoutMs))]);
    this.recover("daemon の終了で中断した");
  }

  /** 走っているジョブの数 */
  get active(): number {
    return this.running.size;
  }

  /** 走っているジョブが終わるまで待つ（テスト用） */
  async idle(): Promise<void> {
    while (this.running.size) await Promise.allSettled([...this.running.values()].map((r) => r.done));
  }

  /** Web UI 向けの概要 */
  overview(): {
    state: DaemonState;
    next: { id: string; at?: string; job: JobSpec }[];
    deploys: { target: string; version?: string; at?: string; poll_interval_sec: number }[];
    queued: Job[];
    running: Job[];
    recent: Job[];
  } {
    const now = this.now();
    return {
      state: this.state(),
      next: this.deps.config.schedules.map((s) => ({ id: s.id, at: nextOccurrence(s.cron, s.tz, now)?.toISOString(), job: s.job })),
      deploys: this.deps.config.triggers.flatMap((t) => {
        if (t.on !== "deploy") return [];
        const v = this.deps.store.getKv<{ version: string; at: string }>(DEPLOY_KEY(t.target));
        return [{ target: t.target, version: v?.version, at: v?.at, poll_interval_sec: t.poll_interval_sec }];
      }),
      queued: this.queue.list({ status: ["queued", "paused"] }),
      running: this.queue.list({ status: ["running"] }),
      recent: this.queue.recent(20),
    };
  }
}
