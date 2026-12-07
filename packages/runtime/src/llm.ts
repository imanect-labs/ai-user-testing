import { z } from "zod";
import { type AutConfig, type RoleConfig, type Role, nowIso, maskSecrets } from "@aut/core";
import type { Store } from "@aut/store";
import type { CompletionRequest, CompletionResult, Effort, QuotaInfo, Runtime } from "./types.ts";
import { BudgetExceeded, RateLimited, RuntimeViolation } from "./types.ts";
import { NativeRuntime } from "./native.ts";
import { CodexRuntime } from "./codex.ts";
import { createAdapterRuntime } from "./adapters/index.ts";
import { parseStructured, StructuredOutputError } from "./json.ts";
import { costUsd, estimateTokens } from "./prices.ts";

const DEFAULT_ROLE: RoleConfig = { runtime: "codex", model: "gpt-6-luna" };

/** 役割ごとの effort の既定（設定の roles.<役割>.effort で上書きする）。書いていない役割はモデルの既定に任せる */
export const DEFAULT_EFFORT: Partial<Record<Role, Effort>> = { actor: "low", analyst: "medium", verifier: "medium", investigator: "medium" };

/** 利用枠・レート制限に当たったときの通知（待ち始め・再開・諦め） */
export interface RateLimitEvent {
  phase: "waiting" | "resumed" | "gave_up";
  role: Role;
  runtime: string;
  message: string;
  /** 提供元が示した回復時刻（ISO。分からなければ undefined） */
  resetsAt?: string;
  /** 待つ時間（ミリ秒）。waiting のときだけ */
  waitMs?: number;
  attempt: number;
}

export interface LlmOptions {
  /** テスト用: 待ち（既定は setTimeout。中断で reject する） */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** テスト用: 現在時刻 */
  now?: () => number;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("中断されました"));
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal?.reason ?? new Error("中断されました"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** 同時に走らせる呼び出しの数を制限する（llm.runtimes.<ランタイム>.max_concurrency）。空いた枠は待っている人へ直接渡す */
export class Semaphore {
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  constructor(readonly limit: number) {}
  async acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active++;
      return;
    }
    await new Promise<void>((r) => this.waiting.push(r));
  }
  release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.active = Math.max(0, this.active - 1);
  }
  get inUse(): number {
    return this.active;
  }
}

/**
 * 役割ごとにランタイム・モデルを選び、予算を確認してから呼び、台帳に記録する（design §4）。
 * 予算は呼び出し前の見積もりで止める（NFR-COST-1）。
 */
export class Llm {
  private readonly runtimes = new Map<string, Runtime>();
  private readonly listeners: ((e: { role: Role; result: CompletionResult }) => void)[] = [];
  private readonly rateListeners: ((e: RateLimitEvent) => void)[] = [];
  private readonly semaphores = new Map<string, Semaphore>();
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly now: () => number;
  /** 利用枠で諦めた（待ちきれなかった）ときの情報。次に呼び出しが成功すれば消える */
  rateLimitBlocked?: { at: string; message: string; resetsAt?: string };

  constructor(
    private readonly config: AutConfig,
    private readonly store?: Store,
    injected: Partial<Record<string, Runtime>> = {},
    opts: LlmOptions = {},
  ) {
    for (const [k, v] of Object.entries(injected)) if (v) this.runtimes.set(k, v);
    this.sleep = opts.sleep ?? defaultSleep;
    this.now = opts.now ?? Date.now;
  }

  onCall(fn: (e: { role: Role; result: CompletionResult }) => void): void {
    this.listeners.push(fn);
  }

  /** 利用枠・レート制限で待ち始めた・再開した・諦めたときに呼ばれる（CLI の表示・自律モードの停止の記録に使う） */
  onRateLimit(fn: (e: RateLimitEvent) => void): void {
    this.rateListeners.push(fn);
  }

  /** 役割に使う effort（設定 → 役割ごとの既定）。 */
  effortFor(role: Role, rc: RoleConfig): Effort | undefined {
    return rc.effort ?? DEFAULT_EFFORT[role];
  }

  private semaphore(key: string): Semaphore {
    let s = this.semaphores.get(key);
    if (!s) {
      const rt = (this.config.llm.runtimes as Record<string, { max_concurrency?: number } | undefined>)[key];
      s = new Semaphore(Math.max(1, rt?.max_concurrency ?? Number.MAX_SAFE_INTEGER));
      this.semaphores.set(key, s);
    }
    return s;
  }

  roleConfig(role: Role): RoleConfig {
    const prof = this.config.profile ? this.config.llm.profiles[this.config.profile] : undefined;
    return prof?.roles?.[role] ?? prof?.all ?? this.config.llm.roles[role] ?? DEFAULT_ROLE;
  }

