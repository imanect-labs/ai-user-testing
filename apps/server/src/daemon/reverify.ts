import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { type AutConfig, type Cluster, type Episode, type Persona, type ScenarioDef, type StoredInvestigation, type TargetDef, ScenarioDef as ScenarioDefSchema, investigationKey, newId, nowIso, resolveSecret } from "@aut/core";
import type { Store, MirrorIssue } from "@aut/store";
import type { Llm } from "@aut/runtime";
import { extractFingerprints, findFixCommits, fixDeployment, type FixDeployment, type FixSourceApi, type ReportService } from "@aut/report";

/**
 * closed になった課題の再検証（design §8・§9.2）。
 * 1. 本ツールが起票して closed（completed）になった課題（と、指定された課題）を集める
 * 2. 修正のコミットが、動いている版に入っているかを確かめる（isFixDeployed。GitHub は読むだけ）
 * 3. 入っていれば、その課題の元になった実行の手順を再実行する: まず決定的再生、だめならアクターで再現。
 *    手元に記録が無い課題は、調査役に「まだ起きるか」を確かめさせる
 * 4. 再現しなければ「直った」と記録し、再現すれば §9 の規則で再発の起票案を承認待ちに積む（書き込みは承認後だけ）
 */

export type ReverifyOutcome = "fixed" | "reproduced" | "not_deployed" | "unknown" | "inconclusive";

export interface ReverifyRecord {
  issue: string;
  title: string;
  at: string;
  deployed_commit?: string;
  deployed: boolean | undefined;
  fix_detail: string;
  outcome: ReverifyOutcome;
  method?: "replay" | "actor" | "investigator";
  detail?: string;
  run_id?: string;
  draft_ids?: string[];
}

/** 再現の試み（決定的再生・アクター・調査役）。テストでは差し替える。 */
export interface Reproducer {
  replay(c: LocalCase): Promise<{ reproduced: boolean; reached: boolean; detail: string }>;
  actor(c: LocalCase, signal?: AbortSignal): Promise<{ runId: string; clusters: Cluster[] }>;
  investigate(issue: MirrorIssue & { repo: string }, fix: FixDeployment, signal?: AbortSignal): Promise<{ runId: string; investigation: StoredInvestigation }>;
}

/** 手元にある、課題の元になった実行の記録 */
export interface LocalCase {
  runId: string;
  cluster: Cluster;
  episode: Episode;
  steps: ReturnType<Store["steps"]>;
  upTo: number;
}

export interface ReverifyDeps {
  store: Store;
  config: AutConfig;
  targetDef: TargetDef;
  gh: FixSourceApi & { getIssue?: (repo: string, n: number) => Promise<{ number: number; title: string; body?: string; state: "open" | "closed"; state_reason?: string; labels: string[]; updated_at: string; closed_at?: string; html_url: string } | undefined> };
  report?: ReportService;
  version: () => Promise<string | undefined>;
  reproducer: Reproducer;
  log?: (m: string) => void;
  signal?: AbortSignal;
}

export const reverifyKey = (issue: string, commit: string) => `reverify:${issue}:${commit}`;
export const reverifyLatestKey = (issue: string) => `reverify:latest:${issue}`;

function parseIssueRef(s: string): { repo: string; number: number } {
  const m = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(s.trim());
  if (!m) throw new Error(`課題の指定が不正: ${s}（owner/repo#番号）`);
  return { repo: m[1]!, number: Number(m[2]) };
}

/** 再検証の対象: 指定があればそれ、無ければ本ツールが起票して closed（completed）になった課題。 */
async function candidates(deps: ReverifyDeps, explicit?: string[]): Promise<(MirrorIssue & { repo: string; draftClusterId?: string })[]> {
  const out: (MirrorIssue & { repo: string; draftClusterId?: string })[] = [];
  const mirrorOf = async (repo: string, n: number) => {
    const m = deps.store.mirrorIssues([repo]).find((i) => i.number === n);
    if (m) return m;
    const g = await deps.gh.getIssue?.(repo, n);
    return g ? { ...g, repo, body: g.body ?? "" } : undefined;
  };
  if (explicit?.length) {
    for (const ref of explicit) {
      const { repo, number } = parseIssueRef(ref);
      const i = await mirrorOf(repo, number);
      if (i) out.push({ ...i, repo });
      else deps.log?.(`課題 ${ref} が見つからない`);
    }
    return out;
  }
  for (const d of deps.store.drafts({ status: "published" })) {
    if (d.kind !== "issue" || !d.published) continue;
    const i = await mirrorOf(d.sink, d.published.number);
    if (!i || i.state !== "closed" || (i.state_reason && i.state_reason !== "completed")) continue;
    out.push({ ...i, repo: d.sink, draftClusterId: d.cluster_id });
  }
  return out;
}

