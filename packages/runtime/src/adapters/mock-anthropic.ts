import { createServer, type IncomingMessage, type Server } from "node:http";
import { gunzipSync } from "node:zlib";

/**
 * claude-code ランタイム用のモック Anthropic Messages API（ツール面の適合テスト。codex の mock-responses と同じ役割）。
 * `claude` CLI を `ANTHROPIC_BASE_URL` でここに向け、受け取ったリクエスト本文（tools 一覧を含む）を記録して
 * 台本の応答を SSE（message_start → content_block_* → message_delta → message_stop）で返す。費用ゼロ・認証不要。
 */
export interface MockAnthropicReply {
  text?: string;
  /** tool_use を返す（StructuredOutput や MCP ツール、禁止ツールの呼び出しの再現用） */
  toolUse?: { name: string; input: unknown };
  usage?: { input: number; output: number; cached?: number };
  /** HTTP エラーを返す（429 のレート制限など） */
  error?: { status: number; type: string; message: string };
}

export interface MockAnthropicServer {
  /** ANTHROPIC_BASE_URL に渡す値（/v1 を含まない） */
  url: string;
  /** /v1/messages に届いた本文（count_tokens 等は含まない） */
  requests: any[];
  /** 届いたすべてのパス（デバッグ用） */
  paths: string[];
  close(): Promise<void>;
}

export async function startMockAnthropic(reply: (body: any, n: number) => MockAnthropicReply): Promise<MockAnthropicServer> {
  const requests: any[] = [];
  const paths: string[] = [];
  const server: Server = createServer(async (req, res) => {
    const raw = await readBody(req);
    const path = (req.url ?? "").split("?")[0] ?? "";
    paths.push(`${req.method} ${path}`);
    let json: any = {};
    try {
      json = JSON.parse(raw.toString("utf8") || "{}");
    } catch {
      /* 本文なし・非 JSON は無視 */
    }
    if (req.method === "POST" && path.endsWith("/messages/count_tokens")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ input_tokens: Math.ceil(raw.length / 4) }));
      return;
    }
    if (req.method !== "POST" || !path.endsWith("/v1/messages")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "mock: not found" } }));
      return;
    }
    requests.push(json);
    const n = requests.length;
    const r = reply(json, n - 1);
    if (r.error) {
      res.writeHead(r.error.status, { "content-type": "application/json", ...(r.error.status === 429 ? { "retry-after": "3600" } : {}) });
      res.end(JSON.stringify({ type: "error", error: { type: r.error.type, message: r.error.message } }));
      return;
    }
    const u = r.usage ?? { input: 100, output: 10, cached: 0 };
    const model = String(json.model ?? "claude-mock");
    const blocks: any[] = [];
    if (r.text !== undefined) blocks.push({ type: "text", text: r.text });
    if (r.toolUse) blocks.push({ type: "tool_use", id: `toolu_mock_${n}`, name: r.toolUse.name, input: r.toolUse.input });
    if (blocks.length === 0) blocks.push({ type: "text", text: "" });
    const stopReason = r.toolUse ? "tool_use" : "end_turn";
    const usage = { input_tokens: u.input - (u.cached ?? 0), output_tokens: u.output, cache_read_input_tokens: u.cached ?? 0, cache_creation_input_tokens: 0 };
    const id = `msg_mock_${n}`;
    if (!json.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id, type: "message", role: "assistant", model, content: blocks, stop_reason: stopReason, stop_sequence: null, usage }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "request-id": `req_mock_${n}` });
    const send = (type: string, data: Record<string, unknown>) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send("message_start", {
      message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } },
    });
    blocks.forEach((b, index) => {
      if (b.type === "text") {
        send("content_block_start", { index, content_block: { type: "text", text: "" } });
        send("content_block_delta", { index, delta: { type: "text_delta", text: b.text } });
      } else {
        send("content_block_start", { index, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } });
        send("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input ?? {}) } });
      }
      send("content_block_stop", { index });
    });
    send("message_delta", { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: u.output } });
    send("message_stop", {});
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    paths,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  };
}

/** リクエスト本文の tools からツール名を取り出す（ツール面の適合テスト用）。 */
export function anthropicToolNames(body: any): string[] {
  return Array.isArray(body?.tools) ? body.tools.map((t: any) => String(t?.name ?? "")).filter(Boolean) : [];
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const buf = Buffer.concat(chunks);
  if (/gzip/i.test(String(req.headers["content-encoding"] ?? ""))) {
    try {
      return gunzipSync(buf);
    } catch {
      return buf;
    }
  }
  return buf;
}
