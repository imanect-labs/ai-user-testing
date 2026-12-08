import type { Cluster, IssueDraft, ReportConfig } from "@aut/core";
import type { Llm } from "@aut/runtime";
import type { Store } from "@aut/store";
import { judgeDedup, mergeKey, type MirrorRef } from "./dedup.ts";
import { buildDrafts, SNOOZE_KEY, type BuildContext, type ClusterOutcome, type GithubSinkT } from "./drafts.ts";
import { attachViaGh, GithubError, type AttachFn, type GithubApi } from "./github.ts";
import { syncMirror, toMirror, type MirrorSyncResult } from "./mirror.ts";

/**
 * 承認と起票（design §9.3, FR-7.3）。GitHub への書き込みはこのモジュールの publishApproved だけが行い、
 * それは ApprovedDraft（この関数内で承認へ遷移させた起票案）しか受け取らない。自動起票の経路は無い。
 */

declare const approvedBrand: unique symbol;
/** 承認済みの起票案。approve() でしか作れない。 */
export type ApprovedDraft = IssueDraft & { readonly status: "approved"; readonly [approvedBrand]: true };

export type PublishResult =
  | {
      status: "published";
      draft: IssueDraft;
      number: number;
      url: string;
      screenshots: "gh_attach" | "link_only" | "none";
      screenshotReason?: string;
      missingLabels: string[];
      /** タイムアウト後に、作成済みであることをミラーで確かめて回復した */
      recovered: boolean;
    }
  | { status: "deferred" | "refused" | "needs_review" | "failed"; draft: IssueDraft; reason: string };

export interface ApproveOptions {
  editedTitle?: string;
  editedBody?: string;
  editedLabels?: string[];
  approver: string;
}

export interface ReportServiceOptions {
  store: Store;
  gh: GithubApi;
  config: ReportConfig;
  llm?: Llm;
  /** スクリーンショット添付（既定は gh issue comment --attach） */
  attach?: AttachFn;
  isFixDeployed?: (issue: MirrorRef) => boolean | undefined;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** 1 日の区切りのタイムゾーン（時間。既定 9 = JST） */
  dayOffsetHours?: number;
}

export const SECURITY_CAUTION_PREFIX = "セキュリティ関連";
export const REJECT_REASONS = ["誤検知", "重複", "仕様", "優先度低"] as const;
const ATTEMPT_KEY = (id: string) => `report.publish_attempt:${id}`;
const PUBLISH_KEY = (id: string) => `report.publish:${id}`;
const draftMarker = (id: string) => `<!-- aut:draft=${id} -->`;
const EDITABLE = new Set(["pending", "approved", "snoozed", "failed"]);

function approve(d: IssueDraft, o: ApproveOptions, at: string): ApprovedDraft {
  return {
    ...d,
    title: o.editedTitle?.trim() || d.title,
    body: o.editedBody ?? d.body,
    labels: o.editedLabels ?? d.labels,
    status: "approved",
    decided_at: at,
    decided_by: o.approver,
  } as ApprovedDraft;
}

export function dayStartIso(now: Date, offsetHours = 9): string {
  const off = offsetHours * 3600_000;
  return new Date(Math.floor((now.getTime() + off) / 86_400_000) * 86_400_000 - off).toISOString();
}

export interface QueueItem {
  draft: IssueDraft;
  cluster?: Cluster;
  /** 承認画面に出す注意書き（on_approve_notice） */
  notice?: string;
}

export class ReportService {
  readonly store: Store;
  readonly gh: GithubApi;
  readonly config: ReportConfig;
  private readonly llm?: Llm;
  private readonly attachFn?: AttachFn;
  private readonly isFixDeployed?: (issue: MirrorRef) => boolean | undefined;
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly dayOffset: number;

  constructor(o: ReportServiceOptions) {
    this.store = o.store;
    this.gh = o.gh;
    this.config = o.config;
    this.llm = o.llm;
    this.attachFn = o.attach;
    this.isFixDeployed = o.isFixDeployed;
    this.now = o.now ?? (() => new Date());
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.dayOffset = o.dayOffsetHours ?? 9;
  }