/** 課題の元になった実行の記録（起票案のクラスタ、または本文の指紋が一致するクラスタ）。 */
function localCase(store: Store, issue: MirrorIssue & { draftClusterId?: string }): LocalCase | undefined {
  const fps = new Set(extractFingerprints(issue.body ?? ""));
  const clusters = store.clusters();
  const cluster = clusters.find((c) => c.id === issue.draftClusterId) ?? clusters.find((c) => fps.has(c.fingerprint));
  if (!cluster) return undefined;
  const runId = (store.db.prepare("SELECT run_id FROM clusters WHERE id=?").get(cluster.id) as { run_id: string } | undefined)?.run_id;
  if (!runId) return undefined;
  const finding = store.findings(runId).find((f) => cluster.finding_ids.includes(f.id) && !f.dropped && f.evidence_steps.length);
  if (!finding) return undefined;
  const episode = store.episodes(runId).find((e) => e.id === finding.episode_id);
  if (!episode) return undefined;
  return { runId, cluster, episode, steps: store.steps(runId, episode.id), upTo: Math.max(...finding.evidence_steps) };
}

export async function reverifyClosed(deps: ReverifyDeps, explicit?: string[]): Promise<ReverifyRecord[]> {
  const { store, log } = deps;
  if (deps.report) await deps.report.syncMirror().catch((e) => log?.(`Issue ミラーの同期に失敗（手元のミラーで続ける）: ${(e as Error).message}`));
  const deployedCommit = await deps.version();
  const productRepo = deps.targetDef.version.repo;
  const patterns = deps.targetDef.fix_detection.comment_patterns;
  const out: ReverifyRecord[] = [];
  for (const issue of await candidates(deps, explicit)) {
    if (deps.signal?.aborted) break;
    const ref = `${issue.repo}#${issue.number}`;
    if (deployedCommit) {
      const done = store.getKv<ReverifyRecord>(reverifyKey(ref, deployedCommit));
      if (done && done.outcome !== "inconclusive") {
        out.push(done); // 同じ版で確かめ済み（再起動後の続き）
        continue;
      }
    }
    const fixes = await findFixCommits(deps.gh, issue.repo, issue.number, patterns);
    const dep = await fixDeployment(deps.gh, fixes, productRepo, deployedCommit);
    const rec: ReverifyRecord = { issue: ref, title: issue.title, at: nowIso(), deployed_commit: deployedCommit, deployed: dep.deployed, fix_detail: dep.detail, outcome: dep.deployed === true ? "inconclusive" : dep.deployed === false ? "not_deployed" : "unknown" };
    log?.(`再検証 ${ref}: 修正 ${dep.deployed === true ? "反映済み" : dep.deployed === false ? "未反映" : "不明"} — ${dep.detail}`);
    if (dep.deployed === true) {
      try {
        Object.assign(rec, await reproduce(deps, issue, dep));
      } catch (e) {
        rec.outcome = "inconclusive";
        rec.detail = `再現の試みに失敗: ${(e as Error).message.slice(0, 300)}`;
      }
      log?.(`  → ${rec.outcome}（${rec.method ?? "-"}）${rec.detail ?? ""}`);
    }
    if (deployedCommit) store.putKv(reverifyKey(ref, deployedCommit), rec);
    store.putKv(reverifyLatestKey(ref), rec);
    out.push(rec);
  }
  return out;
}

