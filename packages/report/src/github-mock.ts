import { createServer, type IncomingMessage, type Server } from "node:http";
import { createHash } from "node:crypto";
import type { GhComment, GhIssue, GithubApi, ListIssuesResult, WriteMeta } from "./github.ts";
import { GithubError } from "./github.ts";

/**
 * テスト用の GitHub（メモリ上）。書き込みはすべて呼び出し元タグつきで記録する（「誰が書いたか」の検証）。
 * startMockGithubServer() で同じ REST の部分集合を HTTP で話し、RestGithub を通しで試験できる。
 */

export interface MockWrite {
  op: "create_issue" | "create_comment" | "attach";
  repo: string;
  number?: number;
  caller: string;
  at: string;
  payload: unknown;
}

interface MockRepo {
  private: boolean;
  /** push 権限が無い想定で、作成時のラベルを黙って捨てる */
  dropLabels: boolean;
  issues: GhIssue[];
  comments: Map<number, GhComment[]>;
}

export type MockFailure = "timeout_after_create" | "timeout_before_create" | "server_error";

export class MockGithub implements GithubApi {
  readonly repos = new Map<string, MockRepo>();
  readonly writes: MockWrite[] = [];
  /** 全リクエストの記録（メソッドとパス相当） */
  readonly calls: string[] = [];
  private clock: number;
  private nextCommentId = 1;
  private failures: MockFailure[] = [];

  constructor(start = Date.parse("2026-11-01T00:00:00Z")) {
    this.clock = start;
  }

  private tick(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }

  addRepo(repo: string, o: { private?: boolean; dropLabels?: boolean } = {}): this {
    this.repos.set(repo, { private: o.private ?? true, dropLabels: o.dropLabels ?? false, issues: [], comments: new Map() });
    return this;
  }

  private repo(repo: string): MockRepo {
    const r = this.repos.get(repo);
    if (!r) throw new GithubError(`Not Found: ${repo}`, 404);
    return r;
  }

  /** 人や他の bot が立てた Issue を置く（書き込み記録には載せない）。 */
  seedIssue(repo: string, i: Partial<GhIssue> & { title: string }): GhIssue {
    const r = this.repo(repo);
    const number = r.issues.length + 1;
    const at = this.tick();
    const issue: GhIssue = {
      number,
      title: i.title,
      body: i.body ?? "",
      state: i.state ?? "open",
      state_reason: i.state_reason,
      labels: i.labels ?? [],
      created_at: at,
      updated_at: i.updated_at ?? at,
      closed_at: i.closed_at ?? (i.state === "closed" ? at : undefined),
      html_url: `https://github.com/${repo}/issues/${number}`,
      locked: i.locked,
    };
    r.issues.push(issue);
    return issue;
  }

  /** Issue の状態を変える（クローズ・再オープン等）。updated_at が進む。 */
  updateIssue(repo: string, number: number, patch: Partial<GhIssue>): GhIssue {
    const i = this.repo(repo).issues.find((x) => x.number === number);
    if (!i) throw new GithubError("Not Found", 404);
    Object.assign(i, patch, { updated_at: this.tick() });
    if (patch.state === "closed" && !patch.closed_at) i.closed_at = i.updated_at;
    return i;
  }

  /** 次の書き込みを失敗させる（タイムアウト等の模擬）。 */
  failNext(f: MockFailure): void {
    this.failures.push(f);
  }

  async listIssues(repo: string, opts: { since?: string; etag?: string; page?: number } = {}): Promise<ListIssuesResult> {
    this.calls.push(`GET issues ${repo}`);
    const r = this.repo(repo);
    const all = r.issues
      .filter((i) => !opts.since || i.updated_at >= opts.since)
      .sort((a, b) => a.updated_at.localeCompare(b.updated_at) || a.number - b.number);
    const page = opts.page ?? 1;
    const items = all.slice((page - 1) * 100, page * 100).map((i) => ({ ...i, labels: [...i.labels] }));
    const etag = `W/"${createHash("sha1").update(JSON.stringify(items)).digest("hex").slice(0, 16)}"`;
    if (opts.etag && opts.etag === etag) return { items: [], etag, notModified: true, hasNext: false };
    return { items, etag, notModified: false, hasNext: all.length > page * 100 };
  }

