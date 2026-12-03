import { startMikan, type RunningMikan } from "../src/index.ts";

export const TOKEN = "test-token-xyz";

export async function start(): Promise<RunningMikan> {
  process.env.MIKAN_QUIET = "1";
  return startMikan({ port: 0, defects: "none", testToken: TOKEN });
}

/** Cookie を保持する簡易クライアント（リダイレクトは追わない）。 */
export class Client {
  cookie = "";
  constructor(readonly base: string) {}

  async req(method: string, path: string, body?: Record<string, string> | FormData, headers: Record<string, string> = {}): Promise<Response> {
    const h: Record<string, string> = { ...headers };
    if (this.cookie) h.cookie = this.cookie;
    const payload = body instanceof FormData ? body : body ? new URLSearchParams(body) : undefined;
    const res = await fetch(this.base + path, { method, headers: h, body: payload, redirect: "manual" });
    for (const sc of res.headers.getSetCookie()) {
      const [kv = ""] = sc.split(";");
      const i = kv.indexOf("=");
      if (kv.slice(0, i) === "mikan_session") this.cookie = kv.slice(i + 1) ? kv : "";
    }
    return res;
  }

  get(path: string, headers?: Record<string, string>) {
    return this.req("GET", path, undefined, headers);
  }

  post(path: string, body: Record<string, string> | FormData) {
    return this.req("POST", path, body);
  }

  async html(path: string): Promise<string> {
    const r = await this.get(path);
    if (r.status !== 200) throw new Error(`${path} → ${r.status}`);
    return r.text();
  }

  async login(username: string, password = "pw"): Promise<this> {
    const r = await this.post("/login", { username, password });
    if (r.status !== 303 || !this.cookie) throw new Error(`login failed for ${username}: ${r.status}`);
    return this;
  }
}

export async function testApi(base: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}/__test${path}`, {
    method,
    headers: { "x-test-token": TOKEN, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

export async function setDefects(base: string, ids: string[]): Promise<void> {
  const r = await testApi(base, "PUT", "/defects", { set: ids });
  if (r.status !== 200) throw new Error(`defects: ${JSON.stringify(r.json)}`);
}

let seq = 0;

/**
 * テナントと社員を作る。社員名は `${t}-boss` など（ユーザー名は全体で一意）。
 * boss(admin) ─ mgrA(営業部) ─ alice / mgrB(開発部) ─ bob / acc(経理) / hr(人事)
 */
export async function makeTenant(base: string): Promise<{ t: string; u: (n: string) => string }> {
  const t = `t${process.pid}x${++seq}`;
  await testApi(base, "POST", "/tenants", { tenant_id: t, name: `テスト会社${seq}` });
  const u = (n: string) => `${t}-${n}`;
  const users: [string, string, string, string | null][] = [
    ["boss", "本社", "admin", null],
    ["mgrA", "営業部", "manager", "boss"],
    ["mgrB", "開発部", "manager", "boss"],
    ["alice", "営業部", "member", "mgrA"],
    ["bob", "開発部", "member", "mgrB"],
    ["acc", "経理部", "accounting", "boss"],
    ["hr", "人事部", "hr", "boss"],
  ];
  for (const [name, dept, role, mgr] of users) {
    const r = await testApi(base, "POST", "/users", { tenant_id: t, username: u(name), password: "pw", display_name: name, department: dept, role, manager_username: mgr ? u(mgr) : undefined });
    if (r.status !== 201) throw new Error(`user: ${JSON.stringify(r.json)}`);
  }
  return { t, u };
}

export function expenseForm(f: { action?: "draft" | "submit"; date?: string; category?: string; amount?: string; note?: string; token?: string; file?: Blob; fileName?: string }): FormData {
  const fd = new FormData();
  fd.set("action", f.action ?? "submit");
  fd.set("date", f.date ?? "2026-12-01");
  fd.set("category", f.category ?? "旅費交通費");
  fd.set("amount", f.amount ?? "1000");
  fd.set("note", f.note ?? "");
  fd.set("client_token", f.token ?? `tok-${Math.random()}`);
  if (f.file) fd.set("receipt", f.file, f.fileName ?? "receipt.png");
  return fd;
}

export interface ReqJson {
  id: number;
  status: string;
  requester: string;
  approver: string | null;
  amount: number | null;
  note: string | null;
  receipt_name: string | null;
  department: string | null;
  version: number;
}

export async function requests(base: string, t: string): Promise<ReqJson[]> {
  return (await testApi(base, "GET", `/requests?tenant_id=${t}`)).json as ReqJson[];
}

/** 一覧 HTML から行の ID と金額を順に取り出す。 */
export function listRows(html: string): { id: number; amount: number }[] {
  const out: { id: number; amount: number }[] = [];
  const re = /<tr data-id="(\d+)">[\s\S]*?class="num amount">¥?([\d,]*)</g;
  for (const m of html.matchAll(re)) out.push({ id: Number(m[1]), amount: Number((m[2] ?? "").replace(/,/g, "")) });
  return out;
}
