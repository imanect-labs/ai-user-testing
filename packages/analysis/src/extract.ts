import { z } from "zod";
import { type Episode, type Finding, type Persona, type Step, FindingCategory, UafStage, newId } from "@aut/core";
import type { Llm } from "@aut/runtime";

/** 圧縮した記録（アナリストへの入力）。 */
export function compressSteps(steps: Step[], maxObsChars = 500): string {
  return steps
    .map((s) => {
      const a = s.decision.action;
      const act = "ref" in a ? `${a.type} ${a.ref}${"text" in a ? ` "${a.text}"` : ""}` : a.type === "give_up" ? `give_up: ${a.reason}` : a.type === "done" ? `done: ${a.summary}` : a.type;
      const res = s.outcome.blocked ? `禁止: ${s.outcome.blocked}` : s.outcome.ok ? "ok" : `失敗${s.outcome.harness_error ? "（ハーネス由来の可能性）" : ""}: ${s.outcome.error}`;
      const diag = [
        ...s.diagnostics.failed_requests.map((f) => `HTTP ${f.status} ${f.method} ${safePath(f.url)}`),
        ...s.diagnostics.page_errors.map((e) => `JS エラー: ${e}`),
        ...(s.diagnostics.latency_ms > 2500 ? [`応答 ${(s.diagnostics.latency_ms / 1000).toFixed(1)} 秒`] : []),
        ...s.diagnostics.transient.map((t) => `一時表示: ${t}`),
      ];
      const asr = s.assertions.map((x) => `期待[${x.assertion.kind}]=${x.result}${x.detail ? `(${x.detail})` : ""}`).join(", ");
      return [
        `### step ${s.index}（忍耐 ${s.patience}${s.progress ? "・前進" : "・停滞"}）`,
        `観測: ${s.observation.slice(0, maxObsChars).replace(/\n/g, " ⏎ ")}`,
        `見えたこと: ${s.decision.seen}`,
        `意図: ${s.decision.intent} / 期待: ${s.decision.expectation} / 気持ち: ${s.decision.feeling}${s.decision.note ? ` / メモ: ${s.decision.note}` : ""}`,
        `操作: ${act} → ${res}${s.outcome.injected ? `（注入: ${s.outcome.injected.kind} ${s.outcome.injected.detail}）` : ""}`,
        asr ? `期待の判定: ${asr}` : "",
        diag.length ? `診断: ${diag.join(" / ")}` : "",
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n");
}

function safePath(u: string): string {
  try {
    return new URL(u).pathname;
  } catch {
    return u;
  }
}

export const ExtractedFinding = z.object({
  category: FindingCategory,
  uaf: UafStage,
  labels: z.array(z.string()).default([]),
  title: z.string(),
  symptom: z.string(),
  route: z.string(),
  element: z.string().optional(),
  evidence_steps: z.array(z.number().int()).min(1),
  expected: z.string(),
  suggestion: z.string(),
  confidence: z.number().min(0).max(1),
  job_story: z.string().optional(),
});
export const ExtractResult = z.object({ findings: z.array(ExtractedFinding) });

const SYSTEM = `あなたはユーザビリティの専門家（アナリスト）です。AI 被験者がペルソナとして Web システムを操作した記録を読み、問題を抽出します。
- 根拠は必ず記録の中のステップです（evidence_steps に step 番号）。記録に無いことを推測で書かない。
- 「（注入: …）」はハーネスが意図的に起こした押し間違い・誤字・押し忘れです。それだけが原因の失敗は問題にしない（ただし、押し間違いの起きやすさや、間違えた後に回復できないことは問題にしてよい）。
- 「ハーネス由来の可能性」の失敗は、ツール側の問題なので問題にしない。
- 既知の制限として示されたものは問題にしない。
- カテゴリ: bug（機能不良・データ不整合）/ ux（分かりにくさ・発見性・文言・フィードバック不足・操作効率）/ accessibility / feature_request（回避策や離脱理由から導く新機能。job_story に When…, I want…, so I can… の形で）/ nfr（性能・信頼性・セキュリティ等）/ content（説明・ヘルプの不足）/ security。
- uaf は問題が起きた行為の段階: planning（何をすべきか分からない）/ translation（どう操作すればよいか分からない）/ physical（操作そのものがしにくい）/ outcome（結果が正しくない）/ assessment（結果を確認・理解できない）。
- labels には補助的に Nielsen の H1〜H10、WCAG の達成基準番号（例 WCAG:1.3.1）、ISO25010 の品質特性を付けてよい。
- route はパス（例 /expenses/new）、element は「ボタン「申請する」」のように役割と名前で書く。
- 「機械的に検出したシグナル」にある自動検査（axe）の違反・HTTP エラーは、そのまま言い換えて繰り返さない（別に記録済み）。それらが利用者の行動にどう影響したか（迷い・離脱・誤操作）は書いてよい。
- 問題が無ければ findings は空配列。日本語で書く。`;

export async function extractFindings(llm: Llm, args: {
  runId: string;
  episode: Episode;
  steps: Step[];
  persona: Persona | undefined;
  signalsSummary: string;
  knownLimitations: string[];
  analystContext?: string;
  controlNote?: string;
}): Promise<Finding[]> {
  const p = args.persona;
  const prompt = [
    `## ペルソナ\n${p ? `${p.identity.name}（${p.identity.job}、IT の得意さ ${p.behavior.it_skill}/5、読み方 ${p.behavior.reading}、入力 ${p.behavior.input}）` : args.episode.persona_id}`,
    `## 目的\n${args.episode.goal}`,
    `## 結果\n${args.episode.end}${args.episode.end_reason ? `: ${args.episode.end_reason}` : ""}${args.controlNote ? `\n${args.controlNote}` : ""}`,
    args.knownLimitations.length ? `## 既知の制限（問題にしない）\n${args.knownLimitations.map((k) => `- ${k}`).join("\n")}` : "",
    args.analystContext ? `## 製品についての補足（原因の推定にだけ使う。根拠にはしない）\n${args.analystContext}` : "",
    args.signalsSummary ? `## 機械的に検出したシグナル\n${args.signalsSummary}` : "",
    `## 記録\n${compressSteps(args.steps)}`,
  ]
    .filter(Boolean)
    .join("\n\n");
  const r = await llm.complete({ role: "analyst", system: SYSTEM, prompt, schema: ExtractResult, schemaName: "findings", runId: args.runId, allocation: "analysis", temperature: 0, maxOutputTokens: 3000 });
  const valid = new Set(args.steps.map((s) => s.index));
  return r.data.findings
    .map((f) => ({ ...f, evidence_steps: f.evidence_steps.filter((i) => valid.has(i)) }))
    .filter((f) => f.evidence_steps.length > 0)
    .map(
      (f): Finding => ({
        id: newId("f"),
        run_id: args.runId,
        episode_id: args.episode.id,
        source: "llm",
        category: f.category,
        uaf: f.uaf,
        labels: f.labels,
        title: f.title,
        symptom: f.job_story ? `${f.symptom}\nジョブストーリー: ${f.job_story}` : f.symptom,
        route: f.route,
        element: f.element,
        evidence_steps: f.evidence_steps,
        expected: f.expected,
        suggestion: f.suggestion,
        job_story: f.job_story || undefined,
        severity_votes: [],
        severity: 2,
        confidence: f.confidence,
        verification: {},
        persona_id: args.episode.persona_id,
        archetype: args.episode.archetype,
        tags: [],
      }),
    );
}

const SeverityVotes = z.object({ items: z.array(z.object({ index: z.number().int(), severity: z.number().int().min(0).max(4) })) });

const RUBRIC = `重大度の基準（カテゴリ別）:
- bug: 0=問題なし 1=見た目だけ 2=回避策がある機能不良 3=業務が止まる/データが正しくない 4=データ消失・情報漏えい
- ux: 0=問題なし 1=好みの問題 2=迷うが自力で進める 3=多くの人が目的を果たせない/誤る 4=ほぼ誰も使えない
- accessibility: 1=軽微 2=一部の人が苦労 3=支援技術の利用者が目的を果たせない 4=完全に使えない
- feature_request: 1=あると便利 2=回避策が面倒 3=回避策が業務上の負担・リスク 4=無いと業務が成り立たない
- nfr/security/business_flow/content: 業務への影響の大きさで 0〜4`;

/** 重大度は 3 回独立に判定して中央値（Nielsen「評価者 1 人の重大度は信頼できない」）。 */
export async function voteSeverity(llm: Llm, runId: string, findings: Finding[], votes = 3): Promise<void> {
  if (!findings.length) return;
  const list = findings.map((f, i) => `${i}. [${f.category}] ${f.title} — ${f.symptom.slice(0, 200)}`).join("\n");
  const all: number[][] = findings.map(() => []);
  for (let v = 0; v < votes; v++) {
    // 提示順を回転させて順序の偏りを減らす（SimAB）
    const order = findings.map((_, i) => (i + v) % findings.length);
    const rotated = order.map((i) => list.split("\n")[i]).join("\n");
    const r = await llm.complete({
      role: "analyst",
      system: `あなたは独立した評価者です。${RUBRIC}\n各項目の重大度を 0〜4 で付けてください。index は行頭の番号です。`,
      prompt: rotated,
      schema: SeverityVotes,
      schemaName: "severity",
      runId,
      allocation: "analysis",
      temperature: 0.7,
      maxOutputTokens: 800,
    });
    for (const it of r.data.items) if (all[it.index]) all[it.index]!.push(it.severity);
  }
  findings.forEach((f, i) => {
    const vs = [...all[i]!].sort((a, b) => a - b);
    if (!vs.length) return;
    f.severity_votes = vs;
    f.severity = vs[Math.floor(vs.length / 2)]!;
  });
}
