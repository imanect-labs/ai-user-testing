import type { Store } from "@aut/store";
import type { GhIssue, GithubApi } from "./github.ts";

/**
 * GitHub の Issue のローカルミラー（design §9.2-1）。`GET /repos/{o}/{r}/issues?state=all&since=…`＋ETag で差分取り込みする。
 * Search API（30 回/分・索引遅延・日本語の分かち書き不明）を避けるため、重複判定はこのミラーに対して行う。
 *
 * カーソル: since はリクエストに使った値、etag はその since での 1 ページ目の ETag。変化があれば since を
 * 最大の updated_at まで進め（URL が変わるので ETag は捨てる）、次回の 200 で取り直した ETag を保存する。
 */

export interface MirrorSyncResult {
  repo: string;
  fetched: number;
  notModified: boolean;
  error?: string;
}

export function toMirror(i: GhIssue) {
  return {
    number: i.number,
    state: i.state,
    state_reason: i.state_reason,
    title: i.title,
    body: i.body,
    labels: i.labels,
    updated_at: i.updated_at,
    closed_at: i.closed_at,
    html_url: i.html_url,
  };
}

export async function syncRepo(store: Store, gh: GithubApi, repo: string, maxPages = 50): Promise<MirrorSyncResult> {
  const cur = store.mirrorCursor(repo);
  const since = cur.since || undefined;
  let fetched = 0;
  let maxUpdated = since ?? "";
  let firstEtag: string | undefined;
  for (let page = 1; page <= maxPages; page++) {
    const r = await gh.listIssues(repo, { since, etag: page === 1 ? cur.etag : undefined, page });
    if (r.notModified) return { repo, fetched: 0, notModified: true };
    if (page === 1) firstEtag = r.etag;
    for (const i of r.items) {
      store.upsertMirrorIssue(repo, toMirror(i));
      fetched++;
      if (i.updated_at > maxUpdated) maxUpdated = i.updated_at;
    }
    if (!r.hasNext) break;
  }
  if (maxUpdated && maxUpdated !== (since ?? "")) store.setMirrorCursor(repo, maxUpdated, undefined);
  else store.setMirrorCursor(repo, since ?? "", firstEtag);
  return { repo, fetched, notModified: false };
}

/** 複数リポジトリを差分同期する。失敗はリポジトリごとに error に入れて返す（例外にしない）。 */
export async function syncMirror(store: Store, gh: GithubApi, repos: string[]): Promise<MirrorSyncResult[]> {
  const out: MirrorSyncResult[] = [];
  for (const repo of [...new Set(repos)]) {
    try {
      out.push(await syncRepo(store, gh, repo));
    } catch (e) {
      out.push({ repo, fetched: 0, notModified: false, error: (e as Error).message });
    }
  }
  return out;
}

/** 1 件だけ取り直してミラーに反映する（承認直前の再確認・冪等性の確認用）。 */
export async function refreshIssue(store: Store, gh: GithubApi, repo: string, number: number): Promise<GhIssue | undefined> {
  const i = await gh.getIssue(repo, number);
  if (i) store.upsertMirrorIssue(repo, toMirror(i));
  return i;
}
