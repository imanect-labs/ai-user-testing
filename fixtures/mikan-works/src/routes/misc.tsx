import type { Hono } from "hono";
import { HttpError, type Env, type Mikan } from "../context.ts";
import { ROLE_LABEL, type UserRow } from "../db.ts";
import { myRequests, pendingFor, titleOf } from "../domain/requests.ts";
import { me } from "../http/auth.tsx";
import { detailUrl } from "./approvals.tsx";
import { page, redirectWith } from "../views/layout.tsx";
import { Empty, Field, StatusBadge } from "../views/widgets.tsx";

function Dashboard({ mk, user }: { mk: Mikan; user: UserRow }) {
  const pending = pendingFor(mk, user);
  const mine = myRequests(mk, user).slice(0, 5);
  const manager = mk.db.user(user.manager_id);
  return (
    <>
      <h1>ダッシュボード</h1>
      <div class="filters" style="align-items:stretch">
        <div class="card" style="flex:1;min-width:260px">
          <h2 style="margin-top:0">こんにちは、{user.display_name} さん</h2>
          <p class="muted">
            {ROLE_LABEL[user.role]} ／ 部署: {user.department ?? "未設定"} ／ 上長: {manager?.display_name ?? "なし"}
          </p>
          <div class="actions">
            <a class="btn primary" href="/expenses/new">
              経費を申請する
            </a>
            <a class="btn" href="/attendance">
              出勤・退勤
            </a>
          </div>
        </div>
        <div class="card" style="flex:1;min-width:260px">
          <h2 style="margin-top:0">承認待ち</h2>
          <p>
            <strong>{pending.length}</strong> 件 <a href="/approvals">承認画面へ</a>
          </p>
        </div>
      </div>
      <h2>自分の申請（最近 5 件）</h2>
      {mine.length === 0 ? (
        <Empty>まだ申請はありません。</Empty>
      ) : (
        <table>
          <thead>
            <tr>
              <th>No.</th>
              <th>件名</th>
              <th>状態</th>
            </tr>
          </thead>
          <tbody>
            {mine.map((r) => (
              <tr>
                <td>{r.id}</td>
                <td>
                  <a href={detailUrl(r)}>{titleOf(r)}</a>
                </td>
                <td>
                  <StatusBadge status={r.status} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

function AbsencePage({ mk, user }: { mk: Mikan; user: UserRow }) {
  const candidates = mk.db.tenantUsers(user.tenant_id).filter((u) => u.id !== user.id && u.status === "active");
  return (
    <div class="card">
      <h1>不在・代理承認の設定</h1>
      <p>不在の間に届いた申請は、代理承認者が承認できます。代理承認者を決めていない場合は、申請から 2 日後に上位の上長に回付されます。</p>
      <p>
        現在の状態: <strong>{user.status === "on_leave" ? "不在" : "在席"}</strong>
      </p>
      <form method="post" action="/settings/absence">
        <Field mk={mk} id="delegate" label="代理承認者">
          <select id="delegate" name="delegate">
            <option value="">（指定しない）</option>
            {candidates.map((u) => (
              <option value={String(u.id)} selected={u.id === user.delegate_id}>
                {u.display_name}（{u.department ?? "部署未設定"}）
              </option>
            ))}
          </select>
        </Field>
        <Field mk={mk} id="absent" label="不在にする">
          <select id="absent" name="absent">
            <option value="0" selected={user.status !== "on_leave"}>
              在席
            </option>
            <option value="1" selected={user.status === "on_leave"}>
              不在（休暇・出張など）
            </option>
          </select>
        </Field>
        <button type="submit" class="primary">
          保存する
        </button>
      </form>
    </div>
  );
}

export function registerMisc(app: Hono<Env>): void {
  app.get("/", (c) => page(c, "ダッシュボード", <Dashboard mk={c.get("mk")} user={me(c)} />));

  app.get("/settings/absence", (c) => {
    if (c.get("mk").defects.has("FEAT-01")) throw new HttpError(404, "ページが見つかりません");
    return page(c, "不在・代理承認の設定", <AbsencePage mk={c.get("mk")} user={me(c)} />);
  });
  app.post("/settings/absence", async (c) => {
    const mk = c.get("mk");
    if (mk.defects.has("FEAT-01")) throw new HttpError(404, "ページが見つかりません");
    const user = me(c);
    const b = await c.req.parseBody();
    const delegate = Number(b.delegate || 0);
    const target = delegate ? mk.db.user(delegate) : undefined;
    if (delegate && (!target || target.tenant_id !== user.tenant_id || target.id === user.id)) throw new HttpError(400, "代理承認者が不正です");
    mk.db.run("UPDATE users SET delegate_id = ?, status = ? WHERE id = ?", target?.id ?? null, b.absent === "1" ? "on_leave" : "active", user.id);
    return redirectWith(c, "/settings/absence", "設定を保存しました。");
  });

  app.get("/bug-reports/new", (c) =>
    page(
      c,
      "不具合報告",
      <div class="card">
        <h1>不具合報告</h1>
        <p class="muted">うまく動かない点を開発チームに知らせます。</p>
        <form method="post" action="/bug-reports">
          <Field mk={c.get("mk")} id="bug_title" label="件名">
            <input type="text" id="bug_title" name="title" style="width:100%" />
          </Field>
          <Field mk={c.get("mk")} id="bug_body" label="内容">
            <textarea id="bug_body" name="body" />
          </Field>
          <button type="submit" class="primary">
            送信する
          </button>
        </form>
      </div>,
    ),
  );
  app.post("/bug-reports", async (c) => {
    const mk = c.get("mk");
    const user = me(c);
    const b = await c.req.parseBody();
    mk.db.run("INSERT INTO bug_reports (tenant_id, user_id, title, body, at) VALUES (?,?,?,?,?)", user.tenant_id, user.id, String(b.title ?? ""), String(b.body ?? ""), mk.clock.iso());
    return redirectWith(c, "/", "不具合報告を受け付けました。ご協力ありがとうございます。");
  });
}
