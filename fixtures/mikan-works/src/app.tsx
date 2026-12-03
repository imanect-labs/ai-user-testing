import { Hono, type Context } from "hono";
import { HttpError, type Env, type Mikan } from "./context.ts";
import { authRoutes, requireLogin, sessionMiddleware } from "./http/auth.tsx";
import { userApi } from "./http/api.ts";
import { testApi } from "./http/testApi.ts";
import { registerAccounting } from "./routes/accounting.tsx";
import { registerAdmin } from "./routes/admin.tsx";
import { registerApprovals } from "./routes/approvals.tsx";
import { registerAttendance } from "./routes/attendance.tsx";
import { registerExpenseForm } from "./routes/expenseForm.tsx";
import { registerExpenses } from "./routes/expenses.tsx";
import { registerHelp } from "./routes/help.tsx";
import { registerLeaves } from "./routes/leaves.tsx";
import { registerMisc } from "./routes/misc.tsx";
import { page } from "./views/layout.tsx";

function wantsJson(c: Context<Env>): boolean {
  const p = new URL(c.req.url).pathname;
  return p.startsWith("/api/") || p.startsWith("/__test/");
}

function ErrorView({ status, message }: { status: number; message: string }) {
  return (
    <div class="card">
      <h1>{status === 404 ? "ページが見つかりません" : status === 403 ? "この操作は許可されていません" : status >= 500 ? "システムエラーが発生しました" : "処理できませんでした"}</h1>
      <p>{message}</p>
      <p>
        <a href="/">ダッシュボードへ戻る</a>
      </p>
    </div>
  );
}

export function createApp(mk: Mikan): Hono<Env> {
  const app = new Hono<Env>();
  app.use("*", async (c, next) => {
    c.set("mk", mk);
    c.set("user", null);
    c.set("sessionId", null);
    await next();
  });
  app.route("/__test", testApi());
  app.use("*", sessionMiddleware);
  app.route("/", authRoutes());
  registerHelp(app);
  app.use("*", requireLogin);
  app.route("/api", userApi());
  registerMisc(app);
  registerExpenseForm(app);
  registerExpenses(app);
  registerLeaves(app);
  registerAttendance(app);
  registerApprovals(app);
  registerAdmin(app);
  registerAccounting(app);

  app.notFound((c) => {
    if (wantsJson(c)) return c.json({ error: "not_found" }, 404);
    return page(c, "ページが見つかりません", <ErrorView status={404} message="URL を確認してください。" />, { status: 404 });
  });

  app.onError((err, c) => {
    if (err instanceof HttpError) {
      if (wantsJson(c)) return c.json({ error: err.status, message: err.message }, err.status);
      return page(c, "エラー", <ErrorView status={err.status} message={err.message} />, { status: err.status === 401 ? 403 : err.status });
    }
    const user = c.get("user");
    const ref = Math.random().toString(36).slice(2, 10).toUpperCase();
    try {
      mk.db.run(
        "INSERT INTO error_log (tenant_id, user_id, method, path, message, at) VALUES (?,?,?,?,?,?)",
        user?.tenant_id ?? null,
        user?.id ?? null,
        c.req.method,
        new URL(c.req.url).pathname,
        `${err.name}: ${err.message}`,
        mk.clock.iso(),
      );
    } catch {
      /* ログに失敗しても応答は返す */
    }
    if (process.env.MIKAN_QUIET !== "1") console.error(`[mikan] 500 ${c.req.method} ${c.req.path} ref=${ref}:`, err.message);
    if (wantsJson(c)) return c.json({ error: 500, message: "internal error", ref }, 500);
    return page(c, "システムエラー", <ErrorView status={500} message={`時間をおいて再度お試しください。（エラー番号: ${ref}）`} />, { status: 500 });
  });
  return app;
}
