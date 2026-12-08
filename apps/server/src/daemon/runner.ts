import { dirname, join, resolve } from "node:path";
import { type AutConfig, type LoadedConfig, type Persona, type ScenarioDef, type TargetDef, ScenarioDef as ScenarioDefSchema, parseWith, readYaml } from "@aut/core";
import type { Job, Store } from "@aut/store";
import { BudgetExceeded, RateLimited, type Llm } from "@aut/runtime";
import { FetchSession, Target, resolveTargetSecrets } from "@aut/target";
import { closeSharedBrowser } from "@aut/browser";
import { ReportService, RestGithub, exportRun } from "@aut/report";
import { startServer } from "../index.ts";
import { Daemon, type JobOutcome } from "./daemon.ts";
import { DaemonLock } from "./lock.ts";
import { realReproducer, reverifyClosed, reverifyLatestKey, type ReverifyRecord } from "./reverify.ts";

/**
 * 自律モードの組み立て（aut daemon）。ジョブの実体（単発実行 → 分析 → 調査 → 起票案、分析、調査、再検証）を
 * 既存の部品で動かし、Web UI と同じプロセスで常駐する。GitHub へは読むだけ（起票は Web UI での承認後だけ）。
 */

export interface RunnerContext {
  loaded: LoadedConfig;
  store: Store;
  llm: Llm;
  log: (m: string) => void;
}

type TargetWithDir = TargetDef & { __dir?: string };

function targetOf(ctx: RunnerContext, id: string): TargetWithDir {
  const t = ctx.loaded.targets[id];
  if (!t) throw new Error(`ターゲット ${id} が設定に無い（targets: ${Object.keys(ctx.loaded.targets).join(", ")}）`);
  return t;
}

function scenarioOf(ctx: RunnerContext, file: string): { def: ScenarioDef; path: string } {
  const path = resolve(ctx.loaded.dir, file);
  return { def: parseWith(ScenarioDefSchema, readYaml(path), path) as ScenarioDef, path };
}

export function githubOf(config: AutConfig): RestGithub | undefined {
  const gh = config.report.sinks.find((s) => s.type === "github");
  if (!gh || gh.type !== "github") return undefined;
  return new RestGithub({ baseUrl: gh.api_base, auth: gh.auth, tokenEnv: gh.token_env, minIntervalMs: gh.limits.min_interval_ms });
}

/** 再検証の記録から「修正が反映済みか」を引く（起票案の重複判定で、閉じた課題の再発かを決めるのに使う）。 */
function fixDeployedFromRecords(store: Store) {
  return (i: { repo: string; number: number }) => store.getKv<ReverifyRecord>(reverifyLatestKey(`${i.repo}#${i.number}`))?.deployed;
}

export function reportServiceOf(ctx: RunnerContext): ReportService | undefined {
  const api = githubOf(ctx.loaded.config);
  return api ? new ReportService({ store: ctx.store, gh: api, config: ctx.loaded.config.report, llm: ctx.llm, isFixDeployed: fixDeployedFromRecords(ctx.store) }) : undefined;
}

/** 実行の状態（paused の理由）から、daemon を止めるべきか。 */
function pauseOfRun(ctx: RunnerContext, runId: string): JobOutcome["pause"] | undefined {
  const r = ctx.store.listRuns(500).find((x) => x.id === runId);
  if (r?.status !== "paused") return undefined;
  const reason = r.reason ?? "";
  if (reason.startsWith("rate_limit")) return { kind: "rate_limit", reason, resume_at: ctx.llm.rateLimitBlocked?.resetsAt };
  return { kind: "budget", reason: reason || "予算の上限" };
}

/** 例外から一時停止の理由を作る（利用枠・予算）。 */
function pauseOfError(ctx: RunnerContext, e: unknown): JobOutcome["pause"] | undefined {
  if (e instanceof RateLimited) return { kind: "rate_limit", reason: e.message, resume_at: ctx.llm.rateLimitBlocked?.resetsAt ?? e.resetsAt };
  if (e instanceof BudgetExceeded) return { kind: "budget", reason: e.message };
  return undefined;
}

