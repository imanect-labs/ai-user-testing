import type { Context, Hono } from "hono";
import type { SQLInputValue } from "node:sqlite";
import { daysBetween, jstDateTime } from "../clock.ts";
import { HttpError, type Env, type Mikan } from "../context.ts";
import { KIND_LABEL, type RequestRow, type UserRow } from "../db.ts";
import { receiptName } from "../domain/expenses.ts";
import { escalationTargets } from "../domain/org.ts";
import { canActOn, canView, cancelRequest, deleteDraft, ESCALATE_AFTER_DAYS, isEditable, submitRequest, titleOf } from "../domain/requests.ts";
import { me } from "../http/auth.tsx";
import { DecisionForms } from "../views/decision.tsx";
import { page, redirectWith } from "../views/layout.tsx";
import { Empty, Field, StatusBadge, yen } from "../views/widgets.tsx";

type ListRow = RequestRow & { requester_name: string };

/** UX-01: 一覧を「最初に見たときの件数」で固定するキャッシュ（再読み込みでだけ更新される）。 */
const listSnapshots = new WeakMap<Mikan, Map<string, Set<number>>>();

function isReload(c: Context<Env>): boolean {
  const cc = (c.req.header("cache-control") ?? "").toLowerCase();
  return cc.includes("max-age=0") || cc.includes("no-cache") || (c.req.header("pragma") ?? "").includes("no-cache");
}

function listExpenses(c: Context<Env>, user: UserRow): { rows: ListRow[]; dept: string; q: string; sort: string } {
  const mk = c.get("mk");
  const dept = c.req.query("dept") ?? "";
  const q = c.req.query("q") ?? "";
  const sort = c.req.query("sort") ?? "new";
  const seeAll = user.role === "accounting" || user.role === "admin";
  const where = ["r.tenant_id = ?", "r.kind = 'expense'", "(r.requester_id = ? OR (r.status != '下書き' AND (? = 1 OR u.manager_id = ?)))"];
  const params: SQLInputValue[] = [user.tenant_id, user.id, seeAll ? 1 : 0, user.id];
  // BUG-06: 部署の絞り込み条件が SQL に渡らない
  if (dept && !mk.defects.has("BUG-06")) {
    where.push("r.department = ?");
    params.push(dept);
  }
  if (q.trim()) {
    // BUG-04: 全角数字を正規化しないので「１２００」で金額が見つからない
    const norm = mk.defects.has("BUG-04") ? q.trim() : q.trim().normalize("NFKC");
    const amountQ = mk.defects.has("BUG-04") ? norm : norm.replace(/[,¥円\s]/g, "");
    where.push("(r.note LIKE ? OR r.category LIKE ? OR u.display_name LIKE ? OR CAST(r.amount AS TEXT) LIKE ? OR CAST(r.id AS TEXT) = ?)");
    params.push(`%${norm}%`, `%${norm}%`, `%${norm}%`, `%${amountQ}%`, norm);
  }
  let order = "r.id DESC";
  if (sort === "amount_asc") order = mk.defects.has("BUG-05") ? "r.amount DESC, r.id" : "r.amount ASC, r.id"; // BUG-05: 昇順が降順
  if (sort === "amount_desc") order = "r.amount DESC, r.id";
  let rows = mk.db.all<ListRow>(
    `SELECT r.*, u.display_name AS requester_name FROM requests r JOIN users u ON u.id = r.requester_id WHERE ${where.join(" AND ")} ORDER BY ${order}`,
    ...params,
  );
  if (mk.defects.has("UX-01")) {
    const sid = c.get("sessionId") ?? "";
    let byMk = listSnapshots.get(mk);
    if (!byMk) listSnapshots.set(mk, (byMk = new Map()));
    let snap = byMk.get(sid);
    if (!snap || isReload(c)) {
      const all = mk.db.all<{ id: number }>(
        "SELECT r.id FROM requests r JOIN users u ON u.id = r.requester_id WHERE r.tenant_id = ? AND r.kind = 'expense' AND (r.requester_id = ? OR (r.status != '下書き' AND (? = 1 OR u.manager_id = ?)))",
        user.tenant_id,
        user.id,
        seeAll ? 1 : 0,
        user.id,
      );
      snap = new Set(all.map((x) => x.id));
      byMk.set(sid, snap);
    }
    const s = snap;
    rows = rows.filter((r) => s.has(r.id));
  }
  return { rows, dept, q, sort };
}

