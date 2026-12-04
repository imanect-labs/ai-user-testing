import type { Cluster, Episode, Finding, Persona, Step, TargetDef } from "@aut/core";
import { nowIso } from "@aut/core";
import type { Llm } from "@aut/runtime";
import type { Store } from "@aut/store";
import { classifyFailure, deterministicSignals } from "./signals.ts";
import { extractFindings, voteSeverity } from "./extract.ts";
import { verifyDeterministic, verifyWithLlm } from "./verify.ts";
import { clusterFindings } from "./cluster.ts";

export interface AnalyzeDeps {
  store: Store;
  llm?: Llm; // 無ければ決定的シグナルだけ（LLM を使わない分析）
  targetDef?: TargetDef;
  personas?: Persona[];
  analystContext?: string;
  /** 決定的再生（design §6-6 ④）。bug の所見を再現確認する */
  replay?: (episode: Episode, steps: Step[], upTo: number) => Promise<{ reproduced: boolean; detail: string }>;
  /** プローブ等、エピソード外で得た所見（会社シミュレーション） */
  extraFindings?: Finding[];
  importance?: (episode: Episode) => number;
}

export interface AnalyzeResult {
  findings: Finding[];
  clusters: Cluster[];
  coverage: Record<string, number>;
  failureCauses: Record<string, string>;
  /** LLM の呼び出しに失敗して分析できなかったエピソード（認証・予算・形式の不正など）。0 でなければ結果は不完全 */
  errors: { episode_id: string; stage: string; message: string }[];
}

/**
 * 記録に対する事後分析（design §6）。操作と分離しているので、何度でもやり直せる（UXCascade）。
 */
export async function analyzeRun(deps: AnalyzeDeps, runId: string): Promise<AnalyzeResult> {
  const { store, llm } = deps;
  // エピソード外の所見（会社シミュレーションの Observer）は、渡されなければイベントログから復元する（分析のやり直しで失わない）
  const extra = deps.extraFindings ?? recoverObserverFindings(store, runId);
  store.clearAnalysis(runId);
  const episodes = store.episodes(runId).filter((e) => e.end);
  const personas = new Map((deps.personas ?? []).map((p) => [p.id, p]));
  const limitations = (deps.targetDef?.known_limitations ?? []).map((k) => `${k.url ?? k.feature}: ${k.note}`);
  const all: Finding[] = [...extra];
  const coverage: Record<string, number> = {};
  const failureCauses: Record<string, string> = {};
  const errors: AnalyzeResult["errors"] = [];
  // 対照実行（詳細手順つき）を元のエピソードに対応付ける
  const controls = episodes.filter((e) => e.detailed_steps?.length);
  for (const ep of episodes) {
    const steps = store.steps(runId, ep.id);
    for (const r of ep.visited) coverage[r] = (coverage[r] ?? 0) + 1;
    if (ep.detailed_steps?.length) continue; // 対照実行そのものは分析対象にしない（比較にだけ使う）
    const control = controls.find((c) => c.goal === ep.goal && c.started_at > ep.started_at);
    const cause = classifyFailure(ep, steps, control);
    failureCauses[ep.id] = cause;
    const signals = deterministicSignals({ runId, episode: ep, steps, slowMs: deps.targetDef?.slow_response_ms });
    let llmFindings: Finding[] = [];
    if (llm && steps.length && cause !== "harness") {
      const controlNote = control
        ? control.end === "done"
          ? "対照実行: 詳細な手順を与えた別のペルソナは成功した（＝発見性・導線の問題の可能性が高い）"
          : "対照実行: 詳細な手順を与えても失敗した（＝機能不良か、AI 被験者の能力不足）"
        : undefined;
      try {
        llmFindings = await extractFindings(llm, {
          runId,
          episode: ep,
          steps,
          persona: personas.get(ep.persona_id),
          signalsSummary: signals.map((s) => `- step ${s.evidence_steps.join(",")}: ${s.title}`).join("\n"),
          knownLimitations: limitations,
          analystContext: deps.analystContext,
          controlNote,
        });
      } catch (e) {
        store.append(runId, { type: "log", at: nowIso(), run_id: runId, level: "warn", message: `所見抽出に失敗（${ep.id}）: ${(e as Error).message}` });
        errors.push({ episode_id: ep.id, stage: "extract", message: (e as Error).message.slice(0, 200) });
      }
    }
    const findings = [...signals, ...llmFindings];
    for (const f of findings) verifyDeterministic(f, steps);
    if (llm) {
      try {
        await verifyWithLlm(llm, runId, findings, steps);
        await voteSeverity(llm, runId, findings.filter((f) => !f.dropped && f.source === "llm"));
      } catch (e) {
        store.append(runId, { type: "log", at: nowIso(), run_id: runId, level: "warn", message: `検証・重大度判定に失敗（${ep.id}）: ${(e as Error).message}` });
        errors.push({ episode_id: ep.id, stage: "verify", message: (e as Error).message.slice(0, 200) });
      }
    }
    if (deps.replay) {
      for (const f of findings.filter((x) => x.category === "bug" && !x.dropped)) {
        try {
          const r = await deps.replay(ep, steps, Math.max(...f.evidence_steps));
          f.verification.reproduced = r.reproduced;
          f.verification.notes = [f.verification.notes, `決定的再生: ${r.detail}`].filter(Boolean).join(" / ");
          f.confidence = Math.min(1, Math.max(0, f.confidence + (r.reproduced ? 0.15 : -0.1)));
        } catch {
          /* 再生できなければ未確認のまま */
        }
      }
    }
    for (const f of findings) if (cause === "llm_capability" && f.source === "llm" && f.category === "ux") f.confidence *= 0.7;
    all.push(...findings);
  }
  for (const f of all) store.append(runId, { type: "finding", at: nowIso(), finding: f });
  const clusters = await clusterFindings(llm, runId, all, {
    episodes,
    populationWeight: (pid) => personas.get(pid)?.behavior.population_weight ?? 1,
    importance: deps.importance,
  });
  clusters.sort((a, b) => b.priority - a.priority);
  for (const c of clusters) store.append(runId, { type: "cluster", at: nowIso(), cluster: c });
  store.writeJson(runId, "coverage.json", { coverage, failureCauses });
  return { findings: all, clusters, coverage, failureCauses, errors };
}

function recoverObserverFindings(store: Store, runId: string): Finding[] {
  const byId = new Map<string, Finding>();
  for (const e of store.readEvents(runId)) {
    if (e.type !== "finding") continue;
    const f = e.finding;
    if (f.source === "probe" || f.episode_id === "observer" || f.tags.includes("claims-mismatch")) byId.set(f.id, { ...f, dropped: undefined });
  }
  return [...byId.values()];
}
