import { z } from "zod";
import type { Cluster, IssueDraft } from "@aut/core";
import type { Llm } from "@aut/runtime";
import type { MirrorIssue, Store } from "@aut/store";
import { Bm25Index, extractFingerprints, fingerprintOf } from "./textsim.ts";

/**
 * 二つの照合先（内部の記録と GitHub の Issue のミラー）による重複判定（design §9.2）。
 * 1. 候補: 内部（起票案 pending/approved/rejected/snoozed/published/suppressed、他の実行のクラスタ）と
 *    ミラー（起票先＋dedup_against。人や bot が立てたものも含む）。指紋が一致するものは無条件に入れ、残りは BM25 の上位 k 件。
 * 2. 判定: dedup 役割の LLM が「同一／関連／別」を、提示順を入れ替えて 2 回判定する。割れたら「曖昧」。
 * 3. 判定表で DedupVerdict と処置（新規・コメント案・件数だけ更新・記録のみ）を決める。
 */

export type MirrorRef = MirrorIssue & { repo: string };
export type Judgement = "same" | "related" | "different" | "ambiguous" | "unjudged";
export type DedupVerdictT = IssueDraft["dedup"]["verdict"];
/** new: 新規の起票案 / comment: open の既存 Issue への「再現した」コメント案 / bump: 既存の起票案の件数を更新 / suppress: 起票案にしない（記録のみ） */
export type DedupAction = "new" | "comment" | "bump" | "suppress";

export const DedupJudgeSchema = z.object({
  verdict: z.enum(["same", "related", "different"]),
  reason: z.string(),
});

export interface DedupOptions {
  sinkRepo: string;
  dedupAgainst?: string[];
  runId?: string;
  /** 閉じた Issue の修正が対象の版に入っているか。分からなければ undefined（→ unverified_recurrence） */
  isFixDeployed?: (issue: MirrorRef) => boolean | undefined;
  topK?: number;
  /** 候補から除く起票案（承認直前の再判定での自分自身など） */
  excludeDraftIds?: string[];
  /** 候補から除くクラスタ（同じ実行のクラスタなど） */
  excludeClusterIds?: string[];
}

export interface Candidate {
  key: string;
  source: "internal" | "github";
  kind: "draft" | "cluster" | "issue";
  title: string;
  text: string;
  fingerprints: string[];
  draft?: IssueDraft;
  cluster?: Cluster;
  issue?: MirrorRef;
}

export interface DedupMatch extends Candidate {
  score: number;
  fingerprintMatch: boolean;
  judgement: Judgement;
  reason: string;
}

export interface DedupResult {
  verdict: DedupVerdictT;
  action: DedupAction;
  reason: string;
  matches: DedupMatch[];
  candidates: IssueDraft["dedup"]["candidates"];
  /** 判定を決めた候補 */
  primary?: DedupMatch;
  /** open の既存 Issue（コメント先）／再発の元 Issue／関連候補の Issue */
  targetIssue?: MirrorRef;
  /** 件数を更新する既存の起票案 */
  bumpDraft?: IssueDraft;
}

const MERGE_KEY = (id: string) => `report.merged_into:${id}`;
export const mergeKey = MERGE_KEY;

const INTERNAL_STATUSES = new Set(["pending", "approved", "rejected", "snoozed", "published", "suppressed", "failed", "merged"]);

export function clusterQuery(c: Cluster): string {
  return [c.title, c.normalized, c.route, c.element ?? ""].join("\n");
}

