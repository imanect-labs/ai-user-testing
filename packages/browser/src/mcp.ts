import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { BrowserAction, Expectation, Feeling } from "@aut/core";

/**
 * 委任方式（design §4.1.1 方式 B）と claude-code / opencode ランタイム向けの、ブラウザ操作 MCP サーバ（Streamable HTTP）。
 * ブラウザ・行動モデル・記録は本ツールの常駐プロセスに置いたまま、ツールだけを MCP で公開する。
 * エピソードごとにトークン付き URL（/mcp/<token>）を発行し、他のエピソードのブラウザには触れられないようにする。
 * ランタイムがループを持つ場合でも think-aloud を記録するため、すべてのツールで intent・expectation を必須にする。
 */

/** 各ツール呼び出しに付く思考の記録（StepDecision の行動以外の部分）。 */
export interface StepMeta {
  intent: string;
  expectation: string;
  assertions: Expectation[];
  feeling?: z.infer<typeof Feeling>;
  note?: string;
}

/** 1 エピソード分の操作先。リード側で BrowserSession と記録に結び付ける。 */
export interface BrowserMcpHandle {
  /** 観測（人間化したスナップショット全体を返す）。 */
  observe(opts: { with_screenshot?: boolean }, meta: StepMeta): Promise<string>;
  /** 操作（結果は差分か短い要約を返す）。 */
  act(action: BrowserAction, meta: StepMeta): Promise<string>;
}

export interface BrowserMcpServer {
  /** サーバの基底 URL（例 http://127.0.0.1:4870）。エピソードの URL は `${url}/mcp/<token>` */
  url: string;
  /** トークンに操作先を結び付け、エピソード用の URL を返す。 */
  register(token: string, handle: BrowserMcpHandle): string;
  /** 任意の道具を公開する（調査役など）。リクエストごとに build で McpServer を作る */
  registerServer(token: string, build: () => McpServer): string;
  unregister(token: string): void;
  close(): Promise<void>;
}

export interface BrowserMcpServerOptions {
  host?: string;
  /** 0 なら空きポート */
  port?: number;
}

/** 推測できないエピソード用トークン。 */
export function newEpisodeToken(): string {
  return randomBytes(24).toString("base64url");
}

const META_SHAPE = {
  intent: z.string().min(1).describe("今やろうとしていること（業務の言葉で）"),
  expectation: z.string().min(1).describe("この操作で何が起きると思うか（自由文）"),
  assertions: z.array(Expectation).max(3).optional().describe("検証できる形の期待（最大 3 件）。書けなければ省略"),
  feeling: Feeling.optional().describe("今の気持ち"),
  note: z.string().optional().describe("気づき・不満・欲しい機能（think-aloud）"),
};

interface ToolDef {
  name: BrowserAction["type"];
  description: string;
  shape: Record<string, z.ZodTypeAny>;
}

/** design §3.2 のツール（会社シミュレーション専用の ask_colleague・fallback は除く）。 */
export const BROWSER_MCP_TOOLS: readonly ToolDef[] = [
  { name: "observe", description: "画面を見る（人間化したアクセシビリティ・スナップショット）。", shape: { with_screenshot: z.boolean().optional().describe("スクリーンショットも見るか") } },
  { name: "click", description: "参照 ID の要素をクリックする。", shape: { ref: z.string().describe("observe で得た参照 ID") } },
  { name: "click_at", description: "座標をクリックする（canvas の UI 用）。", shape: { x: z.number(), y: z.number() } },
  {
    name: "type",
    description: "入力欄に文字を入力する。",
    shape: { ref: z.string(), text: z.string(), submit: z.boolean().optional().describe("入力後に Enter で送信するか") },
  },
  { name: "select", description: "ネイティブの <select> で値を選ぶ（独自コンボボックスは click で開いて選ぶ）。", shape: { ref: z.string(), value: z.string() } },
  { name: "check", description: "チェックボックスを切り替える。", shape: { ref: z.string() } },
  { name: "hover", description: "要素にマウスを乗せる（ホバーで初めて出る操作を探す）。", shape: { ref: z.string() } },
  { name: "drag", description: "要素を別の要素へドラッグ＆ドロップする。", shape: { from_ref: z.string(), to_ref: z.string() } },
  { name: "upload", description: "ファイルを添付する。file_id はシナリオが用意したファイル。", shape: { ref: z.string(), file_id: z.string() } },
  { name: "scroll", description: "画面をスクロールする。", shape: { direction: z.enum(["up", "down"]) } },
  { name: "press", description: "キーを押す（例 Enter, Escape, Tab）。", shape: { key: z.string() } },
  { name: "navigate", description: "リンク（参照 ID）かブックマーク名へ移動する。URL の直打ちはできない。", shape: { target: z.string() } },
  { name: "back", description: "ブラウザの「戻る」。", shape: {} },
  { name: "wait", description: "待つ（忍耐を消費する）。", shape: { seconds: z.number().min(0).max(60) } },
  { name: "give_up", description: "諦めて終了する。", shape: { reason: z.string() } },
  {
    name: "done",
    description: "目的を達成したとして終了する。claims には「やったこと」を具体的に書く。",
    shape: { summary: z.string(), claims: z.array(z.string()).optional().describe("やったことの主張（後で状態と突き合わせる）") },
  },
];