/** 実行の後処理: 調査（設定で有効なら）・報告書・起票案（承認待ちに積むだけ）。 */
async function afterRun(ctx: RunnerContext, runId: string, targetDef: TargetWithDir, signal: AbortSignal): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const { config } = ctx.loaded;
  if (config.investigation.enabled && !signal.aborted) {
    const { investigateRun } = await import("@aut/investigate");
    const res = await investigateRun({ store: ctx.store, llm: ctx.llm, targetDef, config: config.investigation, log: ctx.log }, runId);
    out.investigated = res.length;
  }
  const exp = exportRun(ctx.store, runId, config.report, { baseDir: ctx.loaded.dir });
  if (exp.markdown) out.report = exp.markdown;
  const svc = config.daemon.build_drafts ? reportServiceOf(ctx) : undefined;
  if (svc) {
    await svc.syncMirror().catch((e) => ctx.log(`Issue ミラーの同期に失敗（内部の記録だけで重複判定）: ${(e as Error).message}`));
    const outcomes = await svc.buildDrafts(ctx.store.clusters(runId), { runId });
    out.drafts_created = outcomes.filter((o) => o.result === "created").length;
    out.drafts_other = outcomes.length - (out.drafts_created as number);
  }
  return out;
}

/** ジョブを動かす関数を作る。 */
export function createRunner(ctx: RunnerContext): (job: Job, o: { signal: AbortSignal }) => Promise<JobOutcome> {
  return async (job, { signal }) => {
    const spec = job.spec as Record<string, unknown>;
    try {
      if (typeof spec.scenario === "string") {
        const { def, path } = scenarioOf(ctx, spec.scenario);
        const targetDef = targetOf(ctx, def.target);
        const { runScenario } = await import("@aut/scenario");
        const { analyzeRun } = await import("@aut/analysis");
        const res = await runScenario(
          {
            config: ctx.loaded.config,
            store: ctx.store,
            llm: ctx.llm,
            targetDef,
            baseDir: dirname(path),
            secrets: resolveTargetSecrets(targetDef),
            log: ctx.log,
            analyze: (runId, replay, personas) => analyzeRun({ store: ctx.store, llm: ctx.llm, targetDef, personas: personas as Persona[], replay }, runId),
          },
          { ...def, analyze: true },
          { signal },
        );
        await closeSharedBrowser();
        const result: Record<string, unknown> = { episodes: res.episodes.length, clusters: ctx.store.clusters(res.runId).length, status: res.status };
        const pause = pauseOfRun(ctx, res.runId);
        if (pause) return { status: "failed", runId: res.runId, result, pause };
        if (res.status === "failed") return { status: "failed", runId: res.runId, result, error: "実行に失敗した（記録のログを参照）" };
        if (signal.aborted) return { status: "failed", runId: res.runId, result, error: "中断された" };
        Object.assign(result, await afterRun(ctx, res.runId, targetDef, signal));
        await closeSharedBrowser();
        return { status: "done", runId: res.runId, result };
      }
      if (typeof spec.analyze === "string") {
        const run = ctx.store.getRun(spec.analyze);
        if (!run) throw new Error(`実行 ${spec.analyze} が無い`);
        const { analyzeRun } = await import("@aut/analysis");
        const r = await analyzeRun({ store: ctx.store, llm: ctx.llm, targetDef: targetOf(ctx, run.target) }, spec.analyze);
        return { status: r.errors.length ? "failed" : "done", runId: spec.analyze, result: { clusters: r.clusters.length, errors: r.errors.length }, error: r.errors[0]?.message };
      }
      if (typeof spec.investigate === "string") {
        const run = ctx.store.getRun(spec.investigate);
        if (!run) throw new Error(`実行 ${spec.investigate} が無い`);
        const { investigateRun } = await import("@aut/investigate");
        const res = await investigateRun({ store: ctx.store, llm: ctx.llm, targetDef: targetOf(ctx, run.target), config: ctx.loaded.config.investigation, log: ctx.log }, spec.investigate, { limit: typeof spec.limit === "number" ? spec.limit : undefined });
        await closeSharedBrowser();
        return { status: "done", runId: spec.investigate, result: { investigated: res.length, errors: res.filter((r) => r.error).length } };
      }
      if (typeof spec.reverify === "string") {
        const targetDef = targetOf(ctx, spec.reverify);
        const gh = githubOf(ctx.loaded.config);
        if (!gh) throw new Error("GitHub の起票先が設定に無いので、閉じた課題を集められない（report.sinks）");
        const secrets = resolveTargetSecrets(targetDef);
        const target = new Target(targetDef, secrets);
        const recs = await reverifyClosed(
          {
            store: ctx.store,
            config: ctx.loaded.config,
            targetDef,
            gh,
            report: reportServiceOf(ctx),
            version: async () => (await target.version()).commit,
            reproducer: await realReproducer({ store: ctx.store, llm: ctx.llm, config: ctx.loaded.config, configDir: ctx.loaded.dir, targetDef, secrets, log: ctx.log }),
            log: ctx.log,
            signal,
          },
          Array.isArray(spec.issues) ? (spec.issues as string[]) : undefined,
        );
        await closeSharedBrowser();
        const by = (o: string) => recs.filter((r) => r.outcome === o).length;
        return { status: "done", result: { issues: recs.length, fixed: by("fixed"), reproduced: by("reproduced"), not_deployed: by("not_deployed"), unknown: by("unknown"), inconclusive: by("inconclusive") } };
      }
      throw new Error(`ジョブの種類が分からない: ${JSON.stringify(spec)}`);
    } catch (e) {
      await closeSharedBrowser().catch(() => {});
      const pause = pauseOfError(ctx, e);
      return { status: "failed", error: String((e as Error).message ?? e).slice(0, 500), ...(pause ? { pause } : {}) };
    }
  };
}