  /** 起票先の設定（起票先・dedup_against・security_sink のいずれかに該当するもの）。 */
  sinkFor(repo: string): GithubSinkT | undefined {
    const gs = this.config.sinks.filter((s): s is GithubSinkT => s.type === "github");
    return gs.find((s) => s.repo === repo) ?? gs.find((s) => s.dedup_against.includes(repo) || this.config.approval.security_sink === repo);
  }

  /** ミラー対象のリポジトリ。 */
  mirrorRepos(): string[] {
    const gs = this.config.sinks.filter((s): s is GithubSinkT => s.type === "github");
    const repos = gs.flatMap((s) => [s.repo, ...s.dedup_against]);
    if (this.config.approval.security_sink) repos.push(this.config.approval.security_sink);
    return [...new Set(repos)];
  }

  syncMirror(repos = this.mirrorRepos()): Promise<MirrorSyncResult[]> {
    return syncMirror(this.store, this.gh, repos);
  }

  /** 起票案を作る（GitHub には書かない）。先にミラーを同期しておくこと。 */
  buildDrafts(clusters: Cluster[], ctx: BuildContext): Promise<ClusterOutcome[]> {
    return buildDrafts(this.store, this.llm, clusters, this.config, { isFixDeployed: this.isFixDeployed, now: this.now, ...ctx });
  }

  /** 承認待ち（要注意の少ない順ではなく、優先度・再観測回数の高い順）。 */
  queue(status: IssueDraft["status"] = "pending"): QueueItem[] {
    const clusters = new Map(this.store.clusters().map((c) => [c.id, c] as const));
    return this.store
      .drafts({ status })
      .map((d) => ({ draft: d, cluster: clusters.get(d.cluster_id), notice: this.sinkFor(d.sink)?.on_approve_notice }))
      .sort((a, b) => (b.cluster?.priority ?? 0) - (a.cluster?.priority ?? 0) || b.draft.seen_count - a.draft.seen_count);
  }

  private load(id: string): IssueDraft {
    const d = this.store.draft(id);
    if (!d) throw new Error(`起票案 ${id} が見つかりません`);
    return d;
  }

  private save(d: IssueDraft, action: string, data: Record<string, unknown> = {}): IssueDraft {
    this.store.putDraft(d);
    this.store.audit(action, { draft_id: d.id, status: d.status, ...data });
    return d;
  }

  editDraft(id: string, edit: { title?: string; body?: string; labels?: string[] }, editor: string): IssueDraft {
    const d = this.load(id);
    if (!EDITABLE.has(d.status)) throw new Error(`状態 ${d.status} の起票案は編集できません`);
    return this.save({ ...d, title: edit.title?.trim() || d.title, body: edit.body ?? d.body, labels: edit.labels ?? d.labels }, "draft.edited", { by: editor });
  }

  reject(id: string, reason: string, by = "unknown"): IssueDraft {
    const d = this.load(id);
    if (!EDITABLE.has(d.status)) throw new Error(`状態 ${d.status} の起票案は却下できません`);
    return this.save({ ...d, status: "rejected", reject_reason: reason, decided_at: this.now().toISOString(), decided_by: by }, "draft.rejected", { by, reason });
  }

  snooze(id: string, by = "unknown"): IssueDraft {
    const d = this.load(id);
    if (!EDITABLE.has(d.status)) throw new Error(`状態 ${d.status} の起票案は保留できません`);
    this.store.putKv(SNOOZE_KEY(d.id), d.seen_count);
    return this.save({ ...d, status: "snoozed", decided_at: this.now().toISOString(), decided_by: by }, "draft.snoozed", { by });
  }

  /** 却下・保留・記録のみの起票案を承認待ちに戻す（再提示）。 */
  restore(id: string, by = "unknown"): IssueDraft {
    const d = this.load(id);
    if (!["rejected", "snoozed", "suppressed", "failed"].includes(d.status)) throw new Error(`状態 ${d.status} の起票案は戻せません`);
    return this.save({ ...d, status: "pending", reject_reason: undefined }, "draft.restored", { by, from: d.status });
  }

