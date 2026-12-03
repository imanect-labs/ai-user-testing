import { resolve, dirname } from "node:path";
import { type CompanyBlueprint, type SimulationDef, CompanyDef, readYaml, parseWith, nowIso, newId, seedFrom } from "@aut/core";
import { CompanyEngine, type EngineDeps } from "./engine.ts";
import { generateBlueprint } from "./blueprint.ts";

export * from "./clock.ts";
export * from "./world.ts";
export * from "./employee.ts";
export * from "./observer.ts";
export * from "./blueprint.ts";
export * from "./engine.ts";

export interface SimulationResult {
  runId: string;
  companies: { slug: string; stopped?: string; findings: number }[];
}

/**
 * 会社シミュレーション（requirements FR-4）。会社の数だけエンジンを作り、順に回す（テナントで分離）。
 * 分析はエピソード外の所見（プローブ・KPI・主張の突合）を合わせて行う。
 */
export async function runSimulation(
  deps: EngineDeps & { analyze?: (runId: string, extra: import("@aut/core").Finding[]) => Promise<unknown> },
  def: SimulationDef,
  opts: { baseDir?: string; runId?: string; signal?: AbortSignal; blueprints?: CompanyBlueprint[] } = {},
): Promise<SimulationResult> {
  const runId = opts.runId ?? newId("sim");
  const version = await new (await import("@aut/target")).Target(deps.targetDef).version();
  deps.store.append(runId, { type: "run.started", at: nowIso(), run_id: runId, mode: "company", target: deps.targetDef.id, seed: def.simulation.seed, config: { simulation: def, profile: deps.config.profile }, target_version: version });
  const blueprints = opts.blueprints ?? (await buildBlueprints(deps, def, opts.baseDir ?? "."));
  for (const bp of blueprints) deps.store.writeJson(runId, `blueprint-${bp.slug}.json`, bp);
  const out: SimulationResult = { runId, companies: [] };
  const extra: import("@aut/core").Finding[] = [];
  for (const bp of blueprints) {
    const engine = new CompanyEngine(deps, runId, bp, def);
    try {
      await engine.setup();
      await engine.run(opts.signal);
    } catch (e) {
      deps.store.append(runId, { type: "log", at: nowIso(), run_id: runId, level: "error", message: `会社 ${bp.slug} のシミュレーションに失敗: ${(e as Error).message}` });
      engine.stopped = (e as Error).message;
    } finally {
      await engine.teardown();
    }
    extra.push(...engine.observer.findings);
    out.companies.push({ slug: bp.slug, stopped: engine.stopped, findings: engine.observer.findings.length });
  }
  if (deps.analyze) {
    try {
      await deps.analyze(runId, extra);
    } catch (e) {
      deps.store.append(runId, { type: "log", at: nowIso(), run_id: runId, level: "error", message: `分析に失敗: ${(e as Error).message}` });
    }
  }
  deps.store.append(runId, { type: "run.finished", at: nowIso(), run_id: runId, status: out.companies.some((c) => c.stopped) ? "paused" : "ok", reason: out.companies.map((c) => c.stopped).filter(Boolean).join("; ") || undefined });
  return out;
}

export async function buildBlueprints(deps: EngineDeps, def: SimulationDef, baseDir: string): Promise<CompanyBlueprint[]> {
  const out: CompanyBlueprint[] = [];
  for (const [i, c] of def.companies.entries()) {
    if ("ref" in c) {
      const cd = parseWith(CompanyDef, readYaml(resolve(baseDir, c.ref)), c.ref);
      out.push(await generateBlueprint(cd, seedFrom(def.simulation.seed, i, cd.id), { llm: deps.llm, llmActiveRatio: def.simulation.llm_active_ratio }));
    } else {
      for (let k = 0; k < c.generate.count; k++) {
        const n = c.generate.employees;
        const cd = CompanyDef.parse({
          kind: "company",
          id: `gen${i}${k}`,
          industry: c.generate.industry,
          employees: n,
          // 部署の意味（権限ロール・担当業務・知識）を付けたいときは generate.departments に書く。省略時は人数配分だけの汎用の会社
          departments: c.generate.departments ?? { sales: { employees: Math.max(2, Math.round(n * 0.5)) }, accounting: { employees: Math.max(1, Math.round(n * 0.2)), head: n >= 6 }, hr: { employees: Math.max(1, Math.round(n * 0.2)), head: n >= 8 } },
        });
        out.push(await generateBlueprint(cd, seedFrom(def.simulation.seed, i, k), { llm: deps.llm, llmActiveRatio: def.simulation.llm_active_ratio }));
      }
    }
  }
  void dirname;
  return out;
}
