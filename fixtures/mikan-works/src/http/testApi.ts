import { Hono, type Context } from "hono";
import { HttpError, type Env } from "../context.ts";
import { ROLES, type RequestRow, type Role } from "../db.ts";
import { ALL_DEFECTS, UnknownDefectError } from "../defects.ts";
import { applyOrgChange, createTenant, createUser, requireTenant, type OrgChangeKind } from "../domain/org.ts";
import { PROBE_NAMES, runProbe } from "../domain/probes.ts";
import { submitRequest, titleOf } from "../domain/requests.ts";

async function json(c: Context<Env>): Promise<Record<string, unknown>> {
  try {
    const v = await c.req.json();
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    throw new HttpError(400, "JSON の本文が必要です");
  }
}

/** 空文字は「指定なし」とみなす（テンプレート展開で未定義の値は "" になるため）。 */
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/** 会社シミュレーションの役職などの別名を mikan のロールに寄せる。 */
const ROLE_ALIASES: Record<string, Role> = { executive: "admin", head: "manager", user: "member", employee: "member" };
function roleOf(v: unknown): Role {
  const r = (str(v) ?? "member").toLowerCase();
  const role = (ROLE_ALIASES[r] ?? r) as Role;
  if (!ROLES.includes(role)) throw new HttpError(400, `role が不正です: ${r}`);
  return role;
}

/**
 * テスト用 API（`/__test/*`）。すべて `X-Test-Token` ヘッダが必要。
 * プロビジョニング部品・状態プローブ・欠陥フラグ・時計の注入に使う。
 */