  runtimeFor(rc: RoleConfig): Runtime {
    const key = rc.runtime;
    const existing = this.runtimes.get(key);
    if (existing) return existing;
    const rtCfg = (this.config.llm.runtimes as Record<string, { enabled?: boolean } | undefined>)[key];
    if (rtCfg?.enabled === false) throw new Error(`ランタイム ${key} は設定で無効です（llm.runtimes.${key}.enabled: false）。使う場合は有効にしてください`);
    let rt: Runtime;
    if (key === "native") rt = new NativeRuntime(this.config.llm.providers);
    else if (key === "codex") {
      const c = this.config.llm.runtimes.codex;
      rt = new CodexRuntime({ auth: c.auth, codexHome: c.codex_home, baseUrl: c.base_url, codexPath: c.path });
    } else if (key === "claude-code" || key === "opencode") rt = createAdapterRuntime(key, this.config.llm);
    else throw new Error(`ランタイム ${key} は未対応`);
    this.runtimes.set(key, rt);
    return rt;
  }

  /** 予算の確認（月・日・実行・配分）。超えるなら BudgetExceeded。 */
  checkBudget(req: CompletionRequest, rc: RoleConfig, rt: Runtime): void {
    if (!this.store) return;
    const b = this.config.budget;
    const est = costUsd(rc.model ?? "", estimateTokens(req.system + req.prompt) + (req.images?.length ?? 0) * 1500, req.maxOutputTokens ?? 1500);
    // 価格だけの見積もりは観測やスクショの量を過小評価するので、同じ役割・モデルの直近の実費の平均も下限に使う
    const recent = this.store.db
      .prepare("SELECT AVG(usd) a FROM (SELECT usd FROM ledger WHERE role=? AND model=? ORDER BY rowid DESC LIMIT 20)")
      .get(req.role, rc.model ?? "") as { a: number | null } | undefined;
    const estUsd = rt.subscription ? 0 : Math.max(est, recent?.a ?? 0);
    const month = new Date();
    month.setUTCDate(1);
    month.setUTCHours(0, 0, 0, 0);
    const day = new Date();
    day.setUTCHours(0, 0, 0, 0);
    const m = this.store.spend(month.toISOString());
    const d = this.store.spend(day.toISOString());
    if (m.usd + estUsd > b.monthly_usd) throw new BudgetExceeded(`月額予算 $${b.monthly_usd} を超える見込み（使用済み $${m.usd.toFixed(3)}）`, "monthly");
    if (d.usd + estUsd > b.daily_usd) throw new BudgetExceeded(`日次予算 $${b.daily_usd} を超える見込み（使用済み $${d.usd.toFixed(3)}）`, "daily");
    if (req.runId) {
      const r = this.store.runSpend(req.runId);
      if (r.usd + estUsd > b.per_run_usd) throw new BudgetExceeded(`実行あたりの予算 $${b.per_run_usd} を超える見込み`, "run");
    }
    const alloc = req.allocation;
    if (alloc && b.allocations[alloc] !== undefined) {
      const a = this.store.spend(month.toISOString(), alloc);
      if (a.usd + estUsd > (b.allocations[alloc] ?? Infinity)) throw new BudgetExceeded(`配分 ${alloc} の月額 $${b.allocations[alloc]} を超える見込み`, `allocation:${alloc}`);
    }
  }

