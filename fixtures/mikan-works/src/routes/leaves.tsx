import type { Context, Hono } from "hono";
import { jstDateTime } from "../clock.ts";
import { HttpError, type Env, type Mikan } from "../context.ts";
import { KIND_LABEL, type RequestRow, type UserRow } from "../db.ts";
import { canActOn, canView, cancelRequest, submitRequest, titleOf } from "../domain/requests.ts";
import { me } from "../http/auth.tsx";
import { DecisionForms } from "../views/decision.tsx";
import { page, redirectWith } from "../views/layout.tsx";
import { DateInput, Empty, ErrorSummary, Field, StatusBadge } from "../views/widgets.tsx";

type LeaveErrors = Partial<Record<"start_date" | "end_date" | "reason", string>>;

function LeavePage({ mk, user, values, errors }: { mk: Mikan; user: UserRow; values: { start_date: string; end_date: string; reason: string }; errors: LeaveErrors }) {
  const rows = mk.db.all<RequestRow>("SELECT * FROM requests WHERE requester_id = ? AND kind = 'leave' ORDER BY id DESC", user.id);
  const manager = mk.db.user(user.manager_id);
  return (
    <>
      <h1>休暇</h1>
      <div class="card">
        <h2 style="margin-top:0">休暇を申請する</h2>
        <p class="muted">承認者: {manager ? `${manager.display_name}（上長）` : "上長なし（自動承認）"}</p>
        <ErrorSummary mk={mk} errors={errors} />
        <form method="post" action="/leaves" data-once={mk.defects.has("BUG-02") ? undefined : "1"}>
          <Field mk={mk} id="start_date" label="開始日" error={errors.start_date}>
            <DateInput mk={mk} id="start_date" name="start_date" value={values.start_date} label="開始日" />
          </Field>
          <Field mk={mk} id="end_date" label="終了日" error={errors.end_date}>
            <DateInput mk={mk} id="end_date" name="end_date" value={values.end_date} label="終了日" />
          </Field>
          <Field mk={mk} id="reason" label="理由" error={errors.reason} help={mk.defects.has("A11Y-01") ? undefined : "例: 私用のため、通院のため"}>
            <input type="text" id="reason" name="reason" value={values.reason} placeholder="理由" style="width:100%" />
          </Field>
          <div class="actions">
            <button type="submit" class="primary">
              休暇を申請する
            </button>
          </div>
        </form>
      </div>
      <h2>自分の休暇申請</h2>
      {rows.length === 0 ? (
        <Empty>まだ休暇の申請はありません。</Empty>
      ) : (
        <table id="leave-list">
          <thead>
            <tr>
              <th>No.</th>
              <th>期間</th>
              <th>理由</th>
              <th>状態</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr>
                <td>
                  <a href={`/requests/${r.id}`}>{r.id}</a>
                </td>
                <td>
                  {r.start_date}〜{r.end_date}
                </td>
                <td>{r.reason}</td>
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

function RequestDetail({ mk, user, r }: { mk: Mikan; user: UserRow; r: RequestRow }) {
  const requester = mk.db.user(r.requester_id);
  const approver = mk.db.user(r.approver_id);
  return (
    <div class="card">
      <h1>
        {titleOf(r)} <StatusBadge status={r.status} />
      </h1>
      <table>
        <tbody>
          <tr><th>No.</th><td>{r.id}</td></tr>
          <tr><th>種別</th><td>{KIND_LABEL[r.kind]}</td></tr>
          <tr><th>申請者</th><td>{requester?.display_name}{requester?.status === "resigned" && <span class="badge resigned">退職者</span>}</td></tr>
          {r.kind === "leave" ? (
            <tr><th>期間</th><td>{r.start_date}〜{r.end_date}</td></tr>
          ) : (
            <tr><th>対象日・時刻</th><td>{r.date} 出勤 {r.clock_in ?? "—"} ／ 退勤 {r.clock_out ?? "—"}</td></tr>
          )}
          <tr><th>理由</th><td>{r.reason ?? ""}</td></tr>
          <tr><th>承認者</th><td>{approver?.display_name ?? "—"}</td></tr>
          <tr><th>申請日時</th><td>{jstDateTime(r.submitted_at)}</td></tr>
        </tbody>
      </table>
      {r.requester_id === user.id && r.status === "申請中" && (
        <form method="post" action={`/requests/${r.id}/cancel`} class="actions" data-confirm={mk.defects.has("UX-06") ? undefined : "この申請を取り消します。元に戻せません。よろしいですか？"}>
          <button type="submit" class="danger">
            申請を取り消す
          </button>
        </form>
      )}
      {canActOn(mk, user, r) && (
        <>
          <h2>この申請を処理する</h2>
          <DecisionForms mk={mk} r={r} back={`/requests/${r.id}`} />
        </>
      )}
      <p>
        <a href={r.kind === "leave" ? "/leaves" : "/attendance"}>← 一覧へ</a>
      </p>
    </div>
  );
}

async function postLeave(c: Context<Env>) {
  const mk = c.get("mk");
  const user = me(c);
  const b = await c.req.parseBody();
  const v = { start_date: String(b.start_date ?? "").trim(), end_date: String(b.end_date ?? "").trim(), reason: String(b.reason ?? "").trim() };
  const errors: LeaveErrors = {};
  const re = /^\d{4}-\d{2}-\d{2}$/;
  if (!re.test(v.start_date)) errors.start_date = "開始日を選んでください";
  if (!re.test(v.end_date)) errors.end_date = "終了日を選んでください";
  else if (v.start_date && v.end_date < v.start_date) errors.end_date = "終了日は開始日以降の日付にしてください";
  if (!v.reason) errors.reason = "理由を入力してください";
  if (Object.keys(errors).length) return page(c, "休暇", <LeavePage mk={mk} user={user} values={v} errors={errors} />, { status: 400 });
  const now = mk.clock.iso();
  const { lastId } = mk.db.run(
    "INSERT INTO requests (tenant_id, kind, requester_id, status, department, start_date, end_date, reason, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
    user.tenant_id,
    "leave",
    user.id,
    "下書き",
    user.department,
    v.start_date,
    v.end_date,
    v.reason,
    now,
    now,
  );
  const r = submitRequest(mk, mk.db.request(lastId)!, user);
  if (mk.defects.has("UX-01")) return c.redirect("/leaves", 303);
  return redirectWith(c, "/leaves", `休暇を申請しました（${r.start_date}〜${r.end_date}）。`);
}

export function registerLeaves(app: Hono<Env>): void {
  app.get("/leaves", (c) => page(c, "休暇", <LeavePage mk={c.get("mk")} user={me(c)} values={{ start_date: "", end_date: "", reason: "" }} errors={{}} />));
  app.post("/leaves", postLeave);
  app.get("/requests/:id{[0-9]+}", (c) => {
    const mk = c.get("mk");
    const r = mk.db.request(Number(c.req.param("id")));
    if (!r || !canView(mk, me(c), r)) throw new HttpError(404, "申請が見つかりません");
    if (r.kind === "expense") return c.redirect(`/expenses/${r.id}`, 302);
    return page(c, titleOf(r), <RequestDetail mk={mk} user={me(c)} r={r} />);
  });
  app.post("/requests/:id{[0-9]+}/cancel", (c) => {
    const mk = c.get("mk");
    const r = mk.db.request(Number(c.req.param("id")));
    if (!r) throw new HttpError(404, "申請が見つかりません");
    cancelRequest(mk, me(c), r);
    return redirectWith(c, `/requests/${r.id}`, "申請を取り消しました。");
  });
}
