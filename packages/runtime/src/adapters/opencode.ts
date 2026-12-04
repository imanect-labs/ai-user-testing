import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { createOpencodeClient, type OpencodeClient, type AssistantMessage, type Message, type Part, type PermissionRuleset, type Config } from "@opencode-ai/sdk/v2/client";
import { createOpencodeServer } from "@opencode-ai/sdk/v2/server";
import type { CompletionRequest, Runtime, Usage } from "../types.ts";
import { RateLimited } from "../types.ts";
import { schemaFor } from "../json.ts";
import { costUsd } from "../prices.ts";

/**
 * opencode ランタイム（design §4.1 の表）。opencode サーバに HTTP で話す（`@opencode-ai/sdk` 1.19.x の `/v2` クライアント。
 * セッション作成時の permission ルールと、prompt の `format`（構造化出力）が v2 にしか無いため v2 を使う）。
 * `base_url` があれば既存のサーバにつなぎ、無ければ `opencode serve` を起動する（opencode が PATH に必要）。
 * 1 回の complete = 1 セッション（作成 → prompt → 削除）。組込みツールは permission と tools の両方で拒否する。
 */
export interface OpencodeRuntimeOptions {
  /** 既存の opencode サーバ（config.llm.runtimes.opencode.base_url） */
  baseUrl?: string;
  /** セッションの作業ディレクトリ（既定: 空の一時ディレクトリ） */
  directory?: string;
  /** 委任方式で使う MCP サーバ（Streamable HTTP）の URL */
  mcpUrl?: string;
  /** opencode serve の起動待ち（ms） */
  serverTimeoutMs?: number;
  /** イベント購読の接続待ち（ms。既定 2000） */
  eventWaitMs?: number;
  /** テスト用 */
  fetch?: typeof fetch;
}

/** メッセージとパートを ID で重ね合わせる（イベント・履歴・最終応答の統合用）。 */
export class MessageLog {
  private readonly msgs = new Map<string, { info?: Message; parts: Map<string, Part> }>();

  private entry(id: string) {
    let e = this.msgs.get(id);
    if (!e) this.msgs.set(id, (e = { parts: new Map() }));
    return e;
  }

  /** last=true なら末尾に移す（最終応答を最後のメッセージにする） */
  put(info: Message, parts: Part[], last = false): void {
    if (last) {
      const prev = this.msgs.get(info.id);
      this.msgs.delete(info.id);
      if (prev) this.msgs.set(info.id, prev);
    }
    const e = this.entry(info.id);
    e.info = info;
    for (const p of parts) e.parts.set(p.id, p);
  }

  putPart(p: Part): void {
    this.entry(p.messageID).parts.set(p.id, p);
  }

  merge(other: MessageLog): void {
    for (const m of other.list()) {
      if (m.info) this.put(m.info, m.parts);
      else for (const p of m.parts) this.putPart(p);
    }
  }

  /** info がまだ届いていないメッセージも、パートの検査のために info 無しで返す */
  list(): Array<{ info?: Message; parts: Part[] }> {
    return [...this.msgs.values()].map((e) => ({ info: e.info, parts: [...e.parts.values()] }));
  }
}

/** 本ツールの MCP サーバ名。opencode ではツールは `aut_<tool>` として見える。 */
export const OPENCODE_MCP_SERVER = "aut";
const STRUCTURED_OUTPUT_TOOL = "StructuredOutput";

/** 明示的に拒否する組込みツール（新旧の名前を含む。research/03 §5）。 */
export const OPENCODE_BUILTIN_TOOLS: readonly string[] = [
  "bash",
  "shell",
  "read",
  "edit",
  "write",
  "patch",
  "apply_patch",
  "multiedit",
  "glob",
  "grep",
  "list",
  "task",
  "subagent",
  "webfetch",
  "websearch",
  "codesearch",
  "todowrite",
  "todoread",
  "skill",
  "lsp",
  "question",
  "execute",
  "external_directory",
  "doom_loop",
];

