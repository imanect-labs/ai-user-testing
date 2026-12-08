import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { readFileSync, existsSync } from "node:fs";
import { join, basename } from "node:path";
import type { Store } from "@aut/store";
import type { ReportService } from "@aut/report";
import { registerPages } from "./pages.tsx";
import { registerApprovals } from "./approvals.tsx";
import { registerAutonomous } from "./autonomous.tsx";
import type { Daemon } from "./daemon/daemon.ts";

export * from "./daemon/daemon.ts";
export * from "./daemon/schedule.ts";
export * from "./daemon/lock.ts";
export * from "./daemon/reverify.ts";
export * from "./daemon/runner.ts";

export interface ServerOptions {
  store: Store;
  report?: ReportService;
  approver?: string;
  /** 自律モード（aut daemon）のとき */
  daemon?: Daemon;
}

/**
 * Web UI（requirements FR-10）。ローカル利用が前提なので 127.0.0.1 に bind し、認証は差し込める構造にしておく。
 */
export function createApp(o: ServerOptions): Hono {
  const app = new Hono();
  registerPages(app, o.store);
  registerApprovals(app, o.store, o.report, o.approver ?? "local-user");
  registerAutonomous(app, o.store, o.daemon);
  // 成果物（スクリーンショット）。パス走査を防ぐため basename だけを使う
  app.get("/artifacts/:run/:file", (c) => {
    const p = join(o.store.root, "runs", basename(c.req.param("run")), "artifacts", basename(c.req.param("file")));
    if (!existsSync(p)) return c.notFound();
    return c.body(readFileSync(p), 200, { "content-type": p.endsWith(".png") ? "image/png" : "application/octet-stream" });
  });
  // 起票本文のリプレイ URL（report パッケージの形式）を UI のページへ
  app.get("/runs/:id/replay/:ep", (c) => c.redirect(`/runs/${c.req.param("id")}/episodes/${c.req.param("ep")}#step-${c.req.query("step") ?? "0"}`));
  app.get("/api/runs", (c) => c.json(o.store.listRuns(100)));
  app.get("/api/runs/:id/clusters", (c) => c.json(o.store.clusters(c.req.param("id"))));
  return app;
}

export function startServer(o: ServerOptions & { host?: string; port?: number }): { url: string; close: () => void } {
  const app = createApp(o);
  const host = o.host ?? "127.0.0.1";
  const port = o.port ?? 4870;
  const server = serve({ fetch: app.fetch, hostname: host, port });
  return { url: `http://${host}:${port}`, close: () => server.close() };
}
