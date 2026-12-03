import { HttpError, type Mikan } from "../context.ts";
import { ROLES, type Role, type UserRow } from "../db.ts";

export interface NewUser {
  tenant_id: string;
  username: string;
  password: string;
  display_name: string;
  department: string | null;
  role: Role;
  manager_username?: string | null;
}

export function createTenant(mk: Mikan, id: string, name: string): boolean {
  if (mk.db.get("SELECT id FROM tenants WHERE id = ?", id)) return false;
  mk.db.run("INSERT INTO tenants (id, name, created_at) VALUES (?,?,?)", id, name, mk.clock.iso());
  return true;
}

export function requireTenant(mk: Mikan, id: string | undefined | null): string {
  if (!id) throw new HttpError(400, "tenant_id が必要です");
  if (!mk.db.get("SELECT id FROM tenants WHERE id = ?", id)) throw new HttpError(404, `テナントがありません: ${id}`);
  return id;
}

function resolveManager(mk: Mikan, tenantId: string, username: string | null | undefined): number | null {
  if (!username) return null;
  const m = mk.db.userByName(username);
  if (!m || m.tenant_id !== tenantId) throw new HttpError(400, `上長が見つかりません: ${username}`);
  return m.id;
}

export function createUser(mk: Mikan, u: NewUser): UserRow {
  if (!ROLES.includes(u.role)) throw new HttpError(400, `role が不正です: ${u.role}`);
  if (!u.username || !u.password || !u.display_name) throw new HttpError(400, "username / password / display_name は必須です");
  if (mk.db.userByName(u.username)) throw new HttpError(409, `ユーザー名は既に使われています: ${u.username}`);
  const managerId = resolveManager(mk, u.tenant_id, u.manager_username);
  const { lastId } = mk.db.run(
    "INSERT INTO users (tenant_id, username, password, display_name, department, role, manager_id, status, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
    u.tenant_id,
    u.username,
    u.password,
    u.display_name,
    u.department || null,
    u.role,
    managerId,
    "active",
    mk.clock.iso(),
  );
  return mk.db.user(lastId)!;
}

export type OrgChangeKind = "hire" | "transfer" | "resign" | "leave" | "return";

export interface OrgChange {
  tenant_id: string;
  kind: OrgChangeKind;
  username: string;
  department?: string | null;
  manager_username?: string | null;
  // hire のみ
  password?: string;
  display_name?: string;
  role?: Role;
}

/**
 * 入社・異動・退職・休職・復職。管理画面とテスト API の両方から呼ぶ。
 * 欠陥: ORG-05（入社時に部署が入らない）、ORG-02（異動で承認ルートが更新されない）、ORG-01（退職者の申請の引き継ぎがない）。
 */
export function applyOrgChange(mk: Mikan, c: OrgChange): UserRow {
  const { db, defects } = mk;
  if (c.kind === "hire") {
    if (!defects.has("ORG-05") && !c.department) throw new HttpError(400, "入社手続きには部署の指定が必要です");
    return createUser(mk, {
      tenant_id: c.tenant_id,
      username: c.username,
      password: c.password ?? "password",
      display_name: c.display_name ?? c.username,
      // ORG-05: 入社時の部署は保存されず、人事が後から異動で設定するまで NULL のまま
      department: defects.has("ORG-05") ? null : (c.department ?? null),
      role: c.role ?? "member",
      manager_username: c.manager_username ?? null,
    });
  }
  const user = db.userByName(c.username);
  if (!user || user.tenant_id !== c.tenant_id) throw new HttpError(404, `社員が見つかりません: ${c.username}`);

  db.tx(() => {
    switch (c.kind) {
      case "transfer": {
        const managerId = c.manager_username === undefined ? user.manager_id : resolveManager(mk, c.tenant_id, c.manager_username);
        if (managerId === user.id) throw new HttpError(400, "自分自身を上長にはできません");
        db.run("UPDATE users SET department = ?, manager_id = ? WHERE id = ?", c.department ?? user.department, managerId, user.id);
        if (!defects.has("ORG-02")) rerouteRequesterPending(mk, user.id, managerId);
        break;
      }
      case "resign": {
        db.run("UPDATE users SET status = 'resigned' WHERE id = ?", user.id);
        db.run("DELETE FROM sessions WHERE user_id = ?", user.id);
        if (!defects.has("ORG-01")) {
          // 部下の上長を一段上に付け替え、承認待ちも付け替える
          const reports = db.all<{ id: number }>("SELECT id FROM users WHERE manager_id = ? AND status != 'resigned'", user.id);
          for (const r of reports) {
            db.run("UPDATE users SET manager_id = ? WHERE id = ?", user.manager_id, r.id);
            rerouteRequesterPending(mk, r.id, user.manager_id);
          }
        }
        break;
      }
      case "leave":
        db.run("UPDATE users SET status = 'on_leave' WHERE id = ?", user.id);
        break;
      case "return":
        db.run("UPDATE users SET status = 'active' WHERE id = ?", user.id);
        break;
      default:
        throw new HttpError(400, `kind が不正です: ${String(c.kind)}`);
    }
  });
  return db.user(user.id)!;
}

/** 申請者の承認待ち（申請中）を新しい上長に付け替える。上長がいなければ上長承認を飛ばす。 */
function rerouteRequesterPending(mk: Mikan, requesterId: number, managerId: number | null): void {
  const pending = mk.db.all<{ id: number; version: number; kind: string }>(
    "SELECT id, version, kind FROM requests WHERE requester_id = ? AND status = '申請中'",
    requesterId,
  );
  for (const p of pending) {
    if (managerId != null) {
      mk.db.run("UPDATE requests SET approver_id = ?, version = version + 1, updated_at = ? WHERE id = ?", managerId, mk.clock.iso(), p.id);
      mk.db.addEvent({ request_id: p.id, actor_id: null, action: "reroute", from_status: "申請中", to_status: "申請中", version_before: p.version, comment: "組織変更により承認者を変更", at: mk.clock.iso() });
    }
  }
}

/** 上長が不在のときの回付先（その上長の上長。いなければ管理者）。ORG-04 のクリーン版で使う。 */
export function escalationTargets(mk: Mikan, approver: UserRow): number[] {
  const boss = mk.db.user(approver.manager_id);
  if (boss && boss.status === "active") return [boss.id];
  return mk.db
    .all<{ id: number }>("SELECT id FROM users WHERE tenant_id = ? AND role = 'admin' AND status = 'active' AND id != ?", approver.tenant_id, approver.id)
    .map((r) => r.id);
}
