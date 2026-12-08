import type { Command } from "commander";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { Daemon, budgetExceededOf, startDaemon, type JobOutcome } from "@aut/server";
import type { JobSpec } from "@aut/core";
import type { Ctx } from "./context.ts";

/** 自律モード（design §8・§12）。daemon は Web UI と同じプロセスで常駐する。GitHub へは書き込まない。 */
export function registerDaemonCommands(program: Command, ctxOf: () => Ctx): void {
  const daemon = program.command("daemon").description("自律モード（時刻・版の変化をきっかけに巡回し、起票案を承認待ちに積む）");

  daemon
    .command("start", { isDefault: true })
    .description("常駐を始める（Web UI も同じプロセスで動く）")
    .option("--port <n>", "Web UI のポート")
    .action(async (o: { port?: string }) => {
      const ctx = ctxOf();
      const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);
      const d = startDaemon({ loaded: ctx.loaded, store: ctx.store, llm: ctx.llm, log }, { port: o.port ? Number(o.port) : undefined });
      log(`自律モードを開始しました。Web UI: ${d.url}/autonomous`);
      let stopping = false;
      const shutdown = async (sig: string) => {
        if (stopping) return;
        stopping = true;
        log(`${sig} を受けたので、実行中のジョブを止めて片付けます`);
        await d.stop();
        log("終了しました");
        process.exit(0);
      };
      process.on("SIGINT", () => void shutdown("SIGINT"));
      process.on("SIGTERM", () => void shutdown("SIGTERM"));
    });

  /** 動いている daemon とは別のプロセスから、キューと状態だけを触る（daemon は次の確認で拾う） */
  const offline = (ctx: Ctx) => new Daemon({ store: ctx.store, config: ctx.loaded.config, runJob: async (): Promise<JobOutcome> => ({ status: "failed", error: "このプロセスでは動かさない" }), versionOf: async () => undefined, budgetExceeded: budgetExceededOf(ctx.store, ctx.loaded.config) });
  const enqueue = (spec: JobSpec) => {
    const r = offline(ctxOf()).enqueueManual(spec);
    if (r.skipped) console.log(`積みませんでした: ${r.skipped}`);
    else console.log(`積みました: ${r.job!.id} ${JSON.stringify(spec)}（daemon が動いていれば次の確認で始まります）`);
  };

  daemon
    .command("enqueue")
    .description("単発実行（シナリオ）を手で積む")
    .argument("<scenario>", "シナリオ定義（設定ファイルからの相対パスか絶対パス）")
    // 今いる場所からのパスとして見つかれば絶対パスにする（daemon は設定ファイルからの相対で読む）
    .action((scenario: string) => enqueue({ scenario: existsSync(resolve(scenario)) ? resolve(scenario) : scenario }));

  daemon
    .command("reverify")
    .description("closed になった課題の再検証を手で積む（--issue で課題を指定。省略時は本ツールが起票して閉じられた課題）")
    .argument("<target>", "ターゲット ID")
    .option("--issue <refs...>", "owner/repo#番号")
    .action((target: string, o: { issue?: string[] }) => enqueue(o.issue?.length ? { reverify: target, issues: o.issue } : { reverify: target }));

  daemon
    .command("status")
    .description("自律モードの状態（停止の理由・キュー・直近の結果）")
    .action(() => {
      const o = offline(ctxOf()).overview();
      const p = o.state.paused;
      console.log(p ? `停止中（${p.kind}）: ${p.reason}（${p.at}${p.resume_at ? `、${p.resume_at} に自動で再開` : ""}）` : "動作中（または未起動）");
      for (const n of o.next) console.log(`次の予定: ${n.id} ${n.at ?? "-"} ${JSON.stringify(n.job)}`);
      for (const dp of o.deploys) console.log(`版: ${dp.target} ${dp.version ?? "未取得"}（${dp.at ?? "-"}）`);
      for (const j of [...o.running, ...o.queued]) console.log(`${j.status}\t${j.id}\t${JSON.stringify(j.spec)}\t${j.trigger}`);
      for (const j of o.recent.slice(0, 10)) console.log(`${j.status}\t${j.id}\t${JSON.stringify(j.spec)}\t${j.run_id ?? ""}\t${j.error ?? JSON.stringify(j.result ?? {})}`.slice(0, 300));
    });

  daemon
    .command("cancel")
    .description("まだ始まっていないジョブを取り消す")
    .argument("<jobId>")
    .option("--reason <text>", "理由", "手で取り消した")
    .action((jobId: string, o: { reason: string }) => {
      const ok = ctxOf().store.jobs().cancel(jobId, o.reason);
      console.log(ok ? `取り消しました: ${jobId}` : `取り消せませんでした（無い・走っている・終わっている）: ${jobId}`);
      if (!ok) process.exitCode = 1;
    });

  daemon
    .command("resume")
    .description("一時停止を解く")
    .action(() => {
      offline(ctxOf()).resume("CLI");
      console.log("再開しました（daemon が動いていれば次の確認でジョブを始めます）");
    });
}