/** ジョブの対象（健康チェックに使う）。 */
function targetIdOf(ctx: RunnerContext, job: Job): string | undefined {
  const s = job.spec as Record<string, unknown>;
  try {
    if (typeof s.scenario === "string") return scenarioOf(ctx, s.scenario).def.target;
    if (typeof s.reverify === "string") return s.reverify;
    const runId = (s.analyze ?? s.investigate) as string | undefined;
    return runId ? ctx.store.getRun(runId)?.target : undefined;
  } catch {
    return undefined;
  }
}

/** 予算（実費）の上限を超えていれば理由。サブスクの換算額は数えない（design §4.3）。 */
export function budgetExceededOf(store: Store, config: AutConfig): () => string | undefined {
  return () => {
    const b = config.budget;
    const month = new Date();
    month.setUTCDate(1);
    month.setUTCHours(0, 0, 0, 0);
    const day = new Date();
    day.setUTCHours(0, 0, 0, 0);
    const m = store.spend(month.toISOString()).usd;
    const d = store.spend(day.toISOString()).usd;
    if (m >= b.monthly_usd) return `月額予算 $${b.monthly_usd} に達した（$${m.toFixed(2)}）`;
    if (d >= b.daily_usd) return `日次予算 $${b.daily_usd} に達した（$${d.toFixed(2)}）`;
    return undefined;
  };
}

export interface StartedDaemon {
  daemon: Daemon;
  url: string;
  stop: () => Promise<void>;
}

/** daemon と Web UI を 1 つのプロセスで起動する。二重起動はロックファイルで防ぐ。 */
export function startDaemon(ctx: RunnerContext, o: { port?: number } = {}): StartedDaemon {
  const { config } = ctx.loaded;
  const lock = new DaemonLock(join(ctx.store.root, "daemon.lock"));
  const got = lock.acquire();
  if (!got.ok) throw new Error(`daemon はすでに動いています（pid ${got.pid}）。止めてから起動してください`);
  const versionCache = new Map<string, Target>();
  const daemon = new Daemon({
    store: ctx.store,
    config,
    runJob: createRunner(ctx),
    versionOf: async (id) => {
      const def = targetOf(ctx, id);
      let t = versionCache.get(id);
      if (!t) versionCache.set(id, (t = new Target(def, resolveTargetSecrets(def))));
      const v = await t.version();
      return v.commit ?? v.fingerprint;
    },
    healthCheck: async (job) => {
      if (!config.daemon.health_check.enabled) return undefined;
      const id = targetIdOf(ctx, job);
      if (!id) return undefined;
      const def = targetOf(ctx, id);
      try {
        const r = await new FetchSession(def).request("GET", def.base_url);
        return r.status >= 500 ? `対象 ${id} が応答しない（${def.base_url} が ${r.status}）` : undefined;
      } catch (e) {
        return `対象 ${id} に繋がらない: ${(e as Error).message}`;
      }
    },
    budgetExceeded: budgetExceededOf(ctx.store, config),
    log: ctx.log,
  });
  ctx.llm.onRateLimit((e) => {
    if (e.phase === "waiting") daemon.setRateLimitWait({ since: new Date().toISOString(), resets_at: e.resetsAt, message: e.message.slice(0, 200) });
    else if (e.phase === "resumed") daemon.setRateLimitWait(undefined);
  });
  const server = startServer({ store: ctx.store, report: reportServiceOf(ctx), daemon, host: config.server.host, port: o.port ?? config.server.port });
  daemon.start();
  return {
    daemon,
    url: server.url,
    stop: async () => {
      await daemon.stop();
      await closeSharedBrowser().catch(() => {});
      server.close();
      lock.release();
    },
  };
}
