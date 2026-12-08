import { type Episode, type Finding, type Step, newId } from "@aut/core";

/**
 * 決定的シグナル（design §6-1）。LLM を使わずに記録から拾える所見候補。
 * ハーネス由来の失敗（要素が取れない等）は所見にしない（WebProber の誤検知の主因。research/01）。
 */
export interface SignalContext {
  runId: string;
  episode: Episode;
  steps: Step[];
  slowMs?: number;
}

function base(ctx: SignalContext, step: Step): Pick<Finding, "id" | "run_id" | "episode_id" | "source" | "persona_id" | "archetype" | "route" | "evidence_steps" | "verification" | "tags" | "labels" | "severity_votes"> {
  let route = "/";
  try {
    route = new URL(step.outcome.url_after || step.outcome.url_before).pathname.replace(/\/\d+(?=\/|$)/g, "/:id");
  } catch {
    /* ignore */
  }
  return { id: newId("f"), run_id: ctx.runId, episode_id: ctx.episode.id, source: "deterministic", persona_id: ctx.episode.persona_id, archetype: ctx.episode.archetype, route, evidence_steps: [step.index], verification: {}, tags: [], labels: [], severity_votes: [] };
}

export function deterministicSignals(ctx: SignalContext): Finding[] {
  const out: Finding[] = [];
  const slow = ctx.slowMs ?? 3000;
  const misclicks = new Map<string, Step[]>();
  for (const s of ctx.steps) {
    const elem = "ref" in s.decision.action ? s.observation.split("\n").find((l) => l.includes(`[ref=${(s.decision.action as { ref: string }).ref}]`))?.trim().replace(/^- /, "").replace(/\s*\[ref=\w+\]/, "") : undefined;
    for (const f of s.diagnostics.failed_requests.filter((x) => x.status >= 500)) {
      out.push({ ...base(ctx, s), category: "bug", uaf: "outcome", title: `操作後にサーバーエラー（${f.status}）が発生する`, symptom: `${f.method} ${new URL(f.url).pathname} が ${f.status} を返した。${f.body_excerpt ? `応答: ${f.body_excerpt.slice(0, 120)}` : ""}`, element: elem, expected: "エラーにならずに処理される", suggestion: "", severity: 3, confidence: 0.9, tags: [`signal:http${f.status}`] });
    }
    if (s.diagnostics.page_errors.length) {
      out.push({ ...base(ctx, s), category: "bug", uaf: "outcome", title: "画面でスクリプトエラーが発生する", symptom: s.diagnostics.page_errors.slice(0, 2).join(" / "), element: elem, expected: "エラーが起きない", suggestion: "", severity: 2, confidence: 0.8, tags: ["signal:pageerror"] });
    }
    for (const a of s.assertions.filter((x) => x.result === "violated")) {
      // 静かに誤る不具合の候補（design §3.1）。期待の妥当性は検証段で確かめる
      out.push({ ...base(ctx, s), category: "bug", uaf: "outcome", title: `期待した結果にならない: ${describeAssertion(a.assertion)}`, symptom: `「${s.decision.expectation}」と期待したが、${a.detail ? `実際は ${a.detail}` : "そうならなかった"}`, element: elem, expected: describeAssertion(a.assertion), suggestion: "", severity: 2, confidence: 0.55, tags: [`signal:assertion:${a.assertion.kind}`] });
    }
    for (const v of s.diagnostics.axe_violations) {
      out.push({ ...base(ctx, s), category: "accessibility", uaf: "translation", labels: [`axe:${v.id}`], title: `アクセシビリティ自動検査の違反: ${v.help}`, symptom: `${v.id}（影響 ${v.impact ?? "不明"}、${v.nodes} 箇所）`, expected: "WCAG 2.2 AA を満たす", suggestion: "", severity: v.impact === "critical" || v.impact === "serious" ? 2 : 1, confidence: 0.85, tags: [`signal:axe:${v.id}`] });
    }
    if (s.diagnostics.session_expired) {
      out.push({ ...base(ctx, s), category: "nfr", uaf: "outcome", labels: ["ISO25010:信頼性"], title: "作業の途中でセッションが切れ、ログイン画面に戻される", symptom: `「${s.decision.intent}」の操作中にログイン画面に戻された（ハーネスが再ログインした）。入力途中の内容が失われた可能性がある`, element: elem, expected: "作業中にセッションが切れない、または入力内容が保持される", suggestion: "セッションの延長・入力内容の自動保存", severity: 3, confidence: 0.8, tags: ["signal:session_expired"] });
    }
    // AI 被験者が自分で選んだ待ち（wait）は、対象の応答時間ではないので数えない
    if (s.diagnostics.latency_ms > slow && s.outcome.ok && s.decision.action.type !== "wait") {
      out.push({ ...base(ctx, s), category: "nfr", uaf: "outcome", labels: ["ISO25010:性能効率性"], title: `操作の応答が遅い（${(s.diagnostics.latency_ms / 1000).toFixed(1)} 秒）`, symptom: `「${s.decision.intent}」の操作から画面が落ち着くまで ${(s.diagnostics.latency_ms / 1000).toFixed(1)} 秒かかった`, element: elem, expected: "1〜2 秒以内に反応する", suggestion: "", severity: s.diagnostics.latency_ms > 10000 ? 3 : 2, confidence: 0.7, tags: ["signal:slow"] });
    }
    if (s.outcome.injected?.kind === "misclick" && elem) {
      const arr = misclicks.get(elem) ?? [];
      arr.push(s);
      misclicks.set(elem, arr);
    }
  }
  // 同じ要素への誤クリックが重なる → ターゲットが小さい・近すぎる（WCAG 2.5.8）。注入をノイズとして捨てない
  for (const [elem, arr] of misclicks) {
    if (arr.length >= 2) {
      out.push({ ...base(ctx, arr[0]!), evidence_steps: arr.map((s) => s.index), category: "ux", uaf: "physical", labels: ["WCAG:2.5.8"], title: `「${elem}」の周辺で押し間違いが起きやすい`, symptom: `${arr.length} 回、狙いと別の要素を押した（${arr.map((s) => s.outcome.injected?.detail).join(" / ")}）`, element: elem, expected: "十分な大きさと間隔のある操作対象", suggestion: "操作対象を 24px 以上にし、隣接する要素との間隔を空ける", severity: 2, confidence: 0.6, tags: ["signal:misclick", "injected-derived"] });
    }
  }
  return out;
}

