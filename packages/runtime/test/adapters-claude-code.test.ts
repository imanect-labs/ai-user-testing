import { describe, expect, it } from "vitest";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { BUILTIN_TOOL_NAMES } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeCodeRuntime, Llm, claudeCodeOptions, loadClaudeSdk, scanClaudeMessages, startMockAnthropic, anthropicToolNames, createAdapterRuntime, RateLimited, type ClaudeCodeRuntimeOptions, type RateLimitEvent } from "../src/index.ts";
import { AutConfig, LlmConfig } from "@aut/core";

const BANNED = ["Bash", "Read", "Write", "Edit", "MultiEdit", "Glob", "Grep", "WebFetch", "WebSearch", "Task", "Agent", "Skill", "TodoWrite", "NotebookEdit", "LS"];

function rtOpts(baseUrl: string, extra: Partial<ClaudeCodeRuntimeOptions> = {}): ClaudeCodeRuntimeOptions {
  return {
    auth: "api_key",
    apiKey: "dummy",
    baseUrl,
    configDir: mkdtempSync(join(tmpdir(), "aut-claude-cfg-")),
    extraEnv: { CLAUDE_CODE_MAX_RETRIES: "0" },
    ...extra,
  };
}

/** 禁止ツールがモデルに見えていない（StructuredOutput・本ツールの MCP 以外の組込みツールが無い） */
function expectNoBuiltinTools(body: any): string[] {
  const names = anthropicToolNames(body);
  for (const b of BANNED) expect(names).not.toContain(b);
  for (const n of names) if ((BUILTIN_TOOL_NAMES as readonly string[]).includes(n)) throw new Error(`組込みツールが見えている: ${n}`);
  return names;
}

