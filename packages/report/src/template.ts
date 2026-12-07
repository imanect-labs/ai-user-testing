import { maskSecrets, VERDICT_JP, type Cluster, type Episode, type Finding, type Step, type StoredInvestigation } from "@aut/core";
import type { MirrorRef } from "./dedup.ts";

/**
 * Issue テンプレート ja-default（design §9.4, FR-7.4/7.10）。
 * 先頭に「AI 被験者による所見」の注記、次に行動ログから機械生成した再現手順。思考ログ・ペルソナは折りたたむ。
 * 再現手順はペルソナ名ではなく、権限ロールとアカウント種別で書く（accountOf で与える）。
 */

export const AI_NOTICE = "> 🤖 AI 被験者（シミュレーション）による所見です。人間の利用者による検証ではありません。";
export const SCREENSHOT_MARK = "<!-- aut:screenshots -->";
export const DEFAULT_WEB_BASE = "http://127.0.0.1:4870";

export interface TemplateInput {
  cluster: Cluster;
  findings: Finding[];
  /** エピソード ID → そのエピソードの全ステップ */
  steps: Map<string, Step[]>;
  episodes: Episode[];
  fingerprint: string;
  runId: string;
  verdict: { verdict: string; reason: string; targetIssue?: MirrorRef; candidates?: { source: string; ref: string; title: string; judgement: string }[] };
  screenshots: string[];
  now: Date;
  webBaseUrl?: string;
  /** 環境の表示名（例: staging、API 指紋） */
  envLabel?: string;
  /** エピソードの権限ロール・アカウント種別（例: 一般社員（営業部）） */
  accountOf?: (ep: Episode) => string | undefined;
  /** 調査役の結果（あれば本文に「調査の結果」として載せる） */
  investigation?: StoredInvestigation;
}

/** 調査役の結果の節（原因・確かめたこと）。 */
export function renderInvestigation(inv: StoredInvestigation): string[] {
  const out = ["## 調査の結果（調査役が実際に確かめた内容）", `- 判定: ${VERDICT_JP[inv.verdict]}（確信度 ${inv.confidence.toFixed(2)}）${inv.reproduced === null ? "" : ` ／ 再現: ${inv.reproduced ? "した" : "しなかった"}`}`, `- 要約: ${clip(inv.summary, 400)}`];
  for (const ch of inv.checks.slice(0, 8)) out.push(`- 確かめたこと: ${clip(ch, 300)}`);
  if (inv.root_cause) {
    out.push(`- 原因: ${clip(inv.root_cause.explanation, 600)}`);
    for (const l of inv.root_cause.locations) out.push(`  - \`${l}\``);
  }
  if (inv.issue) out.push("", "### 現状（調査役のまとめ）", clip(inv.issue.current, 1500), "", "### 確認方法", clip(inv.issue.verify, 800));
  return [...out, ""];
}

export function jst(d: Date | string | undefined): string {
  if (!d) return "不明";
  const t = typeof d === "string" ? Date.parse(d) : d.getTime();
  if (!Number.isFinite(t)) return String(d);
  return new Date(t + 9 * 3600_000).toISOString().replace("T", " ").slice(0, 16) + " JST";
}

function clip(s: string, n: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n) + "…" : one;
}

function pathOf(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname + (u.search ? u.search : "");
  } catch {
    return url;
  }
}

export function representative(input: Pick<TemplateInput, "cluster" | "findings">): Finding | undefined {
  return input.findings.find((f) => f.id === input.cluster.representative) ?? input.findings[0];
}

function elementLabel(s: Step): string {
  return s.outcome.clicked_element ?? s.outcome.locator ?? ("ref" in s.decision.action ? String((s.decision.action as { ref?: string }).ref) : "要素");
}

