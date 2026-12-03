import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { BrowserContext } from "playwright";
import { type HttpStep, type ProvisionStep, type TargetDef, resolveSecret } from "@aut/core";
import { render, jsonPath, type Ctx } from "./template.ts";

export interface HttpResult {
  status: number;
  json: unknown;
  text: string;
  headers: Record<string, string>;
}

/** API セッション（design §7.2: cookie_session / oauth2 / なし）。 */
export interface ApiSession {
  request(method: string, url: string, body?: unknown, headers?: Record<string, string>): Promise<HttpResult>;
}

function injectFor(target: TargetDef, url: string): Record<string, string> {
  const inj = target.network.inject_headers;
  if (!inj) return {};
  const host = new URL(url).hostname;
  if (!inj.hosts.includes(host)) return {};
  const h: Record<string, string> = {};
  for (const [k, ref] of Object.entries(inj.headers)) h[k] = resolveSecret(ref) ?? "";
  return h;
}

async function toResult(res: Response): Promise<HttpResult> {
  const text = await res.text();
  let json: unknown = undefined;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    /* not json */
  }
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => (headers[k] = v));
  return { status: res.status, json, text, headers };
}

/** fetch ベース（Bearer トークン or 認証なし）。 */
export class FetchSession implements ApiSession {
  constructor(private readonly target: TargetDef, private readonly bearer?: string) {}
  async request(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<HttpResult> {
    const h: Record<string, string> = { ...injectFor(this.target, url), ...headers };
    if (this.bearer) h.authorization = `Bearer ${this.bearer}`;
    if (body !== undefined && !h["content-type"]) h["content-type"] = "application/json";
    const res = await fetch(url, { method, headers: h, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
    return toResult(res);
  }
}

/** ブラウザコンテキストの Cookie を流用し、CSRF ヘッダを付ける（cookie_session）。 */
export class CookieSession implements ApiSession {
  constructor(private readonly target: TargetDef, private readonly context: BrowserContext) {}
  async request(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<HttpResult> {
    const cs = this.target.auth.api_session?.cookie_session;
    const h: Record<string, string> = { ...headers };
    if (cs?.csrf) {
      const cookies = await this.context.cookies(url);
      const c = cookies.find((x) => x.name === cs.csrf!.cookie);
      if (c) h[cs.csrf.header] = c.value;
    }
    const res = await this.context.request.fetch(url, { method, headers: h, data: body as never, failOnStatusCode: false });
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      /* not json */
    }
    return { status: res.status(), json, text, headers: res.headers() };
  }
}

export class StepError extends Error {}

/**
 * プロビジョニング等の手順を実行し、extract した値を ctx に書き戻す。
 * sessions: 名前 → ApiSession（`as` で選ぶ）。oauth2 の手順はトークンを得て FetchSession を sessions に登録する。
 */
export async function runSteps(steps: ProvisionStep[], target: TargetDef & { __dir?: string }, ctx: Ctx, sessions: Record<string, ApiSession>): Promise<void> {
  for (const s of steps) {
    if ("oauth2_client_credentials" in s) {
      const o = s.oauth2_client_credentials;
      const secret = resolveSecret(o.client_secret) ?? "";
      const form = new URLSearchParams({ grant_type: "client_credentials", client_id: o.client_id, client_secret: secret, ...(o.scope ? { scope: o.scope } : {}) });
      const res = await fetch(render(o.token_url, ctx), { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...injectFor(target, render(o.token_url, ctx)) }, body: form });
      if (!res.ok) throw new StepError(`トークン取得に失敗 (${o.as}): ${res.status}`);
      const tok = (await res.json()) as { access_token: string };
      sessions[o.as] = new FetchSession(target, tok.access_token);
      continue;
    }
    await runHttp(s.http, target, ctx, sessions);
  }
}

export async function runHttp(step: HttpStep, target: TargetDef & { __dir?: string }, ctx: Ctx, sessions: Record<string, ApiSession>): Promise<HttpResult | undefined> {
  if (step.when && !evalWhen(render(step.when, ctx))) return undefined;
  const items = step.for_each ? (render(`{{${step.for_each}}}`, ctx) as unknown) : [undefined];
  let last: HttpResult | undefined;
  for (const item of Array.isArray(items) ? items : [items]) {
    const c = item === undefined ? ctx : { ...ctx, item };
    const url = render(step.url, c);
    let body = step.body === undefined ? undefined : render(step.body, c);
    if (step.body_file) body = render(JSON.parse(readFileSync(resolve(target.__dir ?? ".", step.body_file), "utf8")), c);
    const headers = render(step.headers, c);
    const session = sessions[step.auth ?? step.as ?? "anon"] ?? new FetchSession(target);
    const r = await session.request(step.method, url, body, headers);
    const want = step.expect.status;
    const ok = want === undefined ? r.status < 400 : Array.isArray(want) ? want.includes(r.status) : r.status === want;
    if (!ok) {
      if (step.optional) continue;
      throw new StepError(`${step.method} ${url} が ${r.status} を返しました: ${r.text.slice(0, 200)}`);
    }
    for (const [name, path] of Object.entries(step.extract)) setPath(ctx, name, jsonPath(r.json, path));
    last = r;
  }
  return last;
}

/** 実行条件の評価（"a == b" / "a != b"。それ以外は空でなければ真）。 */
export function evalWhen(expr: string): boolean {
  const m = expr.match(/^(.*?)\s*(==|!=)\s*(.*)$/);
  if (!m) return expr.trim() !== "" && expr.trim() !== "false";
  const [l, op, r] = [m[1]!.trim(), m[2], m[3]!.trim()];
  return op === "==" ? l === r : l !== r;
}

export function setPath(ctx: Ctx, path: string, value: unknown): void {
  const parts = path.split(".");
  let cur = ctx as Record<string, unknown>;
  for (const p of parts.slice(0, -1)) {
    if (!cur[p] || typeof cur[p] !== "object") cur[p] = {};
    cur = cur[p] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]!] = value;
}
