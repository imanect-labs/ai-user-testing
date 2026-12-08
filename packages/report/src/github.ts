import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import type { FixSourceApi } from "./fixes.ts";

/**
 * GitHub REST の最小クライアント（design §9.2, §9.3, research/04 §4）。
 * 書き込みは直列にして min_interval_ms 以上空け、二次レート制限（403+retry-after / 429）ではバックオフする。
 * トークンはログ・例外メッセージに出さない。
 */

export interface GhIssue {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  state_reason?: string;
  labels: string[];
  created_at?: string;
  updated_at: string;
  closed_at?: string;
  html_url: string;
  locked?: boolean;
}

export interface GhComment {
  id: number;
  body: string;
  html_url: string;
}

export interface ListIssuesResult {
  items: GhIssue[];
  etag?: string;
  notModified: boolean;
  hasNext: boolean;
}

/** 書き込みの呼び出し元（監査・テストでの「誰が書いたか」）。 */
export interface WriteMeta {
  caller: string;
}

export interface GithubApi {
  listIssues(repo: string, opts?: { since?: string; etag?: string; page?: number }): Promise<ListIssuesResult>;
  getIssue(repo: string, number: number): Promise<GhIssue | undefined>;
  listComments(repo: string, number: number): Promise<GhComment[]>;
  createIssue(repo: string, input: { title: string; body: string; labels?: string[] }, meta?: WriteMeta): Promise<GhIssue>;
  createComment(repo: string, number: number, body: string, meta?: WriteMeta): Promise<GhComment>;
  getRepo(repo: string): Promise<{ full_name: string; private: boolean }>;
}

export class GithubError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** 応答が返らなかった（タイムアウト・接続断）。POST の場合は作成済みかもしれない。 */
    readonly uncertain = false,
  ) {
    super(message);
  }
}

export const DEFAULT_API_BASE = "https://api.github.com";

export function splitRepo(repo: string): [string, string] {
  const m = /^([\w.-]+)\/([\w.-]+)$/.exec(repo);
  if (!m) throw new Error(`リポジトリ名が不正です: ${repo}（owner/repo の形式）`);
  return [m[1]!, m[2]!];
}

/** REST の Issue 応答を内部形式にする。PR は呼び出し側で除く。 */
export function toGhIssue(j: any): GhIssue {
  return {
    number: j.number,
    title: j.title ?? "",
    body: j.body ?? "",
    state: j.state === "closed" ? "closed" : "open",
    state_reason: j.state_reason ?? undefined,
    labels: (j.labels ?? []).map((l: any) => (typeof l === "string" ? l : l.name)).filter(Boolean),
    created_at: j.created_at ?? undefined,
    updated_at: j.updated_at ?? "",
    closed_at: j.closed_at ?? undefined,
    html_url: j.html_url ?? "",
    locked: j.locked ?? undefined,
  };
}

export type ExecFn = (cmd: string, args: string[], opts?: { env?: NodeJS.ProcessEnv; timeoutMs?: number }) => Promise<{ code: number; stdout: string; stderr: string }>;

/** 既定のシェルアウト（execFile。シェルを経由しないので引数は展開されない）。 */
export const defaultExec: ExecFn = (cmd, args, opts = {}) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { env: opts.env ?? process.env, timeout: opts.timeoutMs ?? 60_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && (err as NodeJS.ErrnoException).code === "ENOENT") return reject(err);
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });

export interface RestGithubOptions {
  baseUrl?: string;
  auth?: "gh_cli" | "token_env";
  tokenEnv?: string;
  /** テスト用。指定時は gh / env を見ない。 */
  token?: string;
  minIntervalMs?: number;
  timeoutMs?: number;
  maxRetries?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  exec?: ExecFn;
  /** 呼び出し元タグを x-aut-caller ヘッダで送る（モックサーバでの検証用。既定 false） */
  sendCallerHeader?: boolean;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class RestGithub implements GithubApi, FixSourceApi {
  readonly baseUrl: string;
  private tokenPromise?: Promise<string>;
  private writeChain: Promise<unknown> = Promise.resolve();
  private lastWriteAt = 0;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly opts: RestGithubOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? DEFAULT_API_BASE).replace(/\/+$/, "");
    this.sleep = opts.sleep ?? realSleep;
    this.fetchFn = opts.fetch ?? fetch;
  }

  /** GithubSink の設定から作る。 */
  static fromSink(sink: { api_base: string; auth: "gh_cli" | "token_env"; token_env?: string; limits: { min_interval_ms: number } }, extra: Partial<RestGithubOptions> = {}): RestGithub {
    return new RestGithub({ baseUrl: sink.api_base, auth: sink.auth, tokenEnv: sink.token_env, minIntervalMs: sink.limits.min_interval_ms, ...extra });
  }

  private token(): Promise<string> {
    if (!this.tokenPromise) {
      this.tokenPromise = (async () => {
        if (this.opts.token !== undefined) return this.opts.token;
        if (this.opts.auth === "token_env") {
          const name = this.opts.tokenEnv ?? "GITHUB_TOKEN";
          const v = process.env[name];
          if (!v) throw new Error(`環境変数 ${name} に GitHub トークンがありません`);
          return v;
        }
        const exec = this.opts.exec ?? defaultExec;
        let r;
        try {
          r = await exec("gh", ["auth", "token"], { timeoutMs: 15_000 });
        } catch {
          throw new Error("gh が見つかりません。`gh auth login` 済みの gh をインストールするか auth: token_env を使ってください");
        }
        const t = r.stdout.trim();
        if (r.code !== 0 || !t) throw new Error("gh auth token でトークンを取得できませんでした（`gh auth login` を確認してください）");
        return t;
      })();
      this.tokenPromise.catch(() => (this.tokenPromise = undefined));
    }
    return this.tokenPromise;
  }

  private async request(method: string, path: string, o: { body?: unknown; etag?: string; caller?: string } = {}): Promise<{ status: number; json: any; headers: Headers }> {
    const token = await this.token();
    const maxRetries = this.opts.maxRetries ?? 3;
    for (let attempt = 0; ; attempt++) {
      const headers: Record<string, string> = {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "ai-user-testing",
        authorization: `Bearer ${token}`,
      };
      if (o.etag) headers["if-none-match"] = o.etag;
      if (o.body !== undefined) headers["content-type"] = "application/json";
      if (o.caller && this.opts.sendCallerHeader) headers["x-aut-caller"] = o.caller;
      let res: Response;
      try {
        res = await this.fetchFn(this.baseUrl + path, {
          method,
          headers,
          body: o.body === undefined ? undefined : JSON.stringify(o.body),
          signal: AbortSignal.timeout(this.opts.timeoutMs ?? 30_000),
        });
      } catch (e) {
        const name = (e as Error).name;
        throw new GithubError(`GitHub への ${method} ${path} が応答しませんでした（${name === "TimeoutError" ? "タイムアウト" : "接続エラー"}）`, 0, true);
      }
      if (res.status === 304) return { status: 304, json: undefined, headers: res.headers };
      const text = await res.text();
      let json: any;
      try {
        json = text ? JSON.parse(text) : undefined;
      } catch {
        json = undefined;
      }
      const secondary = res.status === 429 || (res.status === 403 && (res.headers.has("retry-after") || /secondary rate limit/i.test(String(json?.message ?? ""))));
      const primary = res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0";
      if ((secondary || primary) && attempt < maxRetries) {
        await this.sleep(backoffMs(res.headers, attempt));
        continue;
      }
      if (res.status >= 500 && method === "GET" && attempt < maxRetries) {
        await this.sleep(1000 * 2 ** attempt);
        continue;
      }
      if (res.status >= 400) {
        const msg = typeof json?.message === "string" ? json.message.slice(0, 200) : `HTTP ${res.status}`;
        throw new GithubError(`GitHub API ${method} ${path} が失敗しました: ${res.status} ${msg}`, res.status, res.status >= 500 && method !== "GET");
      }
      return { status: res.status, json, headers: res.headers };
    }
  }

  /** 書き込みを直列にし、前回から min_interval_ms 以上空ける（research/04 §4.4）。 */
  private write<T>(fn: () => Promise<T>): Promise<T> {
    const run = async () => {
      const gap = (this.opts.minIntervalMs ?? 1000) - (Date.now() - this.lastWriteAt);
      if (gap > 0) await this.sleep(gap);
      try {
        return await fn();
      } finally {
        this.lastWriteAt = Date.now();
      }
    };
    const p = this.writeChain.then(run, run);
    this.writeChain = p.catch(() => undefined);
    return p;
  }

  async listIssues(repo: string, opts: { since?: string; etag?: string; page?: number } = {}): Promise<ListIssuesResult> {
    const [o, r] = splitRepo(repo);
    const q = new URLSearchParams({ state: "all", per_page: "100", page: String(opts.page ?? 1), sort: "updated", direction: "asc" });
    if (opts.since) q.set("since", opts.since);
    const res = await this.request("GET", `/repos/${o}/${r}/issues?${q}`, { etag: opts.etag });
    if (res.status === 304) return { items: [], etag: opts.etag, notModified: true, hasNext: false };
    const items = (Array.isArray(res.json) ? res.json : []).filter((j: any) => !j.pull_request).map(toGhIssue);
    return { items, etag: res.headers.get("etag") ?? undefined, notModified: false, hasNext: /rel="next"/.test(res.headers.get("link") ?? "") };
  }

  async getIssue(repo: string, number: number): Promise<GhIssue | undefined> {
    const [o, r] = splitRepo(repo);
    try {
      const res = await this.request("GET", `/repos/${o}/${r}/issues/${number}`);
      return toGhIssue(res.json);
    } catch (e) {
      if (e instanceof GithubError && (e.status === 404 || e.status === 410)) return undefined;
      throw e;
    }
  }

  async listComments(repo: string, number: number): Promise<GhComment[]> {
    const [o, r] = splitRepo(repo);
    const res = await this.request("GET", `/repos/${o}/${r}/issues/${number}/comments?per_page=100`);
    return (Array.isArray(res.json) ? res.json : []).map((c: any) => ({ id: c.id, body: c.body ?? "", html_url: c.html_url ?? "" }));
  }

  createIssue(repo: string, input: { title: string; body: string; labels?: string[] }, meta?: WriteMeta): Promise<GhIssue> {
    const [o, r] = splitRepo(repo);
    return this.write(async () => {
      const body: Record<string, unknown> = { title: input.title, body: input.body };
      if (input.labels?.length) body.labels = input.labels;
      const res = await this.request("POST", `/repos/${o}/${r}/issues`, { body, caller: meta?.caller });
      return toGhIssue(res.json);
    });
  }

  createComment(repo: string, number: number, body: string, meta?: WriteMeta): Promise<GhComment> {
    const [o, r] = splitRepo(repo);
    return this.write(async () => {
      const res = await this.request("POST", `/repos/${o}/${r}/issues/${number}/comments`, { body: { body }, caller: meta?.caller });
      return { id: res.json?.id, body: res.json?.body ?? body, html_url: res.json?.html_url ?? "" };
    });
  }

  async getRepo(repo: string): Promise<{ full_name: string; private: boolean }> {
    const [o, r] = splitRepo(repo);
    const res = await this.request("GET", `/repos/${o}/${r}`);
    return { full_name: res.json?.full_name ?? repo, private: res.json?.private === true };
  }

  // ---- 修正の確認（読み取りだけ。design §8 の closed 課題の再検証） ----

  async timeline(repo: string, number: number): Promise<any[]> {
    const [o, r] = splitRepo(repo);
    const out: any[] = [];
    for (let page = 1; page <= 5; page++) {
      const res = await this.request("GET", `/repos/${o}/${r}/issues/${number}/timeline?per_page=100&page=${page}`);
      const items = Array.isArray(res.json) ? res.json : [];
      out.push(...items);
      if (!/rel="next"/.test(res.headers.get("link") ?? "")) break;
    }
    return out;
  }

  async pull(repo: string, number: number): Promise<{ merged: boolean; merge_commit_sha?: string; base_repo: string; html_url?: string } | undefined> {
    const [o, r] = splitRepo(repo);
    try {
      const res = await this.request("GET", `/repos/${o}/${r}/pulls/${number}`);
      const j = res.json ?? {};
      return { merged: j.merged === true || !!j.merged_at, merge_commit_sha: j.merge_commit_sha ?? undefined, base_repo: j.base?.repo?.full_name ?? repo, html_url: j.html_url };
    } catch (e) {
      if (e instanceof GithubError && e.status === 404) return undefined;
      throw e;
    }
  }

  async compare(repo: string, base: string, head: string): Promise<{ status: "ahead" | "behind" | "identical" | "diverged" } | undefined> {
    const [o, r] = splitRepo(repo);
    try {
      // 差分のファイル一覧は要らないので 1 件だけ
      const res = await this.request("GET", `/repos/${o}/${r}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}?per_page=1`);
      const st = res.json?.status;
      return st === "ahead" || st === "behind" || st === "identical" || st === "diverged" ? { status: st } : undefined;
    } catch (e) {
      if (e instanceof GithubError && (e.status === 404 || e.status === 422)) return undefined;
      throw e;
    }
  }
}