  async getIssue(repo: string, number: number): Promise<GhIssue | undefined> {
    this.calls.push(`GET issue ${repo}#${number}`);
    const i = this.repo(repo).issues.find((x) => x.number === number);
    return i ? { ...i, labels: [...i.labels] } : undefined;
  }

  async listComments(repo: string, number: number): Promise<GhComment[]> {
    this.calls.push(`GET comments ${repo}#${number}`);
    return [...(this.repo(repo).comments.get(number) ?? [])];
  }

  async createIssue(repo: string, input: { title: string; body: string; labels?: string[] }, meta?: WriteMeta): Promise<GhIssue> {
    this.calls.push(`POST issue ${repo}`);
    const r = this.repo(repo);
    const f = this.failures.shift();
    if (f === "timeout_before_create") throw new GithubError("GitHub への POST が応答しませんでした（タイムアウト）", 0, true);
    if (f === "server_error") throw new GithubError("GitHub API POST が失敗しました: 502", 502, true);
    const at = this.tick();
    const number = r.issues.length + 1;
    const issue: GhIssue = {
      number,
      title: input.title,
      body: input.body,
      state: "open",
      labels: r.dropLabels ? [] : [...(input.labels ?? [])],
      created_at: at,
      updated_at: at,
      html_url: `https://github.com/${repo}/issues/${number}`,
    };
    r.issues.push(issue);
    this.writes.push({ op: "create_issue", repo, number, caller: meta?.caller ?? "unknown", at, payload: input });
    if (f === "timeout_after_create") throw new GithubError("GitHub への POST が応答しませんでした（タイムアウト）", 0, true);
    return { ...issue, labels: [...issue.labels] };
  }

  async createComment(repo: string, number: number, body: string, meta?: WriteMeta): Promise<GhComment> {
    this.calls.push(`POST comment ${repo}#${number}`);
    const r = this.repo(repo);
    const issue = r.issues.find((x) => x.number === number);
    if (!issue) throw new GithubError("Not Found", 404);
    if (issue.locked) throw new GithubError("Issue is locked", 403);
    const f = this.failures.shift();
    if (f === "timeout_before_create") throw new GithubError("GitHub への POST が応答しませんでした（タイムアウト）", 0, true);
    if (f === "server_error") throw new GithubError("GitHub API POST が失敗しました: 502", 502, true);
    const id = this.nextCommentId++;
    const c: GhComment = { id, body, html_url: `${issue.html_url}#issuecomment-${id}` };
    r.comments.set(number, [...(r.comments.get(number) ?? []), c]);
    issue.updated_at = this.tick();
    this.writes.push({ op: "create_comment", repo, number, caller: meta?.caller ?? "unknown", at: issue.updated_at, payload: { body } });
    if (f === "timeout_after_create") throw new GithubError("GitHub への POST が応答しませんでした（タイムアウト）", 0, true);
    return c;
  }

  async getRepo(repo: string): Promise<{ full_name: string; private: boolean }> {
    this.calls.push(`GET repo ${repo}`);
    return { full_name: repo, private: this.repo(repo).private };
  }

  /** 添付の書き込み記録（テストで attach 関数を差し替えるとき用）。 */
  recordAttach(repo: string, number: number, files: string[], caller: string): void {
    this.writes.push({ op: "attach", repo, number, caller, at: this.tick(), payload: { files } });
  }
}