export function describeAssertion(a: Step["assertions"][number]["assertion"]): string {
  switch (a.kind) {
    case "text_appears":
      return `「${a.text}」が表示される`;
    case "text_disappears":
      return `「${a.text}」が消える`;
    case "url_changes":
      return `画面が${a.contains ? `「${a.contains}」に` : ""}切り替わる`;
    case "count_changes":
      return `「${a.list}」の件数が ${a.delta} 変わる`;
    case "order":
      return `「${a.list}」が${a.by}の${a.dir === "asc" ? "昇順" : "降順"}に並ぶ`;
    case "field_value":
      return `「${a.field}」が「${a.equals}」になる`;
    case "toast":
      return `完了のメッセージ${a.contains ? `「${a.contains}」` : ""}が出る`;
  }
}

/** 失敗の原因分類（design §6-2）。 */
export function classifyFailure(episode: Episode, steps: Step[], control?: Episode): "harness" | "injected" | "llm_capability" | "target" | "unknown" | "none" {
  if (episode.end === "done") return "none";
  const last = steps.slice(-3);
  if (last.length && last.every((s) => s.outcome.harness_error)) return "harness";
  if (last.some((s) => s.outcome.injected) && !last.some((s) => s.diagnostics.failed_requests.length || s.assertions.some((a) => a.result === "violated"))) return "injected";
  if (control) return control.end === "done" ? "target" : "unknown"; // 手順つきで成功 → 発見性・導線の問題
  if (steps.some((s) => s.diagnostics.failed_requests.some((f) => f.status >= 500))) return "target";
  return "unknown";
}
