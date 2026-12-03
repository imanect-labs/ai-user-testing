import type { Child } from "hono/jsx";
import type { Context } from "hono";
import type { Env, Mikan } from "../context.ts";
import { ROLE_LABEL, type UserRow } from "../db.ts";
import { pendingFor } from "../domain/requests.ts";
import { CSS } from "./styles.ts";
import { CLIENT_JS } from "./client.ts";

interface LayoutProps {
  mk: Mikan;
  title: string;
  user: UserRow | null;
  path: string;
  flash?: string | null;
  flashError?: string | null;
  children?: Child;
}

function NavLink({ href, path, children }: { href: string; path: string; children?: Child }) {
  const active = href === "/" ? path === "/" : path.startsWith(href);
  return (
    <a href={href} class={active ? "active" : ""} aria-current={active ? "page" : undefined}>
      {children}
    </a>
  );
}

function Header({ mk, user, path }: { mk: Mikan; user: UserRow; path: string }) {
  const pending = pendingFor(mk, user).length;
  const hideLeave = mk.defects.has("UX-05");
  return (
    <header class="top">
      <a class="brand" href="/">
        🍊 mikan-works
      </a>
      {hideLeave && (
        <details class="hamburger">
          <summary aria-label="メニュー">☰</summary>
          <div class="menu">
            <a href="/leaves">休暇申請</a>
            <a href="/attendance">勤怠の修正申請</a>
            <a href="/help">ヘルプ</a>
          </div>
        </details>
      )}
      <nav class="main" aria-label="メインメニュー">
        <NavLink href="/" path={path}>
          ダッシュボード
        </NavLink>
        <NavLink href="/expenses" path={path}>
          経費精算
        </NavLink>
        {!hideLeave && (
          <NavLink href="/leaves" path={path}>
            休暇
          </NavLink>
        )}
        <NavLink href="/attendance" path={path}>
          勤怠
        </NavLink>
        <NavLink href="/approvals" path={path}>
          承認{pending > 0 && <span class="count" aria-label={`承認待ち ${pending} 件`}>{pending}</span>}
        </NavLink>
        {(user.role === "hr" || user.role === "admin") && (
          <NavLink href="/admin/users" path={path}>
            社員管理
          </NavLink>
        )}
        {user.role === "accounting" && (
          <NavLink href="/accounting/close" path={path}>
            月末締め
          </NavLink>
        )}
        <NavLink href="/help" path={path}>
          ヘルプ
        </NavLink>
        <NavLink href="/bug-reports/new" path={path}>
          不具合報告
        </NavLink>
      </nav>
      <div class="account">
        <button type="button" class="acct" aria-label="アカウントメニューを開く" aria-expanded="false" aria-controls="account-menu" data-toggle="account-menu">
          {user.display_name} ▾
        </button>
        <div class="menu" id="account-menu" hidden>
          <div class="muted" style="padding:0 4px 6px">
            {user.display_name}（{ROLE_LABEL[user.role]}
            {user.department ? `・${user.department}` : ""}）
          </div>
          {!mk.defects.has("FEAT-01") && <a href="/settings/absence">不在・代理承認の設定</a>}
          <form method="post" action="/logout">
            <button type="submit">ログアウト</button>
          </form>
        </div>
      </div>
    </header>
  );
}

export function Layout({ mk, title, user, path, flash, flashError, children }: LayoutProps) {
  return (
    <html lang="ja">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{`${title} | mikan-works`}</title>
        <style dangerouslySetInnerHTML={{ __html: CSS }} />
      </head>
      <body class={mk.defects.has("A11Y-01") ? "a11y-bad" : ""}>
        {user && <Header mk={mk} user={user} path={path} />}
        <main>
          {flash && (
            <div class="flash" role="status" aria-live="polite">
              {flash}
            </div>
          )}
          {flashError && (
            <div class="flash error" role="alert">
              {flashError}
            </div>
          )}
          {children}
        </main>
        <script dangerouslySetInnerHTML={{ __html: CLIENT_JS }} />
      </body>
    </html>
  );
}

/** 共通レイアウトで描画する。flash はクエリ `msg` / `err` から拾う。 */
export function page(c: Context<Env>, title: string, body: Child, opts: { status?: 200 | 400 | 403 | 404 | 409 | 500 } = {}) {
  const user = c.get("user");
  return c.html(
    <Layout mk={c.get("mk")} title={title} user={user} path={new URL(c.req.url).pathname} flash={c.req.query("msg") ?? null} flashError={c.req.query("err") ?? null}>
      {body}
    </Layout>,
    opts.status ?? 200,
  );
}

/** メッセージ付きでリダイレクトする。 */
export function redirectWith(c: Context<Env>, to: string, msg?: string, kind: "msg" | "err" = "msg") {
  if (!msg) return c.redirect(to, 303);
  const sep = to.includes("?") ? "&" : "?";
  return c.redirect(`${to}${sep}${kind}=${encodeURIComponent(msg)}`, 303);
}