export interface MockGithubServer {
  url: string;
  mock: MockGithub;
  /** 受けたリクエスト（メソッド・パス・ヘッダの一部） */
  requests: { method: string; path: string; ifNoneMatch?: string; caller?: string }[];
  /** 次の n リクエストを二次レート制限（403 + retry-after）で返す */
  rateLimitNext(n: number, retryAfterSec?: number): void;
  close(): Promise<void>;
}

/** MockGithub を REST の部分集合で公開する HTTP サーバ（127.0.0.1、空きポート）。 */
export async function startMockGithubServer(mock = new MockGithub()): Promise<MockGithubServer> {
  const requests: MockGithubServer["requests"] = [];
  let limited = 0;
  let retryAfter = 1;
  const send = (res: import("node:http").ServerResponse, status: number, json?: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(json === undefined ? "" : JSON.stringify(json));
  };
  const issueJson = (i: GhIssue) => ({ ...i, labels: i.labels.map((name) => ({ name })) });
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const method = req.method ?? "GET";
    const caller = req.headers["x-aut-caller"] as string | undefined;
    requests.push({ method, path: url.pathname + url.search, ifNoneMatch: req.headers["if-none-match"] as string | undefined, caller });
    if (!String(req.headers.authorization ?? "").match(/^(Bearer|token) \S+/)) return send(res, 401, { message: "Requires authentication" });
    if (limited > 0) {
      limited--;
      return send(res, 403, { message: "You have exceeded a secondary rate limit" }, { "retry-after": String(retryAfter) });
    }
    const m = /^\/repos\/([\w.-]+)\/([\w.-]+)(?:\/issues(?:\/(\d+))?(\/comments)?)?$/.exec(url.pathname);
    if (!m) return send(res, 404, { message: "Not Found" });
    const repo = `${m[1]}/${m[2]}`;
    const number = m[3] ? Number(m[3]) : undefined;
    const isIssues = url.pathname.includes("/issues");
    const meta = { caller: caller ?? "http" };
    try {
      if (!isIssues && method === "GET") return send(res, 200, await mock.getRepo(repo));
      if (isIssues && number === undefined && method === "GET") {
        const page = Number(url.searchParams.get("page") ?? "1");
        const since = url.searchParams.get("since") ?? undefined;
        const r = await mock.listIssues(repo, { since, page, etag: req.headers["if-none-match"] as string | undefined });
        if (r.notModified) {
          res.writeHead(304, { etag: r.etag ?? "" });
          return res.end();
        }
        const headers: Record<string, string> = { etag: r.etag ?? "" };
        if (r.hasNext) headers.link = `<${url.pathname}?page=${page + 1}>; rel="next"`;
        return send(res, 200, r.items.map(issueJson), headers);
      }
      if (isIssues && number === undefined && method === "POST") {
        const body = JSON.parse((await readBody(req)) || "{}");
        const i = await mock.createIssue(repo, { title: body.title, body: body.body ?? "", labels: body.labels }, meta);
        return send(res, 201, issueJson(i));
      }
      if (number !== undefined && m[4] && method === "GET") return send(res, 200, await mock.listComments(repo, number));
      if (number !== undefined && m[4] && method === "POST") {
        const body = JSON.parse((await readBody(req)) || "{}");
        return send(res, 201, await mock.createComment(repo, number, body.body ?? "", meta));
      }
      if (number !== undefined && method === "GET") {
        const i = await mock.getIssue(repo, number);
        return i ? send(res, 200, issueJson(i)) : send(res, 404, { message: "Not Found" });
      }
      return send(res, 404, { message: "Not Found" });
    } catch (e) {
      const status = e instanceof GithubError && e.status > 0 ? e.status : 500;
      return send(res, status, { message: (e as Error).message });
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    mock,
    requests,
    rateLimitNext(n, sec = 1) {
      limited = n;
      retryAfter = sec;
    },
    close: () => new Promise((r) => server.close(() => r())),
  };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let s = "";
    req.setEncoding("utf8");
    req.on("data", (c) => (s += c));
    req.on("end", () => resolve(s));
  });
}