/** 二次レート制限の待ち時間: retry-after → x-ratelimit-reset → 60 秒、続けば指数バックオフ。 */
export function backoffMs(h: Headers, attempt: number): number {
  const ra = Number(h.get("retry-after"));
  if (Number.isFinite(ra) && ra > 0) return ra * 1000 * 2 ** attempt;
  const reset = Number(h.get("x-ratelimit-reset"));
  if (Number.isFinite(reset) && reset > 0) return Math.max(1000, reset * 1000 - Date.now());
  return 60_000 * 2 ** attempt;
}

// ---- スクリーンショットの添付（design §9.5） ----

export type AttachResult = { ok: true; method: "gh_attach"; url?: string } | { ok: false; reason: string };
export type AttachFn = (repo: string, number: number, files: string[], opts?: { body?: string }) => Promise<AttachResult>;

export const GH_ATTACH_MIN_VERSION = "2.99.0";

export function parseGhVersion(out: string): string | undefined {
  return /gh version (\d+\.\d+\.\d+)/.exec(out)?.[1];
}

export function versionAtLeast(v: string, min: string): boolean {
  const a = v.split(".").map(Number);
  const b = min.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}

/**
 * `gh issue comment <n> --repo <r> --body ... --attach <file>`（gh 2.99 以降の公式添付）で画像を添付する。
 * gh が無い・古い・失敗した場合は {ok:false, reason} を返し、呼び出し側が link_only に切り替える。
 */