/** 1 ステップの操作を日本語で書く。 */
export function describeAction(s: Step): string | undefined {
  const a = s.decision.action;
  const el = `「${elementLabel(s)}」`;
  switch (a.type) {
    case "click":
      return `${el}をクリック`;
    case "click_at":
      return `座標 (${a.x}, ${a.y}) をクリック`;
    case "type":
      return `${el}に「${maskSecrets(a.text)}」を入力${a.submit ? "して確定" : ""}`;
    case "select":
      return `${el}で「${a.value}」を選択`;
    case "check":
      return `${el}をチェック`;
    case "hover":
      return `${el}にカーソルを合わせる`;
    case "drag":
      return `「${a.from_ref}」を「${a.to_ref}」へドラッグ`;
    case "upload":
      return `${el}にファイル（${a.file_id}）をアップロード`;
    case "scroll":
      return `画面を${a.direction === "up" ? "上" : "下"}へスクロール`;
    case "press":
      return `${a.key} キーを押す`;
    case "navigate":
      return `${pathOf(s.outcome.url_after)} を開く`;
    case "back":
      return "ブラウザの「戻る」";
    case "wait":
    case "observe":
    case "ask_colleague":
      return undefined;
    case "fallback":
      return `画面での操作を諦めて別の手段（${a.channel}）に切り替え`;
    case "give_up":
      return `操作を断念（${clip(a.reason, 80)}）`;
    case "done":
      return `完了と判断（${clip(a.summary, 80)}）`;
  }
}

/** Playwright の 1 行。ロケータが無い要素操作はコメントにする。 */
export function playwrightLine(s: Step): string | undefined {
  const a = s.decision.action;
  const loc = s.outcome.locator;
  const on = (call: string) => (loc ? `await ${loc.startsWith("page.") ? loc : "page." + loc}.${call};` : `// step ${s.index}: ロケータなし（${a.type}）`);
  const q = (v: string) => JSON.stringify(v);
  switch (a.type) {
    case "click":
      return on("click()");
    case "click_at":
      return `await page.mouse.click(${a.x}, ${a.y});`;
    case "type":
      return a.submit ? `${on(`fill(${q(maskSecrets(a.text))})`)}\nawait page.keyboard.press('Enter');` : on(`fill(${q(maskSecrets(a.text))})`);
    case "select":
      return on(`selectOption(${q(a.value)})`);
    case "check":
      return on("check()");
    case "hover":
      return on("hover()");
    case "upload":
      return on(`setInputFiles(${q(a.file_id)})`);
    case "drag":
      return `// step ${s.index}: ドラッグ（${a.from_ref} → ${a.to_ref}）`;
    case "scroll":
      return `await page.mouse.wheel(0, ${a.direction === "up" ? -600 : 600});`;
    case "press":
      return `await page.keyboard.press(${q(a.key)});`;
    case "navigate":
      return `await page.goto(${q(s.outcome.url_after)});`;
    case "back":
      return "await page.goBack();";
    case "wait":
      return `await page.waitForTimeout(${Math.round(a.seconds * 1000)});`;
    default:
      return undefined;
  }
}

interface Evidence {
  finding: Finding;
  episode?: Episode;
  steps: Step[];
  evidence: Step[];
}

function evidenceOf(input: TemplateInput, f: Finding): Evidence {
  const steps = (input.steps.get(f.episode_id) ?? []).slice().sort((a, b) => a.index - b.index);
  const evidence = steps.filter((s) => f.evidence_steps.includes(s.index));
  return { finding: f, episode: input.episodes.find((e) => e.id === f.episode_id), steps, evidence };
}

const MAX_REPRO_STEPS = 15;

