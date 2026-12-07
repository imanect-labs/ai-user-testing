import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { maskSecrets } from "@aut/core";
import { checkSourceAccess, dropSecretFileLines, realRoot, SOURCE_READ_TOOLS } from "./source-guard.ts";
// Claude Agent SDK は Anthropic の商用利用規約で提供される任意の依存（optionalDependencies）。
// このランタイムを使うときだけ読み込む（型は実行時に消えるので、ここでは型だけを読む）。
import type { query as SdkQuery, HookCallback, Options, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { CompletionRequest, QuotaInfo, Runtime, Usage } from "../types.ts";
import { RateLimited } from "../types.ts";
import { schemaFor } from "../json.ts";
import { costUsd } from "../prices.ts";

/**
 * claude-code ランタイム（design §4.1 の表）。Claude Agent SDK（`query()`）で `claude` CLI を 1 回起動し、
 * ツールを持たない 1 ターンの生成を行う。利用者の設定・CLAUDE.md・MCP・スキルからは隔離する
 * （`settingSources: []`・`strictMcpConfig: true`・`tools: []`・`permissionMode: 'dontAsk'`）。
 * 委任方式（§4.1.1 方式 B）では `mcpUrl` の本ツール MCP（Streamable HTTP）だけを許可する。
 *
 * 調査役（`req.agent`。design §6.5）では、許す道具を 2 種類に限る:
 *   (a) 本ツールの MCP（`req.agent.mcpUrl`）の道具（ブラウザ操作・アカウント切替など）
 *   (b) 製品のソースの読み取り（Read・Grep・Glob）。`req.agent.workdir` の配下だけ
 * Bash・Write・Edit・WebFetch・WebSearch・Task などほかの組込みツールは外す。道具を使う直前の PreToolUse フックで、
 * workdir の外（シンボリックリンクで外に出るものを含む）・~/.aut・.env や鍵ファイルを拒否し、読んだ結果は秘密の形の文字列を伏せる。
 */
export interface ClaudeCodeRuntimeOptions {
  auth: "subscription" | "api_key";
  /** api_key 時の鍵。無ければ環境変数 ANTHROPIC_API_KEY */
  apiKey?: string;
  /** テスト用: モック Messages API（ANTHROPIC_BASE_URL） */
  baseUrl?: string;
  /** 委任方式で使う MCP サーバ（Streamable HTTP）の URL */
  mcpUrl?: string;
  /** 既定: MCP なし 2（StructuredOutput の再要求 1 回分）、MCP あり 12、調査役 60 */
  maxTurns?: number;
  /** 秘密の置き場所として、調査役に読ませない場所（既定 ~/.aut。テストで差し替える） */
  protectedDirs?: string[];
  maxBudgetUsd?: number;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  pathToClaudeCodeExecutable?: string;
  /** CLAUDE_CONFIG_DIR（テストの隔離用。サブスク認証では利用者のログインが入っている既定の場所を使う） */
  configDir?: string;
  extraEnv?: Record<string, string>;
  /** テスト用: query の差し替え */
  queryFn?: typeof SdkQuery;
}

type ClaudeSdk = typeof import("@anthropic-ai/claude-agent-sdk");
let sdkPromise: Promise<ClaudeSdk> | undefined;
/** SDK が持つ組込みツールの一覧と、利用枠超過のエラー文の接頭辞（読み込み後に埋まる） */
let sdkBuiltinTools: readonly string[] = [];
let sdkUsageLimitPrefixes: readonly string[] = [];

/** Claude Agent SDK を読み込む（初回だけ）。入っていなければ、入れ方を示して失敗する。 */
export function loadClaudeSdk(): Promise<ClaudeSdk> {
  sdkPromise ??= import("@anthropic-ai/claude-agent-sdk").then(
    (m) => {
      sdkBuiltinTools = m.BUILTIN_TOOL_NAMES;
      sdkUsageLimitPrefixes = m.USAGE_LIMIT_ERROR_PREFIXES;
      return m;
    },
    (e) => {
      sdkPromise = undefined;
      throw new Error(
        `claude-code ランタイムには @anthropic-ai/claude-agent-sdk が必要です（任意の依存。Anthropic の商用利用規約で提供）。` +
          `使う場合は pnpm install で任意の依存も入れてください: ${(e as Error).message}`,
      );
    },
  );
  return sdkPromise;
}

/** 本ツールの MCP サーバ名。ツールは `mcp__aut__<tool>` として見える。 */
export const CLAUDE_MCP_SERVER = "aut";
/** 構造化出力（outputFormat）で CLI が足すツール。組込みツールだが副作用は無いので許可する。 */
const STRUCTURED_OUTPUT_TOOL = "StructuredOutput";

/** 明示的に外す組込みツール（`tools: []` に加えた二重化）。実行時は SDK の一覧（@alpha）も加える。 */
export const CLAUDE_DISALLOWED_TOOLS: readonly string[] = [
  ...new Set([
    "Bash",
    "BashOutput",
    "KillShell",
    "Read",
    "Write",
    "Edit",
    "MultiEdit",
    "NotebookEdit",
    "Glob",
    "Grep",
    "LS",
    "WebFetch",
    "WebSearch",
    "Task",
    "Agent",
    "TodoWrite",
    "Skill",
    "SlashCommand",
    "ListMcpResourcesTool",
    "ReadMcpResourceTool",
  ]),
];

/** モデルに見えてよい・呼んでよいツールか。調査役（source=true）では製品のソースを読む Read・Grep・Glob も許す。 */
export function isAllowedClaudeTool(name: string, mcp: boolean, source = false): boolean {
  if (name === STRUCTURED_OUTPUT_TOOL) return true;
  if (source && (SOURCE_READ_TOOLS as readonly string[]).includes(name)) return true;
  return mcp && name.startsWith(`mcp__${CLAUDE_MCP_SERVER}__`);
}

/** 調査役の実行の文脈（オプションを組み立てるときに使う）。 */
export interface ClaudeAgentContext {
  mcpUrl: string;
  /** 製品のソースの実体のパス（realpath 済み）。無ければソースの読み取りは許さない */
  sourceRoot?: string;
  /** 読ませない場所（realpath 済み） */
  protectedDirs: string[];
  /** フックが拒否した道具の使用（記録用） */
  denied: string[];
}

/** 調査役の道具を使う直前の判定（PreToolUse）。拒否した理由はモデルにも返す。 */
export function investigatorPreToolUse(ctx: ClaudeAgentContext): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const name = input.tool_name;
    let reason: string | undefined;
    if (name === STRUCTURED_OUTPUT_TOOL || name.startsWith(`mcp__${CLAUDE_MCP_SERVER}__`)) return {};
    if ((SOURCE_READ_TOOLS as readonly string[]).includes(name)) {
      const r = ctx.sourceRoot ? checkSourceAccess(name, input.tool_input, ctx.sourceRoot, ctx.protectedDirs) : { ok: false as const, reason: "製品のソースコードは与えられていない" };
      if (r.ok) return {};
      reason = r.reason;
    } else {
      reason = `道具 ${name} は調査役には許されていない`;
    }
    ctx.denied.push(`${name}: ${reason}`);
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
  };
}