/** 候補を集める（内部＋ミラー）。 */
export function gatherCandidates(store: Store, cluster: Cluster, opts: DedupOptions): Candidate[] {
  const excludeDrafts = new Set(opts.excludeDraftIds ?? []);
  const excludeClusters = new Set([...(opts.excludeClusterIds ?? []), cluster.id]);
  const repos = [...new Set([opts.sinkRepo, ...(opts.dedupAgainst ?? [])])];
  const mirror = store.mirrorIssues(repos);
  const mirrorKeys = new Set(mirror.map((i) => `gh:${i.repo}#${i.number}`));
  const clusters = new Map(store.clusters().map((c) => [c.id, c] as const));
  const drafts = store.drafts().filter((d) => INTERNAL_STATUSES.has(d.status) && !excludeDrafts.has(d.id) && d.cluster_id !== cluster.id);
  const drafted = new Set(drafts.map((d) => d.cluster_id));
  const out: Candidate[] = [];
  for (const d of drafts) {
    // 起票済みで Issue がミラーにあるものは、Issue 側の状態で判定する
    if (d.status === "published" && d.published && mirrorKeys.has(`gh:${d.sink}#${d.published.number}`)) continue;
    const cl = clusters.get(d.cluster_id);
    const text = cl ? `${d.title}\n${cl.normalized}\n${cl.route}\n${cl.element ?? ""}` : `${d.title}\n${d.body}`;
    out.push({ key: `draft:${d.id}`, source: "internal", kind: "draft", title: d.title, text, fingerprints: [d.fingerprint], draft: d, cluster: cl });
  }
  for (const c of clusters.values()) {
    if (excludeClusters.has(c.id) || drafted.has(c.id)) continue;
    out.push({ key: `cluster:${c.id}`, source: "internal", kind: "cluster", title: c.title, text: clusterQuery(c), fingerprints: [fingerprintOf(c)], cluster: c });
  }
  for (const i of mirror) {
    out.push({ key: `gh:${i.repo}#${i.number}`, source: "github", kind: "issue", title: i.title, text: `${i.title}\n${i.body ?? ""}`, fingerprints: extractFingerprints(i.body), issue: i });
  }
  return out;
}

/** 指紋一致は無条件、残りは BM25 の上位 k 件。 */
export function rankCandidates(cluster: Cluster, cands: Candidate[], topK = 4): (Candidate & { score: number; fingerprintMatch: boolean })[] {
  const fp = fingerprintOf(cluster);
  const fps = new Set([fp, cluster.fingerprint]);
  const idx = new Bm25Index<Candidate>();
  for (const c of cands) idx.add(c.key, c.text, c);
  const hits = idx.search(clusterQuery(cluster), cands.length);
  const score = new Map(hits.map((h) => [h.id, h.score] as const));
  const exact = cands.filter((c) => c.fingerprints.some((f) => fps.has(f)));
  const exactKeys = new Set(exact.map((c) => c.key));
  const top = hits.filter((h) => !exactKeys.has(h.id)).slice(0, topK).map((h) => h.item);
  return [
    ...exact.map((c) => ({ ...c, score: score.get(c.key) ?? 0, fingerprintMatch: true })),
    ...top.map((c) => ({ ...c, score: score.get(c.key) ?? 0, fingerprintMatch: false })),
  ];
}

const JUDGE_SYSTEM = [
  "あなたは、Web アプリの不具合・使い勝手の所見について、2 件の報告が同じ問題かを判定する担当者です。",
  "same: 同じ画面・要素で同じ根本原因の問題（表現が違っても同一）。related: 同じ機能や画面に関係するが別の問題。different: 無関係。",
  "報告の提示順や書き手（AI か人か）で判断を変えないでください。指定の JSON だけを出力してください。",
].join("\n");

function clip(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + "…" : s;
}

export function describeCluster(c: Cluster): string {
  return clip([`題名: ${c.title}`, `分類: ${c.category}`, `画面: ${c.route}`, c.element ? `要素: ${c.element}` : "", `問題文: ${c.normalized}`].filter(Boolean).join("\n"), 1500);
}

export function describeCandidate(c: Candidate): string {
  if (c.cluster && c.kind !== "issue") return describeCluster(c.cluster);
  return clip(c.text, 1500);
}

/** 提示順を入れ替えて 2 回判定する。割れたら ambiguous。 */
export async function judgePair(llm: Llm, a: string, b: string, runId?: string): Promise<{ judgement: Judgement; reason: string }> {
  const ask = (x: string, y: string) =>
    llm.complete({
      role: "dedup",
      system: JUDGE_SYSTEM,
      prompt: `## 報告 X\n${x}\n\n## 報告 Y\n${y}\n\n報告 X と報告 Y は同じ問題ですか。\n出力形式: {"verdict": "same" | "related" | "different", "reason": "判定理由（日本語で 1–2 文）"}`,
      schema: DedupJudgeSchema,
      schemaName: "dedup_judgement",
      runId,
      maxOutputTokens: 300,
    });
  const r1 = await ask(a, b);
  const r2 = await ask(b, a);
  const v1 = r1.data.verdict;
  const v2 = r2.data.verdict;
  if (v1 === v2) return { judgement: v1, reason: r1.data.reason };
  return { judgement: "ambiguous", reason: `提示順で判定が割れた（${v1} / ${v2}）: ${r1.data.reason} ／ ${r2.data.reason}` };
}

