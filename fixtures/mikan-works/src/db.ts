import { DatabaseSync, type SQLInputValue } from "node:sqlite";

export type Role = "member" | "manager" | "accounting" | "hr" | "admin";
export const ROLES: Role[] = ["member", "manager", "accounting", "hr", "admin"];
export const ROLE_LABEL: Record<Role, string> = { member: "一般社員", manager: "上長", accounting: "経理", hr: "人事", admin: "管理者" };

export type UserStatus = "active" | "on_leave" | "resigned";
export const STATUS_LABEL: Record<UserStatus, string> = { active: "在籍", on_leave: "休職中", resigned: "退職" };

export type ReqKind = "expense" | "leave" | "attendance";
export const KIND_LABEL: Record<ReqKind, string> = { expense: "経費", leave: "休暇", attendance: "勤怠修正" };

export type ReqStatus = "下書き" | "申請中" | "上長承認済" | "経理承認済" | "承認済" | "差戻し" | "取消";
export const PENDING: ReqStatus[] = ["申請中", "上長承認済"];

export interface UserRow {
  id: number;
  tenant_id: string;
  username: string;
  password: string;
  display_name: string;
  department: string | null;
  role: Role;
  manager_id: number | null;
  delegate_id: number | null;
  status: UserStatus;
  created_at: string;
}

export interface RequestRow {
  id: number;
  tenant_id: string;
  kind: ReqKind;
  requester_id: number;
  approver_id: number | null;
  status: ReqStatus;
  version: number;
  department: string | null;
  date: string | null;
  category: string | null;
  amount: number | null;
  note: string | null;
  receipt_id: number | null;
  start_date: string | null;
  end_date: string | null;
  reason: string | null;
  clock_in: string | null;
  clock_out: string | null;
  client_token: string | null;
  submitted_at: string | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

export interface EventRow {
  id: number;
  request_id: number;
  actor_id: number | null;
  action: string;
  from_status: string | null;
  to_status: string | null;
  version_before: number | null;
  comment: string | null;
  at: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tenants (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  username TEXT NOT NULL UNIQUE,
  password TEXT NOT NULL,
  display_name TEXT NOT NULL,
  department TEXT,
  role TEXT NOT NULL,
  manager_id INTEGER,
  delegate_id INTEGER,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS users_tenant ON users(tenant_id);
CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created_at TEXT NOT NULL, last_seen TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL, data BLOB NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  requester_id INTEGER NOT NULL,
  approver_id INTEGER,
  status TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  department TEXT,
  date TEXT, category TEXT, amount INTEGER, note TEXT, receipt_id INTEGER,
  start_date TEXT, end_date TEXT, reason TEXT,
  clock_in TEXT, clock_out TEXT,
  client_token TEXT,
  submitted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT
);
CREATE INDEX IF NOT EXISTS requests_tenant ON requests(tenant_id, status);
CREATE INDEX IF NOT EXISTS requests_requester ON requests(requester_id);
CREATE TABLE IF NOT EXISTS request_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id INTEGER NOT NULL,
  actor_id INTEGER,
  action TEXT NOT NULL,
  from_status TEXT, to_status TEXT, version_before INTEGER,
  comment TEXT,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS request_events_req ON request_events(request_id);
CREATE TABLE IF NOT EXISTS attendance (
  id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, user_id INTEGER NOT NULL, date TEXT NOT NULL,
  clock_in TEXT, clock_out TEXT, UNIQUE(user_id, date)
);
CREATE TABLE IF NOT EXISTS error_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT, user_id INTEGER, method TEXT, path TEXT, message TEXT, at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bug_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT, user_id INTEGER, title TEXT, body TEXT, at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS month_close (tenant_id TEXT NOT NULL, month TEXT NOT NULL, closed_by INTEGER, at TEXT NOT NULL, PRIMARY KEY (tenant_id, month));
`;

/** node:sqlite の薄いラッパ。型付きの取得と、よく使う操作だけを持つ。 */
export class Db {
  readonly raw: DatabaseSync;

  constructor(path = ":memory:") {
    this.raw = new DatabaseSync(path);
    this.raw.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.raw.exec(SCHEMA);
  }

  all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.raw.prepare(sql).all(...params) as unknown as T[];
  }

  get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.raw.prepare(sql).get(...params) as unknown as T | undefined;
  }

  run(sql: string, ...params: SQLInputValue[]): { changes: number; lastId: number } {
    const r = this.raw.prepare(sql).run(...params);
    return { changes: Number(r.changes), lastId: Number(r.lastInsertRowid) };
  }

  tx<T>(fn: () => T): T {
    this.raw.exec("BEGIN");
    try {
      const v = fn();
      this.raw.exec("COMMIT");
      return v;
    } catch (e) {
      this.raw.exec("ROLLBACK");
      throw e;
    }
  }

  close(): void {
    this.raw.close();
  }

  // --- よく使う取得 ---
  user(id: number | null | undefined): UserRow | undefined {
    if (id == null) return undefined;
    return this.get<UserRow>("SELECT * FROM users WHERE id = ?", id);
  }

  userByName(username: string): UserRow | undefined {
    return this.get<UserRow>("SELECT * FROM users WHERE username = ?", username);
  }

  request(id: number): RequestRow | undefined {
    return this.get<RequestRow>("SELECT * FROM requests WHERE id = ?", id);
  }

  tenantUsers(tenantId: string): UserRow[] {
    return this.all<UserRow>("SELECT * FROM users WHERE tenant_id = ? ORDER BY id", tenantId);
  }

  departments(tenantId: string): string[] {
    return this.all<{ department: string }>(
      "SELECT DISTINCT department FROM users WHERE tenant_id = ? AND department IS NOT NULL ORDER BY department",
      tenantId,
    ).map((r) => r.department);
  }

  events(requestId: number): EventRow[] {
    return this.all<EventRow>("SELECT * FROM request_events WHERE request_id = ? ORDER BY id", requestId);
  }

  addEvent(e: Omit<EventRow, "id">): void {
    this.run(
      "INSERT INTO request_events (request_id, actor_id, action, from_status, to_status, version_before, comment, at) VALUES (?,?,?,?,?,?,?,?)",
      e.request_id,
      e.actor_id,
      e.action,
      e.from_status,
      e.to_status,
      e.version_before,
      e.comment,
      e.at,
    );
  }

  purgeTenant(tenantId: string): void {
    this.tx(() => {
      this.run("DELETE FROM request_events WHERE request_id IN (SELECT id FROM requests WHERE tenant_id = ?)", tenantId);
      this.run("DELETE FROM requests WHERE tenant_id = ?", tenantId);
      this.run("DELETE FROM attachments WHERE tenant_id = ?", tenantId);
      this.run("DELETE FROM attendance WHERE tenant_id = ?", tenantId);
      this.run("DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE tenant_id = ?)", tenantId);
      this.run("DELETE FROM error_log WHERE tenant_id = ?", tenantId);
      this.run("DELETE FROM bug_reports WHERE tenant_id = ?", tenantId);
      this.run("DELETE FROM month_close WHERE tenant_id = ?", tenantId);
      this.run("DELETE FROM users WHERE tenant_id = ?", tenantId);
      this.run("DELETE FROM tenants WHERE id = ?", tenantId);
    });
  }
}
