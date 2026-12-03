import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AutConfig, ReportConfig, type Cluster, type Episode, type Finding, type Step } from "@aut/core";
import { Llm, ScriptedRuntime, type Script } from "@aut/runtime";
import { Store } from "@aut/store";

export function mkStore(): Store {
  return new Store(mkdtempSync(join(tmpdir(), "aut-report-")));
}

export function mkLlm(store: Store, script: Script): { llm: Llm; rt: ScriptedRuntime } {
  const cfg = AutConfig.parse({ llm: { roles: { dedup: { runtime: "scripted", model: "scripted" } } } });
  const rt = new ScriptedRuntime(script);
  return { llm: new Llm(cfg, store, { scripted: rt }), rt };
}

/** 常に同じ判定を返す判定役。 */
export const judge = (verdict: "same" | "related" | "different") => () => ({ verdict, reason: `判定: ${verdict}` });

export function mkConfig(over: Record<string, unknown> = {}, sinkOver: Record<string, unknown> = {}): ReportConfig {
  return ReportConfig.parse({
    sinks: [
      { type: "github", repo: "acme/test", dedup_against: ["acme/platform"], limits: { per_day: 10, queue_max: 100, min_interval_ms: 0 }, ...sinkOver },
      { type: "markdown", dir: "./reports" },
      { type: "json", dir: "./reports" },
    ],
    ...over,
  });
}

let seq = 0;

export function mkStep(runId: string, episodeId: string, index: number, over: Partial<Step> = {}): Step {
  return {
    run_id: runId,
    episode_id: episodeId,
    index,
    at_real: "2026-12-01T01:00:00Z",
    observation: "画面",
    observation_hash: "h",
    decision: {
      seen: "経費申請フォーム",
      intent: "申請を送る",
      expectation: "申請完了の表示が出る",
      assertions: [],
      action: { type: "click", ref: "e12" },
      confidence: 0.8,
      feeling: "不安",
      note: "申請ボタンを押したのに何も変わらない。保存されたのか不安",
    },
    outcome: { ok: true, harness_error: false, url_before: "http://localhost:3000/expenses/new", url_after: "http://localhost:3000/expenses/new", locator: "getByRole('button', { name: '申請する' })", clicked_element: 'button "申請する"' },
    assertions: [],
    diagnostics: { console_errors: [], page_errors: [], failed_requests: [], latency_ms: 10, axe_violations: [], transient: [], session_expired: false },
    patience: 0.5,
    progress: false,
    tokens: { input: 0, output: 0, cached: 0 },
    cost_usd: 0,
    ...over,
  };
}

export interface Seeded {
  runId: string;
  cluster: Cluster;
  finding: Finding;
}

/** 実行・エピソード・ステップ・所見・クラスタを 1 組作る。 */
export function seedRun(store: Store, o: { cluster?: Partial<Cluster>; finding?: Partial<Finding>; runId?: string } = {}): Seeded {
  const n = ++seq;
  const runId = o.runId ?? `run_${n}`;
  const epId = `ep_${n}`;
  store.append(runId, { type: "run.started", at: "2026-12-01T01:00:00Z", run_id: runId, mode: "scenario", target: "mikan", seed: 1, config: {} });
  const ep: Episode = {
    id: epId,
    run_id: runId,
    persona_id: "p1",
    archetype: "慎重な新人",
    goal: "経費を申請する",
    runtime: "scripted",
    model: "scripted",
    started_at: "2026-12-01T01:00:00Z",
    ended_at: "2026-12-01T01:05:00Z",
    end: "give_up",
    claims: [],
    steps: 3,
    cost_usd: 0.01,
    visited: ["/expenses/new"],
  };
  store.append(runId, { type: "episode.finished", at: "2026-12-01T01:05:00Z", episode: ep });
  store.append(runId, { type: "step", at: "2026-12-01T01:00:00Z", step: mkStep(runId, epId, 0, { decision: { ...mkStep(runId, epId, 0).decision, action: { type: "navigate", target: "経費" } }, outcome: { ok: true, harness_error: false, url_before: "http://localhost:3000/", url_after: "http://localhost:3000/expenses/new" } }) });
  store.append(runId, {
    type: "step",
    at: "2026-12-01T01:00:00Z",
    step: mkStep(runId, epId, 1, {
      decision: { ...mkStep(runId, epId, 1).decision, action: { type: "type", ref: "e5", text: "交通費", submit: false } },
      outcome: { ok: true, harness_error: false, url_before: "u", url_after: "u", locator: "getByRole('textbox', { name: '件名' })", clicked_element: 'textbox "件名"' },
    }),
  });
  store.append(runId, {
    type: "step",
    at: "2026-12-01T01:00:00Z",
    step: mkStep(runId, epId, 2, {
      screenshot: "step-2.png",
      diagnostics: { console_errors: ["TypeError: x is undefined"], page_errors: [], failed_requests: [{ method: "POST", url: "http://localhost:3000/api/expenses", status: 500 }], latency_ms: 10, axe_violations: [], transient: [], session_expired: false },
    }),
  });
  const finding: Finding = {
    id: `f_${n}`,
    run_id: runId,
    episode_id: epId,
    source: "llm",
    category: "bug",
    labels: ["Nielsen H1"],
    title: "申請ボタンを押しても完了表示が出ない",
    symptom: "経費申請画面で申請ボタンを押しても完了の表示が出ず、保存されたか分からない",
    route: "/expenses/new",
    element: 'button "申請する"',
    evidence_steps: [2],
    expected: "申請完了の表示が出る",
    suggestion: "送信後に完了トーストを表示する",
    severity_votes: [3, 3, 2],
    severity: 3,
    confidence: 0.8,
    verification: {},
    persona_id: "p1",
    archetype: "慎重な新人",
    tags: [],
    ...o.finding,
  };
  store.append(runId, { type: "finding", at: "2026-12-01T01:06:00Z", finding });
  const cluster: Cluster = {
    id: `c_${n}`,
    fingerprint: "autfp0123456789",
    title: "申請ボタンを押しても完了表示が出ない",
    category: finding.category,
    route: "/expenses/new",
    element: 'button "申請する"',
    normalized: "経費申請画面で申請ボタンを押しても完了の表示が出ない",
    finding_ids: [finding.id],
    representative: finding.id,
    severity: 3,
    severity_spread: 1,
    confidence: 0.8,
    exposure_rate: 0.6,
    archetypes: ["慎重な新人"],
    priority: 1,
    sources: ["llm"],
    deterministic: false,
    ...o.cluster,
  };
  store.append(runId, { type: "cluster", at: "2026-12-01T01:06:00Z", cluster });
  return { runId, cluster, finding };
}
