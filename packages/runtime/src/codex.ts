import { mkdirSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createRequire } from "node:module";
import { Codex, type ThreadItem, type UserInput } from "@openai/codex-sdk";
import { expandHome } from "@aut/core";
import type { CompletionRequest, Runtime } from "./types.ts";
import { RateLimited } from "./types.ts";
import { schemaFor } from "./json.ts";
import { costUsd } from "./prices.ts";

export interface CodexRuntimeOptions {
  auth: "chatgpt" | "api_key";
  /** 本ツール専用の固定 CODEX_HOME（利用者に一度だけ `CODEX_HOME=… codex login` してもらう。design §4.1.1） */
  codexHome: string;
  /** テスト用: モック Responses API */
  baseUrl?: string;
  apiKey?: string;
  codexPath?: string;
  /** 委任方式で使う MCP サーバ（Streamable HTTP）の URL */
  mcpUrl?: string;
  extraEnv?: Record<string, string>;
}

/** アクター等に使う「ツールを除去した」設定（design §4.1.1。research/03 §4.2 で実測確認したキー）。 */
export function lockedDownConfig(mcpUrl?: string): Record<string, any> {
  const cfg: Record<string, any> = {
    approval_policy: "never",
    sandbox_mode: "read-only",
    web_search: "disabled",
    features: {
      shell_tool: false,
      unified_exec: false,
      view_image: false,
      goals: false,
      apps: false,
      sleep_tool: false,
      memories: false,
      remote_plugin: false,
    },
    agents: { enabled: false },
    skills: { include_instructions: false, bundled: { enabled: false } },
  };
  if (mcpUrl) {
    cfg.mcp_servers = {
      aut: { url: mcpUrl, required: true, default_tools_approval_mode: "approve", omit_tools_from: ["code_mode"], tool_timeout_sec: 60 },
    };
  }
  return cfg;
}

/**
 * 調査役（エージェント）用の設定。アクター用の設定に加えて、読み取り専用のシェル（製品のソースコードを読む）を許す。
 * サンドボックスは read-only・ネットワーク無し。コマンドには既定の環境変数（PATH・HOME など）だけを渡し、API キー等は見せない。
 */
export function agentConfig(mcpUrl: string): Record<string, any> {
  const cfg = lockedDownConfig(mcpUrl);
  cfg.features = { ...cfg.features, shell_tool: true };
  cfg.shell_environment_policy = { inherit: "core" };
  cfg.mcp_servers.aut.tool_timeout_sec = 120;
  return cfg;
}

/** 実行中に現れてはならない項目（ツール除去が効いていない兆候）。code mode 内の呼び出しは出ないので補助の監視。 */
export function forbiddenItems(items: ThreadItem[], opts: { allowCommands?: boolean } = {}): string[] {
  const v: string[] = [];
  for (const it of items) {
    if (it.type === "command_execution" && !opts.allowCommands) v.push(`command_execution: ${it.command}`);
    if (it.type === "file_change") v.push(`file_change: ${it.changes.map((c) => c.path).join(",")}`);
    if (it.type === "web_search") v.push(`web_search: ${it.query}`);
  }
  return v;
}