  /** 統合: 先頭を代表にし、残りを merged にする（人の統合は正例として監査ログに残す）。 */
  merge(ids: string[], by = "unknown"): IssueDraft {
    if (ids.length < 2) throw new Error("統合には 2 件以上の起票案が必要です");
    const [primary, ...rest] = ids.map((id) => this.load(id));
    for (const d of [primary!, ...rest]) if (!EDITABLE.has(d.status)) throw new Error(`状態 ${d.status} の起票案 ${d.id} は統合できません`);
    let seen = primary!.seen_count;
    const extra: IssueDraft["dedup"]["candidates"] = [];
    for (const d of rest) {
      this.store.putKv(mergeKey(d.id), primary!.id);
      this.save({ ...d, status: "merged", decided_at: this.now().toISOString(), decided_by: by }, "draft.merged", { by, into: primary!.id });
      seen += d.seen_count;
      extra.push({ source: "internal", ref: `draft:${d.id}`, title: d.title, score: 0, judgement: `same: ${by} が統合` });
    }
    const p = { ...primary!, seen_count: seen, dedup: { ...primary!.dedup, candidates: [...primary!.dedup.candidates, ...extra] } };
    return this.save(p, "draft.merge_primary", { by, merged: rest.map((d) => d.id) });
  }

  /** 分割: merged を承認待ちに戻す（負例として監査ログに残す）。 */
  unmerge(id: string, by = "unknown"): IssueDraft {
    const d = this.load(id);
    if (d.status !== "merged") throw new Error(`起票案 ${id} は統合されていません`);
    const into = this.store.getKv<string>(mergeKey(id));
    this.store.putKv(mergeKey(id), null);
    const p = into ? this.store.draft(into) : undefined;
    if (p) {
      this.save(
        { ...p, seen_count: Math.max(1, p.seen_count - d.seen_count), dedup: { ...p.dedup, candidates: p.dedup.candidates.filter((c) => c.ref !== `draft:${id}`) } },
        "draft.unmerge_primary",
        { by, removed: id },
      );
    }
    return this.save({ ...d, status: "pending" }, "draft.unmerged", { by, from: into });
  }

  private isSecurityDraft(d: IssueDraft): boolean {
    const c = this.store.clusters().find((x) => x.id === d.cluster_id);
    return c?.category === "security" || d.caution.some((x) => x.startsWith(SECURITY_CAUTION_PREFIX)) || d.labels.some((l) => /security/i.test(l));
  }

  private publishedToday(repo: string): number {
    const start = dayStartIso(this.now(), this.dayOffset);
    return this.store
      .auditLog(10_000)
      .filter((a) => a.action === "github.issue_created" && a.at >= start && (a.data as { repo?: string }).repo === repo).length;
  }

  /**
   * 承認して起票する（唯一の GitHub 書き込み経路）。
   * 承認 → 1 日の上限 → セキュリティ所見の公開状態の確認 → ミラー更新と重複の再判定 → 冪等性の確認 → 作成 → 画像添付 → ラベルの読み返し → 記録。
   */
  async approveAndPublish(draftId: string, o: ApproveOptions): Promise<PublishResult> {
    const d = this.load(draftId);
    if (!["pending", "approved", "snoozed", "failed"].includes(d.status)) return { status: "refused", draft: d, reason: `状態 ${d.status} の起票案は承認できません` };
    const sink = this.sinkFor(d.sink);
    if (!sink) return { status: "refused", draft: d, reason: `起票先 ${d.sink} は設定にありません` };
    const approved = approve(d, o, this.now().toISOString());
    this.save(approved, "draft.approved", { by: o.approver, edited: o.editedTitle !== undefined || o.editedBody !== undefined || o.editedLabels !== undefined });
    return this.publishApproved(approved, sink, o.approver);
  }

