import { Hono, type MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { randomUUID } from "node:crypto";
import type { Env, Mikan } from "../context.ts";
import type { UserRow } from "../db.ts";
import { Layout } from "../views/layout.tsx";
import { Field } from "../views/widgets.tsx";

export const SESSION_COOKIE = "mikan_session";

/** 無操作でセッションが切れるまでの時間。NFR-02 が有効だと 10 分。 */
export function idleTimeoutMs(mk: Mikan): number {
  return mk.defects.has("NFR-02") ? 10 * 60_000 : 8 * 3600_000;
}

/** Cookie からログイン中の社員を復元する（全画面・API 共通）。 */
export const sessionMiddleware: MiddlewareHandler<Env> = async (c, next) => {
  const mk = c.get("mk");
  c.set("user", null);
  c.set("sessionId", null);
  const sid = getCookie(c, SESSION_COOKIE);
  if (sid) {
    const s = mk.db.get<{ id: string; user_id: number; last_seen: string }>("SELECT * FROM sessions WHERE id = ?", sid);
    const now = mk.clock.now();
    if (s) {
      const idle = now.getTime() - new Date(s.last_seen).getTime();
      const user = mk.db.user(s.user_id);
      if (idle > idleTimeoutMs(mk) || !user || user.status === "resigned") {
        mk.db.run("DELETE FROM sessions WHERE id = ?", sid);
      } else {
        mk.db.run("UPDATE sessions SET last_seen = ? WHERE id = ?", now.toISOString(), sid);
        c.set("user", user);
        c.set("sessionId", sid);
      }
    }
  }
  await next();
};

/** ログイン必須。未ログインならログイン画面へ（API は 401）。 */
export const requireLogin: MiddlewareHandler<Env> = async (c, next) => {
  if (c.get("user")) return next();
  const path = new URL(c.req.url).pathname;
  if (path.startsWith("/api/")) return c.json({ error: "unauthorized", message: "ログインしてください" }, 401);
  const hadCookie = Boolean(getCookie(c, SESSION_COOKIE));
  const nextUrl = c.req.method === "GET" ? `&next=${encodeURIComponent(path + new URL(c.req.url).search)}` : "";
  return c.redirect(`/login?${hadCookie ? "expired=1" : "required=1"}${nextUrl}`, 303);
};

export function me(c: { get(k: "user"): UserRow | null }): UserRow {
  const u = c.get("user");
  if (!u) throw new Error("not logged in");
  return u;
}

function LoginPage({ mk, error, expired, next, username }: { mk: Mikan; error?: string; expired?: boolean; next?: string; username?: string }) {
  return (
    <Layout mk={mk} title="ログイン" user={null} path="/login">
      <div class="card" style="max-width:420px;margin:60px auto">
        <h1>🍊 mikan-works にログイン</h1>
        <p class="muted">勤怠・休暇・経費精算をひとつに。</p>
        {expired && (
          <div class="notice" role="status">
            一定時間操作がなかったため、ログインの有効期限が切れました。もう一度ログインしてください。
          </div>
        )}
        {error && (
          <div class="alert" role="alert">
            {error}
          </div>
        )}
        <form method="post" action="/login">
          <input type="hidden" name="next" value={next ?? "/"} />
          <Field mk={mk} id="username" label="ユーザー名">
            <input type="text" id="username" name="username" autocomplete="username" value={username ?? ""} placeholder="ユーザー名" />
          </Field>
          <Field mk={mk} id="password" label="パスワード">
            <input type="password" id="password" name="password" autocomplete="current-password" placeholder="パスワード" />
          </Field>
          <div class="actions">
            <button type="submit" id="login" class="primary">
              ログイン
            </button>
          </div>
        </form>
      </div>
    </Layout>
  );
}

export function authRoutes(): Hono<Env> {
  const r = new Hono<Env>();
  r.get("/login", (c) => {
    if (c.get("user")) return c.redirect("/", 303);
    return c.html(<LoginPage mk={c.get("mk")} expired={c.req.query("expired") === "1"} next={c.req.query("next")} />);
  });
  r.post("/login", async (c) => {
    const mk = c.get("mk");
    const body = await c.req.parseBody();
    const username = String(body.username ?? "").trim();
    const password = String(body.password ?? "");
    const next = String(body.next ?? "/");
    const user = mk.db.userByName(username);
    if (!user || user.password !== password || user.status === "resigned") {
      return c.html(<LoginPage mk={mk} error="ユーザー名またはパスワードが違います。" next={next} username={username} />, 401);
    }
    const sid = randomUUID();
    const now = mk.clock.iso();
    mk.db.run("INSERT INTO sessions (id, user_id, created_at, last_seen) VALUES (?,?,?,?)", sid, user.id, now, now);
    setCookie(c, SESSION_COOKIE, sid, { path: "/", httpOnly: true, sameSite: "Lax" });
    return c.redirect(next.startsWith("/") && !next.startsWith("//") ? next : "/", 303);
  });
  r.post("/logout", (c) => {
    const sid = c.get("sessionId");
    if (sid) c.get("mk").db.run("DELETE FROM sessions WHERE id = ?", sid);
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.redirect("/login", 303);
  });
  return r;
}
