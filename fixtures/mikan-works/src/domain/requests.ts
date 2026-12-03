import { daysBetween } from "../clock.ts";
import { HttpError, sleep, type Mikan } from "../context.ts";
import { PENDING, type RequestRow, type ReqStatus, type UserRow } from "../db.ts";
import { escalationTargets } from "./org.ts";

/** 上長が不在のとき上位者へ回付するまでの日数（ORG-04 クリーン版）。 */
export const ESCALATE_AFTER_DAYS = 2;

export function titleOf(r: Pick<RequestRow, "kind" | "category" | "amount" | "start_date" | "end_date" | "date">): string {
  if (r.kind === "expense") return `経費: ${r.category ?? "（科目未選択）"} ${r.amount != null ? `¥${r.amount.toLocaleString("ja-JP")}` : ""}`.trim();
  if (r.kind === "leave") return `休暇: ${r.start_date ?? ""}〜${r.end_date ?? ""}`;
  return `勤怠修正: ${r.date ?? ""}`;
}

export function isEditable(r: RequestRow): boolean {
  return r.status === "下書き" || r.status === "差戻し";
}

/** 閲覧できるか。SEC-01 が有効だと、ログインしていれば誰の申請でも（他テナントでも）見える。 */
export function canView(mk: Mikan, me: UserRow, r: RequestRow): boolean {
  if (mk.defects.has("SEC-01")) return true;
  if (r.tenant_id !== me.tenant_id) return false;
  if (r.requester_id === me.id || r.approver_id === me.id) return true;
  if (me.role === "accounting" || me.role === "admin") return true;
  const requester = mk.db.user(r.requester_id);
  if (requester && requester.manager_id === me.id) return true;
  return canActOn(mk, me, r);
}

/** 上長段階の担当者か（状態は見ない）。承認者本人・代理承認者・回付先。 */
export function isManagerStageActor(mk: Mikan, me: UserRow, r: RequestRow): { ok: boolean; via?: "approver" | "delegate" | "escalation" } {
  if (r.approver_id === me.id) return { ok: true, via: "approver" };
  const approver = mk.db.user(r.approver_id);
  if (!approver) return { ok: false };
  if (!mk.defects.has("FEAT-01") && approver.status === "on_leave" && approver.delegate_id === me.id) return { ok: true, via: "delegate" };
  if (
    !mk.defects.has("ORG-04") &&
    approver.status !== "active" &&
    r.submitted_at &&
    daysBetween(r.submitted_at, mk.clock.now()) >= ESCALATE_AFTER_DAYS &&
    escalationTargets(mk, approver).includes(me.id)
  )
    return { ok: true, via: "escalation" };
  return { ok: false };
}

/** いまこの人が承認・差戻しできるか。 */
export function canActOn(mk: Mikan, me: UserRow, r: RequestRow): boolean {
  if (me.status !== "active" || me.tenant_id !== r.tenant_id || me.id === r.requester_id) return false;
  if (mk.defects.has("ORG-01")) {
    // ORG-01: 退職者の申請は承認者の一覧から消え、処理もできない
    const requester = mk.db.user(r.requester_id);
    if (requester?.status === "resigned") return false;
  }
  if (r.status === "申請中") return isManagerStageActor(mk, me, r).ok;
  if (r.status === "上長承認済" && r.kind === "expense") return me.role === "accounting";
  return false;
}

/** 承認待ちの一覧（自分が処理できるもの）。 */
export function pendingFor(mk: Mikan, me: UserRow): RequestRow[] {
  const rows = mk.db.all<RequestRow>(
    "SELECT * FROM requests WHERE tenant_id = ? AND status IN ('申請中','上長承認済') ORDER BY submitted_at, id",
    me.tenant_id,
  );
  return rows.filter((r) => canActOn(mk, me, r));
}

/** その申請をいま処理できる人（プローブ用）。 */
export function actorsFor(mk: Mikan, r: RequestRow): UserRow[] {
  return mk.db.tenantUsers(r.tenant_id).filter((u) => canActOn(mk, u, r));
}

/** 申請（下書き/差戻し → 申請中）。上長がいなければ上長承認を飛ばす。 */
export function submitRequest(mk: Mikan, r: RequestRow, actor: UserRow): RequestRow {
  const requester = mk.db.user(r.requester_id)!;
  const approverId = requester.manager_id;
  const next: ReqStatus = approverId == null ? (r.kind === "expense" ? "上長承認済" : "承認済") : "申請中";
  const now = mk.clock.iso();
  mk.db.run(
    "UPDATE requests SET status = ?, approver_id = ?, version = version + 1, submitted_at = ?, updated_at = ?, department = ? WHERE id = ?",
    next,
    approverId,
    now,
    now,
    requester.department,
    r.id,
  );
  mk.db.addEvent({ request_id: r.id, actor_id: actor.id, action: "submit", from_status: r.status, to_status: next, version_before: r.version, comment: null, at: now });
  if (next === "承認済") onFinalApproval(mk, mk.db.request(r.id)!);
  return mk.db.request(r.id)!;
}

export type Decision = "approve" | "sendback";
export interface DecideInput {
  action: Decision;
  version: number;
  stage: "manager" | "accounting";
  comment: string;
}

function nextStatus(r: RequestRow, action: Decision, stage: "manager" | "accounting"): ReqStatus {
  if (action === "sendback") return "差戻し";
  if (stage === "accounting") return "経理承認済";
  return r.kind === "expense" ? "上長承認済" : "承認済";
}

