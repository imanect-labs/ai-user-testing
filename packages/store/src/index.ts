import { DatabaseSync } from "node:sqlite";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  RunEvent,
  type Cluster,
  type Episode,
  type Finding,
  type IssueDraft,
  type LedgerEntry,
  type Step,
  expandHome,
  nowIso,
} from "@aut/core";
import { JobQueue } from "./jobs.ts";

export * from "./jobs.ts";

/**
 * 永続化（design §2）。正本は runs/<run-id>/events.jsonl（追記型）。SQLite は検索用の索引と、
 * 実行を跨ぐ状態（起票案・Issue ミラー・台帳）を持つ。
 */
export class Store {
  readonly root: string;
  readonly db: DatabaseSync;

  constructor(dir: string) {
    this.root = expandHome(dir);
    mkdirSync(join(this.root, "runs"), { recursive: true });
    this.db = new DatabaseSync(join(this.root, "aut.sqlite"));
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;");
    migrate(this.db);
  }

  runDir(runId: string): string {
    const d = join(this.root, "runs", runId);
    mkdirSync(join(d, "artifacts"), { recursive: true });
    return d;
  }

  artifactPath(runId: string, name: string): string {
    return join(this.runDir(runId), "artifacts", name);
  }

  /** イベントを追記し、索引を更新する。 */
  append(runId: string, ev: RunEvent): void {
    const parsed = RunEvent.parse(ev);
    appendFileSync(join(this.runDir(runId), "events.jsonl"), JSON.stringify(parsed) + "\n");
    this.index(runId, parsed);
  }

  readEvents(runId: string): RunEvent[] {
    const p = join(this.root, "runs", runId, "events.jsonl");
    if (!existsSync(p)) return [];
    return readFileSync(p, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => RunEvent.parse(JSON.parse(l)));
  }

  private index(runId: string, ev: RunEvent): void {
    const db = this.db;
    switch (ev.type) {
      case "run.started":
        db.prepare("INSERT OR REPLACE INTO runs(id, mode, target, seed, status, started_at, config) VALUES (?,?,?,?,?,?,?)").run(
          runId, ev.mode, ev.target, ev.seed, "running", ev.at, JSON.stringify(ev.config ?? null),
        );
        break;
      case "run.finished":
        db.prepare("UPDATE runs SET status=?, finished_at=?, reason=? WHERE id=?").run(ev.status, ev.at, ev.reason ?? null, runId);
        break;
      case "episode.started":
      case "episode.finished":
        this.putEpisode(ev.episode);
        break;
      case "step":
        db.prepare("INSERT OR REPLACE INTO steps(run_id, episode_id, idx, data) VALUES (?,?,?,?)").run(
          ev.step.run_id, ev.step.episode_id, ev.step.index, JSON.stringify(ev.step),
        );
        break;
      case "ledger":
        this.putLedger(ev.entry);
        break;
      case "finding":
        db.prepare("INSERT OR REPLACE INTO findings(id, run_id, data) VALUES (?,?,?)").run(ev.finding.id, ev.finding.run_id, JSON.stringify(ev.finding));
        break;
      case "cluster":
        db.prepare("INSERT OR REPLACE INTO clusters(id, run_id, fingerprint, data) VALUES (?,?,?,?)").run(ev.cluster.id, runId, ev.cluster.fingerprint, JSON.stringify(ev.cluster));
        break;
      case "draft":
        this.putDraft(ev.draft);
        break;
      case "sim":
        db.prepare("INSERT INTO sim_events(run_id, virtual, kind, data, at) VALUES (?,?,?,?,?)").run(runId, ev.virtual, ev.kind, JSON.stringify(ev.data ?? null), ev.at);
        break;
      case "log":
        break;
    }
  }

  putEpisode(e: Episode): void {
    this.db.prepare("INSERT OR REPLACE INTO episodes(id, run_id, persona_id, archetype, end_kind, data) VALUES (?,?,?,?,?,?)").run(
      e.id, e.run_id, e.persona_id, e.archetype, e.end ?? null, JSON.stringify(e),
    );
  }

