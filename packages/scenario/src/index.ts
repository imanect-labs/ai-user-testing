import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import {
  type AutConfig,
  type Episode,
  type Persona,
  type ScenarioDef,
  type TargetDef,
  loadPersonas,
  newId,
  nowIso,
  Rng,
  seedFrom,
  resolveSecret,
} from "@aut/core";
import { Store } from "@aut/store";
import { Llm } from "@aut/runtime";
import { BrowserSession } from "@aut/browser";
import { Target, render } from "@aut/target";
import { runEpisode } from "@aut/actor";
import { replayEpisode } from "./replay.ts";

export * from "./replay.ts";

export interface ScenarioDeps {
  config: AutConfig;
  store: Store;
  llm: Llm;
  targetDef: TargetDef & { __dir?: string };
  /** シナリオファイルのディレクトリ（ペルソナの相対パス解決） */
  baseDir?: string;
  secrets?: Record<string, string>;
  /** 実行後の分析（M2）。後片付けの前に呼ぶ（決定的再生にアカウントが要るため） */
  analyze?: (runId: string, replay: ReplayFn, personas: Persona[]) => Promise<unknown>;
  log?: (msg: string) => void;
}

export type ReplayFn = (episode: Episode, steps: import("@aut/core").Step[], upTo: number) => Promise<{ reproduced: boolean; detail: string }>;

interface Account {
  username: string;
  password: string;
  persona: Persona;
}

export function resolvePersonas(def: ScenarioDef, baseDir = "."): Persona[] {
  const out: Persona[] = [];
  for (const p of def.personas) {
    if (typeof p === "string") out.push(...loadPersonas(resolve(baseDir, p)));
    else out.push(p);
  }
  return out;
}

/**
 * 単発モード（requirements FR-3）。ペルソナ × 目的 × シード × 回数のエピソードを回し、記録してから分析する。
 */
export async function runScenario(deps: ScenarioDeps, def: ScenarioDef, opts: { runId?: string; signal?: AbortSignal } = {}): Promise<{ runId: string; episodes: Episode[]; status: string }> {
  const { store, llm, targetDef } = deps;
  const log = deps.log ?? (() => {});
  const runId = opts.runId ?? newId("run");
  const target = new Target(targetDef, deps.secrets ?? {});
  const version = await target.version();
  const seed = def.seeds[0] ?? 1;
  store.append(runId, { type: "run.started", at: nowIso(), run_id: runId, mode: "scenario", target: targetDef.id, seed, config: { scenario: def, profile: deps.config.profile, base_dir: deps.baseDir }, target_version: version });
  const personas = resolvePersonas(def, deps.baseDir);
  const short = randomBytes(3).toString("hex");
  const companyCtx = target.baseCtx({
    run: { id: runId, short },
    company: { tenant_id: `${targetDef.provisioning?.tenant_prefix ?? "aut-"}${short}`, slug: `sc${short}`, name: `シナリオ実行 ${short}` },
  });
  const episodes: Episode[] = [];
  let status: "ok" | "paused" | "failed" = "ok";
  let reason: string | undefined;
  let accounts: Account[] = [];
  try {
    accounts = await prepareAccounts(target, def, personas, companyCtx);
    const jobs: { account: Account; goal: ScenarioDef["goals"][number]; seed: number; rep: number }[] = [];
    for (const s of def.seeds) for (let r = 0; r < def.repeat; r++) for (const a of accounts) for (const g of def.goals) jobs.push({ account: a, goal: g, seed: s, rep: r });
    const limit = Math.max(1, Math.min(def.concurrency, targetDef.limits.max_concurrent_browsers));
    let stop = false;
    // 目的・事実・手順の {{run.short}}・{{run.id}}・{{persona.id}} を実行ごと・ペルソナごとの値にする（固定のテナントで毎回同じ名前を作ってぶつからないように）。
    // AI 被験者に渡るので、秘密を含むターゲットの文脈は使わない
    const goalCtx = { run: { id: runId, short } };
    const runJob = async (job: (typeof jobs)[number], detailed?: string[]) => {
      const p = job.account.persona;
      // {{persona.id}} で、ペルソナごとに名前を分けられる（同じテナントの複数のペルソナが同じ名前を作ってぶつからないように）
      const ctx = { ...goalCtx, persona: { id: p.id } };
      const rng = new Rng(seedFrom(runId, job.seed, job.rep, p.id, job.goal.id, detailed ? "control" : ""));
      const session = new BrowserSession({ target: targetDef, behavior: p.behavior, rng, role: def.role, artifactDir: store.runDir(runId) + "/artifacts" });
      try {
        await session.start();
        await session.login(job.account.username, job.account.password);
        const r = await runEpisode(llm, session, targetDef, store, {
          runId,
          persona: p,
          goal: render(job.goal.goal, ctx),
          importance: job.goal.importance,
          detailedSteps: detailed ? render(detailed, ctx) : undefined,
          maxSteps: def.max_steps,
          maxSeconds: def.max_seconds,
          startUrl: job.goal.start_url ?? targetDef.actor.start_url ?? "/",
          userKnowledge: def.user_knowledge,
          today: jpToday(),
          facts: render(job.goal.facts, ctx),
          signal: opts.signal,
        });
        episodes.push(r.episode);
        log(`episode ${r.episode.id} ${p.identity.name} 「${job.goal.goal}」 → ${r.episode.end}（${r.steps.length} 手）`);
        if (r.episode.end === "budget") {
          stop = true;
          status = "paused";
          reason = `budget: ${r.episode.end_reason ?? ""}`;
        } else if (r.episode.end === "error" && llm.rateLimitBlocked) {
          // 利用枠の回復を待ちきれなかった。残りのエピソードも同じく失敗するので止める（自律モードは回復時刻に再開する）
          stop = true;
          status = "paused";
          reason = `rate_limit: ${llm.rateLimitBlocked.resetsAt ?? ""} ${llm.rateLimitBlocked.message}`.slice(0, 300);
        }
        return r.episode;
      } catch (e) {
        log(`episode 失敗: ${(e as Error).message}`);
        store.append(runId, { type: "log", at: nowIso(), run_id: runId, level: "error", message: `エピソードの準備に失敗: ${(e as Error).message}` });
        return undefined;
      } finally {
        await session.close();
      }
    };
    await pool(jobs, limit, async (job) => {
      if (stop || opts.signal?.aborted) return;
      const ep = await runJob(job);
      // 対照実行（WorkArena++）: 失敗した目的を詳細手順つきで再実行し、発見性の問題と能力不足を切り分ける
      if (def.control_runs && ep && ["give_up", "abandoned", "max_steps"].includes(ep.end ?? "") && job.goal.detailed_steps.length && !stop) {
        const strongest = [...accounts].sort((a, b) => b.persona.behavior.it_skill - a.persona.behavior.it_skill)[0]!;
        await runJob({ ...job, account: strongest }, job.goal.detailed_steps);
      }
    });
    if (def.analyze && deps.analyze && episodes.length) {
      const byPersona = new Map(accounts.map((a) => [a.persona.id, a]));
      const replay: ReplayFn = async (ep, steps, upTo) => {
        const acc = byPersona.get(ep.persona_id);
        if (!acc) return { reproduced: false, detail: "アカウントが無い" };
        const goal = matchGoal(def.goals, ep.goal);
        return replayEpisode(targetDef, acc, ep, steps, upTo, goal?.start_url ?? targetDef.actor.start_url ?? "/");
      };
      try {
        await deps.analyze(runId, replay, personas);
      } catch (e) {
        store.append(runId, { type: "log", at: nowIso(), run_id: runId, level: "error", message: `分析に失敗: ${(e as Error).message}` });
      }
    }
  } catch (e) {
    status = "failed";
    store.append(runId, { type: "log", at: nowIso(), run_id: runId, level: "error", message: String((e as Error).message ?? e) });
  } finally {
    if (def.accounts === "provision" && targetDef.provisioning?.tenants.after_run === "delete") {
      await target.teardown(companyCtx).catch((e) => log(`後片付けに失敗: ${(e as Error).message}`));
    }
  }
  store.append(runId, { type: "run.finished", at: nowIso(), run_id: runId, status, reason });
  return { runId, episodes, status };
}