export function renderRepro(input: TemplateInput, ev: Evidence): string[] {
  const lines: string[] = [];
  const last = Math.max(...ev.finding.evidence_steps);
  const upto = ev.steps.filter((s) => s.index <= last);
  const account = (ev.episode && input.accountOf?.(ev.episode)) ?? "対象のロールのアカウント";
  let n = 1;
  lines.push(`${n++}. 権限: ${account}でログイン`);
  const described = upto.map((s) => ({ s, text: describeAction(s) })).filter((x) => x.text);
  const shown = described.slice(-MAX_REPRO_STEPS);
  if (shown.length < described.length) lines.push(`${n++}. （前半の ${described.length - shown.length} 手順は省略。実行記録を参照）`);
  for (const { s, text } of shown) {
    let line = `${n++}. ${text}`;
    if (s.outcome.injected) line += "（模擬の操作ミスを含む）";
    if (ev.finding.evidence_steps.includes(s.index)) {
      const violated = s.assertions.filter((x) => x.result === "violated").map((x) => x.detail ?? x.assertion.kind);
      const result = s.outcome.error ?? (violated.length ? `期待と不一致: ${violated.join("、")}` : undefined);
      line += ` → 期待: ${clip(s.decision.expectation, 80)}${result ? ` ／ 結果: ${clip(result, 120)}` : ""}`;
    }
    lines.push(line);
  }
  const at = ev.evidence[0]?.at_real ?? ev.episode?.started_at;
  lines.push(`- 環境: ${input.envLabel ?? "対象環境"}（${jst(at)}）、実行 ID: ${input.runId}、エピソード: ${ev.finding.episode_id}`);
  const rep = input.cluster.reproduced;
  lines.push(`- 決定的再生: ${rep === true ? "再現した" : rep === false ? "再現しなかった" : "未実施"}`);
  return lines;
}