/** セッションの permission ルール。後に書いたものが優先されるので、全拒否 → 許可の順に並べる。 */
export function opencodePermission(mcp: boolean): PermissionRuleset {
  const rules: PermissionRuleset = [{ permission: "*", pattern: "*", action: "deny" }];
  for (const t of OPENCODE_BUILTIN_TOOLS) rules.push({ permission: t, pattern: "*", action: "deny" });
  rules.push({ permission: STRUCTURED_OUTPUT_TOOL, pattern: "*", action: "allow" });
  if (mcp) rules.push({ permission: `${OPENCODE_MCP_SERVER}_*`, pattern: "*", action: "allow" });
  return rules;
}

/** prompt の tools（ツール名 → 有効か）。permission と同じく全拒否を先に置く。 */
export function opencodeTools(mcp: boolean): Record<string, boolean> {
  const tools: Record<string, boolean> = { "*": false };
  for (const t of OPENCODE_BUILTIN_TOOLS) tools[t] = false;
  tools[STRUCTURED_OUTPUT_TOOL] = true;
  if (mcp) tools[`${OPENCODE_MCP_SERVER}_*`] = true;
  return tools;
}

/** `opencode serve` に渡す設定（OPENCODE_CONFIG_CONTENT）。利用者の設定より強い全体の既定を与える。 */
export function opencodeServerConfig(mcpUrl?: string): Config {
  const deny: Record<string, "deny"> = {};
  for (const t of OPENCODE_BUILTIN_TOOLS) deny[t] = "deny";
  const cfg: Config = { share: "disabled", autoupdate: false, snapshot: false, permission: { ...deny } as Config["permission"] };
  if (mcpUrl) cfg.mcp = { [OPENCODE_MCP_SERVER]: { type: "remote", url: mcpUrl, enabled: true, oauth: false } };
  return cfg;
}

/** `provider/model`（例 `openrouter/anthropic/claude-haiku-5.5`）を分ける。provider 引数があればそれを優先する。 */
export function parseOpencodeModel(model: string, provider?: string): { providerID: string; modelID: string } {
  if (provider && !model.startsWith(`${provider}/`)) return { providerID: provider, modelID: model };
  const i = model.indexOf("/");
  if (i <= 0) throw new Error(`opencode のモデルは provider/model の形で指定してください: ${model}`);
  return { providerID: model.slice(0, i), modelID: model.slice(i + 1) };
}

function isAllowedOpencodeTool(name: string, mcp: boolean): boolean {
  return name === STRUCTURED_OUTPUT_TOOL || (mcp && name.startsWith(`${OPENCODE_MCP_SERVER}_`));
}

function isUsageLimitText(s: string): boolean {
  return /rate.?limit|\b429\b|usage limit|quota|too many requests/i.test(s);
}

export interface OpencodeScan {
  text: string;
  usage: Usage;
  cost: number;
  violations: string[];
}

/**
 * セッションの全メッセージから本文・トークン・費用・違反を取り出す。opencode はツール呼び出しのたびに
 * 次のステップを別の assistant メッセージにするので、prompt の応答（最後のメッセージ）だけでは違反と費用を取りこぼす。
 * 本文は最後の assistant メッセージから、トークン・費用・違反はすべての assistant メッセージから集める。
 */
export function scanOpencodeMessages(messages: Array<{ info?: Message; parts: Part[] }>, mcp: boolean): OpencodeScan {
  const violations: string[] = [];
  const usage: Usage = { input: 0, output: 0, cached: 0 };
  let cost = 0;
  let last: { info: AssistantMessage; parts: Part[] } | undefined;
  for (const m of messages) {
    for (const p of m.parts ?? []) {
      if (p.type === "tool" && !isAllowedOpencodeTool(p.tool, mcp)) violations.push(`tool: ${p.tool}`);
      if (p.type === "subtask") violations.push(`subtask: ${p.agent}`);
    }
    if (m.info?.role !== "assistant") continue;
    const info = m.info;
    last = { info, parts: m.parts ?? [] };
    const t = info.tokens;
    const cached = t?.cache?.read ?? 0;
    usage.input += (t?.input ?? 0) + cached + (t?.cache?.write ?? 0);
    usage.output += (t?.output ?? 0) + (t?.reasoning ?? 0);
    usage.cached += cached;
    cost += info.cost ?? 0;
  }
  const texts = (last?.parts ?? []).flatMap((p) => (p.type === "text" && !p.synthetic && !p.ignored ? [p.text] : []));
  const structured = last?.info.structured;
  const text = structured !== undefined && structured !== null ? JSON.stringify(structured) : texts.join("");
  return { text, usage, cost, violations: [...new Set(violations)] };
}

const MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

export class OpencodeRuntime implements Runtime {
  readonly id = "opencode" as const;
  /** opencode の費用はメッセージの cost（プロバイダの従量）をそのまま使う */
  readonly subscription = false;
  private readonly directory: string;
  private clientP?: Promise<OpencodeClient>;
  private server?: { url: string; close(): void };

  constructor(private readonly opts: OpencodeRuntimeOptions = {}) {
    this.directory = opts.directory ?? mkdtempSync(join(tmpdir(), "aut-opencode-wd-"));
  }

  private client(): Promise<OpencodeClient> {
    this.clientP ??= (async () => {
      let baseUrl = this.opts.baseUrl;
      if (!baseUrl) {
        this.server = await createOpencodeServer({ hostname: "127.0.0.1", port: 0, timeout: this.opts.serverTimeoutMs ?? 15_000, config: opencodeServerConfig(this.opts.mcpUrl) });
        baseUrl = this.server.url;
      }
      const client = createOpencodeClient({ baseUrl, directory: this.directory, ...(this.opts.fetch ? { fetch: this.opts.fetch } : {}) });
      if (this.opts.mcpUrl && this.opts.baseUrl) {
        // 既存サーバには設定で MCP を渡せないので、実行時に追加する
        await client.mcp.add({ directory: this.directory, name: OPENCODE_MCP_SERVER, config: { type: "remote", url: this.opts.mcpUrl, enabled: true, oauth: false } }, { throwOnError: true });
      }
      return client;
    })();
    this.clientP.catch(() => {
      this.clientP = undefined;
    });
    return this.clientP;
  }

