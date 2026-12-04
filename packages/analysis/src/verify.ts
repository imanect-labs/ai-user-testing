import { z } from "zod";
import type { Finding, Step } from "@aut/core";
import type { Llm } from "@aut/runtime";
import { normalizeText } from "./cluster.ts";

/** 決定的な検証（design §6-6 の①②）。 */
export function verifyDeterministic(f: Finding, steps: Step[]): void {
  const ev = steps.filter((s) => f.evidence_steps.includes(s.index));
  // ① 引用した要素がそのステップの観測に実在するか
  if (f.element) {
    const name = normalizeText(f.element.replace(/^(ボタン|リンク|入力欄|見出し|チェックボックス)/, ""));
    const exists = ev.some((s) => normalizeText(s.observation).includes(name.slice(0, 12)));
    f.verification.refs_exist = exists;
    if (!exists && f.source === "llm") f.confidence = Math.max(0, f.confidence - 0.25);
  }
  // ② 注入（押し間違い・誤字・押し忘れ）だけが原因か
  const injectedOnly = ev.length > 0 && ev.every((s) => !!s.outcome.injected) && !ev.some((s) => s.diagnostics.failed_requests.some((r) => r.status >= 500) || s.assertions.some((a) => a.result === "violated"));
  f.verification.injected_only = injectedOnly;
  if (injectedOnly && !f.tags.includes("injected-derived")) f.dropped = "注入した誤操作だけが原因";
  // ハーネス由来の失敗だけを根拠にした所見は落とす
  if (ev.length && ev.every((s) => s.outcome.harness_error)) f.dropped = "ハーネス由来の失敗";
}

const AssumptionCheck = z.object({
  items: z.array(z.object({ index: z.number().int(), supported: z.boolean(), persona_assumption: z.boolean(), note: z.string() })),
});

/** LLM による検証（③ペルソナの思い込み・根拠の支持）。重大度 3 以上だけ上位役割（verifier）に回す。 */
export async function verifyWithLlm(llm: Llm, runId: string, findings: Finding[], steps: Step[]): Promise<void> {
  // LLM の所見に加え、期待の違反（ペルソナ自身の見込みが外れたもの）も検証に回す。見込み違い・時間差の誤検知が多いため
  const targets = findings.filter((f) => !f.dropped && (f.source === "llm" || f.tags.some((t) => t.startsWith("signal:assertion"))));
  if (!targets.length) return;
  // 根拠には、アクターに見えていた観測と、ハーネスの診断（自動検査・通信・期待の判定）も含める
  const ctx = (f: Finding) =>
    steps
      .filter((s) => f.evidence_steps.includes(s.index))
      .map((s) => {
        const a = s.decision.action as Record<string, unknown>;
        const diag = [
          ...s.diagnostics.axe_violations.map((v) => `自動検査: ${v.id}（${v.help}）`),
          ...s.diagnostics.failed_requests.map((r) => `HTTP ${r.status} ${r.method}`),
          ...s.diagnostics.page_errors.map((e) => `JS エラー: ${e}`),
          ...s.assertions.map((x) => `期待[${x.assertion.kind}]=${x.result}`),
        ];
        return [
          `step ${s.index}: 意図「${s.decision.intent}」/ 見えたこと「${s.decision.seen}」/ 期待「${s.decision.expectation}」${s.decision.note ? ` / メモ「${s.decision.note}」` : ""}`,
          `  操作 ${JSON.stringify(a).slice(0, 120)} → ${s.outcome.ok ? "ok" : s.outcome.error}${s.outcome.injected ? `（注入: ${s.outcome.injected.kind} ${s.outcome.injected.detail}）` : ""}、画面${s.progress ? "は進んだ" : "は変わらなかった"}`,
          `  観測（抜粋）: ${s.observation.slice(0, 700).replace(/\n/g, " ⏎ ")}`,
          diag.length ? `  診断: ${diag.join(" / ")}` : "",
        ]
          .filter(Boolean)
          .join("\n");
      })
      .join("\n");
  // 根拠のステップより前に注入した誤り（誤字など）が、後の画面に残って「対象の不具合」に見えることがある。
  // エピソード全体で注入したものを並べ、主張がそれで説明できるなら支持しないとする
  const injected = steps
    .filter((s) => s.outcome.injected)
    .map((s) => `- step ${s.index}: ${s.outcome.injected!.kind} ${s.outcome.injected!.detail}（操作 ${JSON.stringify(s.decision.action).slice(0, 100)}）`);
  const injectedNote = injected.length
    ? `\n\n## このエピソードでハーネスが注入した人間らしい誤り（対象の不具合ではない）\n${injected.slice(0, 30).join("\n")}`
    : "";
  const prompt = targets.map((f, i) => `## ${i}. ${f.title}\n主張: ${f.symptom}\n根拠:\n${ctx(f)}`).join("\n\n") + injectedNote;
  const r = await llm.complete({
    role: "verifier",
    system:
      "あなたは監督役です。各問題について、(supported) 根拠のステップ（観測・操作・診断を含む）が主張を支持しているか、(persona_assumption) 画面に無い制約や機能をペルソナが思い込んでいるだけではないか、を判定します。観測は画面の a11y ツリーを人間向けに整えたもので、「入力欄「」」や「（名前なし）」は名前の無い要素を表します。記録に無いことを主張している場合と、主張がハーネスの注入した誤り（ペルソナ自身の誤字・押し間違いなど）で説明できる場合は supported=false にします。",
    prompt,
    schema: AssumptionCheck,
    schemaName: "verify",
    runId,
    allocation: "analysis",
    temperature: 0,
    maxOutputTokens: 1500,
  });
  for (const it of r.data.items) {
    const f = targets[it.index];
    if (!f) continue;
    f.verification.notes = it.note;
    if (!it.supported) f.dropped = `根拠が主張を支持しない: ${it.note}`;
    else if (it.persona_assumption) f.confidence = Math.max(0, f.confidence - 0.3);
  }
}