export function renderActual(evs: Evidence[], fallback: string): string[] {
  const reqs = new Set<string>();
  const consoles = new Set<string>();
  const pages = new Set<string>();
  const a11y = new Set<string>();
  for (const ev of evs)
    for (const s of ev.evidence) {
      for (const r of s.diagnostics.failed_requests) reqs.add(`\`${r.method} ${pathOf(r.url)}\` ${r.status}${r.body_excerpt ? `（${clip(r.body_excerpt, 80)}）` : ""}`);
      for (const c of s.diagnostics.console_errors) consoles.add(clip(maskSecrets(c), 160));
      for (const p of s.diagnostics.page_errors) pages.add(clip(maskSecrets(p), 160));
      for (const v of s.diagnostics.axe_violations) a11y.add(`${v.id}（${v.impact ?? "不明"}、${v.nodes} 要素）: ${clip(v.help, 80)}`);
    }
  const out: string[] = [];
  if (reqs.size) out.push(`- 失敗したリクエスト: ${[...reqs].slice(0, 5).join(" / ")}`);
  if (consoles.size) out.push(`- コンソール: ${[...consoles].slice(0, 3).map((c) => `\`${c.replace(/`/g, "'")}\``).join(" / ")}`);
  if (pages.size) out.push(`- ページのエラー: ${[...pages].slice(0, 3).map((c) => `\`${c.replace(/`/g, "'")}\``).join(" / ")}`);
  if (a11y.size) out.push(`- アクセシビリティ検査（axe）: ${[...a11y].slice(0, 5).join(" / ")}`);
  if (out.length === 0) out.push(`- ${fallback}`);
  return out;
}

function median(xs: number[]): number | undefined {
  if (xs.length === 0) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : ((s[m - 1]! + s[m]!) / 2);
}

export function renderEvidenceDetails(input: TemplateInput, evs: Evidence[]): string[] {
  const c = input.cluster;
  const out: string[] = [];
  const quotes: string[] = [];
  for (const ev of evs)
    for (const s of ev.evidence) {
      const d = s.decision;
      quotes.push(`> step ${s.index}「${clip(maskSecrets(d.note ?? d.intent), 120)}」（期待: ${clip(d.expectation, 60)}、気持ち: ${d.feeling}）`);
    }
  out.push(...quotes.slice(0, 6), "");
  const occEpisodes = new Set(input.findings.map((f) => f.episode_id)).size;
  if (c.exposure_rate > 0) out.push(`- 露出あたりの発生率: ${Math.round(c.exposure_rate * 100)}%（観測 ${occEpisodes} エピソード）`);
  else out.push(`- 発生: ${occEpisodes}/${Math.max(occEpisodes, input.episodes.length)} エピソード（この実行の全エピソード中）`);
  out.push(`- ペルソナ類型: ${c.archetypes.length ? c.archetypes.join("、") : "不明"}（${c.archetypes.length} 類型）`);
  const rep = representative(input);
  const labels = [...new Set(input.findings.flatMap((f) => f.labels))];
  const votes = input.findings.flatMap((f) => f.severity_votes);
  const med = median(votes) ?? c.severity;
  const parts = [`分類: ${c.category}`];
  if (rep?.uaf) parts.push(`UAF: ${rep.uaf}`);
  if (labels.length) parts.push(labels.join("・"));
  parts.push(`重大度 ${med}（${votes.length ? `${votes.length} 回の判定の中央値、ばらつき ${c.severity_spread}` : "判定 1 回"}）`);
  parts.push(`確信度 ${c.confidence.toFixed(2)}`);
  out.push(`- ${parts.join(" / ")}`);
  out.push(`- 情報源: ${c.sources.length ? c.sources.join("、") : "不明"}${c.deterministic ? "（決定的シグナルあり）" : ""}、所見 ${c.finding_ids.length} 件`);
  return out;
}

export function renderScript(evs: Evidence[]): string[] {
  const ev = evs[0];
  if (!ev) return ["// 行動ログなし"];
  const last = Math.max(...ev.finding.evidence_steps);
  const lines = ev.steps.filter((s) => s.index <= last).map(playwrightLine).filter((l): l is string => !!l);
  return lines.length ? lines : ["// 再生できる操作なし"];
}

function replayUrl(input: TemplateInput, ev?: Evidence): string {
  const base = (input.webBaseUrl ?? DEFAULT_WEB_BASE).replace(/\/+$/, "");
  if (!ev) return `${base}/runs/${input.runId}`;
  const step = ev.evidence[0]?.index;
  return `${base}/runs/${input.runId}/replay/${ev.finding.episode_id}${step !== undefined ? `?step=${step}` : ""}`;
}

/**
 * Issue の題名。再発なら【再発】、分類ごとの接頭辞（例: 新機能の提案に【要望】）を付ける。
 * `base` は調査役が書いた題名など、クラスタの題名の代わりに使うもの。
 */
export function renderIssueTitle(input: Pick<TemplateInput, "cluster" | "verdict">, opts: { base?: string; prefix?: Record<string, string> } = {}): string {
  let t = (opts.base ?? input.cluster.title).trim();
  const cat = opts.prefix?.[input.cluster.category];
  if (cat && !t.startsWith(cat)) t = `${cat}${t}`;
  const recur = input.verdict.verdict === "recurrence" || input.verdict.verdict === "unverified_recurrence";
  return recur && !t.startsWith("【再発】") ? `【再発】${t}` : t;
}

/** feature_request の求める機能。新しい記録は job_story、古い記録は symptom の末尾の「ジョブストーリー: …」から取る */
export function jobStoryOf(f: Pick<Finding, "symptom" | "job_story">): { story: string; situation: string } {
  const m = /\nジョブストーリー: ([\s\S]*)$/.exec(f.symptom);
  const situation = m ? f.symptom.slice(0, m.index) : f.symptom;
  return { story: (f.job_story ?? m?.[1] ?? "").trim(), situation: situation.trim() };
}

function evidences(input: TemplateInput): Evidence[] {
  const rep = representative(input);
  const ordered = rep ? [rep, ...input.findings.filter((f) => f.id !== rep.id)] : input.findings;
  return ordered.map((f) => evidenceOf(input, f));
}

/** Issue 本文（ja-default）。 */
export function renderIssueBody(input: TemplateInput): string {
  const evs = evidences(input);
  const rep = evs[0]?.finding;
  const c = input.cluster;
  const v = input.verdict;
  const out: string[] = [AI_NOTICE, ""];
  if (c.category === "feature_request") {
    // 新機能の提案: 何が無くて困ったのかを先頭に置く（求める機能 → 困った場面の順）
    const js = rep ? jobStoryOf(rep) : { story: "", situation: c.normalized };
    out.push("## 求められている機能", js.story ? clip(js.story, 400) : "（記載なし）", "");
    out.push("## 困った場面（回避策・あきらめた理由）", clip(js.situation || c.normalized, 400), "");
  } else out.push("## 現象", clip(rep?.symptom || c.normalized, 400), "");
  if (input.investigation) out.push(...renderInvestigation(input.investigation));
  out.push("## 再現（行動ログから自動生成）", ...(evs[0] ? renderRepro(input, evs[0]) : ["- 行動ログなし"]), "");
  out.push("## 実際の結果", ...renderActual(evs.slice(0, 3), rep?.symptom ?? c.normalized), "");
  const expected = input.investigation?.issue?.expected || rep?.expected || evs[0]?.evidence[0]?.decision.expectation || "";
  out.push("## 期待動作", expected ? clip(expected, 400) : "（記載なし）", "");
  out.push("## スクリーンショット");
  if (input.screenshots.length) {
    out.push(SCREENSHOT_MARK, `${input.screenshots.length} 枚を起票後のコメントで添付します。添付できない場合はローカルの実行記録（リプレイ）を参照してください: ${replayUrl(input, evs[0])}`);
  } else out.push("（なし）");
  out.push("");
  out.push("## 修正案", rep?.suggestion ? clip(rep.suggestion, 600) : "（記載なし）", "");
  out.push("<details><summary>根拠（エージェントの思考ログ・ペルソナ・頻度）</summary>", "", ...renderEvidenceDetails(input, evs), "</details>", "");
  out.push("<details><summary>再現スクリプト（Playwright）</summary>", "", "```ts", ...renderScript(evs), "```", "</details>", "");
  out.push("## 関連");
  if (v.targetIssue && (v.verdict === "recurrence" || v.verdict === "unverified_recurrence")) {
    const t = v.targetIssue;
    out.push(`- 元 Issue: ${t.repo}#${t.number}（クローズ: ${jst(t.closed_at)}）${t.html_url ? ` ${t.html_url}` : ""}`);
    if (v.verdict === "unverified_recurrence") out.push("- ⚠ 修正が対象の環境に反映済みかを確認してください（反映前なら再発ではありません）");
  }
  if (v.verdict === "related" || v.verdict === "ambiguous") {
    for (const cand of (v.candidates ?? []).filter((x) => /^(related|ambiguous)/.test(x.judgement)).slice(0, 3)) out.push(`- 重複の可能性: ${cand.ref} ${cand.title}`);
  }
  out.push(`- 実行記録: ${replayUrl(input)}（ローカルの Web UI）`);
  out.push(`- 指紋: ${input.fingerprint}`);
  return out.join("\n") + "\n";
}