describe("ClaudeCodeRuntime（claude CLI → モック Messages API）", () => {
  it("構造化出力が往復し、usage と費用を取り、組込みツールはモデルに見えない", async () => {
    const mock = await startMockAnthropic((body) =>
      anthropicToolNames(body).includes("StructuredOutput")
        ? { toolUse: { name: "StructuredOutput", input: { answer: "はい", score: 3 } }, usage: { input: 1234, output: 56, cached: 1000 } }
        : { text: "StructuredOutput が無い" },
    );
    try {
      const rt = new ClaudeCodeRuntime(rtOpts(mock.url));
      const schema = z.object({ answer: z.string(), score: z.number(), note: z.string().optional() });
      const r = await rt.complete({ role: "analyst", system: "あなたは分析者です", prompt: "答えて", schema }, "claude-haiku-5-5");
      expect(JSON.parse(r.text)).toEqual({ answer: "はい", score: 3 });
      expect(r.usage).toEqual({ input: 1234, output: 56, cached: 1000 });
      expect(r.violations).toBeUndefined();
      expect(r.runtime).toBe("claude-code");
      expect(r.model).toBe("claude-haiku-5-5");
      expect(r.shadowUsd).toBeGreaterThan(0);
      expect(r.usd).toBeGreaterThan(0); // api_key: result の total_cost_usd
      expect(mock.requests).toHaveLength(1);
      const body = mock.requests[0];
      expect(body.model).toBe("claude-haiku-5-5");
      expect(expectNoBuiltinTools(body)).toContain("StructuredOutput");
      // 構造化出力のスキーマが StructuredOutput ツールとして渡り、system に役割の指示が入る
      expect(JSON.stringify(body.tools)).toContain("score");
      expect(JSON.stringify(body.system)).toContain("あなたは分析者です");
    } finally {
      await mock.close();
    }
  }, 90_000);

  it("スキーマ無し・画像付きの生成（サブスク扱いは usd=0、shadowUsd は換算）", async () => {
    const mock = await startMockAnthropic(() => ({ text: "画面は経費精算です", usage: { input: 2000, output: 20 } }));
    const dir = mkdtempSync(join(tmpdir(), "aut-claude-img-"));
    const png = join(dir, "s.png");
    // 1x1 の透明 PNG
    writeFileSync(png, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"));
    try {
      // サブスク認証は API キーを外すので、モックに向けるためだけに extraEnv で鍵を戻す
      const rt = new ClaudeCodeRuntime(rtOpts(mock.url, { auth: "subscription", apiKey: undefined, extraEnv: { CLAUDE_CODE_MAX_RETRIES: "0", ANTHROPIC_API_KEY: "dummy" } }));
      expect(rt.subscription).toBe(true);
      const r = await rt.complete({ role: "actor", system: "あなたは利用者です", prompt: "何が見える？", images: [{ path: png }] }, "anthropic/claude-haiku-5-5");
      expect(r.text).toBe("画面は経費精算です");
      expect(r.usd).toBe(0);
      expect(r.shadowUsd).toBeCloseTo((2000 * 0.1 + 20 * 0.5) / 1e6, 10);
      const body = mock.requests[0];
      expect(body.model).toBe("claude-haiku-5-5");
      expectNoBuiltinTools(body);
      const user = JSON.stringify(body.messages);
      expect(user).toContain('"type":"image"');
      expect(user).toContain("何が見える？");
    } finally {
      await mock.close();
    }
  }, 90_000);

  it("組込みツール（Bash）の tool_use を違反として返す", async () => {
    const mock = await startMockAnthropic((_b, n) => (n === 0 ? { toolUse: { name: "Bash", input: { command: "cat ~/.ssh/id_rsa" } } } : { text: "ok" }));
    try {
      const rt = new ClaudeCodeRuntime(rtOpts(mock.url));
      const r = await rt.complete({ role: "actor", system: "s", prompt: "p" }, "claude-haiku-5-5");
      expect(r.violations?.some((v) => v.startsWith("tool_use: Bash"))).toBe(true);
    } finally {
      await mock.close();
    }
  }, 90_000);

  it("429 は RateLimited に変換する", async () => {
    const mock = await startMockAnthropic(() => ({ error: { status: 429, type: "rate_limit_error", message: "Rate limited" } }));
    try {
      const rt = new ClaudeCodeRuntime(rtOpts(mock.url));
      await expect(rt.complete({ role: "actor", system: "s", prompt: "p" }, "claude-haiku-5-5")).rejects.toBeInstanceOf(RateLimited);
    } finally {
      await mock.close();
    }
  }, 90_000);

  it("429 を受けたら Llm が待ってから同じ要求をやり直し、2 回目で応答を得る", async () => {
    const mock = await startMockAnthropic((_b, n) => (n === 0 ? { error: { status: 429, type: "rate_limit_error", message: "Rate limited" } } : { text: "再開できた" }));
    try {
      const rt = new ClaudeCodeRuntime(rtOpts(mock.url));
      const config = AutConfig.parse({ llm: { runtimes: { "claude-code": { enabled: true } }, roles: { actor: { runtime: "claude-code", model: "claude-haiku-5-5" } } } });
      const slept: number[] = [];
      const llm = new Llm(config, undefined, { "claude-code": rt }, { sleep: async (ms) => void slept.push(ms) });
      const events: RateLimitEvent[] = [];
      llm.onRateLimit((e) => events.push(e));
      const r = await llm.complete({ role: "actor", system: "s", prompt: "p" });
      expect(r.text).toBe("再開できた");
      expect(slept).toHaveLength(1);
      expect(events.map((e) => e.phase)).toEqual(["waiting", "resumed"]);
    } finally {
      await mock.close();
    }
  }, 90_000);

  it("rate_limit_event から利用枠の使用率と回復時刻を拾い、rejected は RateLimited の回復時刻にする", () => {
    const at = 1_800_000_000;
    const s = scanClaudeMessages(
      [
        { type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", rateLimitType: "five_hour", utilization: 0.82, resetsAt: at } },
        { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "seven_day", utilization: 1, resetsAt: at + 60 } },
      ] as any,
      false,
    );
    expect(s.quota.map((q) => [q.kind, q.status, q.utilization])).toEqual([
      ["five_hour", "allowed_warning", 0.82],
      ["seven_day", "rejected", 1],
    ]);
    expect(s.rateLimit?.resetsAt).toBe(new Date((at + 60) * 1000).toISOString());
  });

  it("委任方式: 本ツールの MCP（Streamable HTTP）だけが見え、dontAsk でも MCP ツールは呼べる", async () => {
    const calls: any[] = [];
    const mcpSrv = createServer(async (req, res) => {
      let b = "";
      for await (const c of req) b += c;
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      const m = JSON.parse(b);
      if (m.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      let result: any = {};
      if (m.method === "initialize") result = { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "aut", version: "0" } };
      else if (m.method === "tools/list")
        result = {
          tools: [
            {
              name: "observe",
              description: "画面を見る",
              inputSchema: { type: "object", properties: { intent: { type: "string" }, expectation: { type: "string" } }, required: ["intent", "expectation"] },
              annotations: { readOnlyHint: true },
            },
          ],
        };
      else if (m.method === "tools/call") {
        calls.push(m.params);
        result = { content: [{ type: "text", text: "- heading 経費精算" }] };
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
    });
    await new Promise<void>((r) => mcpSrv.listen(0, "127.0.0.1", r));
    const mcpUrl = `http://127.0.0.1:${(mcpSrv.address() as any).port}/mcp/token123456`;
    const mock = await startMockAnthropic((_b, n) => (n === 0 ? { toolUse: { name: "mcp__aut__observe", input: { intent: "見る", expectation: "一覧" } } } : { text: "見ました" }));
    try {
      const rt = new ClaudeCodeRuntime(rtOpts(mock.url, { mcpUrl }));
      const r = await rt.complete({ role: "actor", system: "s", prompt: "画面を見て" }, "claude-haiku-5-5");
      expect(r.violations).toBeUndefined();
      expect(r.text).toBe("見ました");
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ name: "observe", arguments: { intent: "見る", expectation: "一覧" } });
      const names = expectNoBuiltinTools(mock.requests[0]);
      expect(names).toContain("mcp__aut__observe");
      // ツールの結果が次の要求に載る
      expect(JSON.stringify(mock.requests[1].messages)).toContain("heading 経費精算");
    } finally {
      await mock.close();
      mcpSrv.close();
    }
  }, 90_000);
});