/** 文字列の中の秘密の形をしたものを伏せる（tool の出力の形は変えない）。 */
function redactDeep(v: unknown): unknown {
  if (typeof v === "string") return maskSecrets(dropSecretFileLines(v));
  if (Array.isArray(v)) return v.map(redactDeep);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactDeep(x)]));
  return v;
}

/** ソースを読んだ結果に秘密の形の文字列があれば伏せる（PostToolUse）。 */
export const investigatorPostToolUse: HookCallback = async (input) => {
  if (input.hook_event_name !== "PostToolUse" || !(SOURCE_READ_TOOLS as readonly string[]).includes(input.tool_name)) return {};
  const before = JSON.stringify(input.tool_response ?? null);
  const after = redactDeep(input.tool_response);
  if (JSON.stringify(after) === before) return {};
  return { hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: after } };
};

/** 親プロセス（Claude Code の中で動かした場合など）から漏れると挙動が変わる変数を落とす。 */
export function claudeEnv(opts: ClaudeCodeRuntimeOptions): Record<string, string> {
  const env: Record<string, string> = {};
  const keep = new Set(["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_MAX_RETRIES"]);
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if ((k === "CLAUDECODE" || k.startsWith("CLAUDE_") || k.startsWith("CCR_")) && !keep.has(k)) continue;
    env[k] = v;
  }
  if (opts.auth === "subscription") {
    // API キーがあると CLI はそちらを優先して従量課金になるので外す
    delete env.ANTHROPIC_API_KEY;
    delete env.ANTHROPIC_AUTH_TOKEN;
  } else {
    delete env.CLAUDE_CODE_OAUTH_TOKEN;
    const key = opts.apiKey ?? process.env.ANTHROPIC_API_KEY;
    if (key) env.ANTHROPIC_API_KEY = key;
  }
  if (opts.baseUrl) env.ANTHROPIC_BASE_URL = opts.baseUrl;
  if (opts.configDir) env.CLAUDE_CONFIG_DIR = opts.configDir;
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  env.CLAUDE_AGENT_SDK_CLIENT_APP = "ai-user-testing/0.1.0";
  Object.assign(env, opts.extraEnv ?? {});
  return env;
}