/** 再現したら §9 の規則で起票案を作る（この課題は「修正が反映済み」として扱うので、同一と判定されれば再発になる）。 */
async function draftsFor(deps: ReverifyDeps, issue: MirrorIssue & { repo: string }, runId: string, clusters: Cluster[]): Promise<{ matched: boolean; ids: string[] }> {
  if (!deps.report || !clusters.length) return { matched: false, ids: [] };
  const same = (i: { repo: string; number: number }) => i.repo === issue.repo && i.number === issue.number;
  const outcomes = await deps.report.buildDrafts(clusters, { runId, isFixDeployed: (i) => (same(i) ? true : undefined) });
  const matched = outcomes.filter((o) => (o.verdict === "recurrence" || o.verdict === "unverified_recurrence") && (o.draft?.target_issue === issue.number || o.reason.includes(`#${issue.number}`)));
  return { matched: matched.length > 0, ids: outcomes.flatMap((o) => (o.draft && o.result === "created" ? [o.draft.id] : [])) };
}

async function reproduce(deps: ReverifyDeps, issue: MirrorIssue & { repo: string; draftClusterId?: string }, dep: FixDeployment): Promise<Partial<ReverifyRecord>> {
  const local = localCase(deps.store, issue);
  if (local) {
    // 決定的なシグナル（5xx・JS エラー・期待の違反）の課題は、まず記録した操作をそのまま再生する
    if (local.cluster.deterministic) {
      const r = await deps.reproducer.replay(local);
      if (r.reached && r.reproduced) {
        const d = await draftsFor(deps, issue, local.runId, [local.cluster]);
        return { outcome: "reproduced", method: "replay", detail: r.detail, run_id: local.runId, draft_ids: d.ids };
      }
      if (r.reached) return { outcome: "fixed", method: "replay", detail: r.detail, run_id: local.runId };
    }
    // 再生で確かめられない（LLM が見つけた課題・再生が途中で止まった）ときは、同じ人・同じ目的でアクターにやり直させる
    const a = await deps.reproducer.actor(local, deps.signal);
    const d = await draftsFor(deps, issue, a.runId, a.clusters);
    return d.matched
      ? { outcome: "reproduced", method: "actor", detail: "同じ人・同じ目的でやり直して、同じ課題が出た", run_id: a.runId, draft_ids: d.ids }
      : { outcome: "fixed", method: "actor", detail: `同じ人・同じ目的でやり直して、同じ課題は出なかった（課題 ${a.clusters.length} 件）`, run_id: a.runId, draft_ids: d.ids };
  }
  // 手元に記録が無い課題（別の環境の実行から起票されたもの）は、調査役が画面とソースで確かめる
  const r = await deps.reproducer.investigate(issue, dep, deps.signal);
  const v = r.investigation.verdict;
  if (v === "real") {
    const cluster = clusterFromIssue(deps.store, r.runId, issue, r.investigation);
    const d = await draftsFor(deps, issue, r.runId, [cluster]);
    return { outcome: "reproduced", method: "investigator", detail: r.investigation.summary, run_id: r.runId, draft_ids: d.ids };
  }
  return { outcome: v === "false_positive" ? "fixed" : "inconclusive", method: "investigator", detail: r.investigation.summary, run_id: r.runId };
}

/** 調査役が再発と判定した課題を、起票案の材料にするためのクラスタとして記録する（指紋は元の課題の本文のもの）。 */
export function clusterFromIssue(store: Store, runId: string, issue: MirrorIssue & { repo: string }, inv: StoredInvestigation): Cluster {
  const fp = extractFingerprints(issue.body ?? "")[0] ?? `autfp${createHash("sha256").update(`${issue.repo}#${issue.number}`).digest("hex").slice(0, 10)}`;
  const id = `cl_reverify_${issue.number}_${runId.slice(-6)}`;
  const cluster: Cluster = {
    id,
    fingerprint: fp,
    title: issue.title,
    category: issue.labels.some((l) => /a11y|accessib|アクセシビリティ/i.test(l)) ? "accessibility" : "bug",
    route: "/",
    normalized: issue.title,
    finding_ids: [],
    representative: "",
    severity: 3,
    severity_spread: 0,
    confidence: inv.confidence,
    exposure_rate: 1,
    archetypes: [],
    priority: 0,
    sources: ["llm"],
    deterministic: false,
    reproduced: true,
  };
  store.append(runId, { type: "cluster", at: nowIso(), cluster });
  store.putKv(investigationKey(runId, id), { ...inv, cluster_id: id, fingerprint: fp });
  return cluster;
}

// ---- 本番の再現の試み ----

export interface RealReproducerDeps {
  store: Store;
  llm: Llm;
  config: AutConfig;
  configDir: string;
  targetDef: TargetDef & { __dir?: string };
  secrets: Record<string, string>;
  log?: (m: string) => void;
}