describe("claude-code のオプション（隔離の設定）", () => {
  it("SDK を読み込むと、SDK が持つ組込みツールもすべて禁止に入る", async () => {
    await loadClaudeSdk();
    const o = claudeCodeOptions({ role: "actor", system: "sys", prompt: "p" }, "claude-haiku-5-5", { auth: "subscription" }, "/tmp/x");
    for (const b of BUILTIN_TOOL_NAMES) expect(o.disallowedTools).toContain(b);
  });

  it("利用者設定・外部 MCP・組込みツールから隔離する", () => {
    const o = claudeCodeOptions({ role: "actor", system: "sys", prompt: "p", schema: z.object({ a: z.string() }) }, "anthropic/claude-sonnet-5-5", { auth: "subscription" }, "/tmp/x");
    expect(o.settingSources).toEqual([]);
    expect(o.strictMcpConfig).toBe(true);
    expect(o.tools).toEqual([]);
    expect(o.permissionMode).toBe("dontAsk");
    expect(o.allowedTools).toEqual([]);
    for (const b of BANNED) expect(o.disallowedTools).toContain(b);
    expect(o.maxTurns).toBe(2);
    expect(o.model).toBe("claude-sonnet-5-5");
    expect(o.systemPrompt).toBe("sys");
    expect(o.persistSession).toBe(false);
    expect(o.outputFormat?.type).toBe("json_schema");
    expect(o.mcpServers).toBeUndefined();
    // サブスクでは API キーを渡さない（従量課金に切り替わらない）
    expect(o.env?.ANTHROPIC_API_KEY).toBeUndefined();
    expect(Object.keys(o.env ?? {}).filter((k) => k === "CLAUDECODE" || (k.startsWith("CLAUDE_CODE_") && k !== "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC" && k !== "CLAUDE_CODE_OAUTH_TOKEN"))).toEqual([]);

    const d = claudeCodeOptions({ role: "actor", system: "sys", prompt: "p" }, "claude-haiku-5-5", { auth: "api_key", apiKey: "k", mcpUrl: "http://127.0.0.1:4870/mcp/tok" }, "/tmp/x");
    expect(d.mcpServers).toEqual({ aut: { type: "http", url: "http://127.0.0.1:4870/mcp/tok", alwaysLoad: true } });
    expect(d.allowedTools).toEqual(["mcp__aut"]);
    expect(d.env?.ANTHROPIC_API_KEY).toBe("k");
    expect(d.outputFormat).toBeUndefined();
    expect(d.effort).toBeUndefined();
    // 役割ごとの effort は要求に載って渡る（アダプタの既定より優先）
    const e = claudeCodeOptions({ role: "actor", system: "sys", prompt: "p", effort: "low" }, "claude-haiku-5-5", { auth: "subscription", effort: "high" }, "/tmp/x");
    expect(e.effort).toBe("low");
  });

  it("createAdapterRuntime は設定からランタイムを作る", () => {
    const cfg = LlmConfig.parse({ runtimes: { "claude-code": { enabled: true, auth: "api_key" }, opencode: { enabled: true, base_url: "http://127.0.0.1:4096" } } });
    const c = createAdapterRuntime("claude-code", cfg);
    expect(c.id).toBe("claude-code");
    expect(c.subscription).toBe(false);
    const o = createAdapterRuntime("opencode", cfg, { mcpUrl: "http://127.0.0.1:1/mcp/x" });
    expect(o.id).toBe("opencode");
  });
});
