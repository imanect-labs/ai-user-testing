import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { GithubSink, investigationKey, newId, type Cluster, type Episode, type Finding, type IssueDraft, type ReportConfig, type Step, type StoredInvestigation } from "@aut/core";
import type { Llm } from "@aut/runtime";
import type { Store } from "@aut/store";
import type { z } from "zod";
import { judgeDedup, type DedupResult, type MirrorRef } from "./dedup.ts";
import { fingerprintOf } from "./textsim.ts";
import { renderCommentBody, renderIssueBody, renderIssueTitle, type TemplateInput } from "./template.ts";

/**
 * 所見クラスタから起票案（IssueDraft）を作る（design §9.2–9.4, FR-7.3）。GitHub には何も書かない。
 * pending で承認待ちに積むか、not_planned・却下済みと同一なら suppressed（記録のみ）、
 * open の既存 Issue と同一なら「再現した」コメント案（comment_on_reproduce）にする。
 */

export type GithubSinkT = z.infer<typeof GithubSink>;

export interface BuildContext {
  runId: string;
  isFixDeployed?: (issue: MirrorRef) => boolean | undefined;
  webBaseUrl?: string;
  envLabel?: string;
  accountOf?: (ep: Episode) => string | undefined;
  topK?: number;
  /** スヌーズした起票案を、この回数だけ再観測したら承認待ちに戻す（既定 3） */
  snoozeReturnAfter?: number;
  now?: () => Date;
}

export interface ClusterOutcome {
  cluster_id: string;
  verdict: IssueDraft["dedup"]["verdict"];
  result: "created" | "bumped" | "suppressed" | "skipped";
  draft?: IssueDraft;
  reason: string;
}

export const SNOOZE_KEY = (id: string) => `report.snoozed_seen:${id}`;
const MAX_SCREENSHOTS = 3;

export function githubSink(cfg: ReportConfig): GithubSinkT | undefined {
  return cfg.sinks.find((s): s is GithubSinkT => s.type === "github");
}

export function isSecurity(cluster: Pick<Cluster, "category">, findings: Pick<Finding, "tags" | "category">[]): boolean {
  return cluster.category === "security" || findings.some((f) => f.category === "security" || f.tags.includes("security"));
}

