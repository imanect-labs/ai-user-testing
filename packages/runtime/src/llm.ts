import { z } from "zod";
import { type AutConfig, type RoleConfig, type Role, nowIso, maskSecrets } from "@aut/core";
import type { Store } from "@aut/store";
import type { CompletionRequest, CompletionResult, Effort, Runtime } from "./types.ts";
import { BudgetExceeded, RuntimeViolation } from "./types.ts";
import { NativeRuntime } from "./native.ts";
import { CodexRuntime } from "./codex.ts";
import { createAdapterRuntime } from "./adapters/index.ts";
import { parseStructured, StructuredOutputError } from "./json.ts";
import { costUsd, estimateTokens } from "./prices.ts";

const DEFAULT_ROLE: RoleConfig = { runtime: "codex", model: "gpt-6-luna" };

/** 役割ごとの effort の既定（設定の roles.<役割>.effort で上書きする）。書いていない役割はモデルの既定に任せる */
export const DEFAULT_EFFORT: Partial<Record<Role, Effort>> = { actor: "low", analyst: "medium", verifier: "medium", investigator: "medium" };

/**
 * 役割ごとにランタイム・モデルを選び、予算を確認してから呼び、台帳に記録する（design §4）。
 * 予算は呼び出し前の見積もりで止める（NFR-COST-1）。
 */
export class Llm {
  private readonly runtimes = new Map<string, Runtime>();
  private readonly listeners: ((e: { role: Role; result: CompletionResult }) => void)[] = [];

  constructor(
    private readonly config: AutConfig,
    private readonly store?: Store,
    injected: Partial<Record<string, Runtime>> = {},
  ) {
    for (const [k, v] of Object.entries(injected)) if (v) this.runtimes.set(k, v);
  }

  onCall(fn: (e: { role: Role; result: CompletionResult }) => void): void {
    this.listeners.push(fn);
  }

  /** 役割に使う effort（設定 → 役割ごとの既定）。 */
  effortFor(role: Role, rc: RoleConfig): Effort | undefined {
    return rc.effort ?? DEFAULT_EFFORT[role];
  }

  roleConfig(role: Role): RoleConfig {
    const prof = this.config.profile ? this.config.llm.profiles[this.config.profile] : undefined;
    return prof?.roles?.[role] ?? prof?.all ?? this.config.llm.roles[role] ?? DEFAULT_ROLE;
  }

  runtimeFor(rc: RoleConfig): Runtime {
    const key = rc.runtime;
    const existing = this.runtimes.get(key);
    if (existing) return existing;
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
      const raw = await rt.complete({ ...req, prompt, temperature: req.temperature ?? rc.temperature, effort: req.effort ?? this.effortFor(req.role, rc) }, model, rc.provider);
      this.record(req, rc, raw);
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
