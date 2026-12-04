import { mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { expandHome, nowIso, FileSink, investigationKey, VERDICT_JP, type Cluster, type Episode, type Finding, type IssueDraft, type ReportConfig, type StoredInvestigation } from "@aut/core";
import type { Store } from "@aut/store";
import type { z } from "zod";
import { jst } from "./template.ts";

/**
 * 実行ごとの報告書（FileSink: markdown / json）。ローカル出力なので承認は不要（FR-7.3）。
 * reports/<run-id>.md と reports/<run-id>.json に、クラスタ・所見・起票案・費用・エピソードの要約を書く。
 */

export type FileSinkT = z.infer<typeof FileSink>;

export interface EpisodesSummary {
  total: number;
  steps: number;
  cost_usd: number;
  by_end: Record<string, number>;
  by_archetype: Record<string, { episodes: number; done: number }>;
}

export interface RunReport {
  run_id: string;
  generated_at: string;
  run?: { id: string; mode: string; target: string; status: string; started_at?: string; finished_at?: string | null; reason?: string | null };
  cost: { usd: number; shadow_usd: number; per_finding_usd?: number };
  episodes_summary: EpisodesSummary;
  episodes: Episode[];
  clusters: Cluster[];
  findings: Finding[];
  drafts: IssueDraft[];
  /** 調査役の結果（クラスタ ID → 結果）。調べていないクラスタは含まない */
  investigations: Record<string, StoredInvestigation>;
}

export function summarizeEpisodes(episodes: Episode[]): EpisodesSummary {
  const s: EpisodesSummary = { total: episodes.length, steps: 0, cost_usd: 0, by_end: {}, by_archetype: {} };
  for (const e of episodes) {
    s.steps += e.steps;
    s.cost_usd += e.cost_usd;
    const end = e.end ?? "running";
    s.by_end[end] = (s.by_end[end] ?? 0) + 1;
    const a = (s.by_archetype[e.archetype] ??= { episodes: 0, done: 0 });
    a.episodes++;
    if (e.end === "done") a.done++;
  }
  return s;
}

export function collectRunReport(store: Store, runId: string): RunReport {
  const r = store.listRuns(10_000).find((x) => x.id === runId);
  const episodes = store.episodes(runId);
  const clusters = store.clusters(runId).sort((a, b) => b.priority - a.priority);
  const findings = store.findings(runId);
  const ids = new Set(clusters.map((c) => c.id));
  const drafts = store.drafts().filter((d) => ids.has(d.cluster_id));
  const investigations: Record<string, StoredInvestigation> = {};
  for (const c of clusters) {
    const inv = store.getKv<StoredInvestigation>(investigationKey(runId, c.id));
    if (inv) investigations[c.id] = inv;
  }
  const spend = store.runSpend(runId);
  const kept = findings.filter((f) => !f.dropped).length;
  return {
    run_id: runId,
    generated_at: nowIso(),
    run: r,
    cost: { usd: spend.usd, shadow_usd: spend.shadow_usd, per_finding_usd: kept ? spend.usd / kept : undefined },
    episodes_summary: summarizeEpisodes(episodes),
    episodes,
    clusters,
    findings,
    drafts,
    investigations,
  };
}

const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
const usd = (n: number) => `$${n.toFixed(4)}`;

export function renderRunMarkdown(r: RunReport): string {
  const out: string[] = [`# 実行報告 ${r.run_id}`, "", "> 🤖 AI 被験者（シミュレーション）による所見です。人間の利用者による検証ではありません。", ""];
  out.push("## 概要");
  if (r.run) {
    out.push(`- 対象: ${r.run.target}（モード: ${r.run.mode}）`);
    out.push(`- 状態: ${r.run.status}${r.run.reason ? `（${r.run.reason}）` : ""}`);
    out.push(`- 期間: ${jst(r.run.started_at)} 〜 ${r.run.finished_at ? jst(r.run.finished_at) : "実行中"}`);
  }
  out.push(`- 生成: ${jst(r.generated_at)}`);
  out.push("");
  out.push("## 費用");
  out.push(`- 実費: ${usd(r.cost.usd)} ／ API 価格換算: ${usd(r.cost.shadow_usd)}`);
  if (r.cost.per_finding_usd !== undefined) out.push(`- 所見 1 件あたり: ${usd(r.cost.per_finding_usd)}`);
  out.push("");
  const es = r.episodes_summary;
  out.push("## エピソード");
  out.push(`- 件数: ${es.total}（ステップ計 ${es.steps}、費用 ${usd(es.cost_usd)}）`);
  out.push(`- 終わり方: ${Object.entries(es.by_end).map(([k, v]) => `${k} ${v}`).join("、") || "なし"}`);
  if (Object.keys(es.by_archetype).length) {
    out.push("", "| ペルソナ類型 | エピソード | 達成 |", "| --- | --- | --- |");
    for (const [k, v] of Object.entries(es.by_archetype)) out.push(`| ${esc(k)} | ${v.episodes} | ${v.done} |`);
  }
  out.push("");
  const draftOf = new Map(r.drafts.map((d) => [d.cluster_id, d] as const));
  out.push(`## 所見クラスタ（${r.clusters.length} 件、優先度順）`);
  if (r.clusters.length) {
    out.push("", "| # | 題名 | 分類 | 重大度 | 確信度 | 露出率 | 所見数 | 調査 | 起票案 | 指紋 |", "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
    r.clusters.forEach((c, i) => {
      const d = draftOf.get(c.id);
      const dl = d ? `${d.status}${d.published ? ` (#${d.published.number})` : ""} / ${d.dedup.verdict}` : "なし";
      const inv = r.investigations[c.id];
      const il = inv ? `${VERDICT_JP[inv.verdict]}（${inv.confidence.toFixed(2)}）` : "未調査";
      out.push(`| ${i + 1} | ${esc(c.title)} | ${c.category} | ${c.severity} | ${c.confidence.toFixed(2)} | ${Math.round(c.exposure_rate * 100)}% | ${c.finding_ids.length} | ${il} | ${esc(dl)} | \`${c.fingerprint}\` |`);
    });
  }
  out.push("");
  const fById = new Map(r.findings.map((f) => [f.id, f] as const));
  for (const c of r.clusters) {
    out.push(`### ${c.title}`, "", `- 画面: \`${c.route}\`${c.element ? ` ／ 要素: ${c.element}` : ""}`, `- 問題文: ${c.normalized}`);
    out.push(`- ペルソナ類型: ${c.archetypes.join("、") || "不明"} ／ 情報源: ${c.sources.join("、") || "不明"}${c.reproduced === undefined ? "" : ` ／ 決定的再生: ${c.reproduced ? "再現" : "再現せず"}`}`);
    for (const id of c.finding_ids) {
      const f = fById.get(id);
      if (f) out.push(`  - [${f.source}] ${f.title}（エピソード ${f.episode_id}、step ${f.evidence_steps.join(",")}、重大度 ${f.severity}）`);
    }
    const inv = r.investigations[c.id];
    if (inv) {
      out.push(`- 調査: **${VERDICT_JP[inv.verdict]}**（確信度 ${inv.confidence.toFixed(2)}${inv.verdict === "real" ? "" : `、理由 ${inv.cause_of_doubt}`}）${inv.summary}`);
      for (const ch of inv.checks.slice(0, 6)) out.push(`  - 確かめたこと: ${ch}`);
      if (inv.root_cause) out.push(`  - 原因: ${inv.root_cause.explanation}${inv.root_cause.locations.length ? `（${inv.root_cause.locations.join("、")}）` : ""}`);
    }
    out.push("");
  }
  const dropped = r.findings.filter((f) => f.dropped);
  if (dropped.length) {
    out.push(`## 検証で落とした所見（${dropped.length} 件）`);
    for (const f of dropped) out.push(`- ${f.title}: ${f.dropped}`);
    out.push("");
  }
  out.push(`## 起票案（${r.drafts.length} 件）`);
  for (const d of r.drafts) {
    const where = d.kind === "comment" ? `${d.sink}#${d.target_issue} へのコメント` : d.sink;
    out.push(`- [${d.status}] ${d.title} → ${where}（重複判定: ${d.dedup.verdict}${d.caution.length ? `、要注意 ${d.caution.length}` : ""}）${d.published ? ` ${d.published.url}` : ""}`);
  }
  out.push("");
  return out.join("\n");
}

function sinkDir(dir: string, baseDir?: string): string {
  const d = expandHome(dir);
  return isAbsolute(d) ? d : resolve(baseDir ?? process.cwd(), d);
}

/** FileSink（markdown / json）へ書き出す。戻り値は書いたファイルのパス。 */
export function exportRun(store: Store, runId: string, sinks: FileSinkT[] | ReportConfig, opts: { baseDir?: string } = {}): { markdown?: string; json?: string; report: RunReport } {
  const list = Array.isArray(sinks) ? sinks : sinks.sinks.filter((s): s is FileSinkT => s.type === "markdown" || s.type === "json");
  const report = collectRunReport(store, runId);
  const out: { markdown?: string; json?: string; report: RunReport } = { report };
  for (const s of list) {
    const dir = sinkDir(s.dir, opts.baseDir);
    mkdirSync(dir, { recursive: true });
    if (s.type === "markdown") {
      out.markdown = join(dir, `${runId}.md`);
      writeFileSync(out.markdown, renderRunMarkdown(report));
    } else {
      out.json = join(dir, `${runId}.json`);
      writeFileSync(out.json, JSON.stringify(report, null, 2));
    }
  }
  return out;
}