  async complete<S extends z.ZodTypeAny>(req: CompletionRequest<S> & { schema: S }): Promise<CompletionResult<z.infer<S>>>;
  async complete(req: CompletionRequest<undefined>): Promise<CompletionResult<string>>;
  async complete(req: CompletionRequest): Promise<CompletionResult<unknown>> {
    const rc = this.roleConfig(req.role);
    const rt = this.runtimeFor(rc);
    const model = rc.model ?? "gpt-6-luna";
    this.checkBudget(req, rc, rt);
    let last: Error | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const prompt = attempt === 0 ? req.prompt : `${req.prompt}\n\n（前回の出力は形式が不正でした: ${last?.message}。指定の JSON 形式だけを出力してください）`;
      const raw = await this.callRuntime(rt, rc, { ...req, prompt, temperature: req.temperature ?? rc.temperature, effort: req.effort ?? this.effortFor(req.role, rc) }, model);
      this.record(req, rc, raw);
      this.saveQuota(rt);
      if (raw.violations?.length) throw new RuntimeViolation(`ランタイムが禁止されたツールを使いました: ${raw.violations.join("; ")}`, raw.violations);
      if (!req.schema) {
        const res = { ...raw, data: raw.text } as CompletionResult<string>;
        this.emit(req.role, res);
        return res;
      }
      try {
        const data = parseStructured(req.schema, raw.text);
        const res = { ...raw, data } as CompletionResult<unknown>;
        this.emit(req.role, res);
        return res;
      } catch (e) {
        if (!(e instanceof StructuredOutputError) && !(e instanceof SyntaxError) && !(e instanceof Error)) throw e;
        last = e as Error;
      }
    }
    throw last ?? new Error("構造化出力の取得に失敗");
  }

  /**
   * ランタイムを呼ぶ。同時実行数を守り、利用枠・レート制限（RateLimited）に当たったら、回復時刻が分かればそこまで、
   * 分からなければ間隔を倍にしながら待って再試行する（llm.rate_limit）。待ちきれないときは RateLimited をそのまま投げる。
   */
  private async callRuntime(rt: Runtime, rc: RoleConfig, req: CompletionRequest, model: string): ReturnType<Runtime["complete"]> {
    const rl = this.config.llm.rate_limit;
    const sem = this.semaphore(rc.runtime);
    for (let attempt = 0; ; attempt++) {
      let waitMs: number;
      let limited: RateLimited;
      await sem.acquire();
      try {
        const r = await rt.complete(req, model, rc.provider);
        if (attempt > 0) this.emitRate({ phase: "resumed", role: req.role, runtime: rt.id, message: "利用枠の待ちから再開しました", attempt });
        this.rateLimitBlocked = undefined;
        return r;
      } catch (e) {
        if (!(e instanceof RateLimited)) throw e;
        limited = e;
        this.saveQuota(rt);
        const reset = e.resetsAt ? Date.parse(e.resetsAt) : NaN;
        // 回復時刻が分かればその少し後まで。分からなければ backoff_sec × 2^attempt
        waitMs = Number.isFinite(reset) ? Math.max(5_000, reset - this.now() + 15_000) : rl.backoff_sec * 1000 * 2 ** attempt;
        if (!rl.wait || attempt >= rl.max_retries || waitMs > rl.max_wait_minutes * 60_000) {
          this.rateLimitBlocked = { at: nowIso(), message: e.message, resetsAt: Number.isFinite(reset) ? new Date(reset).toISOString() : undefined };
          this.emitRate({ phase: "gave_up", role: req.role, runtime: rt.id, message: e.message, resetsAt: this.rateLimitBlocked.resetsAt, attempt });
          throw e;
        }
      } finally {
        sem.release();
      }
      const resetsAt = limited.resetsAt && Number.isFinite(Date.parse(limited.resetsAt)) ? new Date(Date.parse(limited.resetsAt)).toISOString() : undefined;
      this.emitRate({ phase: "waiting", role: req.role, runtime: rt.id, message: limited.message, resetsAt, waitMs, attempt });
      await this.sleep(waitMs, req.signal);
    }
  }

  /** 利用枠の状況を保存する（Web UI・使用量の確認用。kv の quota:<ランタイム>） */
  private saveQuota(rt: Runtime): void {
    if (!this.store || !rt.quota?.size) return;
    this.store.putKv(`quota:${rt.id}`, [...rt.quota.values()]);
  }

  /** 生成済みのランタイムの利用枠の状況 */
  quotas(): Record<string, QuotaInfo[]> {
    const out: Record<string, QuotaInfo[]> = {};
    for (const [k, rt] of this.runtimes) if (rt.quota?.size) out[k] = [...rt.quota.values()];
    return out;
  }

  private emitRate(e: RateLimitEvent): void {
    for (const l of this.rateListeners) {
      try {
        l(e);
      } catch {
        /* 通知の失敗で呼び出しを止めない */
      }
    }
  }

  private emit(role: Role, result: CompletionResult): void {
    for (const l of this.listeners) l({ role, result });
  }

  private record(req: CompletionRequest, rc: RoleConfig, r: { usage: { input: number; output: number; cached: number }; usd: number; shadowUsd: number; model: string; runtime: string }): void {
    if (!this.store) return;
    const entry = {
      at: nowIso(),
      run_id: req.runId,
      episode_id: req.episodeId,
      role: req.role,
      runtime: r.runtime,
      model: r.model,
      input_tokens: r.usage.input,
      output_tokens: r.usage.output,
      cached_tokens: r.usage.cached,
      usd: r.usd,
      shadow_usd: r.shadowUsd,
      allocation: req.allocation ?? "default",
    };
    if (req.runId) this.store.append(req.runId, { type: "ledger", at: entry.at, entry });
    else this.store.putLedger(entry);
    void rc;
  }

  /** 外部（対象側の LLM 費用など）で発生した費用を台帳に載せる。 */
  recordExternal(runId: string | undefined, role: string, usd: number, allocation: string, model = "external"): void {
    if (!this.store) return;
    const entry = { at: nowIso(), run_id: runId, role, runtime: "external", model, input_tokens: 0, output_tokens: 0, cached_tokens: 0, usd, shadow_usd: usd, allocation };
    if (runId) this.store.append(runId, { type: "ledger", at: entry.at, entry });
    else this.store.putLedger(entry);
  }

  static mask(text: string): string {
    return maskSecrets(text);
  }
}