export function testApi(): Hono<Env> {
  const r = new Hono<Env>();
  r.use("*", async (c, next) => {
    const mk = c.get("mk");
    if (c.req.header("x-test-token") !== mk.testToken) return c.json({ error: "forbidden", message: "X-Test-Token が不正です" }, 403);
    await next();
  });

  r.post("/tenants", async (c) => {
    const b = await json(c);
    const id = str(b.tenant_id);
    if (!id) throw new HttpError(400, "tenant_id が必要です");
    const created = createTenant(c.get("mk"), id, str(b.name) ?? id);
    return c.json({ tenant_id: id, created }, created ? 201 : 200);
  });
  r.delete("/tenants/:id", (c) => {
    c.get("mk").db.purgeTenant(c.req.param("id"));
    return c.body(null, 204);
  });

  r.post("/users", async (c) => {
    const mk = c.get("mk");
    const b = await json(c);
    const tenant = requireTenant(mk, str(b.tenant_id));
    const role = roleOf(b.role);
    // 上長がまだ作られていなければ上長なしで作り、warnings で知らせる（後から異動で設定できる）
    let manager = str(b.manager_username) ?? null;
    const warnings: string[] = [];
    if (manager && mk.db.userByName(manager)?.tenant_id !== tenant) {
      warnings.push(`上長 ${manager} が見つからないため上長なしで作成しました`);
      manager = null;
    }
    const u = createUser(mk, {
      tenant_id: tenant,
      username: str(b.username) ?? "",
      password: str(b.password) ?? "",
      display_name: str(b.display_name) ?? str(b.username) ?? "",
      department: str(b.department) ?? null,
      role,
      manager_username: manager,
    });
    return c.json({ id: u.id, username: u.username, warnings }, 201);
  });

  r.post("/org-change", async (c) => {
    const mk = c.get("mk");
    const b = await json(c);
    const tenant = requireTenant(mk, str(b.tenant_id));
    const kind = str(b.kind) as OrgChangeKind;
    if (!["hire", "transfer", "resign", "leave", "return"].includes(kind)) throw new HttpError(400, `kind が不正です: ${String(b.kind)}`);
    // department / manager_username は省略・空文字なら変更しない。上長を外すときは null を送る
    const u = applyOrgChange(mk, {
      tenant_id: tenant,
      kind,
      username: str(b.username) ?? "",
      department: str(b.department),
      manager_username: b.manager_username === null ? null : str(b.manager_username),
      ...(str(b.password) ? { password: str(b.password) } : {}),
      ...(str(b.display_name) ? { display_name: str(b.display_name) } : {}),
      ...(str(b.role) ? { role: roleOf(b.role) } : {}),
    });
    return c.json({ id: u.id, username: u.username, department: u.department, manager_id: u.manager_id, status: u.status });
  });

  r.get("/defects", (c) => c.json({ enabled: c.get("mk").defects.list(), all: ALL_DEFECTS }));
  r.put("/defects", async (c) => {
    const mk = c.get("mk");
    const b = await json(c);
    try {
      if (b.set === "all" || b.set === "none") mk.defects.set(b.set);
      else if (Array.isArray(b.set)) mk.defects.set(b.set.map(String));
      for (const d of Array.isArray(b.enable) ? b.enable : []) mk.defects.enable(String(d));
      for (const d of Array.isArray(b.disable) ? b.disable : []) mk.defects.disable(String(d));
    } catch (e) {
      if (e instanceof UnknownDefectError) throw new HttpError(400, e.message);
      throw e;
    }
    return c.json({ enabled: mk.defects.list() });
  });

  r.put("/clock", async (c) => {
    const b = await json(c);
    const now = str(b.now);
    const d = now ? new Date(now) : null;
    if (!d || Number.isNaN(d.getTime())) throw new HttpError(400, "now に ISO 8601 の日時を指定してください");
    c.get("mk").clock.set(d);
    return c.json({ now: d.toISOString() });
  });
  r.delete("/clock", (c) => {
    c.get("mk").clock.set(null);
    return c.json({ now: new Date().toISOString(), mode: "real" });
  });
  r.get("/clock", (c) => c.json({ now: c.get("mk").clock.iso() }));

  r.get("/probe/:name", (c) => {
    const mk = c.get("mk");
    const name = c.req.param("name");
    if (!(PROBE_NAMES as readonly string[]).includes(name)) throw new HttpError(404, `未知のプローブです: ${name}`);
    const tenant = requireTenant(mk, c.req.query("tenant_id"));
    const days = c.req.query("days");
    return c.json(runProbe(mk, name, tenant, days ? { days: Number(days) } : {}));
  });

  // 初期データ: 社員の申請を「申請中」などの状態で作る（会社シミュレーションを使い込まれた状態から始めるため）
  r.post("/requests", async (c) => {
    const mk = c.get("mk");
    const b = await json(c);
    const tenant = requireTenant(mk, String(b.tenant_id ?? ""));
    const u = mk.db.userByName(String(b.username ?? ""));
    if (!u || u.tenant_id !== tenant) throw new HttpError(404, "社員が見つかりません");
    const now = mk.clock.iso();
    const { lastId } = mk.db.run(
      "INSERT INTO requests (tenant_id, kind, requester_id, status, department, date, category, amount, note, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      tenant, "expense", u.id, "下書き", u.department, now.slice(0, 10), String(b.category ?? "旅費交通費"), Number(b.amount ?? 1000), String(b.note ?? ""), now, now,
    );
    let r = mk.db.request(lastId)!;
    if (b.status !== "下書き") r = submitRequest(mk, r, u);
    return c.json({ id: r.id, status: r.status }, 201);
  });

  r.get("/requests", (c) => {
    const mk = c.get("mk");
    const tenant = requireTenant(mk, c.req.query("tenant_id"));
    const rows = mk.db.all<RequestRow & { requester: string; approver: string | null; receipt_name: string | null }>(
      `SELECT r.*, u.username AS requester, a.username AS approver, f.name AS receipt_name FROM requests r
       JOIN users u ON u.id = r.requester_id LEFT JOIN users a ON a.id = r.approver_id LEFT JOIN attachments f ON f.id = r.receipt_id
       WHERE r.tenant_id = ? ORDER BY r.id`,
      tenant,
    );
    return c.json(
      rows.map((x) => ({
        id: x.id,
        kind: x.kind,
        title: titleOf(x),
        status: x.status,
        version: x.version,
        requester: x.requester,
        approver: x.approver,
        department: x.department,
        date: x.date,
        category: x.category,
        amount: x.amount,
        note: x.note,
        receipt_name: x.receipt_name,
        start_date: x.start_date,
        end_date: x.end_date,
        reason: x.reason,
        submitted_at: x.submitted_at,
        updated_at: x.updated_at,
        closed_at: x.closed_at,
      })),
    );
  });
  return r;
}