interface Resolution {
  verdict: DedupVerdictT;
  action: DedupAction;
  reason: string;
  rank: number;
  targetIssue?: MirrorRef;
  bumpDraft?: IssueDraft;
}

const DUP_RE = /(?:duplicate\s+of|重複先?[:：]?)\s*(?:([\w.-]+\/[\w.-]+))?#(\d+)/i;

function isWontfix(labels: string[]): boolean {
  return labels.some((l) => /^(wontfix|won't fix|wont-fix|won't-fix|対応しない)$/i.test(l.trim()));
}

function issueRef(i: MirrorRef): string {
  return `${i.repo}#${i.number}`;
}

/** 既存 Issue の状態から判定する（design §9.2 の判定表）。 */
export function resolveIssue(store: Store, issue: MirrorRef, opts: DedupOptions, depth = 0): Resolution {
  const ref = issueRef(issue);
  if (isWontfix(issue.labels)) return { verdict: "not_planned", action: "suppress", reason: `${ref} はラベル wontfix`, rank: 3, targetIssue: issue };
  if (issue.state === "open") return { verdict: "duplicate_open", action: "comment", reason: `open の ${ref} と同一`, rank: 0, targetIssue: issue };
  if (issue.state_reason === "not_planned") return { verdict: "not_planned", action: "suppress", reason: `${ref} は not_planned で閉じられている`, rank: 3, targetIssue: issue };
  if (issue.state_reason === "duplicate") {
    const m = DUP_RE.exec(issue.body ?? "");
    if (m && depth < 5) {
      const repo = m[1] ?? issue.repo;
      const n = Number(m[2]);
      const target = store.mirrorIssues([repo]).find((x) => x.number === n);
      if (target) {
        const r = resolveIssue(store, target, opts, depth + 1);
        return { ...r, reason: `${ref} は ${repo}#${n} の重複として閉じられている → ${r.reason}` };
      }
      return { verdict: "ambiguous", action: "new", reason: `${ref} は重複として閉じられているが、重複先 ${repo}#${n} がミラーに無い`, rank: 7, targetIssue: issue };
    }
    return { verdict: "ambiguous", action: "new", reason: `${ref} は重複として閉じられているが、重複先を特定できない`, rank: 7, targetIssue: issue };
  }
  // closed（completed・理由なし）: 修正が対象の版に入っているかで分ける
  const deployed = opts.isFixDeployed?.(issue);
  if (deployed === true) return { verdict: "recurrence", action: "new", reason: `${ref} は修正済みで、修正は対象の版に反映済み → 再発`, rank: 5, targetIssue: issue };
  if (deployed === false)
    return { verdict: "duplicate_open", action: "suppress", reason: `${ref} の修正は対象の版に未反映（未反映のため起票しない）`, rank: 4, targetIssue: issue };
  return {
    verdict: "unverified_recurrence",
    action: "new",
    reason: `${ref} は修正済みとして閉じられているが、修正が対象の版に反映済みか確かめられない`,
    rank: 5,
    targetIssue: issue,
  };
}