function resolveCodexPath(): string | undefined {
  try {
    const req = createRequire(import.meta.url);
    const pkg = req.resolve("@openai/codex/package.json");
    const bin = join(dirname(pkg), "bin", "codex.js");
    return existsSync(bin) ? bin : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Codex CLI ランタイム（当面の主ランタイム）。ループ方式 A（ハーネス主導）では、1 回の complete が
 * ツール無しの 1 ターン（`--output-schema`）になる。
 */
export class CodexRuntime implements Runtime {
  readonly id = "codex" as const;
  readonly subscription: boolean;
  private readonly codex: Codex;
  private readonly workdir: string;
  private readonly env: Record<string, string>;
  /** 調査役用（MCP の URL ごと） */
  private readonly agents = new Map<string, Codex>();

  constructor(private readonly opts: CodexRuntimeOptions) {
    this.subscription = opts.auth === "chatgpt";
    const home = expandHome(opts.codexHome);
    mkdirSync(home, { recursive: true });
    this.workdir = mkdtempSync(join(tmpdir(), "aut-codex-wd-")); // 空の作業ディレクトリ
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    env.CODEX_HOME = home;
    Object.assign(env, opts.extraEnv ?? {});
    this.env = env;
    this.codex = new Codex({
      codexPathOverride: opts.codexPath ?? resolveCodexPath(),
      baseUrl: opts.baseUrl,
      apiKey: opts.auth === "api_key" ? opts.apiKey ?? process.env.CODEX_API_KEY ?? process.env.OPENAI_API_KEY ?? "dummy" : undefined,
      config: lockedDownConfig(opts.mcpUrl),
      env,
    });
  }

  private agentCodex(mcpUrl: string): Codex {
    let c = this.agents.get(mcpUrl);
    if (!c) {
      c = new Codex({
        codexPathOverride: this.opts.codexPath ?? resolveCodexPath(),
        baseUrl: this.opts.baseUrl,
        apiKey: this.opts.auth === "api_key" ? this.opts.apiKey ?? process.env.CODEX_API_KEY ?? process.env.OPENAI_API_KEY ?? "dummy" : undefined,
        config: agentConfig(mcpUrl),
        env: this.env,
      });
      this.agents.set(mcpUrl, c);
    }
    return c;
  }

  async complete(req: CompletionRequest, model: string) {
    const agent = req.agent;
    const thread = (agent ? this.agentCodex(agent.mcpUrl) : this.codex).startThread({
      model,
      sandboxMode: "read-only",
      workingDirectory: agent?.workdir ?? this.workdir,
      skipGitRepoCheck: true,
      approvalPolicy: "never",
      webSearchMode: "disabled",
      networkAccessEnabled: false,
      // Codex の段階は minimal〜xhigh（max は無いので xhigh に寄せる）
      modelReasoningEffort: req.effort ? (req.effort === "max" ? "xhigh" : req.effort) : agent ? "medium" : "low",
    });
    const input: UserInput[] = [{ type: "text", text: `${req.system}\n\n---\n\n${req.prompt}` }];
    for (const img of req.images ?? []) input.push({ type: "local_image", path: img.path });
    let turn;
    try {
      turn = await thread.run(input, { outputSchema: req.schema ? strictify(schemaFor(req.schema)) : undefined, signal: req.signal });
    } catch (e) {
      const msg = String((e as Error).message ?? e);
      const m = msg.match(/usage limit.*?try again at ([^.\n]+)/i);
      if (m || /usage limit/i.test(msg)) throw new RateLimited(`Codex の利用枠に達しました: ${msg.slice(0, 200)}`, m?.[1]);
      throw e;
    }
    const u = turn.usage ?? { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, cache_write_input_tokens: 0 };
    const usage = { input: u.input_tokens, output: u.output_tokens, cached: u.cached_input_tokens };
    const shadow = costUsd(model, usage.input, usage.output, usage.cached);
    const violations = forbiddenItems(turn.items, { allowCommands: !!agent });
    return {
      text: turn.finalResponse,
      usage,
      usd: this.subscription ? 0 : shadow,
      shadowUsd: shadow,
      model,
      runtime: this.id,
      violations: violations.length ? violations : undefined,
    };
  }
}

/**
 * Codex の --output-schema は OpenAI の strict 構造化出力に渡るため、すべてのプロパティを required にし、
 * additionalProperties を false にする必要がある。任意のフィールドは null 許容にして required に入れる。
 */
export function strictify(schema: any): any {
  if (Array.isArray(schema)) return schema.map(strictify);
  if (!schema || typeof schema !== "object") return schema;
  const s: any = { ...schema };
  delete s.default;
  if (s.type === "object" && s.properties) {
    const req = new Set<string>(s.required ?? []);
    const props: Record<string, any> = {};
    for (const [k, v] of Object.entries<any>(s.properties)) {
      let pv = strictify(v);
      if (!req.has(k)) pv = { anyOf: [pv, { type: "null" }] };
      props[k] = pv;
    }
    s.properties = props;
    s.required = Object.keys(props);
    s.additionalProperties = false;
  }
  for (const k of ["items", "anyOf", "oneOf", "allOf"]) if (s[k]) s[k] = strictify(s[k]);
  if (s.oneOf) {
    s.anyOf = s.oneOf;
    delete s.oneOf;
  }
  return s;
}