const META_KEYS = new Set(Object.keys(META_SHAPE));

function splitArgs(name: string, args: Record<string, unknown>): { action: BrowserAction; meta: StepMeta } {
  const fields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) if (!META_KEYS.has(k) && v !== undefined) fields[k] = v;
  const action = BrowserAction.parse({ type: name, ...fields });
  const meta: StepMeta = {
    intent: String(args.intent ?? ""),
    expectation: String(args.expectation ?? ""),
    assertions: (args.assertions as Expectation[] | undefined) ?? [],
  };
  if (args.feeling !== undefined) meta.feeling = args.feeling as StepMeta["feeling"];
  if (args.note !== undefined) meta.note = String(args.note);
  return { action, meta };
}

/** 1 エピソード分の McpServer を組み立てる（ステートレス運用なのでリクエストごとに作る）。 */
export function buildBrowserMcp(handle: BrowserMcpHandle): McpServer {
  const server = new McpServer({ name: "aut-browser", version: "0.1.0" }, { capabilities: { tools: {} } });
  for (const t of BROWSER_MCP_TOOLS) {
    const readOnly = t.name === "observe";
    server.registerTool(
      t.name,
      {
        description: t.description,
        inputSchema: z.object({ ...t.shape, ...META_SHAPE }),
        annotations: readOnly ? { readOnlyHint: true, openWorldHint: false } : { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      async (args: Record<string, unknown>) => {
        try {
          const { action, meta } = splitArgs(t.name, args);
          const text = action.type === "observe" ? await handle.observe({ with_screenshot: action.with_screenshot }, meta) : await handle.act(action, meta);
          return { content: [{ type: "text" as const, text }] };
        } catch (e) {
          return { isError: true, content: [{ type: "text" as const, text: `操作に失敗しました: ${(e as Error).message ?? String(e)}` }] };
        }
      },
    );
  }
  return server;
}

const TOKEN_PATH = /^\/mcp\/([A-Za-z0-9_-]{8,128})\/?$/;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 4 * 1024 * 1024) throw new Error("リクエストが大きすぎます");
    chunks.push(c as Buffer);
  }
  const s = Buffer.concat(chunks).toString("utf8");
  return s ? JSON.parse(s) : undefined;
}

/**
 * ブラウザ操作 MCP サーバを起動する。既定は 127.0.0.1 のみで待ち受け、Host ヘッダも検査する（DNS リバインディング対策）。
 * ステートレスな Streamable HTTP（POST のみ。GET の SSE ストリームは 405）で、トークンが未登録なら 404 を返す。
 */
export async function startBrowserMcpServer(opts: BrowserMcpServerOptions = {}): Promise<BrowserMcpServer> {
  const host = opts.host ?? "127.0.0.1";
  const handles = new Map<string, () => McpServer>();
  let allowedHosts: string[] = [];
  const server: Server = createServer((req, res) => {
    void handle(req, res).catch((e) => {
      if (!res.headersSent) sendJson(res, 500, { jsonrpc: "2.0", error: { code: -32603, message: String((e as Error).message ?? e) }, id: null });
      else res.end();
    });
  });
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? "").split("?")[0] ?? "";
    const m = path.match(TOKEN_PATH);
    const h = m?.[1] ? handles.get(m[1]) : undefined;
    if (!h) {
      sendJson(res, 404, { jsonrpc: "2.0", error: { code: -32001, message: "エピソードが見つかりません" }, id: null });
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST" });
      res.end();
      return;
    }
    let body: unknown;
    try {
      body = await readJson(req);
    } catch (e) {
      sendJson(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: `JSON を解釈できません: ${(e as Error).message}` }, id: null });
      return;
    }
    const mcp = h();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      enableDnsRebindingProtection: true,
      allowedHosts,
    });
    res.on("close", () => {
      void transport.close();
      void mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, host, () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : (opts.port ?? 0);
  const urlHost = host.includes(":") ? `[${host}]` : host;
  allowedHosts = [`${urlHost}:${port}`, `localhost:${port}`, `127.0.0.1:${port}`];
  const url = `http://${urlHost}:${port}`;
  const registerServer = (token: string, build: () => McpServer): string => {
    if (!TOKEN_PATH.test(`/mcp/${token}`)) throw new Error("トークンは 8〜128 文字の英数字・-・_ にしてください");
    if (handles.has(token)) throw new Error("同じトークンが既に登録されています");
    handles.set(token, build);
    return `${url}/mcp/${token}`;
  };
  return {
    url,
    register(token, h) {
      return registerServer(token, () => buildBrowserMcp(h));
    },
    registerServer,
    unregister(token) {
      handles.delete(token);
    },
    close: () =>
      new Promise<void>((resolve) => {
        handles.clear();
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
