import { createServer, type IncomingMessage, type Server } from "node:http";

/**
 * Codex 用のモック Responses API（verification-strategy §3.1 のツール面の適合テスト）。
 * 受け取ったリクエスト本文（ツール一覧を含む）を記録し、台本の応答を SSE で返す。費用ゼロ・認証不要。
 */
export interface MockReply {
  text?: string;
  /** function_call を返す（MCP ツール呼び出しの検証用） */
  functionCall?: { name: string; arguments: string };
  usage?: { input: number; output: number; cached?: number };
}

export interface MockResponsesServer {
  url: string; // .../v1
  requests: any[];
  close(): Promise<void>;
}

export async function startMockResponses(reply: (body: any, n: number) => MockReply): Promise<MockResponsesServer> {
  const requests: any[] = [];
  const server: Server = createServer(async (req, res) => {
    const body = await readBody(req);
    if (req.method === "GET" && req.url?.includes("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [], models: [] }));
      return;
    }
    if (req.method !== "POST" || !req.url?.includes("/responses")) {
      res.writeHead(404);
      res.end();
      return;
    }
    let json: any = {};
    try {
      json = JSON.parse(body || "{}");
    } catch {
      /* ignore */
    }
    requests.push(json);
    const r = reply(json, requests.length - 1);
    const id = `resp_${requests.length}`;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const send = (type: string, data: Record<string, unknown>) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send("response.created", { response: { id } });
    if (r.functionCall) {
      send("response.output_item.done", {
        item: { type: "function_call", id: `fc_${requests.length}`, call_id: `call_${requests.length}`, name: r.functionCall.name, arguments: r.functionCall.arguments },
      });
    } else {
      send("response.output_item.done", {
        item: { type: "message", role: "assistant", id: `msg_${requests.length}`, content: [{ type: "output_text", text: r.text ?? "" }] },
      });
    }
    const u = r.usage ?? { input: 100, output: 10, cached: 0 };
    send("response.completed", {
      response: {
        id,
        usage: {
          input_tokens: u.input,
          input_tokens_details: { cached_tokens: u.cached ?? 0 },
          output_tokens: u.output,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: u.input + u.output,
        },
      },
    });
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

/** リクエスト本文からモデルに見えるツール名を列挙する（code mode の下に入ったものも含めて文字列検索で拾う）。 */
export function visibleToolNames(body: any): string[] {
  const names = new Set<string>();
  for (const t of body?.tools ?? []) {
    if (t.name) names.add(t.name);
    if (t.function?.name) names.add(t.function.name);
  }
  return [...names];
}