function resolveDraft(store: Store, d: IssueDraft, opts: DedupOptions, depth = 0): Resolution | undefined {
  switch (d.status) {
    case "published": {
      if (!d.published) return undefined;
      const i = store.mirrorIssues([d.sink]).find((x) => x.number === d.published!.number);
      if (i) return resolveIssue(store, i, opts);
      const synth: MirrorRef = { repo: d.sink, number: d.published.number, state: "open", title: d.title, body: d.body, labels: d.labels, updated_at: d.decided_at ?? d.created_at, html_url: d.published.url };
      return { verdict: "duplicate_open", action: "comment", reason: `起票済みの ${d.sink}#${d.published.number}（起票案 ${d.id}）と同一`, rank: 0, targetIssue: synth };
    }
    case "pending":
    case "approved":
    case "snoozed":
    case "failed":
      return { verdict: "duplicate_open", action: "bump", reason: `承認待ちの起票案 ${d.id}（${d.status}）と同一`, rank: 1, bumpDraft: d };
    case "rejected":
      return { verdict: "rejected_before", action: "suppress", reason: `却下済みの起票案 ${d.id} と同一（理由: ${d.reject_reason ?? "未記入"}）`, rank: 2, bumpDraft: d };
    case "suppressed":
      return { verdict: d.dedup.verdict, action: "bump", reason: `記録のみの起票案 ${d.id}（${d.dedup.verdict}）と同一`, rank: 6, bumpDraft: d };
    case "merged": {
      const into = store.getKv<string>(MERGE_KEY(d.id));
      const t = into ? store.draft(into) : undefined;
      if (!t || depth > 5) return undefined;
      return resolveDraft(store, t, opts, depth + 1);
    }
    default:
      return undefined;
  }
}

function resolveMatch(store: Store, m: DedupMatch, opts: DedupOptions): Resolution {
  if (m.issue) return resolveIssue(store, m.issue, opts);
  if (m.draft) return resolveDraft(store, m.draft, opts) ?? { verdict: "new", action: "new", reason: "", rank: 8 };
  return { verdict: "new", action: "new", reason: `過去の実行のクラスタ ${m.cluster?.id ?? ""} と同一（起票案なし）`, rank: 8 };
}

/** 1 クラスタの重複判定。 */
export async function judgeDedup(store: Store, llm: Llm | undefined, cluster: Cluster, opts: DedupOptions): Promise<DedupResult> {
  const ranked = rankCandidates(cluster, gatherCandidates(store, cluster, opts), opts.topK ?? 4);
  const matches: DedupMatch[] = [];
  let best: { m: DedupMatch; r: Resolution } | undefined;
  for (const c of ranked) {
    let judgement: Judgement;
    let reason: string;
    if (c.fingerprintMatch && (cluster.deterministic || !llm)) {
      judgement = "same";
      reason = cluster.deterministic ? "指紋が一致（決定的シグナル）" : "指紋が一致（LLM 判定なし）";
    } else if (!llm) {
      judgement = "unjudged";
      reason = "LLM なしのため未判定";
    } else {
      try {
        ({ judgement, reason } = await judgePair(llm, describeCluster(cluster), describeCandidate(c), opts.runId));
      } catch (e) {
        judgement = c.fingerprintMatch ? "ambiguous" : "unjudged";
        reason = `判定に失敗: ${(e as Error).message}`;
      }
    }
    const m: DedupMatch = { ...c, judgement, reason };
    matches.push(m);
    if (judgement === "same") {
      const r = resolveMatch(store, m, opts);
      if (!best || r.rank < best.r.rank) best = { m, r };
      if (r.rank === 0) break; // open の既存 Issue が最優先。これ以上の判定は不要
    }
  }
  const candidates = matches.map((m) => ({
    source: m.source,
    ref: m.issue ? issueRef(m.issue) : m.key,
    title: m.title,
    score: Math.round(m.score * 1000) / 1000,
    judgement: `${m.judgement}${m.fingerprintMatch ? "（指紋一致）" : ""}: ${m.reason}`,
  }));
  const base = { matches, candidates };
  if (best && best.r.rank < 8) {
    return { ...base, verdict: best.r.verdict, action: best.r.action, reason: best.r.reason, primary: best.m, targetIssue: best.r.targetIssue, bumpDraft: best.r.bumpDraft };
  }
  const issueOf = (j: Judgement) => matches.find((m) => m.judgement === j && m.issue)?.issue;
  const amb = matches.find((m) => m.judgement === "ambiguous");
  if (amb) return { ...base, verdict: "ambiguous", action: "new", reason: `重複の可能性（判定が曖昧）: ${amb.title}`, primary: amb, targetIssue: issueOf("ambiguous") };
  const rel = matches.find((m) => m.judgement === "related");
  if (rel) return { ...base, verdict: "related", action: "new", reason: `関連する既存の報告あり: ${rel.title}`, primary: rel, targetIssue: issueOf("related") };
  return { ...base, verdict: "new", action: "new", reason: best ? best.r.reason : "既存の報告に同一のものはない", primary: best?.m };
}
