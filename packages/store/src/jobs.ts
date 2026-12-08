import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

/**
 * 自律モードのジョブキュー（design §8）。SQLite 上の永続キューで、プロセスを再起動しても残る。
 * 状態: queued → running → done / failed / paused。同じきっかけで二重に積まないよう、冪等キー（idem_key）を一意にする。
 */
export type JobKind = "scenario" | "analyze" | "investigate" | "reverify";
export type JobStatus = "queued" | "running" | "done" | "failed" | "paused";
/** schedule: 時刻 / deploy: 版の変化 / manual: Web UI・CLI / retry: 再起動などでのやり直し */
export type JobTrigger = "schedule" | "deploy" | "manual" | "retry";

export interface Job {
  id: string;
  kind: JobKind;
  status: JobStatus;
  /** ジョブの中身（設定の JobSpec と同じ形。例 { scenario: "..." }） */
  spec: Record<string, unknown>;
  trigger: JobTrigger;
  /** きっかけの詳細（スケジュールの ID と予定時刻、版の変化の前後など） */
  trigger_detail: Record<string, unknown>;
  idem_key: string;
  attempt: number;
  created_at: string;
  started_at?: string;
  finished_at?: string;
  run_id?: string;
  error?: string;
  result?: Record<string, unknown>;
}

export interface EnqueueInput {
  kind: JobKind;
  spec: Record<string, unknown>;
  trigger: JobTrigger;
  trigger_detail?: Record<string, unknown>;
  /** 同じキーのジョブがあれば積まない（既にあるものを返す） */
  idem_key: string;
  attempt?: number;
}

interface Row {
  id: string;
  kind: string;
  status: string;
  spec: string;
  trigger: string;
  trigger_detail: string;
  idem_key: string;
  attempt: number;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  run_id: string | null;
  error: string | null;
  result: string | null;
}

function toJob(r: Row): Job {
  const j: Job = {
    id: r.id,
    kind: r.kind as JobKind,
    status: r.status as JobStatus,
    spec: JSON.parse(r.spec),
    trigger: r.trigger as JobTrigger,
    trigger_detail: JSON.parse(r.trigger_detail),
    idem_key: r.idem_key,
    attempt: r.attempt,
    created_at: r.created_at,
  };
  if (r.started_at) j.started_at = r.started_at;
  if (r.finished_at) j.finished_at = r.finished_at;
  if (r.run_id) j.run_id = r.run_id;
  if (r.error) j.error = r.error;
  if (r.result) j.result = JSON.parse(r.result);
  return j;
}

export class JobQueue {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => Date = () => new Date(),
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS jobs(
        id TEXT PRIMARY KEY, kind TEXT, status TEXT, spec TEXT, trigger TEXT, trigger_detail TEXT,
        idem_key TEXT UNIQUE, attempt INTEGER, created_at TEXT, started_at TEXT, finished_at TEXT,
        run_id TEXT, error TEXT, result TEXT);
      CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status, created_at);
    `);
  }

  /** 積む。同じ冪等キーのジョブがあれば積まずに、それを返す（created=false）。 */
  enqueue(i: EnqueueInput): { job: Job; created: boolean } {
    const existing = this.byIdemKey(i.idem_key);
    if (existing) return { job: existing, created: false };
    const id = `job_${this.now().getTime().toString(36)}${randomBytes(3).toString("hex")}`;
    const r = this.db
      .prepare("INSERT OR IGNORE INTO jobs(id, kind, status, spec, trigger, trigger_detail, idem_key, attempt, created_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(id, i.kind, "queued", JSON.stringify(i.spec), i.trigger, JSON.stringify(i.trigger_detail ?? {}), i.idem_key, i.attempt ?? 1, this.now().toISOString());
    // 別のプロセス（CLI からの投入など）と競ったときも、冪等キーの一意制約で 1 件に収まる
    const job = this.byIdemKey(i.idem_key)!;
    return { job, created: Number(r.changes) > 0 };
  }

  get(id: string): Job | undefined {
    const r = this.db.prepare("SELECT * FROM jobs WHERE id=?").get(id) as Row | undefined;
    return r ? toJob(r) : undefined;
  }

  byIdemKey(key: string): Job | undefined {
    const r = this.db.prepare("SELECT * FROM jobs WHERE idem_key=?").get(key) as Row | undefined;
    return r ? toJob(r) : undefined;
  }

  list(filter: { status?: JobStatus[]; limit?: number } = {}): Job[] {
    const st = filter.status ?? [];
    const where = st.length ? `WHERE status IN (${st.map(() => "?").join(",")})` : "";
    const rows = this.db.prepare(`SELECT * FROM jobs ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(...st, filter.limit ?? 100) as unknown as Row[];
    return rows.map(toJob);
  }

  /** 次に走らせるジョブ（古い順）。 */
  nextQueued(): Job | undefined {
    const r = this.db.prepare("SELECT * FROM jobs WHERE status='queued' ORDER BY created_at, rowid LIMIT 1").get() as Row | undefined;
    return r ? toJob(r) : undefined;
  }

  count(status: JobStatus): number {
    return Number((this.db.prepare("SELECT COUNT(*) n FROM jobs WHERE status=?").get(status) as { n: number }).n);
  }

  /** queued → running。ほかの誰かが先に取っていたら false。 */
  start(id: string): boolean {
    const r = this.db.prepare("UPDATE jobs SET status='running', started_at=? WHERE id=? AND status='queued'").run(this.now().toISOString(), id);
    return Number(r.changes) > 0;
  }

  setRunId(id: string, runId: string): void {
    this.db.prepare("UPDATE jobs SET run_id=? WHERE id=?").run(runId, id);
  }

  finish(id: string, status: "done" | "failed" | "paused", o: { error?: string; result?: Record<string, unknown>; runId?: string } = {}): void {
    this.db
      .prepare("UPDATE jobs SET status=?, finished_at=?, error=?, result=?, run_id=COALESCE(?, run_id) WHERE id=?")
      .run(status, this.now().toISOString(), o.error ?? null, o.result ? JSON.stringify(o.result) : null, o.runId ?? null, id);
  }

  /** まだ始まっていないジョブ（queued・paused）を取り消す。走っているものは取り消せない */
  cancel(id: string, reason: string): boolean {
    const r = this.db.prepare("UPDATE jobs SET status='failed', finished_at=?, error=? WHERE id=? AND status IN ('queued','paused')").run(this.now().toISOString(), `取り消し: ${reason}`, id);
    return Number(r.changes) > 0;
  }

  /** paused（一時停止で止めたジョブ）を、再開のときに queued へ戻す。 */
  requeue(id: string): void {
    this.db.prepare("UPDATE jobs SET status='queued', started_at=NULL, finished_at=NULL, error=NULL WHERE id=?").run(id);
  }

  /** 最近終わったジョブ（新しい順）。 */
  recent(limit = 20): Job[] {
    const rows = this.db.prepare("SELECT * FROM jobs WHERE status IN ('done','failed') ORDER BY finished_at DESC LIMIT ?").all(limit) as unknown as Row[];
    return rows.map(toJob);
  }
}
