import { splitRepo } from "./github.ts";

/**
 * closed になった課題の修正が、動いている版に入っているかを確かめる（design §8・§9.2 の isFixDeployed）。
 * 修正のコミットは、課題のタイムライン（close したコミット・取り込まれた PR）と、修正を報告するコメント
 * （ターゲット定義の fix_detection.comment_patterns）から集め、GitHub の compare API で動いているコミットに含まれるかを見る。
 * GitHub へは読むだけ（書き込みはしない）。
 */

/** 修正の確認に使う GitHub の読み取り（RestGithub が実装する。テストでは差し替える） */
export interface FixSourceApi {
  /** 課題のタイムライン（REST の timeline events をそのまま） */
  timeline(repo: string, number: number): Promise<any[]>;
  listComments(repo: string, number: number): Promise<{ body: string; html_url?: string }[]>;
  /** PR（無ければ undefined） */
  pull(repo: string, number: number): Promise<{ merged: boolean; merge_commit_sha?: string; base_repo: string; html_url?: string } | undefined>;
  /** base...head の関係（無ければ undefined） */
  compare(repo: string, base: string, head: string): Promise<{ status: "ahead" | "behind" | "identical" | "diverged" } | undefined>;
}

export interface FixRef {
  /** コミットがあるリポジトリ（owner/repo） */
  repo: string;
  sha: string;
  /** どこから見つけたか（例「close したコミット」「PR owner/repo#12（コメント）」） */
  via: string;
}

export interface FixDeployment {
  /** true: すべての修正が入っている / false: 入っていないものがある / undefined: 確かめられない */
  deployed: boolean | undefined;
  fixes: FixRef[];
  deployedCommit?: string;
  detail: string;
}

const REPO_OF_URL = /repos\/([\w.-]+\/[\w.-]+)\//;

/** コメントの書式（正規表現の文字列）から、PR（repo・number）やコミット（sha）の参照を取り出す。 */
export function refsFromComment(body: string, patterns: string[], defaultRepo: string): { repo: string; number?: number; sha?: string }[] {
  const out: { repo: string; number?: number; sha?: string }[] = [];
  for (const p of patterns) {
    let re: RegExp;
    try {
      re = new RegExp(p, "gu");
    } catch {
      continue; // 書式の誤りは無視（設定の検証で別に知らせる）
    }
    for (const m of body.matchAll(re)) {
      const g = m.groups ?? {};
      const repo = g.repo ?? defaultRepo;
      if (g.sha) out.push({ repo, sha: g.sha });
      else if (g.number) out.push({ repo, number: Number(g.number) });
    }
  }
  return out;
}

/** 課題の修正コミットを集める。 */
export async function findFixCommits(api: FixSourceApi, issueRepo: string, number: number, commentPatterns: string[] = []): Promise<FixRef[]> {
  splitRepo(issueRepo);
  const fixes: FixRef[] = [];
  const seen = new Set<string>();
  const add = (f: FixRef) => {
    const k = `${f.repo}@${f.sha}`;
    if (!seen.has(k)) {
      seen.add(k);
      fixes.push(f);
    }
  };
  const addPull = async (repo: string, n: number, via: string) => {
    const pr = await api.pull(repo, n).catch(() => undefined);
    if (pr?.merged && pr.merge_commit_sha) add({ repo: pr.base_repo || repo, sha: pr.merge_commit_sha, via: `PR ${repo}#${n}（${via}）` });
  };
  for (const ev of await api.timeline(issueRepo, number).catch(() => [])) {
    if (ev?.event === "closed" && ev.commit_id) {
      const repo = REPO_OF_URL.exec(String(ev.commit_url ?? ""))?.[1] ?? issueRepo;
      add({ repo, sha: String(ev.commit_id), via: "close したコミット" });
    } else if (ev?.event === "cross-referenced" && ev.source?.issue?.pull_request?.merged_at) {
      const src = ev.source.issue;
      const repo = src.repository?.full_name ?? REPO_OF_URL.exec(String(src.repository_url ?? src.url ?? "") + "/")?.[1] ?? issueRepo;
      await addPull(repo, Number(src.number), "取り込まれた PR からの参照");
    }
  }
  if (commentPatterns.length) {
    for (const c of await api.listComments(issueRepo, number).catch(() => [])) {
      for (const r of refsFromComment(c.body ?? "", commentPatterns, issueRepo)) {
        if (r.sha) add({ repo: r.repo, sha: r.sha, via: "修正を報告するコメント" });
        else if (r.number) await addPull(r.repo, r.number, "修正を報告するコメント");
      }
    }
  }
  return fixes;
}

/**
 * 修正が動いている版（productRepo の deployedCommit）に入っているか。compare(修正...動いている版) が
 * ahead・identical なら入っている。productRepo 以外のリポジトリの修正は、この版では確かめられないので数えない。
 */
export async function fixDeployment(api: FixSourceApi, fixes: FixRef[], productRepo: string | undefined, deployedCommit: string | undefined): Promise<FixDeployment> {
  if (!fixes.length) return { deployed: undefined, fixes, deployedCommit, detail: "修正のコミットが見つからない" };
  if (!productRepo || !deployedCommit) return { deployed: undefined, fixes, deployedCommit, detail: "動いている版（ターゲット定義の version.commit と version.repo）が分からない" };
  const relevant = fixes.filter((f) => f.repo.toLowerCase() === productRepo.toLowerCase());
  if (!relevant.length) return { deployed: undefined, fixes, deployedCommit, detail: `修正は ${productRepo} 以外のリポジトリにあり、この版では確かめられない` };
  const lines: string[] = [];
  let missing = 0;
  let unknown = 0;
  for (const f of relevant) {
    const c = await api.compare(productRepo, f.sha, deployedCommit).catch(() => undefined);
    const st = c?.status;
    if (st === "ahead" || st === "identical") lines.push(`${f.sha.slice(0, 7)}（${f.via}）は入っている`);
    else if (st === "behind" || st === "diverged") {
      missing++;
      lines.push(`${f.sha.slice(0, 7)}（${f.via}）は入っていない（${st}）`);
    } else {
      unknown++;
      lines.push(`${f.sha.slice(0, 7)}（${f.via}）は確かめられない`);
    }
  }
  const deployed = missing > 0 ? false : unknown > 0 ? undefined : true;
  return { deployed, fixes, deployedCommit, detail: `${deployedCommit.slice(0, 7)} に対して: ${lines.join("、")}` };
}