async function prepareAccounts(target: Target, def: ScenarioDef, personas: Persona[], ctx: Record<string, unknown>): Promise<Account[]> {
  if (def.accounts === "fixed" || !target.def.provisioning) {
    const fixed = target.def.accounts.filter((a) => !a.investigation_only);
    if (!fixed.length) throw new Error("固定アカウントがターゲット定義に無い（accounts）");
    return personas.map((p, i) => {
      const a = fixed[i % fixed.length]!;
      return { username: resolveSecret(a.username) ?? "", password: resolveSecret(a.password) ?? "", persona: p };
    });
  }
  await target.provisionCompany(ctx);
  const out: Account[] = [];
  for (const [i, p] of personas.entries()) {
    const employee = {
      username: `u${(ctx.run as { short: string }).short}${i}`,
      password: `Pw-${randomBytes(6).toString("hex")}`,
      display_name: p.identity.name,
      department: p.identity.department ?? "",
      role: def.role,
      given: p.identity.name.split(/\s/)[1] ?? p.identity.name,
      family: p.identity.name.split(/\s/)[0] ?? p.identity.name,
    };
    await target.provisionEmployee({ ...ctx, employee });
    out.push({ username: employee.username, password: employee.password, persona: p });
  }
  return out;
}

/** 記録された目的の文（{{run.short}} などを展開した後のもの）から、シナリオの目的の定義を探す。 */
export function matchGoal<G extends { goal: string }>(goals: G[], text: string): G | undefined {
  return (
    goals.find((g) => g.goal === text) ??
    goals.find((g) => {
      if (!g.goal.includes("{{")) return false;
      const re = new RegExp(`^${g.goal.split(/\{\{[^}]*\}\}/).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*?")}$`, "s");
      return re.test(text);
    })
  );
}

/** 日本時間の今日（例「2026-12-01（火）」）。 */
export function jpToday(d = new Date()): string {
  const s = new Date(d.getTime() + 9 * 3600_000);
  return `${s.toISOString().slice(0, 10)}（${"日月火水木金土"[s.getUTCDay()]}）`;
}

export async function pool<T>(items: T[], limit: number, fn: (x: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (queue.length) {
      const x = queue.shift()!;
      await fn(x);
    }
  });
  await Promise.all(workers);
}
