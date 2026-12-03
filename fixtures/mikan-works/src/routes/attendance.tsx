import type { Hono } from "hono";
import { type Env, type Mikan } from "../context.ts";
import type { RequestRow, UserRow } from "../db.ts";
import { submitRequest } from "../domain/requests.ts";
import { me } from "../http/auth.tsx";
import { page, redirectWith } from "../views/layout.tsx";
import { DateInput, Empty, ErrorSummary, Field, StatusBadge } from "../views/widgets.tsx";

interface AttRow {
  date: string;
  clock_in: string | null;
  clock_out: string | null;
}

function hhmm(mk: Mikan): string {
  const d = new Date(mk.clock.now().getTime() + 9 * 3600_000).toISOString();
  return d.slice(11, 16);
}

type FixErrors = Partial<Record<"date" | "clock_in" | "clock_out" | "reason", string>>;

function AttendancePage({ mk, user, errors, values }: { mk: Mikan; user: UserRow; errors: FixErrors; values: Record<string, string> }) {
  const today = mk.clock.today();
  const month = today.slice(0, 7);
  const todayRow = mk.db.get<AttRow>("SELECT date, clock_in, clock_out FROM attendance WHERE user_id = ? AND date = ?", user.id, today);
  const rows = mk.db.all<AttRow>("SELECT date, clock_in, clock_out FROM attendance WHERE user_id = ? AND date LIKE ? ORDER BY date DESC", user.id, `${month}%`);
  const fixes = mk.db.all<RequestRow>("SELECT * FROM requests WHERE requester_id = ? AND kind = 'attendance' ORDER BY id DESC LIMIT 20", user.id);
  return (
    <>
      <h1>勤怠</h1>
      <div class="card">
        <h2 style="margin-top:0">今日（{today}）</h2>
        <p>
          出勤: <strong>{todayRow?.clock_in ?? "未打刻"}</strong> ／ 退勤: <strong>{todayRow?.clock_out ?? "未打刻"}</strong>
        </p>
        <div class="actions">
          <form method="post" action="/attendance/clock-in">
            <button type="submit" class="primary" disabled={Boolean(todayRow?.clock_in)}>
              出勤する
            </button>
          </form>
          <form method="post" action="/attendance/clock-out">
            <button type="submit" disabled={!todayRow?.clock_in || Boolean(todayRow?.clock_out)}>
              退勤する
            </button>
          </form>
        </div>
      </div>
      <h2>今月の記録</h2>
      {rows.length === 0 ? (
        <Empty>今月の記録はまだありません。</Empty>
      ) : (
        <table id="attendance-list">
          <thead>
            <tr>
              <th>日付</th>
              <th>出勤</th>
              <th>退勤</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr>
                <td>{r.date}</td>
                <td>{r.clock_in ?? "—"}</td>
                <td>{r.clock_out ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div class="card" style="margin-top:16px">
        <h2 style="margin-top:0">打刻の修正を申請する</h2>
        <p class="muted">打刻を忘れた・間違えたときは、正しい時刻を入れて上長に修正を申請します。</p>
        <ErrorSummary mk={mk} errors={errors} />
        <form method="post" action="/attendance/fix">
          <Field mk={mk} id="fix_date" label="対象日" error={errors.date}>
            <DateInput mk={mk} id="fix_date" name="date" value={values.date ?? ""} label="対象日" />
          </Field>
          <Field mk={mk} id="clock_in" label="出勤時刻" error={errors.clock_in}>
            <input type="time" id="clock_in" name="clock_in" value={values.clock_in ?? ""} />
          </Field>
          <Field mk={mk} id="clock_out" label="退勤時刻" error={errors.clock_out}>
            <input type="time" id="clock_out" name="clock_out" value={values.clock_out ?? ""} />
          </Field>
          <Field mk={mk} id="fix_reason" label="理由" error={errors.reason}>
            <input type="text" id="fix_reason" name="reason" value={values.reason ?? ""} placeholder="例: 出勤時の打刻忘れ" style="width:100%" />
          </Field>
          <div class="actions">
            <button type="submit" class="primary">
              修正を申請する
            </button>
          </div>
        </form>
      </div>
      <h2>修正申請の状況</h2>
      {fixes.length === 0 ? (
        <Empty>修正申請はありません。</Empty>
      ) : (
        <table>
          <thead>
            <tr>
              <th>No.</th>
              <th>対象日</th>
              <th>時刻</th>
              <th>状態</th>
            </tr>
          </thead>
          <tbody>
            {fixes.map((f) => (
              <tr>
                <td>
                  <a href={`/requests/${f.id}`}>{f.id}</a>
                </td>
                <td>{f.date}</td>
                <td>
                  {f.clock_in ?? "—"}〜{f.clock_out ?? "—"}
                </td>
                <td>
                  <StatusBadge status={f.status} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

export function registerAttendance(app: Hono<Env>): void {
  app.get("/attendance", (c) => page(c, "勤怠", <AttendancePage mk={c.get("mk")} user={me(c)} errors={{}} values={{}} />));
  app.post("/attendance/clock-in", (c) => {
    const mk = c.get("mk");
    const user = me(c);
    const t = hhmm(mk);
    mk.db.run(
      "INSERT INTO attendance (tenant_id, user_id, date, clock_in) VALUES (?,?,?,?) ON CONFLICT(user_id, date) DO UPDATE SET clock_in = COALESCE(clock_in, excluded.clock_in)",
      user.tenant_id,
      user.id,
      mk.clock.today(),
      t,
    );
    return redirectWith(c, "/attendance", `出勤を記録しました（${t}）。`);
  });
  app.post("/attendance/clock-out", (c) => {
    const mk = c.get("mk");
    const user = me(c);
    const t = hhmm(mk);
    mk.db.run("UPDATE attendance SET clock_out = ? WHERE user_id = ? AND date = ?", t, user.id, mk.clock.today());
    return redirectWith(c, "/attendance", `退勤を記録しました（${t}）。`);
  });
  app.post("/attendance/fix", async (c) => {
    const mk = c.get("mk");
    const user = me(c);
    const b = await c.req.parseBody();
    const v: Record<string, string> = {};
    for (const k of ["date", "clock_in", "clock_out", "reason"]) v[k] = String(b[k] ?? "").trim();
    const errors: FixErrors = {};
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v.date ?? "")) errors.date = "対象日を選んでください";
    if (v.clock_in && !/^\d{2}:\d{2}$/.test(v.clock_in)) errors.clock_in = "出勤時刻は 09:00 の形式で入力してください";
    if (v.clock_out && !/^\d{2}:\d{2}$/.test(v.clock_out)) errors.clock_out = "退勤時刻は 18:00 の形式で入力してください";
    if (!v.clock_in && !v.clock_out) errors.clock_in = "出勤・退勤のどちらかの時刻を入力してください";
    if (!v.reason) errors.reason = "理由を入力してください";
    if (Object.keys(errors).length) return page(c, "勤怠", <AttendancePage mk={mk} user={user} errors={errors} values={v} />, { status: 400 });
    const now = mk.clock.iso();
    const { lastId } = mk.db.run(
      "INSERT INTO requests (tenant_id, kind, requester_id, status, department, date, clock_in, clock_out, reason, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      user.tenant_id,
      "attendance",
      user.id,
      "下書き",
      user.department,
      v.date ?? null,
      v.clock_in || null,
      v.clock_out || null,
      v.reason ?? null,
      now,
      now,
    );
    submitRequest(mk, mk.db.request(lastId)!, user);
    return redirectWith(c, "/attendance", "打刻の修正を申請しました。上長の承認後に記録へ反映されます。");
  });
}