  putLedger(l: LedgerEntry): void {
    this.db.prepare("INSERT INTO ledger(at, run_id, role, runtime, model, input_tokens, output_tokens, cached_tokens, usd, shadow_usd, allocation) VALUES (?,?,?,?,?,?,?,?,?,?,?)").run(
      l.at, l.run_id ?? null, l.role, l.runtime, l.model, l.input_tokens, l.output_tokens, l.cached_tokens, l.usd, l.shadow_usd, l.allocation,
    );
  }

  putDraft(d: IssueDraft): void {
    this.db.prepare("INSERT OR REPLACE INTO drafts(id, fingerprint, sink, status, created_at, data) VALUES (?,?,?,?,?,?)").run(
      d.id, d.fingerprint, d.sink, d.status, d.created_at, JSON.stringify(d),
    );
  }

  // ---- 参照 ----
  listRuns(limit = 50): { id: string; mode: string; target: string; status: string; started_at: string; finished_at: string | null; reason: string | null }[] {
    return this.db.prepare("SELECT id, mode, target, status, started_at, finished_at, reason FROM runs ORDER BY started_at DESC LIMIT ?").all(limit) as never;
  }
  getRun(id: string): { id: string; mode: string; target: string; status: string; seed: number; config: string } | undefined {
    return this.db.prepare("SELECT * FROM runs WHERE id=?").get(id) as never;
  }
  episodes(runId: string): Episode[] {
    return (this.db.prepare("SELECT data FROM episodes WHERE run_id=? ORDER BY id").all(runId) as { data: string }[]).map((r) => JSON.parse(r.data));
  }
  steps(runId: string, episodeId?: string): Step[] {
    const rows = episodeId
      ? this.db.prepare("SELECT data FROM steps WHERE run_id=? AND episode_id=? ORDER BY idx").all(runId, episodeId)
      : this.db.prepare("SELECT data FROM steps WHERE run_id=? ORDER BY episode_id, idx").all(runId);
    return (rows as { data: string }[]).map((r) => JSON.parse(r.data));
  }
  findings(runId: string): Finding[] {
    return (this.db.prepare("SELECT data FROM findings WHERE run_id=?").all(runId) as { data: string }[]).map((r) => JSON.parse(r.data));
  }
  clusters(runId?: string): Cluster[] {
    const rows = runId ? this.db.prepare("SELECT data FROM clusters WHERE run_id=?").all(runId) : this.db.prepare("SELECT data FROM clusters").all();
    return (rows as { data: string }[]).map((r) => JSON.parse(r.data));
  }
  drafts(filter: { status?: string; sink?: string } = {}): IssueDraft[] {
    let sql = "SELECT data FROM drafts WHERE 1=1";
    const args: string[] = [];
    if (filter.status) { sql += " AND status=?"; args.push(filter.status); }
    if (filter.sink) { sql += " AND sink=?"; args.push(filter.sink); }
    sql += " ORDER BY created_at DESC";
    return (this.db.prepare(sql).all(...args) as { data: string }[]).map((r) => JSON.parse(r.data));
  }
  draft(id: string): IssueDraft | undefined {
    const r = this.db.prepare("SELECT data FROM drafts WHERE id=?").get(id) as { data: string } | undefined;
    return r ? JSON.parse(r.data) : undefined;
  }
  draftsByFingerprint(fp: string): IssueDraft[] {
    return (this.db.prepare("SELECT data FROM drafts WHERE fingerprint=?").all(fp) as { data: string }[]).map((r) => JSON.parse(r.data));
  }
  simEvents(runId: string, limit = 1000): { virtual: string; kind: string; data: unknown; at: string }[] {
    return (this.db.prepare("SELECT virtual, kind, data, at FROM sim_events WHERE run_id=? ORDER BY rowid LIMIT ?").all(runId, limit) as { virtual: string; kind: string; data: string; at: string }[]).map((r) => ({ ...r, data: JSON.parse(r.data) }));
  }

