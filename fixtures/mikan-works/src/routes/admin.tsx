import type { Context, Hono } from "hono";
import { HttpError, type Env, type Mikan } from "../context.ts";
import { ROLE_LABEL, ROLES, STATUS_LABEL, type Role, type UserRow } from "../db.ts";
import { applyOrgChange, type OrgChangeKind } from "../domain/org.ts";
import { me } from "../http/auth.tsx";
import { page, redirectWith } from "../views/layout.tsx";
import { Field } from "../views/widgets.tsx";

function requireHr(c: Context<Env>): UserRow {
  const u = me(c);
  if (u.role !== "hr" && u.role !== "admin") throw new HttpError(403, "社員管理は人事・管理者のみ利用できます");
  return u;
}

function ManagerSelect({ id, users, selected, exclude }: { id: string; users: UserRow[]; selected?: number | null; exclude?: number }) {
  return (
    <select id={id} name="manager_username">
      <option value="">（上長なし）</option>
      {users
        .filter((u) => u.status !== "resigned" && u.id !== exclude)
        .map((u) => (
          <option value={u.username} selected={u.id === selected}>
            {u.display_name}（{u.department ?? "部署未設定"}・{ROLE_LABEL[u.role]}）
          </option>
        ))}
    </select>
  );
}

function AdminUsers({ mk, user }: { mk: Mikan; user: UserRow }) {
  const users = mk.db.tenantUsers(user.tenant_id);
  const byId = new Map(users.map((u) => [u.id, u]));
  const depts = mk.db.departments(user.tenant_id);
  return (
    <>
      <h1>社員管理</h1>
      <datalist id="dept-list">
        {depts.map((d) => (
          <option value={d} />
        ))}
      </datalist>
      <div class="card">
        <h2 style="margin-top:0">入社手続き</h2>
        <form method="post" action="/admin/users/hire">
          <div class="filters">
            <Field mk={mk} id="hire_username" label="ユーザー名">
              <input type="text" id="hire_username" name="username" required />
            </Field>
            <Field mk={mk} id="hire_name" label="氏名">
              <input type="text" id="hire_name" name="display_name" required />
            </Field>
            <Field mk={mk} id="hire_password" label="初期パスワード">
              <input type="text" id="hire_password" name="password" required />
            </Field>
            {!mk.defects.has("ORG-05") && (
              <Field mk={mk} id="hire_department" label="部署（必須）">
                <input type="text" id="hire_department" name="department" list="dept-list" required />
              </Field>
            )}
            <Field mk={mk} id="hire_role" label="役割">
              <select id="hire_role" name="role">
                {ROLES.map((r) => (
                  <option value={r}>{ROLE_LABEL[r]}</option>
                ))}
              </select>
            </Field>
            <Field mk={mk} id="hire_manager" label="上長">
              <ManagerSelect id="hire_manager" users={users} />
            </Field>
          </div>
          <button type="submit" class="primary">
            入社登録する
          </button>
        </form>
      </div>
      <h2>社員一覧（{users.length} 名）</h2>
      <table id="user-list">
        <thead>
          <tr>
            <th>氏名</th>
            <th>ユーザー名</th>
            <th>部署</th>
            <th>役割</th>
            <th>上長</th>
            <th>状態</th>
            <th>異動</th>
            <th>手続き</th>
          </tr>
        </thead>
        <tbody>
          {users.map((u) => (
            <tr data-username={u.username}>
              <td>{u.display_name}</td>
              <td>{u.username}</td>
              <td>{u.department ?? <span class="badge st-差戻し">未設定</span>}</td>
              <td>{ROLE_LABEL[u.role]}</td>
              <td>{byId.get(u.manager_id ?? -1)?.display_name ?? "—"}</td>
              <td>{STATUS_LABEL[u.status]}</td>
              <td>
                {u.status !== "resigned" && (
                  <form method="post" action={`/admin/users/${u.username}/transfer`} class="row-actions" style="gap:6px;flex-wrap:wrap">
                    <label class="sr-only" for={`dept-${u.id}`}>
                      {u.display_name} の新しい部署
                    </label>
                    <input type="text" id={`dept-${u.id}`} name="department" value={u.department ?? ""} list="dept-list" style="min-width:110px" />
                    <label class="sr-only" for={`mgr-${u.id}`}>
                      {u.display_name} の新しい上長
                    </label>
                    <ManagerSelect id={`mgr-${u.id}`} users={users} selected={u.manager_id} exclude={u.id} />
                    <button type="submit">異動</button>
                  </form>
                )}
              </td>
              <td>
                {u.status !== "resigned" && (
                  <div class="row-actions" style="gap:6px">
                    <form method="post" action={`/admin/users/${u.username}/${u.status === "on_leave" ? "return" : "leave"}`}>
                      <button type="submit">{u.status === "on_leave" ? "復職" : "休職"}</button>
                    </form>
                    <form method="post" action={`/admin/users/${u.username}/resign`} data-confirm={`${u.display_name} さんを退職にします。ログインできなくなります。よろしいですか？`}>
                      <button type="submit" class="danger">
                        退職
                      </button>
                    </form>
                  </div>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

const KINDS: OrgChangeKind[] = ["transfer", "resign", "leave", "return"];
const DONE: Record<string, string> = { transfer: "異動を登録しました", resign: "退職を登録しました", leave: "休職を登録しました", return: "復職を登録しました" };

export function registerAdmin(app: Hono<Env>): void {
  app.get("/admin/users", (c) => page(c, "社員管理", <AdminUsers mk={c.get("mk")} user={requireHr(c)} />));
  app.post("/admin/users/hire", async (c) => {
    const user = requireHr(c);
    const b = await c.req.parseBody();
    const s = (k: string) => (typeof b[k] === "string" ? (b[k] as string).trim() : "");
    try {
      const u = applyOrgChange(c.get("mk"), {
        tenant_id: user.tenant_id,
        kind: "hire",
        username: s("username"),
        password: s("password"),
        display_name: s("display_name"),
        department: s("department") || null,
        role: (ROLES.includes(s("role") as Role) ? s("role") : "member") as Role,
        manager_username: s("manager_username") || null,
      });
      return redirectWith(c, "/admin/users", `${u.display_name} さんの入社を登録しました。`);
    } catch (e) {
      if (e instanceof HttpError) return redirectWith(c, "/admin/users", e.message, "err");
      throw e;
    }
  });
  app.post("/admin/users/:username/:kind", async (c) => {
    const user = requireHr(c);
    const kind = c.req.param("kind") as OrgChangeKind;
    if (!KINDS.includes(kind)) throw new HttpError(404, "ページが見つかりません");
    const b = await c.req.parseBody();
    try {
      applyOrgChange(c.get("mk"), {
        tenant_id: user.tenant_id,
        kind,
        username: c.req.param("username"),
        department: typeof b.department === "string" ? b.department.trim() || null : undefined,
        manager_username: typeof b.manager_username === "string" ? b.manager_username || null : undefined,
      });
      return redirectWith(c, "/admin/users", DONE[kind]);
    } catch (e) {
      if (e instanceof HttpError) return redirectWith(c, "/admin/users", e.message, "err");
      throw e;
    }
  });
}