/**
 * 承認・差戻し。クリーン版は「期待する版」と状態を条件にした更新（楽観ロック）で、競合すると 409。
 * ORG-03 が有効だと、画面を開いた時点の情報を信じて無条件に上書きする（同時操作で不整合になる）。
 */
export async function decide(mk: Mikan, me: UserRow, id: number, input: DecideInput): Promise<RequestRow> {
  const r = mk.db.request(id);
  if (!r || (!mk.defects.has("SEC-01") && r.tenant_id !== me.tenant_id)) throw new HttpError(404, "申請が見つかりません");
  if (input.action === "sendback" && !input.comment.trim() && !mk.defects.has("UX-03"))
    throw new HttpError(400, "差戻しの理由（コメント）を入力してください");

  if (mk.defects.has("ORG-03")) {
    const allowed =
      me.status === "active" &&
      me.id !== r.requester_id &&
      (input.stage === "manager" ? isManagerStageActor(mk, me, r).ok : me.role === "accounting" && r.kind === "expense");
    if (!allowed) throw new HttpError(403, "この申請を処理する権限がありません");
    await sleep(60); // 「処理中」。この間に別の担当者の操作が割り込める
    const next = nextStatus(r, input.action, input.stage);
    const now = mk.clock.iso();
    mk.db.run("UPDATE requests SET status = ?, version = version + 1, updated_at = ? WHERE id = ?", next, now, r.id);
    mk.db.addEvent({ request_id: r.id, actor_id: me.id, action: eventAction(input), from_status: r.status, to_status: next, version_before: r.version, comment: input.comment || null, at: now });
    const after = mk.db.request(r.id)!;
    if (next === "承認済") onFinalApproval(mk, after);
    return after;
  }

  const stale = "この申請は他の担当者によって既に処理されたか、内容が変わっています。最新の状態を確認してください。";
  if (r.version !== input.version) throw new HttpError(409, stale);
  if (!canActOn(mk, me, r)) throw new HttpError(403, "この申請はあなたが処理できる状態ではありません");
  const stage = r.status === "上長承認済" ? "accounting" : "manager";
  if (stage !== input.stage) throw new HttpError(409, stale);
  const next = nextStatus(r, input.action, stage);
  const now = mk.clock.iso();
  const { changes } = mk.db.run(
    "UPDATE requests SET status = ?, version = version + 1, updated_at = ? WHERE id = ? AND version = ? AND status = ?",
    next,
    now,
    r.id,
    input.version,
    r.status,
  );
  if (changes === 0) throw new HttpError(409, "この申請は他の担当者によって既に処理されました。最新の状態を確認してください。");
  mk.db.addEvent({ request_id: r.id, actor_id: me.id, action: eventAction({ ...input, stage }), from_status: r.status, to_status: next, version_before: r.version, comment: input.comment || null, at: now });
  const after = mk.db.request(r.id)!;
  if (next === "承認済") onFinalApproval(mk, after);
  return after;
}

function eventAction(i: { action: Decision; stage: string }): string {
  if (i.action === "sendback") return "sendback";
  return i.stage === "accounting" ? "accounting_approve" : "manager_approve";
}

/** 勤怠修正が承認されたら勤怠記録を更新する。 */
function onFinalApproval(mk: Mikan, r: RequestRow): void {
  if (r.kind !== "attendance" || !r.date) return;
  mk.db.run(
    "INSERT INTO attendance (tenant_id, user_id, date, clock_in, clock_out) VALUES (?,?,?,?,?) ON CONFLICT(user_id, date) DO UPDATE SET clock_in = excluded.clock_in, clock_out = excluded.clock_out",
    r.tenant_id,
    r.requester_id,
    r.date,
    r.clock_in,
    r.clock_out,
  );
}

/** 申請の取消（本人のみ）。 */
export function cancelRequest(mk: Mikan, me: UserRow, r: RequestRow): void {
  if (r.requester_id !== me.id) throw new HttpError(403, "自分の申請だけ取り消せます");
  if (!(PENDING.includes(r.status) || r.status === "下書き" || r.status === "差戻し"))
    throw new HttpError(409, "この状態の申請は取り消せません");
  const now = mk.clock.iso();
  mk.db.run("UPDATE requests SET status = '取消', version = version + 1, updated_at = ? WHERE id = ?", now, r.id);
  mk.db.addEvent({ request_id: r.id, actor_id: me.id, action: "cancel", from_status: r.status, to_status: "取消", version_before: r.version, comment: null, at: now });
}

/** 下書きの削除（本人のみ）。 */
export function deleteDraft(mk: Mikan, me: UserRow, r: RequestRow): void {
  if (r.requester_id !== me.id) throw new HttpError(403, "自分の申請だけ削除できます");
  if (!isEditable(r)) throw new HttpError(409, "申請済みのものは削除できません。取消を使ってください");
  mk.db.run("DELETE FROM request_events WHERE request_id = ?", r.id);
  mk.db.run("DELETE FROM requests WHERE id = ?", r.id);
}

/** 申請者が見る「自分の申請」。 */
export function myRequests(mk: Mikan, me: UserRow): RequestRow[] {
  return mk.db.all<RequestRow>("SELECT * FROM requests WHERE requester_id = ? ORDER BY id DESC", me.id);
}
