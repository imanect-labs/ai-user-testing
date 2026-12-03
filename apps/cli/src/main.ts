#!/usr/bin/env node
import { Command } from "commander";
import { dirname, resolve } from "node:path";
import { ScenarioDef, SimulationDef, jsonSchemaOf, AutConfig, TargetDef, type Persona } from "@aut/core";
import { runScenario } from "@aut/scenario";
import { analyzeRun } from "@aut/analysis";
import { resolveTargetSecrets } from "@aut/target";
import { closeSharedBrowser } from "@aut/browser";
import { openContext, readDef } from "./context.ts";
import { registerReportCommands, postRun } from "./report-commands.ts";
import { registerSimCommands } from "./sim-commands.ts";

const program = new Command();
program.name("aut").description("AI ユーザーテスト（ai-user-testing）").option("-c, --config <path>", "設定ファイル", "aut.config.yaml").option("-p, --profile <name>", "LLM のプロファイル（例: dev-eval）");

const ctxOf = () => openContext(program.opts().config, program.opts().profile);

program
  .command("config")
  .description("設定の検証・スキーマ出力")
  .argument("<action>", "validate | schema")
  .action((action: string) => {
    if (action === "schema") {
      console.log(JSON.stringify({ config: jsonSchemaOf(AutConfig), target: jsonSchemaOf(TargetDef), scenario: jsonSchemaOf(ScenarioDef), simulation: jsonSchemaOf(SimulationDef) }, null, 2));
      return;
    }
    const { loaded } = ctxOf();
    console.log(`OK: ${loaded.path}`);
    console.log(`ターゲット: ${Object.keys(loaded.targets).join(", ") || "(なし)"}`);
  });

const run = program.command("run").description("実行");
run
  .command("scenario")
  .description("単発モード（ペルソナ × 目的）")
  .argument("<file>", "シナリオ定義（YAML）")
  .option("--no-analyze", "分析しない")
  .action(async (file: string, o: { analyze: boolean }) => {
    const { loaded, store, llm } = ctxOf();
    const def = readDef<ScenarioDef>(ScenarioDef, file);
    const targetDef = loaded.targets[def.target];
    if (!targetDef) throw new Error(`ターゲット ${def.target} が設定に無い（targets: ${Object.keys(loaded.targets).join(", ")}）`);
    const res = await runScenario(
      {
        config: loaded.config,
        store,
        llm,
        targetDef,
        baseDir: dirname(resolve(file)),
        secrets: resolveTargetSecrets(targetDef),
        log: (m) => console.log(m),
        analyze: o.analyze === false ? undefined : (runId, replay, personas) => analyzeRun({ store, llm, targetDef, personas: personas as Persona[], replay }, runId),
      },
      { ...def, analyze: o.analyze !== false },
    );
    await closeSharedBrowser();
    const clusters = store.clusters(res.runId).sort((a, b) => b.priority - a.priority);
    console.log(`\n実行 ${res.runId}: ${res.status}、エピソード ${res.episodes.length} 件、課題 ${clusters.length} 件、費用 $${store.runSpend(res.runId).usd.toFixed(4)}（換算 $${store.runSpend(res.runId).shadow_usd.toFixed(4)}）`);
    for (const c of clusters.slice(0, 15)) console.log(`  [${c.category}/重大度${c.severity}/優先${c.priority}] ${c.title}`);
    if (o.analyze !== false) await postRun(openContext(program.opts().config, program.opts().profile), res.runId);
  });

program
  .command("analyze")
  .description("記録に対して分析だけをやり直す")
  .argument("<runId>")
  .action(async (runId: string) => {
    const { loaded, store, llm } = ctxOf();
    const run = store.getRun(runId);
    if (!run) throw new Error(`実行 ${runId} が無い`);
    const r = await analyzeRun({ store, llm, targetDef: loaded.targets[run.target] }, runId);
    console.log(`所見 ${r.findings.filter((f) => !f.dropped).length} 件（落とした ${r.findings.filter((f) => f.dropped).length} 件）、課題 ${r.clusters.length} 件`);
    if (r.errors.length) {
      console.error(`警告: ${r.errors.length} 件のエピソードで LLM による分析に失敗した（結果は不完全）。例: ${r.errors[0]!.message}`);
      process.exitCode = 2;
    }
  });

program
  .command("runs")
  .description("実行の一覧")
  .action(() => {
    const { store } = ctxOf();
    for (const r of store.listRuns(30)) console.log(`${r.id}\t${r.mode}\t${r.target}\t${r.status}\t${r.started_at}`);
  });

registerReportCommands(program, ctxOf);
registerSimCommands(program, ctxOf);

program.parseAsync().catch(async (e) => {
  await closeSharedBrowser();
  console.error(`エラー: ${(e as Error).message}`);
  process.exit(1);
});
