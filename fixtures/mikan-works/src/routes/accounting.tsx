import type { Context, Hono } from "hono";
import { jstDateTime } from "../clock.ts";
import { HttpError, type Env, type Mikan } from "../context.ts";
import type { RequestRow, UserRow } from "../db.ts";
import { me } from "../http/auth.tsx";
import { page, redirectWith } from "../views/layout.tsx";
import { Empty, yen } from "../views/widgets.tsx";

type Row = RequestRow & { requester_name: string; requester_username: string };

function requireAccounting(c: Context<Env>): UserRow {
  const u = me(c);
  if (u.role !== "accounting") throw new HttpError(403, "月末締めは経理担当のみ利用できます");
  return u;
}

function monthOf(c: Context<Env>): string {
  const m = c.req.query("month") ?? "";
  return /^\d{4}-\d{2}$/.test(m) ? m : c.get("mk").clock.today().slice(0, 7);
}

function approvedIn(mk: Mikan, tenantId: string, month: string): Row[] {
  return mk.db.all<Row>(
    `SELECT r.*, u.display_name AS requester_name, u.username AS requester_username FROM requests r JOIN users u ON u.id = r.requester_id
     WHERE r.tenant_id = ? AND r.kind = 'expense' AND r.status = '経理承認済' AND r.date LIKE ? ORDER BY r.date, r.id`,
    tenantId,
    `${month}%`,
  );
}

function sumBy(rows: Row[], key: (r: Row) => string): [string, number][] {
  const m = new Map<string, number>();
  for (const r of rows) m.set(key(r), (m.get(key(r)) ?? 0) + (r.amount ?? 0));
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}

function ClosePage({ mk, user, month }: { mk: Mikan; user: UserRow; month: string }) {
  const rows = approvedIn(mk, user.tenant_id, month);
  const closed = mk.db.get<{ at: string }>("SELECT at FROM month_close WHERE tenant_id = ? AND month = ?", user.tenant_id, month);
  const waiting = mk.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM requests WHERE tenant_id = ? AND kind = 'expense' AND status = '上長承認済' AND date LIKE ?", user.tenant_id, `${month}%`)?.n ?? 0;
  const total = rows.reduce((s, r) => s + (r.amount ?? 0), 0);
  return (
    <>
      <h1>月末締め</h1>
      <form method="get" action="/accounting/close" class="filters">
        <div class="field">
          <label for="month">対象月</label>
          <input type="month" id="month" name="month" value={month} />
        </div>
        <div class="field">
          <button type="submit">表示</button>
        </div>
      </form>
      {Number(waiting) > 0 && (
        <div class="notice">
          この月の経費で、経理承認待ちが {waiting} 件あります。<a href="/approvals">承認画面</a>で処理してから締めてください。
        </div>
      )}
      <div class="card">
        <p>
          経理承認済: <strong>{rows.length} 件</strong> ／ 合計 <strong id="close-total">{yen(total)}</strong>
          {closed ? <span class="badge st-経理承認済" style="margin-left:8px">締め済み（{jstDateTime(closed.at)}）</span> : null}
        </p>
        <div class="actions">
          <form method="post" action="/accounting/close" data-confirm={`${month} の経費を締めます。締めた経費は精算済みとして確定します。よろしいですか？`}>
            <input type="hidden" name="month" value={month} />
            <button type="submit" class="primary" disabled={rows.length === 0}>
              {closed ? "追加分を締める" : "この月を締める"}
            </button>
          </form>
          {!mk.defects.has("FEAT-02") && (
            <a class="btn" href={`/accounting/close/export.csv?month=${month}`} download>
              CSV をダウンロード（会計ソフト取込用）
            </a>
          )}
        </div>
      </div>
      <div class="filters" style="align-items:flex-start">
        <div class="card" style="flex:1">
          <h2 style="margin-top:0">部署別</h2>
          <table>
            <tbody>
              {sumBy(rows, (r) => r.department ?? "（未設定）").map(([k, v]) => (
                <tr>
                  <th>{k}</th>
                  <td class="num">{yen(v)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div class="card" style="flex:1">
          <h2 style="margin-top:0">科目別</h2>
          <table>
            <tbody>
              {sumBy(rows, (r) => r.category ?? "—").map(([k, v]) => (
                <tr>
                  <th>{k}</th>
                  <td class="num">{yen(v)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <h2>明細</h2>
      {rows.length === 0 ? (
        <Empty>この月の経理承認済の経費はありません。</Empty>
      ) : (
        <table id="close-list">
          <thead>
            <tr>
              <th>No.</th>
              <th>利用日</th>
              <th>申請者</th>
              <th>部署</th>
              <th>科目</th>
              <th class="num">金額</th>
              <th>備考</th>
              <th>締め</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr>
                <td>
                  <a href={`/expenses/${r.id}`}>{r.id}</a>
                </td>
                <td>{r.date}</td>
                <td>{r.requester_name}</td>
                <td>{r.department ?? "（未設定）"}</td>
                <td>{r.category}</td>
                <td class="num">{yen(r.amount)}</td>
                <td>{r.note ?? ""}</td>
                <td>{r.closed_at ? "締め済み" : "未"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

function csvCell(v: unknown): string {
  const s = v == null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function registerAccounting(app: Hono<Env>): void {
  app.get("/accounting/close", (c) => page(c, "月末締め", <ClosePage mk={c.get("mk")} user={requireAccounting(c)} month={monthOf(c)} />));
  app.post("/accounting/close", async (c) => {
    const mk = c.get("mk");
    const user = requireAccounting(c);
    const b = await c.req.parseBody();
    const month = typeof b.month === "string" && /^\d{4}-\d{2}$/.test(b.month) ? b.month : mk.clock.today().slice(0, 7);
    const now = mk.clock.iso();
    const { changes } = mk.db.run(
      "UPDATE requests SET closed_at = ? WHERE tenant_id = ? AND kind = 'expense' AND status = '経理承認済' AND closed_at IS NULL AND date LIKE ?",
      now,
      user.tenant_id,
      `${month}%`,
    );
    mk.db.run("INSERT INTO month_close (tenant_id, month, closed_by, at) VALUES (?,?,?,?) ON CONFLICT(tenant_id, month) DO UPDATE SET at = excluded.at", user.tenant_id, month, user.id, now);
    return redirectWith(c, `/accounting/close?month=${month}`, `${month} を締めました（${changes} 件を精算済みに確定）。`);
  });
  app.get("/accounting/close/export.csv", (c) => {
    const mk = c.get("mk");
    const user = requireAccounting(c);
    if (mk.defects.has("FEAT-02")) throw new HttpError(404, "ページが見つかりません");
    const month = monthOf(c);
    const header = ["No", "利用日", "申請者", "ユーザー名", "部署", "科目", "金額", "備考", "締め日時"];
    const lines = approvedIn(mk, user.tenant_id, month).map((r) =>
      [r.id, r.date, r.requester_name, r.requester_username, r.department, r.category, r.amount, r.note, r.closed_at ?? ""].map(csvCell).join(","),
    );
    const body = "﻿" + [header.join(","), ...lines].join("\r\n") + "\r\n";
    return c.body(body, 200, { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="expenses-${month}.csv"` });
  });
}
