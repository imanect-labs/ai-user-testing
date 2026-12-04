import type { Command } from "commander";
import { resolve } from "node:path";
import { ReportService, RestGithub, exportRun, type GithubApi } from "@aut/report";
import { startServer } from "@aut/server";
import { investigateRun } from "@aut/investigate";
import type { Ctx } from "./context.ts";

/** 設定で調査役が有効なら、分析の後・起票案の前に課題を調べる（誤検知を起票案にしないため）。 */
export async function maybeInvestigate(ctx: Ctx, runId: string): Promise<void> {
  if (!ctx.loaded.config.investigation.enabled) return;
  const run = ctx.store.getRun(runId);
  const targetDef = run ? ctx.loaded.targets[run.target] : undefined;
  if (!targetDef) return;
  const res = await investigateRun({ store: ctx.store, llm: ctx.llm, targetDef, config: ctx.loaded.config.investigation, log: (m) => console.log(m) }, runId);
  printInvestigations(res);
}

export function printInvestigations(res: Awaited<ReturnType<typeof investigateRun>>): void {
  const by = (v: string) => res.filter((r) => r.investigation?.verdict === v).length;
  console.log(`調査: ${res.length} 件（実在 ${by("real")}・誤検知 ${by("false_positive")}・判断が要る ${by("needs_human")}・失敗 ${res.filter((r) => r.error).length}）`);
}

/** 設定に GitHub の起票先があれば ReportService を作る（無ければ undefined: Markdown/JSON のみ）。 */
export function reportServiceOf(ctx: Ctx): ReportService | undefined {
  const cfg = ctx.loaded.config.report;
  const gh = cfg.sinks.find((s) => s.type === "github");
  if (!gh || gh.type !== "github") return undefined;
  const api: GithubApi = new RestGithub({ baseUrl: gh.api_base, auth: gh.auth, tokenEnv: gh.token_env, minIntervalMs: gh.limits.min_interval_ms });
  return new ReportService({ store: ctx.store, gh: api, config: cfg, llm: ctx.llm });
}

/** 実行の後処理: Markdown/JSON 出力（承認不要）と、起票案の作成（承認待ちに積むだけ）。 */
export async function postRun(ctx: Ctx, runId: string): Promise<void> {
  const out = exportRun(ctx.store, runId, ctx.loaded.config.report, { baseDir: ctx.loaded.dir });
  if (out.markdown) console.log(`報告書: ${out.markdown}`);
  const svc = reportServiceOf(ctx);
  if (!svc) return;
  await svc.syncMirror().catch((e) => console.log(`Issue ミラーの同期に失敗（起票案は内部の記録だけで重複判定）: ${(e as Error).message}`));
  const outcomes = await svc.buildDrafts(ctx.store.clusters(runId), { runId });
  const created = outcomes.filter((o) => o.result === "created").length;
  console.log(`起票案: 新規 ${created} 件を承認待ちに追加（重複・抑止 ${outcomes.length - created} 件）。Web UI の「承認待ち」で確認してください。`);
}

export function registerReportCommands(program: Command, ctxOf: () => Ctx): void {
  const report = program.command("report").description("報告（起票は Web UI での承認後だけ）");
  report
    .command("build")
    .description("実行の課題から起票案を作り、Markdown/JSON を出力する")
    .argument("<runId>")
    .action(async (runId: string) => postRun(ctxOf(), runId));
  report
    .command("export")
    .description("Markdown/JSON だけを出力する")
    .argument("<runId>")
    .option("-o, --out <dir>", "出力先ディレクトリ")
    .action((runId: string, o: { out?: string }) => {
      const ctx = ctxOf();
      const sinks = o.out ? [{ type: "markdown" as const, dir: resolve(o.out) }, { type: "json" as const, dir: resolve(o.out) }] : ctx.loaded.config.report;
      const r = exportRun(ctx.store, runId, sinks, { baseDir: ctx.loaded.dir });
      console.log([r.markdown, r.json].filter(Boolean).join("\n"));
    });
  report
    .command("sync")
    .description("起票先の Issue をローカルにミラーする")
    .action(async () => {
      const svc = reportServiceOf(ctxOf());
      if (!svc) throw new Error("GitHub の起票先が設定されていない");
      console.log(JSON.stringify(await svc.syncMirror(), null, 2));
    });

  program
    .command("serve")
    .description("Web UI を起動する（承認待ち・リプレイ・会社ビュー）")
    .option("--port <n>", "ポート")
    .action((o: { port?: string }) => {
      const ctx = ctxOf();
      const s = startServer({ store: ctx.store, report: reportServiceOf(ctx), host: ctx.loaded.config.server.host, port: o.port ? Number(o.port) : ctx.loaded.config.server.port });
      console.log(`Web UI: ${s.url}`);
    });
}
