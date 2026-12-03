import { Hono } from "hono";
import type { Env } from "../context.ts";
import { myRequests, pendingFor, titleOf } from "../domain/requests.ts";
import { me } from "./auth.tsx";

/** ログイン中の社員のセッション Cookie で呼ぶ JSON API（ポーリング用）。 */
export function userApi(): Hono<Env> {
  const r = new Hono<Env>();
  r.get("/me", (c) => {
    const u = me(c);
    return c.json({ id: u.id, username: u.username, display_name: u.display_name, department: u.department, role: u.role, status: u.status, tenant_id: u.tenant_id });
  });
  r.get("/me/approvals", (c) => {
    const mk = c.get("mk");
    return c.json(
      pendingFor(mk, me(c)).map((x) => ({
        id: x.id,
        kind: x.kind,
        title: titleOf(x),
        requester: mk.db.user(x.requester_id)?.display_name ?? null,
        submitted_at: x.submitted_at,
        status: x.status,
        version: x.version,
        stage: x.status === "上長承認済" ? "accounting" : "manager",
      })),
    );
  });
  r.get("/me/requests", (c) => {
    const mk = c.get("mk");
    return c.json(
      myRequests(mk, me(c)).map((x) => ({
        id: x.id,
        kind: x.kind,
        title: titleOf(x),
        status: x.status,
        approver: mk.db.user(x.approver_id)?.display_name ?? null,
        submitted_at: x.submitted_at,
        updated_at: x.updated_at,
      })),
    );
  });
  return r;
}