  async complete(req: CompletionRequest, model: string, provider?: string) {
    if (req.agent) throw new Error(`調査役（道具を使うエージェント）は codex ランタイムでだけ動きます（この役割のランタイム: ${this.id}）`);
    const client = await this.client();
    const mcp = Boolean(this.opts.mcpUrl);
    const m = parseOpencodeModel(model, provider);
    const created = await client.session.create({ directory: this.directory, title: "aut", permission: opencodePermission(mcp) }, { signal: req.signal });
    const { data: session, error: createError, response: createRes } = created;
    if (createError || !session) throw new Error(`opencode のセッション作成に失敗（HTTP ${createRes?.status}）: ${JSON.stringify(createError ?? {}).slice(0, 300)}`);
    const sessionID = session.id;
    const watch = await this.watch(client, sessionID);
    try {
      const parts: Array<{ type: "text"; text: string } | { type: "file"; mime: string; url: string; filename?: string }> = [];
      for (const img of req.images ?? []) {
        const mime = MIME[extname(img.path).toLowerCase()] ?? "image/png";
        parts.push({ type: "file", mime, filename: img.path.split("/").pop(), url: `data:${mime};base64,${readFileSync(img.path).toString("base64")}` });
      }
      parts.push({ type: "text", text: req.prompt });
      const r = await client.session.prompt(
        {
          sessionID,
          directory: this.directory,
          model: m,
          system: req.system,
          tools: opencodeTools(mcp),
          parts,
          ...(req.schema ? { format: { type: "json_schema" as const, schema: schemaFor(req.schema) as any, retryCount: 1 } } : {}),
        },
        { signal: req.signal },
      );
      if (r.error || !r.data) {
        const status = r.response?.status;
        const msg = JSON.stringify(r.error ?? {}).slice(0, 300);
        if (status === 429 || isUsageLimitText(msg)) throw new RateLimited(`opencode のレート制限: ${msg}`, r.response?.headers.get("retry-after") ?? undefined);
        throw new Error(`opencode の prompt に失敗（HTTP ${status}）: ${msg}`);
      }
      const { info, parts: outParts } = r.data;
      // 途中のステップ（組込みツールの試行を含む）は、イベント → 履歴 → 最終応答の順に重ねて集める。
      // 1.19.5 では format: json_schema を付けたセッションの履歴取得が 400 になるため、イベントが主な情報源になる。
      await new Promise((r) => setTimeout(r, 50)); // 応答直前のイベントが届くのを少し待つ
      await watch.stop();
      const history = await client.session.messages({ sessionID, directory: this.directory }, { signal: req.signal }).catch(() => undefined);
      const merged = new MessageLog();
      merged.merge(watch.log);
      for (const h of history?.data ?? []) merged.put(h.info, h.parts);
      merged.put(info, outParts ?? [], true);
      const s = scanOpencodeMessages(merged.list(), mcp);
      const err = info.error;
      if (err) {
        const msg = String((err.data as any)?.message ?? err.name);
        if (err.name === "APIError" && ((err.data as any)?.statusCode === 429 || isUsageLimitText(msg))) throw new RateLimited(`opencode のレート制限: ${msg.slice(0, 200)}`);
        // 出力長超過・構造化出力の失敗は、本文があれば呼び出し側（Llm の再試行）に任せる
        const soft = err.name === "MessageOutputLengthError" || err.name === "StructuredOutputError";
        if (!(soft && s.text) && !s.violations.length) throw new Error(`opencode の応答がエラー: ${err.name}: ${msg.slice(0, 200)}`);
      }
      const shadow = costUsd(info.modelID || m.modelID, s.usage.input, s.usage.output, s.usage.cached);
      return {
        text: s.text,
        usage: s.usage,
        usd: s.cost,
        shadowUsd: s.cost > 0 ? s.cost : shadow,
        model: `${info.providerID || m.providerID}/${info.modelID || m.modelID}`,
        runtime: this.id,
        violations: s.violations.length ? s.violations : undefined,
      };
    } finally {
      await watch.stop();
      await client.session.delete({ sessionID, directory: this.directory }).catch(() => {});
    }
  }

  /**
   * セッションのイベント（message.updated / message.part.updated）を prompt の間だけ購読する（補助の監視）。
   * 接続できたこと（最初のイベント）を短く待ってから返す。購読できなくても生成は止めない。
   */
  private async watch(client: OpencodeClient, sessionID: string): Promise<{ log: MessageLog; stop(): Promise<void> }> {
    const ac = new AbortController();
    const log = new MessageLog();
    let ready: () => void = () => {};
    const connected = new Promise<void>((r) => (ready = r));
    const done = (async () => {
      try {
        const sub = await client.event.subscribe({ directory: this.directory }, { signal: ac.signal, sseMaxRetryAttempts: 1 });
        for await (const ev of sub.stream as AsyncIterable<any>) {
          ready();
          if (ev?.type === "message.updated" && ev.properties?.info?.sessionID === sessionID) log.put(ev.properties.info, []);
          else if (ev?.type === "message.part.updated" && ev.properties?.part?.sessionID === sessionID) log.putPart(ev.properties.part);
        }
      } catch {
        /* 中断・未対応のサーバは無視する */
      } finally {
        ready();
      }
    })();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([connected, new Promise<void>((r) => (timer = setTimeout(r, this.opts.eventWaitMs ?? 2000)))]);
    clearTimeout(timer);
    let stopped: Promise<void> | undefined;
    return {
      log,
      stop: () =>
        (stopped ??= (async () => {
          ac.abort();
          await done;
        })()),
    };
  }

  /** 起動した opencode serve を止める。 */
  close(): void {
    this.server?.close();
    this.server = undefined;
    this.clientP = undefined;
  }
}
