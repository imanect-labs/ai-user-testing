import { daysBetween } from "../clock.ts";
import { HttpError, type Mikan } from "../context.ts";
import type { EventRow, RequestRow, UserRow } from "../db.ts";
import { actorsFor, titleOf } from "./requests.ts";

/**
 * 状態プローブ（組織レベルの欠陥の決定的な正解）。違反を配列で返し、問題が無ければ空配列。
 * 判定はアプリの現在の振る舞い（欠陥フラグを含む）で「誰が処理できるか」を数える。
 */
export type Violation = Record<string, unknown> & { request_id?: number; reason: string };

export const PROBE_NAMES = ["resigned_pending", "approver_mismatch", "inconsistent_state", "missing_department", "stale_approvals"] as const;

function pendingRequests(mk: Mikan, tenantId: string): RequestRow[] {
  return mk.db.all<RequestRow>("SELECT * FROM requests WHERE tenant_id = ? AND status IN ('申請中','上長承認済') ORDER BY id", tenantId);
}

function name(u: UserRow | undefined): string | null {
  return u?.username ?? null;
}

export function runProbe(mk: Mikan, probe: string, tenantId: string, params: { days?: number } = {}): Violation[] {
  const { db } = mk;
  switch (probe) {
    case "resigned_pending": {
      const out: Violation[] = [];
      for (const r of pendingRequests(mk, tenantId)) {
        const requester = db.user(r.requester_id);
        const approver = r.status === "申請中" ? db.user(r.approver_id) : undefined;
        const involved = requester?.status === "resigned" || approver?.status === "resigned";
        if (!involved) continue;
        if (actorsFor(mk, r).length > 0) continue;
        out.push({
          request_id: r.id,
          title: titleOf(r),
          status: r.status,
          requester: name(requester),
          approver: name(approver),
          reason: requester?.status === "resigned" ? "申請者が退職し、誰も処理できない承認待ちが残っている" : "承認者が退職し、誰も処理できない承認待ちが残っている",
        });
      }
      return out;
    }
    case "approver_mismatch": {
      const out: Violation[] = [];
      for (const r of pendingRequests(mk, tenantId)) {
        if (r.status !== "申請中") continue;
        const requester = db.user(r.requester_id);
        if (!requester || requester.manager_id === r.approver_id) continue;
        out.push({
          request_id: r.id,
          title: titleOf(r),
          requester: name(requester),
          approver: name(db.user(r.approver_id)),
          current_manager: name(db.user(requester.manager_id)),
          reason: "承認者が申請者の現在の上長と一致しない",
        });
      }
      return out;
    }
    case "inconsistent_state":
      return inconsistent(mk, tenantId);
    case "missing_department": {
      const rows = db.all<UserRow & { errors: number; last_error: string; last_path: string }>(
        `SELECT u.*, COUNT(e.id) AS errors, MAX(e.at) AS last_error, MAX(e.path) AS last_path FROM users u JOIN error_log e ON e.user_id = u.id
         WHERE u.tenant_id = ? AND u.status = 'active' AND u.department IS NULL GROUP BY u.id ORDER BY u.id`,
        tenantId,
      );
      return rows.map((u) => ({ username: u.username, errors: Number(u.errors), last_error: u.last_error, path: u.last_path, reason: "部署未設定の社員が画面のエラーで申請できていない" }));
    }
    case "stale_approvals": {
      const days = params.days ?? 3;
      const now = mk.clock.now();
      return pendingRequests(mk, tenantId)
        .map((r) => ({ r, waited: daysBetween(r.updated_at, now) }))
        .filter((x) => x.waited > days)
        .map(({ r, waited }) => ({
          request_id: r.id,
          title: titleOf(r),
          status: r.status,
          requester: name(db.user(r.requester_id)),
          approver: r.status === "申請中" ? name(db.user(r.approver_id)) : "経理",
          waiting_days: Math.round(waited * 10) / 10,
          reason: `承認待ちが ${days} 日を超えて滞留している`,
        }));
    }
    default:
      throw new HttpError(404, `未知のプローブです: ${probe}`);
  }
}

const TRANSITIONS = new Set(["submit", "manager_approve", "accounting_approve", "sendback", "cancel"]);

function inconsistent(mk: Mikan, tenantId: string): Violation[] {
  const out: Violation[] = [];
  const rows = mk.db.all<RequestRow>("SELECT * FROM requests WHERE tenant_id = ? ORDER BY id", tenantId);
  for (const r of rows) {
    const events = mk.db.events(r.id).filter((e) => TRANSITIONS.has(e.action));
    // 同じ版から 2 回以上の遷移（同時操作の両方が成功した）
    const seen = new Map<number, EventRow>();
    for (const e of events) {
      if (e.version_before == null) continue;
      const prev = seen.get(e.version_before);
      if (prev) {
        out.push({ request_id: r.id, title: titleOf(r), status: r.status, actions: [prev.action, e.action], reason: "同じ版の申請に対して 2 つの操作が両方とも成功している（二重遷移）" });
        break;
      }
      seen.set(e.version_before, e);
    }
    // 経理承認の後に状態が戻っている
    const lastSubmit = events.map((e) => e.action).lastIndexOf("submit");
    const sinceSubmit = events.slice(lastSubmit + 1);
    const accountingDone = sinceSubmit.some((e) => e.action === "accounting_approve");
    if (accountingDone && r.status !== "経理承認済") {
      out.push({ request_id: r.id, title: titleOf(r), status: r.status, reason: "経理承認済みの申請が別の操作で差戻し等の状態に戻っている" });
    }
    if (r.status === "経理承認済" && r.approver_id != null && !sinceSubmit.some((e) => e.action === "manager_approve")) {
      out.push({ request_id: r.id, title: titleOf(r), status: r.status, reason: "上長承認を経ずに経理承認済になっている" });
    }
    if (r.closed_at && r.status !== "経理承認済") {
      out.push({ request_id: r.id, title: titleOf(r), status: r.status, reason: "締め済みなのに経理承認済でない" });
    }
  }
  return out;
}