export async function attachViaGh(
  repo: string,
  number: number,
  files: string[],
  opts: { body?: string; exec?: ExecFn; apiBase?: string; tokenEnv?: string; fileExists?: (p: string) => boolean } = {},
): Promise<AttachResult> {
  if (opts.apiBase && opts.apiBase.replace(/\/+$/, "") !== DEFAULT_API_BASE) return { ok: false, reason: "GitHub Enterprise Server では gh --attach が使えません" };
  const exists = opts.fileExists ?? existsSync;
  const present = files.filter((f) => exists(f));
  if (present.length === 0) return { ok: false, reason: "添付するスクリーンショットのファイルがありません" };
  const exec = opts.exec ?? defaultExec;
  const env = { ...process.env };
  if (opts.tokenEnv && process.env[opts.tokenEnv]) env.GH_TOKEN = process.env[opts.tokenEnv];
  let ver;
  try {
    ver = await exec("gh", ["--version"], { env, timeoutMs: 10_000 });
  } catch {
    return { ok: false, reason: "gh が見つかりません" };
  }
  const v = parseGhVersion(ver.stdout);
  if (!v) return { ok: false, reason: "gh の版を判定できません" };
  if (!versionAtLeast(v, GH_ATTACH_MIN_VERSION)) return { ok: false, reason: `gh ${v} は --attach に未対応です（${GH_ATTACH_MIN_VERSION} 以降が必要）` };
  const args = ["issue", "comment", String(number), "--repo", repo, "--body", opts.body ?? "スクリーンショット（AI 被験者の実行記録より）"];
  for (const f of present) args.push("--attach", f);
  let r;
  try {
    r = await exec("gh", args, { env, timeoutMs: 120_000 });
  } catch {
    return { ok: false, reason: "gh の実行に失敗しました" };
  }
  if (r.code !== 0) return { ok: false, reason: `gh issue comment --attach が失敗しました: ${r.stderr.trim().slice(0, 200)}` };
  const url = /https:\/\/\S+/.exec(r.stdout)?.[0];
  return { ok: true, method: "gh_attach", url };
}