  private async publishApproved(d: ApprovedDraft, sink: GithubSinkT, approver: string): Promise<PublishResult> {
    const repo = d.sink;
    // 1 日あたりの起票上限（超える分は承認済みのまま翌日に回す）
    if (d.kind === "issue" && this.publishedToday(repo) >= sink.limits.per_day) {
      const reason = `本日の起票上限（${sink.limits.per_day} 件）に達したため翌日に回します`;
      this.store.audit("draft.deferred", { draft_id: d.id, repo, reason });
      return { status: "deferred", draft: d, reason };
    }
    // セキュリティ所見は、受け付けると明示した（security_ok）か security_sink に指定した private の起票先にだけ
    if (this.isSecurityDraft(d)) {
      if (!sink.security_ok && repo !== this.config.approval.security_sink) {
        const reason = `起票先 ${repo} はセキュリティ関連の所見を受け付けない設定です（security_ok: false）。非公開の経路で報告してください`;
        const back = this.save({ ...d, status: "pending", caution: [...new Set([...d.caution, reason])] }, "draft.refused", { repo, reason });
        return { status: "refused", draft: back, reason };
      }
      let priv = false;
      try {
        priv = (await this.gh.getRepo(repo)).private;
      } catch (e) {
        return this.fail(d, `起票先 ${repo} の公開状態を確認できません: ${(e as Error).message}`);
      }
      if (!priv) {
        const reason = `セキュリティ関連の所見は public のリポジトリ ${repo} には起票できません`;
        const back = this.save({ ...d, status: "pending", caution: [...new Set([...d.caution, reason])] }, "draft.refused", { repo, reason });
        return { status: "refused", draft: back, reason };
      }
    }
    // ミラーを更新して、既に作成済みでないか（冪等性）と重複をもう一度確かめる
    const sync = await this.syncMirror([...new Set([repo, sink.repo, ...sink.dedup_against])]);
    const bad = sync.filter((s) => s.error);
    if (bad.length) return this.fail(d, `ミラーの更新に失敗したため起票を中止しました: ${bad.map((b) => `${b.repo}: ${b.error}`).join("; ")}`);
    const existing = await this.findExisting(d);
    if (existing) return this.finish(d, sink, approver, existing, true);
    const review = await this.recheck(d, sink);
    if (review) {
      const back = this.save({ ...review, status: "pending" }, "draft.needs_review", { reason: review.dedup.reason });
      return { status: "needs_review", draft: back, reason: back.caution[back.caution.length - 1] ?? back.dedup.reason };
    }
    // 書き込み
    const caller = `report.approval:${approver}`;
    const body = `${d.body.trimEnd()}\n\n${draftMarker(d.id)}\n`;
    this.store.putKv(ATTEMPT_KEY(d.id), { at: this.now().toISOString() });
    try {
      if (d.kind === "comment") {
        const c = await this.gh.createComment(repo, d.target_issue!, body, { caller });
        return this.finish(d, sink, approver, { number: d.target_issue!, url: c.html_url }, false);
      }
      const i = await this.gh.createIssue(repo, { title: d.title, body, labels: d.labels }, { caller });
      this.store.upsertMirrorIssue(repo, toMirror(i));
      return this.finish(d, sink, approver, { number: i.number, url: i.html_url, labels: i.labels }, false);
    } catch (e) {
      // POST は冪等でない。再送する前に作成済みかを確かめる
      if (e instanceof GithubError && e.uncertain) {
        await this.syncMirror([repo]);
        const found = await this.findExisting(d);
        if (found) return this.finish(d, sink, approver, found, true);
      }
      return this.fail(d, `GitHub への書き込みに失敗しました: ${(e as Error).message}`);
    }
  }

  /** この起票案で作成済みの Issue／コメント（本文の起票案マーカーで探す）。 */
  private async findExisting(d: IssueDraft): Promise<{ number: number; url: string; labels?: string[] } | undefined> {
    const marker = draftMarker(d.id);
    if (d.kind === "comment") {
      if (!this.store.getKv(ATTEMPT_KEY(d.id))) return undefined;
      const cs = await this.gh.listComments(d.sink, d.target_issue!);
      const c = cs.find((x) => x.body.includes(marker));
      return c ? { number: d.target_issue!, url: c.html_url } : undefined;
    }
    const i = this.store.mirrorIssues([d.sink]).find((x) => (x.body ?? "").includes(marker));
    return i ? { number: i.number, url: i.html_url, labels: i.labels } : undefined;
  }

  /** 承認直前の重複の再判定。起票を止めるべきなら更新した起票案を返す。 */
  private async recheck(d: IssueDraft, sink: GithubSinkT): Promise<IssueDraft | undefined> {
    if (d.kind === "comment") {
      const t = this.store.mirrorIssues([d.sink]).find((x) => x.number === d.target_issue);
      if (t && t.state === "open") return undefined;
      const reason = t ? `コメント先 ${d.sink}#${d.target_issue} は閉じられています` : `コメント先 ${d.sink}#${d.target_issue} がミラーにありません`;
      return { ...d, caution: [...new Set([...d.caution, `承認直前の再確認: ${reason}`])], dedup: { ...d.dedup, reason } };
    }
    const cluster = this.store.clusters().find((c) => c.id === d.cluster_id);
    if (!cluster) return undefined;
    const r = await judgeDedup(this.store, this.llm, cluster, {
      sinkRepo: d.sink,
      dedupAgainst: sink.dedup_against,
      isFixDeployed: this.isFixDeployed,
      excludeDraftIds: [d.id],
    });
    if (r.action !== "comment" && r.action !== "suppress") return undefined;
    return {
      ...d,
      dedup: { verdict: r.verdict, candidates: r.candidates, reason: r.reason },
      target_issue: r.targetIssue?.number ?? d.target_issue,
      caution: [...new Set([...d.caution, `承認直前の再確認で重複が見つかりました: ${r.reason}`])],
    };
  }