  /** 分析のやり直し（事後分析は何度でもやり直せる。design §0-2）。索引上の前回の所見・クラスタを消す（JSONL の履歴は残す）。 */
  clearAnalysis(runId: string): void {
    this.db.prepare("DELETE FROM findings WHERE run_id=?").run(runId);
    this.db.prepare("DELETE FROM clusters WHERE run_id=?").run(runId);
  }

  /** 期間内の実費・換算費用（予算判定用）。 */
  spend(sinceIso: string, allocation?: string): { usd: number; shadow_usd: number; input: number; output: number } {
    const r = (allocation
      ? this.db.prepare("SELECT COALESCE(SUM(usd),0) usd, COALESCE(SUM(shadow_usd),0) shadow_usd, COALESCE(SUM(input_tokens),0) input, COALESCE(SUM(output_tokens),0) output FROM ledger WHERE at>=? AND allocation=?").get(sinceIso, allocation)
      : this.db.prepare("SELECT COALESCE(SUM(usd),0) usd, COALESCE(SUM(shadow_usd),0) shadow_usd, COALESCE(SUM(input_tokens),0) input, COALESCE(SUM(output_tokens),0) output FROM ledger WHERE at>=?").get(sinceIso)) as never;
    return r;
  }
  runSpend(runId: string): { usd: number; shadow_usd: number } {
    return this.db.prepare("SELECT COALESCE(SUM(usd),0) usd, COALESCE(SUM(shadow_usd),0) shadow_usd FROM ledger WHERE run_id=?").get(runId) as never;
  }

  // ---- GitHub Issue のミラー（design §9.2） ----
  upsertMirrorIssue(repo: string, i: MirrorIssue): void {
    this.db.prepare("INSERT OR REPLACE INTO issue_mirror(repo, number, state, state_reason, title, body, labels, updated_at, closed_at, html_url) VALUES (?,?,?,?,?,?,?,?,?,?)").run(
      repo, i.number, i.state, i.state_reason ?? null, i.title, i.body ?? "", JSON.stringify(i.labels), i.updated_at, i.closed_at ?? null, i.html_url,
    );
  }
  mirrorIssues(repos: string[]): (MirrorIssue & { repo: string })[] {
    if (repos.length === 0) return [];
    const q = `SELECT * FROM issue_mirror WHERE repo IN (${repos.map(() => "?").join(",")})`;
    return (this.db.prepare(q).all(...repos) as Record<string, unknown>[]).map((r) => ({
      repo: r.repo as string, number: r.number as number, state: r.state as "open" | "closed", state_reason: (r.state_reason as string) ?? undefined,
      title: r.title as string, body: r.body as string, labels: JSON.parse(r.labels as string), updated_at: r.updated_at as string,
      closed_at: (r.closed_at as string) ?? undefined, html_url: r.html_url as string,
    }));
  }
  mirrorCursor(repo: string): { since?: string; etag?: string } {
    const r = this.db.prepare("SELECT since, etag FROM mirror_cursor WHERE repo=?").get(repo) as { since: string; etag: string } | undefined;
    return r ? { since: r.since ?? undefined, etag: r.etag ?? undefined } : {};
  }
  setMirrorCursor(repo: string, since: string, etag?: string): void {
    this.db.prepare("INSERT OR REPLACE INTO mirror_cursor(repo, since, etag) VALUES (?,?,?)").run(repo, since, etag ?? null);
  }

  /** 監査ログ（承認・起票）。 */
  audit(action: string, data: unknown): void {
    this.db.prepare("INSERT INTO audit(at, action, data) VALUES (?,?,?)").run(nowIso(), action, JSON.stringify(data));
  }
  auditLog(limit = 200): { at: string; action: string; data: unknown }[] {
    return (this.db.prepare("SELECT at, action, data FROM audit ORDER BY rowid DESC LIMIT ?").all(limit) as { at: string; action: string; data: string }[]).map((r) => ({ ...r, data: JSON.parse(r.data) }));
  }

