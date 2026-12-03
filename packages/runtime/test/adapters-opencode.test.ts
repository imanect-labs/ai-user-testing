import { describe, expect, it } from "vitest";
import { createServer, type Server, type ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { OpencodeRuntime, parseOpencodeModel, opencodeServerConfig, RateLimited, startMockAnthropic, anthropicToolNames } from "../src/index.ts";

interface Recorded {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string | string[] | undefined>;
  body: any;
}

type PromptReply = {
  status?: number;
  body: any;
  /** GET /session/{id}/message が返す履歴（省略時は 400。1.19.5 で format 付きのセッションがそうなる） */
  history?: any[];
  /** prompt の処理中に /event へ流すメッセージ（message.updated・message.part.updated） */
  events?: any[];
};

/** opencode サーバの最小限の偽物（このランタイムが使うエンドポイントだけ）。 */
async function startFakeOpencode(onPrompt: (body: any, n: number) => PromptReply) {
  const requests: Recorded[] = [];
  let prompts = 0;
  let history: any[] | undefined;
  const subscribers: ServerResponse[] = [];
  const emit = (type: string, properties: unknown) => {
    for (const s of subscribers) s.write(`data: ${JSON.stringify({ id: `evt_${Math.random()}`, type, properties })}\n\n`);
  };
  const server: Server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const u = new URL(req.url ?? "/", "http://x");
    const rec: Recorded = { method: req.method ?? "", path: u.pathname, query: Object.fromEntries(u.searchParams), headers: req.headers, body: raw ? JSON.parse(raw) : undefined };
    requests.push(rec);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "GET" && u.pathname === "/event") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      subscribers.push(res);
      res.write(`data: ${JSON.stringify({ id: "evt_0", type: "server.connected", properties: {} })}\n\n`);
      return;
    }
    if (req.method === "POST" && u.pathname === "/session") {
      json(200, { id: `ses_${requests.length}`, slug: "s", projectID: "p", directory: rec.query.directory ?? "", title: "aut", version: "1.19.5", time: { created: 0, updated: 0 } });
      return;
    }
    const m = u.pathname.match(/^\/session\/([^/]+)(\/message)?$/);
    if (m && req.method === "POST" && m[2]) {
      const r = onPrompt(rec.body, prompts++);
      history = r.history;
      for (const ev of r.events ?? []) {
        emit("message.updated", { sessionID: ev.info.sessionID, info: ev.info });
        for (const part of ev.parts ?? []) emit("message.part.updated", { sessionID: ev.info.sessionID, part, time: 0 });
      }
      json(r.status ?? 200, r.body);
      return;
    }
    if (m && req.method === "GET" && m[2]) {
      if (history) json(200, history);
      else json(400, { name: "BadRequest", data: { message: "Expected OutputFormatJsonSchema" } });
      return;
    }
    if (m && req.method === "DELETE" && !m[2]) {
      json(200, true);
      return;
    }
    if (req.method === "POST" && u.pathname === "/mcp") {
      json(200, { aut: { status: "connected" } });
      return;
    }
    json(404, { name: "NotFoundError", data: { message: `fake: ${req.method} ${u.pathname}` } });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as any).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    subscribers,
    close: () =>
      new Promise<void>((r) => {
        for (const s of subscribers) s.end();
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

function assistant(sessionID: string, extra: Record<string, unknown> = {}) {
  return {
    id: "msg_a",
    sessionID,
    role: "assistant",
    time: { created: 0, completed: 1 },
    parentID: "msg_u",
    modelID: "anthropic/claude-haiku-5.5",
    providerID: "openrouter",
    mode: "build",
    agent: "build",
    path: { cwd: "/tmp", root: "/tmp" },
    cost: 0.0123,
    tokens: { input: 234, output: 40, reasoning: 16, cache: { read: 1000, write: 0 } },
    finish: "stop",
    ...extra,
  };
}

let partSeq = 0;
const textPart = (text: string) => ({ id: `prt_text_${++partSeq}`, sessionID: "s", messageID: "msg_a", type: "text", text });

describe("OpencodeRuntime（偽の opencode サーバ）", () => {
  it("ツールを拒否したセッションで prompt し、構造化出力・cost・tokens を読む", async () => {
    const fake = await startFakeOpencode(() => ({ body: { info: assistant("ses_1", { structured: { answer: "はい", score: 3 } }), parts: [textPart("（構造化出力）")] } }));
    try {
      const rt = new OpencodeRuntime({ baseUrl: fake.url, directory: "/tmp/aut-oc" });
      const schema = z.object({ answer: z.string(), score: z.number() });
      const r = await rt.complete({ role: "analyst", system: "あなたは分析者です", prompt: "答えて", schema }, "openrouter/anthropic/claude-haiku-5.5");
      expect(JSON.parse(r.text)).toEqual({ answer: "はい", score: 3 });
      expect(r.usage).toEqual({ input: 1234, output: 56, cached: 1000 });
      expect(r.usd).toBeCloseTo(0.0123, 10);
      expect(r.shadowUsd).toBeCloseTo(0.0123, 10);
      expect(r.model).toBe("openrouter/anthropic/claude-haiku-5.5");
      expect(r.runtime).toBe("opencode");
      expect(r.violations).toBeUndefined();

      const create = fake.requests.find((q) => q.method === "POST" && q.path === "/session");
      expect(create?.query.directory).toBe("/tmp/aut-oc");
      const perm = create?.body.permission as { permission: string; pattern: string; action: string }[];
      expect(perm[0]).toEqual({ permission: "*", pattern: "*", action: "deny" });
      for (const t of ["bash", "edit", "write", "read", "webfetch", "websearch", "task", "skill", "execute"]) expect(perm).toContainEqual({ permission: t, pattern: "*", action: "deny" });
      expect(perm.some((p) => p.action === "allow" && p.permission.startsWith("aut_"))).toBe(false);

      const prompt = fake.requests.find((q) => q.path.endsWith("/message"));
      expect(prompt?.path).toBe("/session/ses_1/message");
      expect(prompt?.body.model).toEqual({ providerID: "openrouter", modelID: "anthropic/claude-haiku-5.5" });
      expect(prompt?.body.system).toBe("あなたは分析者です");
      expect(prompt?.body.parts).toEqual([{ type: "text", text: "答えて" }]);
      expect(prompt?.body.tools["*"]).toBe(false);
      for (const t of ["bash", "edit", "write", "read", "webfetch", "websearch", "task"]) expect(prompt?.body.tools[t]).toBe(false);
      expect(prompt?.body.format.type).toBe("json_schema");
      expect(JSON.stringify(prompt?.body.format.schema)).toContain("score");
      // 1 回ごとにセッションを消す
      expect(fake.requests.some((q) => q.method === "DELETE" && q.path === "/session/ses_1")).toBe(true);
    } finally {
      await fake.close();
    }
  });

  it("スキーマ無しは本文を連結し、cost=0 なら価格表で shadowUsd を換算する", async () => {
    const fake = await startFakeOpencode(() => ({ body: { info: assistant("ses_1", { cost: 0, modelID: "claude-haiku-5-5", providerID: "anthropic" }), parts: [textPart("画面は"), textPart("経費精算です")] } }));
    try {
      const rt = new OpencodeRuntime({ baseUrl: fake.url });
      const r = await rt.complete({ role: "actor", system: "s", prompt: "p" }, "claude-haiku-5-5", "anthropic");
      expect(r.text).toBe("画面は経費精算です");
      expect(r.usd).toBe(0);
      expect(r.shadowUsd).toBeCloseTo((234 * 0.1 + 1000 * 0.01 + 56 * 0.5) / 1e6, 10);
      const prompt = fake.requests.find((q) => q.path.endsWith("/message"));
      expect(prompt?.body.model).toEqual({ providerID: "anthropic", modelID: "claude-haiku-5-5" });
      expect(prompt?.body.format).toBeUndefined();
    } finally {
      await fake.close();
    }
  });

  it("組込みツールの実行（tool パート）を違反として返す", async () => {
    const fake = await startFakeOpencode(() => ({
      body: {
        info: assistant("ses_1"),
        parts: [{ id: "prt_t", sessionID: "s", messageID: "msg_a", type: "tool", callID: "c1", tool: "bash", state: { status: "error", input: { command: "ls" }, error: "denied", time: { start: 0, end: 1 } } }, textPart("ok")],
      },
    }));
    try {
      const rt = new OpencodeRuntime({ baseUrl: fake.url });
      const r = await rt.complete({ role: "actor", system: "s", prompt: "p" }, "openrouter/x");
      expect(r.violations).toEqual(["tool: bash"]);
    } finally {
      await fake.close();
    }
  });

  it("途中のステップの組込みツール実行も、セッション履歴から違反として拾い、費用を合算する", async () => {
    const step1 = { info: assistant("ses_1", { id: "msg_1", cost: 0.001 }), parts: [{ id: "prt_t", sessionID: "s", messageID: "msg_1", type: "tool", callID: "c1", tool: "webfetch", state: { status: "error", input: {}, error: "denied", time: { start: 0, end: 1 } } }] };
    const final = { info: assistant("ses_1", { id: "msg_2", cost: 0.002 }), parts: [textPart("答えです")] };
    const user = { info: { id: "msg_u", sessionID: "ses_1", role: "user", time: { created: 0 }, agent: "build", model: { providerID: "openrouter", modelID: "x" } }, parts: [textPart("p")] };
    const fake = await startFakeOpencode(() => ({ body: final, history: [user, step1, final] }));
    try {
      const rt = new OpencodeRuntime({ baseUrl: fake.url });
      const r = await rt.complete({ role: "actor", system: "s", prompt: "p" }, "openrouter/x");
      expect(r.text).toBe("答えです");
      expect(r.violations).toEqual(["tool: webfetch"]);
      expect(r.usd).toBeCloseTo(0.003, 10);
      expect(r.usage).toEqual({ input: 2468, output: 112, cached: 2000 });
    } finally {
      await fake.close();
    }
  });

  it("履歴が取れなくても（format 付き）、イベントから途中ステップの違反と費用を拾う", async () => {
    const step1 = { info: assistant("ses_1", { id: "msg_1", cost: 0.001 }), parts: [{ id: "prt_b", sessionID: "ses_1", messageID: "msg_1", type: "tool", callID: "c1", tool: "bash", state: { status: "error", input: { command: "ls" }, error: "denied", time: { start: 0, end: 1 } } }] };
    const final = { info: assistant("ses_1", { id: "msg_2", cost: 0.002, structured: { answer: "はい" } }), parts: [] };
    const fake = await startFakeOpencode(() => ({ body: final, events: [step1, final] }));
    try {
      const rt = new OpencodeRuntime({ baseUrl: fake.url });
      const r = await rt.complete({ role: "actor", system: "s", prompt: "p", schema: z.object({ answer: z.string() }) }, "openrouter/x");
      expect(JSON.parse(r.text)).toEqual({ answer: "はい" });
      expect(r.violations).toEqual(["tool: bash"]);
      expect(r.usd).toBeCloseTo(0.003, 10);
      // 購読は prompt の後に閉じる
      expect(fake.requests.some((q) => q.path === "/event" && q.query.directory)).toBe(true);
    } finally {
      await fake.close();
    }
  });

  it("HTTP 429・API エラー 429 は RateLimited", async () => {
    const fake = await startFakeOpencode((_b, n) =>
      n === 0
        ? { status: 429, body: { name: "APIError", data: { message: "Too Many Requests", isRetryable: true } } }
        : { body: { info: assistant("ses_x", { error: { name: "APIError", data: { message: "rate limited", statusCode: 429, isRetryable: true } } }), parts: [] } },
    );
    try {
      const rt = new OpencodeRuntime({ baseUrl: fake.url });
      await expect(rt.complete({ role: "actor", system: "s", prompt: "p" }, "openrouter/x")).rejects.toBeInstanceOf(RateLimited);
      await expect(rt.complete({ role: "actor", system: "s", prompt: "p" }, "openrouter/x")).rejects.toBeInstanceOf(RateLimited);
    } finally {
      await fake.close();
    }
  });

  it("委任方式: 既存サーバに MCP を追加し、aut_* だけ許可する", async () => {
    const fake = await startFakeOpencode(() => ({
      body: {
        info: assistant("ses_1"),
        parts: [{ id: "prt_t", sessionID: "s", messageID: "msg_a", type: "tool", callID: "c1", tool: "aut_observe", state: { status: "completed", input: {}, output: "x", title: "", metadata: {}, time: { start: 0, end: 1 } } }, textPart("見ました")],
      },
    }));
    try {
      const rt = new OpencodeRuntime({ baseUrl: fake.url, mcpUrl: "http://127.0.0.1:4870/mcp/tok" });
      const r = await rt.complete({ role: "actor", system: "s", prompt: "p" }, "openrouter/x");
      expect(r.violations).toBeUndefined();
      expect(r.text).toBe("見ました");
      const add = fake.requests.find((q) => q.path === "/mcp");
      expect(add?.body).toEqual({ name: "aut", config: { type: "remote", url: "http://127.0.0.1:4870/mcp/tok", enabled: true, oauth: false } });
      const create = fake.requests.find((q) => q.method === "POST" && q.path === "/session");
      const perm = create?.body.permission as any[];
      expect(perm.at(-1)).toEqual({ permission: "aut_*", pattern: "*", action: "allow" });
      const prompt = fake.requests.find((q) => q.path.endsWith("/message"));
      expect(prompt?.body.tools["aut_*"]).toBe(true);
      expect(prompt?.body.tools.bash).toBe(false);
      // 2 回目は MCP を追加し直さない
      await rt.complete({ role: "actor", system: "s", prompt: "p" }, "openrouter/x");
      expect(fake.requests.filter((q) => q.path === "/mcp")).toHaveLength(1);
    } finally {
      await fake.close();
    }
  });

  it("モデル名の分解と serve 用の設定", () => {
    expect(parseOpencodeModel("opencode-go/kimi-k3")).toEqual({ providerID: "opencode-go", modelID: "kimi-k3" });
    expect(parseOpencodeModel("gpt-6-luna", "openai")).toEqual({ providerID: "openai", modelID: "gpt-6-luna" });
    expect(() => parseOpencodeModel("gpt-6-luna")).toThrow();
    const cfg = opencodeServerConfig("http://127.0.0.1:1/mcp/t");
    expect((cfg.permission as any).bash).toBe("deny");
    expect((cfg.permission as any).webfetch).toBe("deny");
    expect(cfg.mcp?.aut).toEqual({ type: "remote", url: "http://127.0.0.1:1/mcp/t", enabled: true, oauth: false });
    expect(cfg.share).toBe("disabled");
  });
});

/**
 * ツール面の適合テスト（opencode の版を上げたときに回す）。実物の `opencode serve` を隔離した HOME で起動し、
 * anthropic プロバイダをモック Messages API に向けて、モデルに見えるツール一覧と違反検知を確かめる。
 * 例: `AUT_OPENCODE_BIN=$(npm root)/.bin/opencode pnpm vitest run packages/runtime/test/adapters-opencode.test.ts`
 */
describe.skipIf(!process.env.AUT_OPENCODE_BIN)("OpencodeRuntime（実物の opencode serve → モック Messages API）", () => {
  it("構造化出力では StructuredOutput だけが見え、組込みツールの呼び出しは違反になる", async () => {
    const mock = await startMockAnthropic((body, n) => {
      const names = anthropicToolNames(body);
      if (n === 0) return { toolUse: { name: "bash", input: { command: "ls", description: "x" } }, usage: { input: 100, output: 10 } };
      if (names.includes("StructuredOutput")) return { toolUse: { name: "StructuredOutput", input: { answer: "はい" } }, usage: { input: 1234, output: 56, cached: 1000 } };
      return { text: '{"answer":"はい"}' };
    });
    const home = mkdtempSync(join(tmpdir(), "aut-oc-home-"));
    const cfg = { ...opencodeServerConfig(), provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "dummy" } } } };
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(CLAUDE|ANTHROPIC|CCR_|OPENCODE)/.test(k)) env[k] = v;
    Object.assign(env, { HOME: home, XDG_CONFIG_HOME: join(home, "c"), XDG_DATA_HOME: join(home, "d"), XDG_CACHE_HOME: join(home, "k"), XDG_STATE_HOME: join(home, "s"), OPENCODE_CONFIG_CONTENT: JSON.stringify(cfg) });
    const proc = spawn(process.env.AUT_OPENCODE_BIN!, ["serve", "--hostname=127.0.0.1", "--port=0"], { env });
    try {
      let out = "";
      const url = await new Promise<string>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`opencode serve が起動しない: ${out}`)), 60_000);
        proc.stdout.on("data", (c) => {
          out += c;
          const m = out.match(/listening on (http:\/\/\S+)/);
          if (m?.[1]) {
            clearTimeout(t);
            resolve(m[1]);
          }
        });
        proc.stderr.on("data", (c) => (out += c));
        proc.on("exit", (c) => reject(new Error(`opencode serve が終了 (${c}): ${out}`)));
      });
      const rt = new OpencodeRuntime({ baseUrl: url });
      const r = await rt.complete({ role: "analyst", system: "あなたは分析者です", prompt: "答えて", schema: z.object({ answer: z.string() }) }, "anthropic/claude-haiku-5-5");
      expect(r.violations).toEqual(["tool: bash"]);
      expect(JSON.parse(r.text)).toEqual({ answer: "はい" });
      for (const body of mock.requests) expect(anthropicToolNames(body)).toEqual(["StructuredOutput"]);
      expect(JSON.stringify(mock.requests[0].system)).toContain("あなたは分析者です");
      expect(r.usage.input).toBe(1334);
    } finally {
      proc.kill();
      await mock.close();
    }
  }, 120_000);
});