/** 承認画面の「要注意」の理由（design §9.3 caution_when）。 */
export function cautionsFor(cluster: Cluster, findings: Finding[], dedup: Pick<DedupResult, "verdict" | "targetIssue">, cfg: ReportConfig): string[] {
  const a = cfg.approval;
  const out: string[] = [];
  if (cluster.confidence < a.caution_confidence) out.push(`確信度が低い（${cluster.confidence.toFixed(2)} < ${a.caution_confidence}）`);
  if (cluster.severity_spread >= a.caution_severity_spread) out.push(`重大度の判定がばらついている（ばらつき ${cluster.severity_spread}）`);
  if (cluster.category === "bug" && cluster.reproduced === false) out.push("決定的再生で再現しなかった bug");
  if (dedup.verdict === "ambiguous") out.push("重複の可能性（判定が曖昧）");
  if (dedup.verdict === "related") out.push("重複の可能性（関連する既存の報告あり）");
  if (dedup.verdict === "unverified_recurrence") {
    const t = dedup.targetIssue;
    out.push(`再発か未確認（元 Issue ${t ? `${t.repo}#${t.number}、クローズ ${t.closed_at ?? "不明"}` : "不明"}。修正が対象の版に反映済みか確認してください）`);
  }
  if (isSecurity(cluster, findings)) out.push("セキュリティ関連（private の起票先のみ）");
  if (cluster.finding_ids.length <= 1 && !cluster.deterministic) out.push("観測 1 回のみの非決定的な所見");
  if (cluster.sources.length > 0 && cluster.sources.every((s) => s === "llm")) out.push("LLM のみ（決定的シグナル・プローブの裏付けなし）");
  return out;
}

export function labelsFor(sink: GithubSinkT, cluster: Cluster, verdict: IssueDraft["dedup"]["verdict"]): string[] {
  const l = [...sink.labels.base, ...(sink.labels.by_category[cluster.category] ?? [])];
  if (verdict === "recurrence" || verdict === "unverified_recurrence") l.push(...(sink.labels.by_category.regression ?? []));
  return [...new Set(l)];
}

function screenshotsOf(store: Store, runId: string, findings: Finding[], steps: Map<string, Step[]>): string[] {
  const out: string[] = [];
  for (const f of findings) {
    const ss = (steps.get(f.episode_id) ?? []).filter((s) => f.evidence_steps.includes(s.index) && s.screenshot).reverse();
    for (const s of ss) {
      const p = s.screenshot!;
      const abs = isAbsolute(p) ? p : existsSync(join(store.runDir(runId), p)) ? join(store.runDir(runId), p) : store.artifactPath(runId, p);
      if (!out.includes(abs)) out.push(abs);
      if (out.length >= MAX_SCREENSHOTS) return out;
    }
  }
  return out;
}

function bump(store: Store, d: IssueDraft, ctx: BuildContext): IssueDraft {
  const next: IssueDraft = { ...d, seen_count: d.seen_count + 1 };
  if (d.status === "snoozed") {
    const at = store.getKv<number>(SNOOZE_KEY(d.id)) ?? d.seen_count;
    if (next.seen_count - at >= (ctx.snoozeReturnAfter ?? 3)) next.status = "pending";
  }
  store.putDraft(next);
  return next;
}

/** 起票案を作る。clusters は同じ実行（ctx.runId）のもの。 */
export async function buildDrafts(store: Store, llm: Llm | undefined, clusters: Cluster[], cfg: ReportConfig, ctx: BuildContext): Promise<ClusterOutcome[]> {
  const sink = githubSink(cfg);
  if (!sink) return clusters.map((c) => ({ cluster_id: c.id, verdict: "new", result: "skipped", reason: "GitHub の起票先が設定されていない" }));
  const now = ctx.now ?? (() => new Date());
  const runFindings = store.findings(ctx.runId);
  const episodes = store.episodes(ctx.runId);
  const stepsByEp = new Map<string, Step[]>();
  for (const s of store.steps(ctx.runId)) stepsByEp.set(s.episode_id, [...(stepsByEp.get(s.episode_id) ?? []), s]);
  const sameRun = clusters.map((c) => c.id);
  let pending = store.drafts({ status: "pending" }).length;
  const drafted = new Set(store.drafts().map((d) => d.cluster_id));
  const out: ClusterOutcome[] = [];

  for (const c of [...clusters].sort((a, b) => b.priority - a.priority)) {
    const fp = fingerprintOf(c);
    if (drafted.has(c.id)) {
      out.push({ cluster_id: c.id, verdict: "new", result: "skipped", reason: "このクラスタの起票案は作成済み" });
      continue;
    }
    // 調査役が誤検知と判定したものは起票案にしない（記録には残る）
    const investigation = store.getKv<StoredInvestigation>(investigationKey(ctx.runId, c.id));
    if (investigation?.verdict === "false_positive") {
      out.push({ cluster_id: c.id, verdict: "new", result: "skipped", reason: `調査で誤検知と判定（${investigation.cause_of_doubt}）: ${investigation.summary.slice(0, 120)}` });
      continue;
    }
    const findings = runFindings.filter((f) => c.finding_ids.includes(f.id) && !f.dropped);
    const security = isSecurity(c, findings);
    const repo = security && cfg.approval.security_sink ? cfg.approval.security_sink : sink.repo;
    const dedup = await judgeDedup(store, llm, c, {
      sinkRepo: repo,
      dedupAgainst: sink.dedup_against,
      runId: ctx.runId,
      isFixDeployed: ctx.isFixDeployed,
      topK: ctx.topK,
      excludeClusterIds: sameRun,
    });
    const tpl: TemplateInput = {
      cluster: c,
      findings,
      steps: stepsByEp,
      episodes,
      fingerprint: fp,
      runId: ctx.runId,
      verdict: dedup,
      screenshots: screenshotsOf(store, ctx.runId, findings, stepsByEp),
      now: now(),
      webBaseUrl: ctx.webBaseUrl,
      envLabel: ctx.envLabel,
      accountOf: ctx.accountOf,
      investigation,
    };
    const base = (over: Partial<IssueDraft>): IssueDraft => ({
      id: newId("drf"),
      cluster_id: c.id,
      fingerprint: fp,
      sink: repo,
      kind: "issue",
      title: renderIssueTitle(tpl, { base: investigation?.issue?.title, prefix: sink.title_prefix }),
      body: renderIssueBody(tpl),
      labels: labelsFor(sink, c, dedup.verdict),
      screenshots: tpl.screenshots,
      dedup: { verdict: dedup.verdict, candidates: dedup.candidates, reason: dedup.reason },
      caution: [
        ...cautionsFor(c, findings, dedup, cfg),
        ...(investigation?.verdict === "needs_human" ? [`調査役: 人の判断が要る（${investigation.cause_of_doubt}）: ${investigation.summary.slice(0, 120)}`] : []),
      ],
      status: "pending",
      created_at: now().toISOString(),
      seen_count: 1,
      ...over,
    });
    const emit = (d: IssueDraft) => store.append(ctx.runId, { type: "draft", at: d.created_at, draft: d });
    const suppress = (reason: string): void => {
      if (dedup.bumpDraft && dedup.bumpDraft.status !== "suppressed") bump(store, dedup.bumpDraft, ctx);
      const prev = store.draftsByFingerprint(fp).find((d) => d.status === "suppressed" && d.dedup.verdict === dedup.verdict && d.sink === repo);
      if (prev) {
        const b = bump(store, prev, ctx);
        out.push({ cluster_id: c.id, verdict: dedup.verdict, result: "suppressed", draft: b, reason });
        return;
      }
      const d = base({ status: "suppressed", target_issue: dedup.targetIssue?.number });
      emit(d);
      out.push({ cluster_id: c.id, verdict: dedup.verdict, result: "suppressed", draft: d, reason });
    };
    const queueFull = () => pending >= sink.limits.queue_max;

    switch (dedup.action) {
      case "bump": {
        const b = bump(store, dedup.bumpDraft!, ctx);
        out.push({ cluster_id: c.id, verdict: dedup.verdict, result: "bumped", draft: b, reason: dedup.reason });
        break;
      }
      case "suppress":
        suppress(dedup.reason);
        break;
      case "comment": {
        const t = dedup.targetIssue!;
        if (!sink.comment_on_reproduce) {
          suppress(`${dedup.reason}（comment_on_reproduce が無効のため記録のみ）`);
          break;
        }
        // 1 Issue あたり 1 日 1 件まで
        const dayAgo = now().getTime() - 24 * 3600_000;
        const recent = store
          .drafts({ sink: t.repo })
          .find((d) => d.kind === "comment" && d.target_issue === t.number && Date.parse(d.created_at) >= dayAgo && d.status !== "rejected");
        if (recent) {
          const b = bump(store, recent, ctx);
          out.push({ cluster_id: c.id, verdict: dedup.verdict, result: "bumped", draft: b, reason: `${dedup.reason}（同じ Issue へのコメント案が 24 時間以内にある）` });
          break;
        }
        if (queueFull()) {
          out.push({ cluster_id: c.id, verdict: dedup.verdict, result: "skipped", reason: `承認待ちが上限（${sink.limits.queue_max} 件）に達している` });
          break;
        }
        const d = base({ kind: "comment", sink: t.repo, target_issue: t.number, title: `再現: ${t.title}`, body: renderCommentBody(tpl), labels: [] });
        emit(d);
        pending++;
        out.push({ cluster_id: c.id, verdict: dedup.verdict, result: "created", draft: d, reason: dedup.reason });
        break;
      }
      case "new": {
        if (queueFull()) {
          out.push({ cluster_id: c.id, verdict: dedup.verdict, result: "skipped", reason: `承認待ちが上限（${sink.limits.queue_max} 件）に達している` });
          break;
        }
        const recur = dedup.verdict === "recurrence" || dedup.verdict === "unverified_recurrence";
        const d = base({ target_issue: recur ? dedup.targetIssue?.number : undefined });
        emit(d);
        pending++;
        out.push({ cluster_id: c.id, verdict: dedup.verdict, result: "created", draft: d, reason: dedup.reason });
        break;
      }
    }
  }
  return out;
}