/** `anthropic/claude-haiku-5-5` のような表記を SDK に渡す ID にする。 */
export function claudeModelId(model: string): string {
  return model.replace(/^anthropic\//, "");
}

/** query() に渡すオプション（隔離の要。単体テストでも検査する）。調査役は agent を渡す（claudeAgentContext で作る）。 */
export function claudeCodeOptions(req: CompletionRequest, model: string, opts: ClaudeCodeRuntimeOptions, cwd: string, abort?: AbortController, agent?: ClaudeAgentContext): Options {
  if (agent) return claudeAgentOptions(req, model, opts, agent, abort);
  const mcp = Boolean(opts.mcpUrl);
  const o: Options = {
    model: claudeModelId(model),
    systemPrompt: req.system,
    cwd,
    settingSources: [],
    strictMcpConfig: true,
    tools: [],
    disallowedTools: [...new Set([...sdkBuiltinTools, ...CLAUDE_DISALLOWED_TOOLS])],
    allowedTools: mcp ? [`mcp__${CLAUDE_MCP_SERVER}`] : [],
    permissionMode: "dontAsk",
    maxTurns: opts.maxTurns ?? (mcp ? 12 : 2),
    persistSession: false,
    env: claudeEnv(opts),
  };
  if (opts.maxBudgetUsd !== undefined) o.maxBudgetUsd = opts.maxBudgetUsd;
  const effort = req.effort ?? opts.effort;
  if (effort) o.effort = effort;
  if (opts.pathToClaudeCodeExecutable) o.pathToClaudeCodeExecutable = opts.pathToClaudeCodeExecutable;
  if (req.schema) o.outputFormat = { type: "json_schema", schema: schemaFor(req.schema) };
  if (opts.mcpUrl) {
    o.mcpServers = { [CLAUDE_MCP_SERVER]: { type: "http", url: opts.mcpUrl, alwaysLoad: true } };
    // 同梱の CLI なら引数でなく initialize で渡す（引数渡しは非推奨）。別の CLI を指定したときは古い版でも動く argv
    o.mcpServersDelivery = opts.pathToClaudeCodeExecutable ? "argv" : "initialize";
  }
  if (abort) o.abortController = abort;
  return o;
}

/** 調査役の文脈を作る（workdir・守る場所を realpath にする）。 */
export function claudeAgentContext(agent: NonNullable<CompletionRequest["agent"]>, opts: Pick<ClaudeCodeRuntimeOptions, "protectedDirs"> = {}): ClaudeAgentContext {
  const protectedDirs = (opts.protectedDirs ?? [join(process.env.HOME ?? "", ".aut")]).map((d) => realRoot(d) ?? d);
  return { mcpUrl: agent.mcpUrl, sourceRoot: agent.workdir ? realRoot(agent.workdir) : undefined, protectedDirs, denied: [] };
}

/** 調査役のオプション。組込みツールは Read・Grep・Glob（ソースがあるときだけ）に絞り、本ツールの MCP を足す。 */
function claudeAgentOptions(req: CompletionRequest, model: string, opts: ClaudeCodeRuntimeOptions, agent: ClaudeAgentContext, abort?: AbortController): Options {
  const source: string[] = agent.sourceRoot ? [...SOURCE_READ_TOOLS] : [];
  const disallowed = [...new Set([...sdkBuiltinTools, ...CLAUDE_DISALLOWED_TOOLS])].filter((t) => !source.includes(t));
  const o: Options = {
    model: claudeModelId(model),
    systemPrompt: req.system,
    // ソースが無いときは空の作業ディレクトリ（CLAUDE.md 等を拾わない）
    cwd: agent.sourceRoot ?? mkdtempSync(join(tmpdir(), "aut-claude-inv-")),
    settingSources: [],
    strictMcpConfig: true,
    tools: source,
    disallowedTools: disallowed,
    allowedTools: [`mcp__${CLAUDE_MCP_SERVER}`, ...source],
    permissionMode: "dontAsk",
    maxTurns: opts.maxTurns ?? 60,
    persistSession: false,
    env: claudeEnv(opts),
    mcpServers: { [CLAUDE_MCP_SERVER]: { type: "http", url: agent.mcpUrl, alwaysLoad: true } },
    mcpServersDelivery: opts.pathToClaudeCodeExecutable ? "argv" : "initialize",
    hooks: {
      // フックが失敗したら道具を使わせない（判定できないまま通さない）
      PreToolUse: [{ hooks: [investigatorPreToolUse(agent)], onFailure: "block" }],
      PostToolUse: [{ matcher: SOURCE_READ_TOOLS.join("|"), hooks: [investigatorPostToolUse] }],
    },
  };
  if (opts.maxBudgetUsd !== undefined) o.maxBudgetUsd = opts.maxBudgetUsd;
  const effort = req.effort ?? opts.effort;
  if (effort) o.effort = effort;
  if (opts.pathToClaudeCodeExecutable) o.pathToClaudeCodeExecutable = opts.pathToClaudeCodeExecutable;
  if (req.schema) o.outputFormat = { type: "json_schema", schema: schemaFor(req.schema) };
  if (abort) o.abortController = abort;
  return o;
}

const MEDIA: Record<string, "image/png" | "image/jpeg" | "image/gif" | "image/webp"> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

async function* userMessages(req: CompletionRequest): AsyncGenerator<SDKUserMessage> {
  const content: any[] = [];
  for (const img of req.images ?? []) {
    content.push({ type: "image", source: { type: "base64", media_type: MEDIA[extname(img.path).toLowerCase()] ?? "image/png", data: readFileSync(img.path).toString("base64") } });
  }
  content.push({ type: "text", text: req.prompt });
  yield { type: "user", message: { role: "user", content }, parent_tool_use_id: null };
}

export interface ClaudeScan {
  text: string;
  usage: Usage;
  totalCostUsd?: number;
  violations: string[];
  /** レート制限・利用枠切れ（RateLimited に変換する） */
  rateLimit?: { message: string; resetsAt?: string };
  /** 利用枠の状況（rate_limit_event。種類ごとの最後のもの） */
  quota: QuotaInfo[];
  /** 致命的なエラー（認証失敗など） */
  error?: string;
  /** result が成功で終わったか */
  success: boolean;
}

function isUsageLimitText(s: string): boolean {
  return sdkUsageLimitPrefixes.some((p) => s.includes(p)) || /rate.?limit|\b429\b|usage limit/i.test(s);
}

/** query() のメッセージ列から、本文・usage・違反・レート制限を取り出す。 */
export function scanClaudeMessages(messages: SDKMessage[], mcp: boolean, source = false): ClaudeScan {
  const violations: string[] = [];
  const texts: string[] = [];
  let rateLimit: ClaudeScan["rateLimit"];
  let error: string | undefined;
  let result: Extract<SDKMessage, { type: "result" }> | undefined;
  const quota = new Map<string, QuotaInfo>();
  for (const m of messages) {
    if (m.type === "system" && m.subtype === "init") {
      for (const t of m.tools ?? []) if (!isAllowedClaudeTool(t, mcp, source)) violations.push(`組込みツールが有効: ${t}`);
    } else if (m.type === "assistant") {
      for (const b of (m.message?.content ?? []) as any[]) {
        if (b?.type === "tool_use" && !isAllowedClaudeTool(String(b.name), mcp, source)) violations.push(`tool_use: ${b.name} ${JSON.stringify(b.input ?? {}).slice(0, 200)}`);
        if (b?.type === "text" && m.parent_tool_use_id === null && !m.error) texts.push(String(b.text ?? ""));
      }
      if (m.error === "rate_limit") {
        const t = ((m.message?.content ?? []) as any[]).map((b) => b?.text ?? "").join(" ");
        rateLimit = { message: t || "rate_limit", resetsAt: rateLimit?.resetsAt };
      } else if (m.error && m.error !== "max_output_tokens") {
        const t = ((m.message?.content ?? []) as any[]).map((b) => b?.text ?? "").join(" ");
        if (isUsageLimitText(t) || m.error === "billing_error") rateLimit = { message: t || m.error, resetsAt: rateLimit?.resetsAt };
        else error = `${m.error}: ${t}`.slice(0, 300);
      }
    } else if (m.type === "rate_limit_event") {
      const info = m.rate_limit_info;
      if (info?.status) {
        const q: QuotaInfo = { kind: info.rateLimitType ?? "unknown", status: info.status, at: new Date().toISOString() };
        if (typeof info.utilization === "number") q.utilization = info.utilization;
        if (info.resetsAt) q.resetsAt = new Date(info.resetsAt * 1000).toISOString();
        quota.set(q.kind, q);
      }
      if (info?.status === "rejected") {
        const resetsAt = info.resetsAt ? new Date(info.resetsAt * 1000).toISOString() : undefined;
        rateLimit = { message: rateLimit?.message ?? `利用枠に達しました（${info.rateLimitType ?? "不明"}）`, resetsAt };
      }
    } else if (m.type === "result") {
      result = m;
    }
  }
  const u = result?.usage as any;
  const cached = Number(u?.cache_read_input_tokens ?? 0);
  const usage: Usage = u
    ? { input: Number(u.input_tokens ?? 0) + cached + Number(u.cache_creation_input_tokens ?? 0), output: Number(u.output_tokens ?? 0), cached }
    : { input: 0, output: 0, cached: 0 };
  let text = texts.join("");
  let success = false;
  if (result?.subtype === "success" && !result.is_error) {
    success = true;
    text = result.structured_output !== undefined ? JSON.stringify(result.structured_output) : (result.result ?? text);
  } else if (result) {
    for (const d of result.permission_denials ?? []) if (!isAllowedClaudeTool(d.tool_name, mcp, source)) violations.push(`permission_denied: ${d.tool_name}`);
    const errs = "errors" in result ? result.errors : [String((result as any).result ?? "")];
    const joined = (errs ?? []).join("; ");
    if (!rateLimit && isUsageLimitText(joined)) rateLimit = { message: joined };
    if (!error && joined && result.subtype !== "error_max_turns") error = `${result.subtype}: ${joined}`.slice(0, 300);
  }
  return { text, usage, totalCostUsd: result?.total_cost_usd, violations: [...new Set(violations)], rateLimit, error, success, quota: [...quota.values()] };
}

export class ClaudeCodeRuntime implements Runtime {
  readonly id = "claude-code" as const;
  readonly subscription: boolean;
  private readonly workdir: string;

  constructor(private readonly opts: ClaudeCodeRuntimeOptions) {
    this.subscription = opts.auth === "subscription";
    this.workdir = mkdtempSync(join(tmpdir(), "aut-claude-wd-")); // 空の作業ディレクトリ（CLAUDE.md 等を拾わない）
  }

  /** 直近の調査役の実行でフックが拒否した道具の使用（ログ・テスト用） */
  lastDenied: string[] = [];
  /** 利用枠の状況（種類ごとの最新）。自律モードの画面と使用量の記録に使う */
  readonly quota = new Map<string, QuotaInfo>();

  async complete(req: CompletionRequest, model: string) {
    const agent = req.agent ? claudeAgentContext(req.agent, this.opts) : undefined;
    const abort = new AbortController();
    const onAbort = () => abort.abort(req.signal?.reason);
    req.signal?.addEventListener("abort", onAbort, { once: true });
    // 先に SDK を読む（組込みツールの一覧を禁止に入れるため）。テストで query を差し替えたときも一覧は使う
    const sdk = this.opts.queryFn ? await loadClaudeSdk().catch(() => undefined) : await loadClaudeSdk();
    const options = claudeCodeOptions(req, model, this.opts, this.workdir, abort, agent);
    let stderr = "";
    options.stderr = (d: string) => {
      stderr = (stderr + d).slice(-2000);
    };
    const run = this.opts.queryFn ?? sdk!.query;
    const messages: SDKMessage[] = [];
    let thrown: Error | undefined;
    try {
      const q = run({ prompt: req.images?.length ? userMessages(req) : req.prompt, options });
      for await (const m of q) messages.push(m);
    } catch (e) {
      thrown = e as Error;
    } finally {
      req.signal?.removeEventListener("abort", onAbort);
    }
    const mcp = Boolean(this.opts.mcpUrl) || Boolean(agent);
    const s = scanClaudeMessages(messages, mcp, Boolean(agent?.sourceRoot));
    this.lastDenied = agent?.denied ?? [];
    for (const q of s.quota) this.quota.set(q.kind, q);
    const thrownMsg = thrown ? String(thrown.message ?? thrown) : "";
    if (s.rateLimit || (thrown && isUsageLimitText(thrownMsg))) {
      const msg = s.rateLimit?.message ?? thrownMsg;
      throw new RateLimited(`Claude の利用枠・レート制限に達しました: ${msg.slice(0, 200)}`, s.rateLimit?.resetsAt);
    }
    if (req.signal?.aborted) throw thrown ?? new Error("中断されました");
    if (!s.violations.length && !s.success) {
      if (s.error) throw new Error(`claude-code の実行に失敗: ${s.error}`);
      if (thrown && !s.text) throw new Error(`claude-code の実行に失敗: ${thrownMsg.slice(0, 300)}${stderr ? `\n${stderr.slice(-500)}` : ""}`);
    }
    const id = claudeModelId(model);
    const shadow = costUsd(id, s.usage.input, s.usage.output, s.usage.cached);
    return {
      text: s.text,
      usage: s.usage,
      usd: this.subscription ? 0 : (s.totalCostUsd ?? shadow),
      shadowUsd: shadow,
      model: id,
      runtime: this.id,
      violations: s.violations.length ? s.violations : undefined,
    };
  }
}
