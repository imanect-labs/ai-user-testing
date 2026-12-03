import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { type ProbeDef, type TargetDef, resolveSecret } from "@aut/core";
import { render, jsonPathAll, jsonPath, type Ctx } from "./template.ts";
import { runSteps, runHttp, FetchSession, type ApiSession } from "./http.ts";

export * from "./template.ts";
export * from "./http.ts";

export interface ProbeViolation {
  probe: string;
  category: ProbeDef["category"];
  severity: number;
  message: string;
  item: unknown;
}

export interface PolledEvent {
  source: string;
  type: string;
  key: string;
  wake: string;
  item: unknown;
}

/**
 * ターゲット定義の secrets（名前 → 環境変数／ファイル）を解決する。テンプレートの {{secrets.<名前>}} に入る。
 * 未設定のものがあれば、どの名前をどこから読もうとしたかを示して失敗する（空のまま対象に送らない）。
 * ファイルの相対パスはターゲット定義のあるディレクトリから解決する。
 */
export function resolveTargetSecrets(def: TargetDef & { __dir?: string }): Record<string, string> {
  const out: Record<string, string> = {};
  const missing: string[] = [];
  for (const [name, ref] of Object.entries(def.secrets ?? {})) {
    const r = "file" in ref && def.__dir && !isAbsolute(ref.file) && !ref.file.startsWith("~") ? { file: resolve(def.__dir, ref.file) } : ref;
    let v: string | undefined;
    try {
      v = resolveSecret(r);
    } catch {
      v = undefined;
    }
    if (v) out[name] = v;
    else missing.push(`${name}（${"env" in ref ? `環境変数 ${ref.env}` : `ファイル ${ref.file}`}）`);
  }
  if (missing.length) throw new Error(`ターゲット ${def.id} の秘密が未設定: ${missing.join("、")}`);
  return out;
}

/**
 * ターゲット定義の実行部（design §7）。対象固有のコードは持たず、定義を解釈するだけ。
 */
export class Target {
  readonly sessions: Record<string, ApiSession> = {};
  private seen = new Map<string, Set<string>>();

  constructor(readonly def: TargetDef & { __dir?: string }, readonly secrets: Record<string, string> = {}) {
    this.sessions.anon = new FetchSession(def);
  }

  baseCtx(extra: Ctx = {}): Ctx {
    return { base_url: this.def.base_url, api_base: this.def.api_base ?? this.def.base_url, secrets: this.secrets, ...extra };
  }

  async provisionCompany(ctx: Ctx): Promise<void> {
    await runSteps(this.def.provisioning?.company ?? [], this.def, ctx, this.sessions);
  }
  async provisionEmployee(ctx: Ctx): Promise<void> {
    await runSteps(this.def.provisioning?.employee ?? [], this.def, ctx, this.sessions);
  }
  async orgChange(kind: "hire" | "transfer" | "resign" | "leave", ctx: Ctx): Promise<void> {
    await runSteps(this.def.provisioning?.org_changes[kind] ?? [], this.def, ctx, this.sessions);
  }
  async teardown(ctx: Ctx): Promise<void> {
    await runSteps(this.def.provisioning?.teardown ?? [], this.def, ctx, this.sessions);
  }
  async seed(ctx: Ctx): Promise<void> {
    await runSteps(this.def.seed, this.def, ctx, this.sessions);
  }

  /** 対象の時計を仮想時刻に合わせる（server_clock: injectable のときだけ）。 */
  async setClock(virtualNow: string): Promise<boolean> {
    const sc = this.def.server_clock;
    if (sc.mode !== "injectable" || !sc.set) return false;
    await runHttp(sc.set, this.def, this.baseCtx({ virtual_now: virtualNow }), this.sessions);
    return true;
  }

  /** 版の指紋（コミットが取れなければ API 仕様等のハッシュ）。 */
  async version(): Promise<{ commit?: string; fingerprint?: string }> {
    const out: { commit?: string; fingerprint?: string } = {};
    const v = this.def.version;
    try {
      if (v.commit) {
        const ctx = this.baseCtx();
        await runHttp({ ...v.commit, optional: true }, this.def, ctx, this.sessions);
        const c = ctx.commit;
        if (typeof c === "string") out.commit = c;
      }
      if (v.fingerprint) {
        const r = await new FetchSession(this.def).request("GET", render(v.fingerprint.url, this.baseCtx()));
        out.fingerprint = createHash("sha256").update(r.text).digest("hex").slice(0, 16);
      }
    } catch {
      /* 取れなければ空 */
    }
    return out;
  }

  /** 状態プローブ（決定的。design §5.8）。 */
  async probe(def: ProbeDef, ctx: Ctx, session?: ApiSession): Promise<ProbeViolation[]> {
    const sess = session ?? this.sessions[def.as] ?? this.sessions.anon!;
    const req = def.request;
    const r = await sess.request(req.method, render(req.url, ctx), req.body === undefined ? undefined : render(req.body, ctx), render(req.headers, ctx));
    if (def.violation_when === "status_not_ok") {
      return r.status >= 400 ? [{ probe: def.name, category: def.category, severity: def.severity, message: render(def.describe, { ...ctx, item: { status: r.status } }), item: r.status }] : [];
    }
    if (r.status >= 400) throw new Error(`プローブ ${def.name} の呼び出しに失敗: ${r.status}`);
    return jsonPathAll(r.json, def.items).map((item) => ({ probe: def.name, category: def.category, severity: def.severity, message: render(def.describe, { ...ctx, item }), item }));
  }

  /** ポーリング型のイベントソース。新しいキーの項目だけをイベントとして返す（初回は既存分を既読扱い）。 */
  async poll(sourceName: string, ctx: Ctx, session: ApiSession, primeOnly = false): Promise<PolledEvent[]> {
    const src = this.def.events.map((e) => ("polling" in e ? e.polling : undefined)).find((p) => p?.name === sourceName);
    if (!src) throw new Error(`イベントソース ${sourceName} が無い`);
    const r = await session.request(src.method, render(src.url, ctx), src.body === undefined ? undefined : render(src.body, ctx));
    if (r.status >= 400) return [];
    const key = `${sourceName}:${String(ctx.self ?? "")}`;
    const seen = this.seen.get(key) ?? new Set<string>();
    const first = !this.seen.has(key);
    this.seen.set(key, seen);
    const out: PolledEvent[] = [];
    for (const item of jsonPathAll(r.json, src.items)) {
      const k = String(jsonPath(item, src.key));
      if (seen.has(k)) continue;
      seen.add(k);
      if (first && primeOnly) continue;
      out.push({ source: sourceName, type: src.emit.type, key: k, wake: src.emit.wake, item });
    }
    return out;
  }
}