/** 決定的再生・アクター・調査役による再現（scenario・analysis・investigate を使う）。 */
export async function realReproducer(d: RealReproducerDeps): Promise<Reproducer> {
  const { replayEpisode, runScenario, resolvePersonas, matchGoal } = await import("@aut/scenario");
  const { analyzeRun } = await import("@aut/analysis");
  const { investigateIssue } = await import("@aut/investigate");
  const actorAccount = () => {
    const a = d.targetDef.accounts.find((x) => !x.investigation_only);
    if (!a) throw new Error("再生に使えるアカウントがターゲット定義に無い（accounts）");
    return { username: resolveSecret(a.username as never) ?? "", password: resolveSecret(a.password as never) ?? "" };
  };
  const runCfg = (runId: string) => {
    const r = d.store.getRun(runId);
    return r ? (JSON.parse(r.config) as { scenario?: ScenarioDef; base_dir?: string }) : {};
  };
  return {
    async replay(c) {
      const cfg = runCfg(c.runId);
      const goal = cfg.scenario ? matchGoal(cfg.scenario.goals, c.episode.goal) : undefined;
      const r = await replayEpisode(d.targetDef, actorAccount(), c.episode, c.steps, c.upTo, goal?.start_url ?? d.targetDef.actor.start_url ?? "/");
      const reached = !/再生できなかった/.test(r.detail);
      return { reproduced: r.reproduced, reached, detail: r.detail };
    },
    async actor(c, signal) {
      const cfg = runCfg(c.runId);
      if (!cfg.scenario) throw new Error(`元の実行 ${c.runId} のシナリオが記録に無い`);
      const personas: Persona[] = resolvePersonas(cfg.scenario, cfg.base_dir ?? d.configDir);
      const persona = personas.find((p) => p.id === c.episode.persona_id);
      if (!persona) throw new Error(`元のペルソナ ${c.episode.persona_id} が見つからない`);
      // 目的の定義（{{run.short}} などはやり直しの実行の値で展開し直される）。見つからなければ記録された文をそのまま使う
      const goal = matchGoal(cfg.scenario.goals, c.episode.goal) ?? { id: "goal", goal: c.episode.goal, importance: 0.5, facts: [], detailed_steps: [] };
      const def = ScenarioDefSchema.parse({
        kind: "scenario",
        id: `reverify-${c.cluster.fingerprint}`,
        target: d.targetDef.id,
        personas: [persona],
        goals: [{ ...goal, detailed_steps: [] }],
        repeat: 1,
        seeds: [1],
        max_steps: cfg.scenario.max_steps,
        concurrency: 1,
        accounts: "fixed",
        role: cfg.scenario.role,
        control_runs: false,
      });
      const res = await runScenario(
        { config: d.config, store: d.store, llm: d.llm, targetDef: d.targetDef, baseDir: d.configDir, secrets: d.secrets, log: d.log, analyze: (runId, replay, ps) => analyzeRun({ store: d.store, llm: d.llm, targetDef: d.targetDef, personas: ps, replay }, runId) },
        { ...def, analyze: true },
        { signal },
      );
      return { runId: res.runId, clusters: d.store.clusters(res.runId) };
    },
    async investigate(issue, fix, signal) {
      const runId = newId("run");
      d.store.append(runId, { type: "run.started", at: nowIso(), run_id: runId, mode: "scenario", target: d.targetDef.id, seed: 0, config: { reverify: `${issue.repo}#${issue.number}` } });
      try {
        const investigation = await investigateIssue({ store: d.store, llm: d.llm, targetDef: d.targetDef }, runId, { repo: issue.repo, number: issue.number, title: issue.title, body: issue.body ?? "", fixNote: fix.detail }, { signal });
        // 確かめたこと（checks）・原因の箇所まで残す（Web UI・報告で根拠を見られるように）
        d.store.putKv(investigationKey(runId, `${issue.repo}#${issue.number}`), investigation);
        d.store.writeJson(runId, "investigations.json", [investigation]);
        return { runId, investigation };
      } finally {
        d.store.append(runId, { type: "run.finished", at: nowIso(), run_id: runId, status: "ok" });
      }
    },
  };
}

/** 設定ファイルからの相対パス */
export function fromConfigDir(configDir: string, p: string): string {
  return resolve(configDir, p);
}