  /** 汎用の KV（シミュレーションのチェックポイント等）。 */
  putKv(key: string, value: unknown): void {
    this.db.prepare("INSERT OR REPLACE INTO kv(k, v) VALUES (?,?)").run(key, JSON.stringify(value));
  }
  getKv<T>(key: string): T | undefined {
    const r = this.db.prepare("SELECT v FROM kv WHERE k=?").get(key) as { v: string } | undefined;
    return r ? (JSON.parse(r.v) as T) : undefined;
  }

  /** 自律モードのジョブキュー（同じ SQLite に置く） */
  jobs(now?: () => Date): JobQueue {
    return new JobQueue(this.db, now);
  }

  /** 接頭辞が一致する KV（新しく書いたものから） */
  kvByPrefix<T>(prefix: string, limit = 200): { key: string; value: T }[] {
    const rows = this.db.prepare("SELECT k, v FROM kv WHERE k >= ? AND k < ? ORDER BY rowid DESC LIMIT ?").all(prefix, prefix + "\uffff", limit) as { k: string; v: string }[];
    return rows.map((r) => ({ key: r.k, value: JSON.parse(r.v) as T }));
  }

  writeJson(runId: string, name: string, data: unknown): string {
    const p = join(this.runDir(runId), name);
    writeFileSync(p, JSON.stringify(data, null, 2));
    return p;
  }

  close(): void {
    this.db.close();
  }
}

export interface MirrorIssue {
  number: number;
  state: "open" | "closed";
  state_reason?: string;
  title: string;
  body?: string;
  labels: string[];
  updated_at: string;
  closed_at?: string;
  html_url: string;
}

function migrate(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, mode TEXT, target TEXT, seed INTEGER, status TEXT, started_at TEXT, finished_at TEXT, reason TEXT, config TEXT);
    CREATE TABLE IF NOT EXISTS episodes(id TEXT PRIMARY KEY, run_id TEXT, persona_id TEXT, archetype TEXT, end_kind TEXT, data TEXT);
    CREATE INDEX IF NOT EXISTS episodes_run ON episodes(run_id);
    CREATE TABLE IF NOT EXISTS steps(run_id TEXT, episode_id TEXT, idx INTEGER, data TEXT, PRIMARY KEY(episode_id, idx));
    CREATE INDEX IF NOT EXISTS steps_run ON steps(run_id);
    CREATE TABLE IF NOT EXISTS ledger(at TEXT, run_id TEXT, role TEXT, runtime TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER, cached_tokens INTEGER, usd REAL, shadow_usd REAL, allocation TEXT);
    CREATE INDEX IF NOT EXISTS ledger_at ON ledger(at);
    CREATE TABLE IF NOT EXISTS findings(id TEXT PRIMARY KEY, run_id TEXT, data TEXT);
    CREATE TABLE IF NOT EXISTS clusters(id TEXT PRIMARY KEY, run_id TEXT, fingerprint TEXT, data TEXT);
    CREATE TABLE IF NOT EXISTS drafts(id TEXT PRIMARY KEY, fingerprint TEXT, sink TEXT, status TEXT, created_at TEXT, data TEXT);
    CREATE INDEX IF NOT EXISTS drafts_fp ON drafts(fingerprint);
    CREATE TABLE IF NOT EXISTS issue_mirror(repo TEXT, number INTEGER, state TEXT, state_reason TEXT, title TEXT, body TEXT, labels TEXT, updated_at TEXT, closed_at TEXT, html_url TEXT, PRIMARY KEY(repo, number));
    CREATE TABLE IF NOT EXISTS mirror_cursor(repo TEXT PRIMARY KEY, since TEXT, etag TEXT);
    CREATE TABLE IF NOT EXISTS sim_events(run_id TEXT, virtual TEXT, kind TEXT, data TEXT, at TEXT);
    CREATE INDEX IF NOT EXISTS sim_events_run ON sim_events(run_id);
    CREATE TABLE IF NOT EXISTS audit(at TEXT, action TEXT, data TEXT);
    CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT);
  `);
}