  private fail(d: ApprovedDraft, reason: string): PublishResult {
    const f = this.save({ ...d, status: "failed" }, "draft.publish_failed", { reason });
    return { status: "failed", draft: f, reason };
  }

  private async finish(d: ApprovedDraft, sink: GithubSinkT, approver: string, created: { number: number; url: string; labels?: string[] }, recovered: boolean): Promise<PublishResult> {
    const repo = d.sink;
    // スクリーンショット: gh --attach、失敗したら link_only
    let screenshots: "gh_attach" | "link_only" | "none" = "none";
    let screenshotReason: string | undefined;
    const done = this.store.getKv<{ screenshots?: string }>(PUBLISH_KEY(d.id));
    if (d.screenshots.length > 0 && !done?.screenshots) {
      if (sink.screenshots.placement === "gh_attach") {
        await this.sleep(sink.limits.min_interval_ms);
        const attach: AttachFn =
          this.attachFn ?? ((r, n, files, opts) => attachViaGh(r, n, files, { ...opts, apiBase: sink.api_base, tokenEnv: sink.auth === "token_env" ? sink.token_env : undefined }));
        let res;
        try {
          res = await attach(repo, created.number, d.screenshots, { body: "スクリーンショット（AI 被験者の実行記録より）" });
        } catch (e) {
          res = { ok: false as const, reason: (e as Error).message };
        }
        if (res.ok) screenshots = "gh_attach";
        else {
          screenshots = "link_only";
          screenshotReason = res.reason;
        }
      } else {
        screenshots = "link_only";
        screenshotReason = sink.screenshots.placement === "branch" ? "branch 方式は未実装のため link_only" : undefined;
      }
    }
    // ラベルの読み返し（push 権限が無いと黙って捨てられる）
    let missingLabels: string[] = [];
    if (d.kind === "issue" && d.labels.length) {
      let actual = created.labels;
      try {
        const i = await this.gh.getIssue(repo, created.number);
        if (i) {
          actual = i.labels;
          this.store.upsertMirrorIssue(repo, toMirror(i));
        }
      } catch {
        /* 応答のラベルで判定する */
      }
      missingLabels = d.labels.filter((l) => !(actual ?? []).includes(l));
    }
    const p: IssueDraft = { ...d, status: "published", published: { number: created.number, url: created.url } };
    this.store.putKv(PUBLISH_KEY(d.id), { screenshots, screenshot_reason: screenshotReason, missing_labels: missingLabels, recovered });
    this.store.putKv(ATTEMPT_KEY(d.id), null);
    this.save(p, "draft.published", { by: approver, repo, number: created.number, url: created.url });
    this.store.audit(d.kind === "comment" ? "github.comment_created" : "github.issue_created", {
      draft_id: d.id,
      repo,
      number: created.number,
      url: created.url,
      approver,
      recovered,
      screenshots,
      screenshot_reason: screenshotReason,
      missing_labels: missingLabels,
    });
    return { status: "published", draft: p, number: created.number, url: created.url, screenshots, screenshotReason, missingLabels, recovered };
  }
}

/** 関数形式の入口（ReportService を作って approveAndPublish を呼ぶ）。 */
export function approveAndPublish(
  store: Store,
  gh: GithubApi,
  draftId: string,
  o: ApproveOptions & { config: ReportConfig; llm?: Llm; attach?: AttachFn; isFixDeployed?: (issue: MirrorRef) => boolean | undefined },
): Promise<PublishResult> {
  return new ReportService({ store, gh, config: o.config, llm: o.llm, attach: o.attach, isFixDeployed: o.isFixDeployed }).approveAndPublish(draftId, o);
}