function RowActions({ mk, r }: { mk: Mikan; r: RequestRow }) {
  if (!isEditable(r)) return null;
  if (mk.defects.has("UX-07")) {
    // UX-07: 16px のアイコンが隣接し、削除に確認もない
    return (
      <div class="row-actions tight">
        <a class="icon-btn" href={`/expenses/${r.id}/edit`} title="編集">
          ✎
        </a>
        <form method="post" action={`/expenses/${r.id}/delete`} style="display:inline">
          <button type="submit" class="icon-btn" title="削除">
            🗑
          </button>
        </form>
      </div>
    );
  }
  return (
    <div class="row-actions">
      <a class="btn icon-btn" href={`/expenses/${r.id}/edit`} aria-label={`No.${r.id} を編集`}>
        ✎<span>編集</span>
      </a>
      <span style="width:24px" />
      <form method="post" action={`/expenses/${r.id}/delete`} data-confirm={`No.${r.id} の下書きを削除します。元に戻せません。よろしいですか？`}>
        <button type="submit" class="icon-btn danger" aria-label={`No.${r.id} を削除`}>
          🗑<span>削除</span>
        </button>
      </form>
    </div>
  );
}

function ExpenseList({ c, user }: { c: Context<Env>; user: UserRow }) {
  const mk = c.get("mk");
  const { rows, dept, q, sort } = listExpenses(c, user);
  const depts = mk.db.departments(user.tenant_id);
  const a11yBad = mk.defects.has("A11Y-01");
  const qs = (s: string) => `/expenses?${new URLSearchParams({ ...(dept ? { dept } : {}), ...(q ? { q } : {}), sort: s }).toString()}`;
  return (
    <>
      <div class="actions" style="justify-content:space-between;margin:0 0 12px">
        <h1 style="margin:0">経費精算</h1>
        <a class="btn primary" href="/expenses/new">
          ＋ 経費を申請する
        </a>
      </div>
      <form method="get" action="/expenses" class="filters card" role="search">
        <Field mk={mk} id="dept" label="部署">
          <select id="dept" name="dept">
            <option value="">すべての部署</option>
            {depts.map((d) => (
              <option value={d} selected={d === dept}>
                {d}
              </option>
            ))}
          </select>
        </Field>
        <Field mk={mk} id="q" label="キーワード・金額で検索">
          <input type="search" id="q" name="q" value={q} placeholder={a11yBad ? "検索" : "例: 交通費、1200"} />
        </Field>
        <input type="hidden" name="sort" value={sort} />
        <div class="field">
          <button type="submit">絞り込む</button>
        </div>
      </form>
      <div class="actions" style="margin:0 0 8px">
        <span class="muted">並び替え:</span>
        <a href={qs("new")} aria-current={sort === "new" ? "true" : undefined}>
          新しい順
        </a>
        <a href={qs("amount_asc")} aria-current={sort === "amount_asc" ? "true" : undefined}>
          金額の昇順
        </a>
        <a href={qs("amount_desc")} aria-current={sort === "amount_desc" ? "true" : undefined}>
          金額の降順
        </a>
        <span class="muted">（{rows.length} 件）</span>
      </div>
      {rows.length === 0 ? (
        <Empty>該当する経費はありません。</Empty>
      ) : (
        <table id="expense-list">
          <thead>
            <tr>
              <th>No.</th>
              <th>利用日</th>
              <th>申請者</th>
              <th>部署</th>
              <th>科目</th>
              <th class="num">金額</th>
              <th>備考</th>
              <th>状態</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr data-id={String(r.id)}>
                <td>
                  <a href={`/expenses/${r.id}`}>{r.id}</a>
                </td>
                <td>{r.date ?? "—"}</td>
                <td>{r.requester_name}</td>
                <td>{r.department ?? "（未設定）"}</td>
                <td>{r.category ?? "—"}</td>
                <td class="num amount">{yen(r.amount)}</td>
                <td>{r.note ?? ""}</td>
                <td>
                  <StatusBadge status={r.status} />
                </td>
                <td>{r.requester_id === user.id && <RowActions mk={mk} r={r} />}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

function ExpenseDetail({ mk, user, r }: { mk: Mikan; user: UserRow; r: RequestRow }) {
  const requester = mk.db.user(r.requester_id);
  const approver = mk.db.user(r.approver_id);
  const receipt = receiptName(mk, r.receipt_id);
  const events = mk.db.events(r.id);
  const own = r.requester_id === user.id;
  const absentApprover = r.status === "申請中" && approver && approver.status !== "active";
  return (
    <div class="card">
      <h1>
        {titleOf(r)} <StatusBadge status={r.status} />
      </h1>
      {absentApprover && !mk.defects.has("ORG-04") && (
        <div class="notice" role="status">
          承認者の {approver.display_name} さんは現在不在です。
          {r.submitted_at && daysBetween(r.submitted_at, mk.clock.now()) >= ESCALATE_AFTER_DAYS
            ? `上位者（${escalationTargets(mk, approver).map((id) => mk.db.user(id)?.display_name).join("・") || "管理者"}）に回付済みです。`
            : `申請から ${ESCALATE_AFTER_DAYS} 日たっても処理されない場合は、自動的に上位者に回付されます。`}
        </div>
      )}
      <table>
        <tbody>
          <tr><th>No.</th><td>{r.id}</td></tr>
          <tr><th>種別</th><td>{KIND_LABEL[r.kind]}</td></tr>
          <tr><th>申請者</th><td>{requester?.display_name}{requester?.status === "resigned" && <span class="badge resigned"> 退職者</span>}</td></tr>
          <tr><th>部署</th><td>{r.department ?? "（未設定）"}</td></tr>
          <tr><th>利用日</th><td>{r.date ?? "—"}</td></tr>
          <tr><th>科目</th><td>{r.category ?? "—"}</td></tr>
          <tr><th>金額</th><td>{yen(r.amount) || "—"}</td></tr>
          <tr><th>備考</th><td id="detail-note">{r.note ?? ""}</td></tr>
          <tr><th>領収書</th><td id="detail-receipt">{receipt ? <a href={`/expenses/${r.id}/receipt`}>{receipt}</a> : "なし"}</td></tr>
          <tr><th>承認者</th><td>{approver ? `${approver.display_name}${approver.status === "on_leave" ? "（不在）" : ""}` : "—"}</td></tr>
          <tr><th>申請日時</th><td>{jstDateTime(r.submitted_at) || "—"}</td></tr>
          <tr><th>締め</th><td>{r.closed_at ? `締め済み（${jstDateTime(r.closed_at)}）` : "—"}</td></tr>
        </tbody>
      </table>
      {own && isEditable(r) && (
        <div class="actions">
          <a class="btn" href={`/expenses/${r.id}/edit`}>
            編集する
          </a>
          <form method="post" action={`/expenses/${r.id}/submit`}>
            <input type="hidden" name="version" value={String(r.version)} />
            <button type="submit" class="primary">
              {mk.defects.has("UX-02") ? "申請" : "この内容で申請する"}
            </button>
          </form>
        </div>
      )}
      {own && (r.status === "申請中" || r.status === "上長承認済") && (
        <form method="post" action={`/expenses/${r.id}/cancel`} class="actions" data-confirm={mk.defects.has("UX-06") ? undefined : "この申請を取り消します。取り消すと承認の手続きが止まり、元に戻せません。よろしいですか？"}>
          <input type="hidden" name="version" value={String(r.version)} />
          <button type="submit" class="danger">
            申請を取り消す
          </button>
        </form>
      )}
      {canActOn(mk, user, r) && (
        <>
          <h2>この申請を処理する</h2>
          <DecisionForms mk={mk} r={r} back={`/expenses/${r.id}`} />
        </>
      )}
      <h2>履歴</h2>
      <ul>
        {events.map((e) => (
          <li>
            {jstDateTime(e.at)} {mk.db.user(e.actor_id)?.display_name ?? "システム"}: {e.from_status ?? "—"} → {e.to_status}
            {e.comment ? `（${e.comment}）` : ""}
          </li>
        ))}
      </ul>
      <p>
        <a href="/expenses">← 経費の一覧へ</a>
      </p>
    </div>
  );
}

function loadViewable(c: Context<Env>): RequestRow {
  const mk = c.get("mk");
  const r = mk.db.request(Number(c.req.param("id")));
  if (!r || r.kind !== "expense" || !canView(mk, me(c), r)) throw new HttpError(404, "申請が見つかりません");
  return r;
}

export function registerExpenses(app: Hono<Env>): void {
  app.get("/expenses", (c) => page(c, "経費精算", <ExpenseList c={c} user={me(c)} />));
  app.get("/expenses/:id{[0-9]+}", (c) => {
    const r = loadViewable(c);
    return page(c, `経費 No.${r.id}`, <ExpenseDetail mk={c.get("mk")} user={me(c)} r={r} />);
  });
  app.get("/expenses/:id{[0-9]+}/receipt", (c) => {
    const r = loadViewable(c);
    const a = c.get("mk").db.get<{ name: string; type: string; data: Uint8Array }>("SELECT name, type, data FROM attachments WHERE id = ?", r.receipt_id ?? -1);
    if (!a) throw new HttpError(404, "領収書がありません");
    return c.body(Buffer.from(a.data), 200, { "content-type": a.type, "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(a.name)}` });
  });
  app.post("/expenses/:id{[0-9]+}/submit", (c) => {
    const mk = c.get("mk");
    const user = me(c);
    const r = mk.db.request(Number(c.req.param("id")));
    if (!r || r.requester_id !== user.id) throw new HttpError(404, "申請が見つかりません");
    if (!isEditable(r)) throw new HttpError(409, "この申請は既に申請済みです");
    // BUG-03: 差戻し後に詳細画面から再申請しても添付が外れる
    if (mk.defects.has("BUG-03") && r.status === "差戻し") mk.db.run("UPDATE requests SET receipt_id = NULL WHERE id = ?", r.id);
    const saved = submitRequest(mk, mk.db.request(r.id)!, user);
    if (mk.defects.has("UX-01")) return c.redirect("/expenses", 303);
    return redirectWith(c, "/expenses", `申請しました（No.${saved.id}）。`);
  });
  app.post("/expenses/:id{[0-9]+}/cancel", (c) => {
    const mk = c.get("mk");
    const r = mk.db.request(Number(c.req.param("id")));
    if (!r) throw new HttpError(404, "申請が見つかりません");
    cancelRequest(mk, me(c), r);
    return redirectWith(c, `/expenses/${r.id}`, "申請を取り消しました。");
  });
  app.post("/expenses/:id{[0-9]+}/delete", (c) => {
    const mk = c.get("mk");
    const r = mk.db.request(Number(c.req.param("id")));
    if (!r) throw new HttpError(404, "申請が見つかりません");
    deleteDraft(mk, me(c), r);
    return redirectWith(c, "/expenses", `No.${r.id} を削除しました。`);
  });
}