/** open の既存 Issue への「再現した」コメント本文。 */
export function renderCommentBody(input: TemplateInput): string {
  const evs = evidences(input);
  const c = input.cluster;
  const occEpisodes = new Set(input.findings.map((f) => f.episode_id)).size;
  const out: string[] = [AI_NOTICE, "", "## 再現しました"];
  out.push(`- 実行: ${input.runId}（${jst(input.now)}）`);
  out.push(`- 頻度: ${occEpisodes} エピソードで観測（露出あたり ${Math.round(c.exposure_rate * 100)}%）、ペルソナ類型 ${c.archetypes.length}`);
  out.push(`- 決定的再生: ${c.reproduced === true ? "再現した" : c.reproduced === false ? "再現しなかった" : "未実施"}`);
  if (input.screenshots.length) out.push(SCREENSHOT_MARK, `- スクリーンショット: ${input.screenshots.length} 枚を続くコメントで添付します（添付できない場合: ${replayUrl(input, evs[0])}）`);
  out.push("", "<details><summary>再現（行動ログから自動生成）</summary>", "", ...(evs[0] ? renderRepro(input, evs[0]) : ["- 行動ログなし"]), "", ...renderActual(evs.slice(0, 3), c.normalized), "</details>", "");
  out.push(`- 実行記録: ${replayUrl(input)}（ローカルの Web UI）`);
  out.push(`- 指紋: ${input.fingerprint}`);
  return out.join("\n") + "\n";
}
