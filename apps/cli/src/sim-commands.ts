import type { Command } from "commander";
import { dirname, resolve } from "node:path";
import { SimulationDef, type Persona } from "@aut/core";
import { runSimulation } from "@aut/sim";
import { analyzeRun } from "@aut/analysis";
import { resolveTargetSecrets } from "@aut/target";
import { closeSharedBrowser } from "@aut/browser";
import { type Ctx, readDef } from "./context.ts";
import { postRun, maybeInvestigate } from "./report-commands.ts";

/** 会社シミュレーションのコマンド（requirements FR-4）。 */
export function registerSimCommands(program: Command, ctxOf: () => Ctx): void {
  program
    .command("sim")
    .description("会社シミュレーション（会社と環境だけを定義し、業務を創発させる）")
    .argument("<file>", "シミュレーション定義（YAML）")
    .option("--no-analyze", "分析しない")
    .action(async (file: string, o: { analyze: boolean }) => {
      const { loaded, store, llm } = ctxOf();
      const def = readDef<SimulationDef>(SimulationDef, file);
      const targetDef = loaded.targets[def.target];
      if (!targetDef) throw new Error(`ターゲット ${def.target} が設定に無い`);
      const res = await runSimulation(
        {
          config: loaded.config,
          store,
          llm,
          targetDef,
          secrets: resolveTargetSecrets(targetDef),
          log: (m) => console.log(m),
          analyze:
            o.analyze === false
              ? undefined
              : (runId, extra) => analyzeRun({ store, llm, targetDef, extraFindings: extra, personas: [] as Persona[] }, runId),
        },
        def,
        { baseDir: dirname(resolve(file)) },
      );
      await closeSharedBrowser();
      const clusters = store.clusters(res.runId).sort((a, b) => b.priority - a.priority);
      console.log(`\nシミュレーション ${res.runId}: ${res.companies.map((c) => `${c.slug}${c.stopped ? `（停止: ${c.stopped}）` : ""}`).join(", ")}`);
      console.log(`課題 ${clusters.length} 件、費用 $${store.runSpend(res.runId).usd.toFixed(4)}（換算 $${store.runSpend(res.runId).shadow_usd.toFixed(4)}）`);
      for (const c of clusters.slice(0, 20)) console.log(`  [${c.category}/重大度${c.severity}/${c.sources.join("+")}] ${c.title}`);
      if (o.analyze !== false) {
        const ctx = ctxOf();
        await maybeInvestigate(ctx, res.runId);
        await closeSharedBrowser();
        await postRun(ctx, res.runId);
      }
    });
}
