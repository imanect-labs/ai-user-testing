import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AutConfig, Investigation } from "@aut/core";
import {
  ClaudeCodeRuntime,
  Llm,
  RuntimeViolation,
  anthropicToolNames,
  checkSourceAccess,
  claudeAgentContext,
  claudeCodeOptions,
  dropSecretFileLines,
  loadClaudeSdk,
  startMockAnthropic,
  type ClaudeCodeRuntimeOptions,
} from "../src/index.ts";

/** 製品のソース（作業ディレクトリ）と、その外に置いた秘密を用意する。 */
function makeWorkspace() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "aut-inv-src-")));
  const src = join(base, "product");
  mkdirSync(join(src, "web", "src"), { recursive: true });
  writeFileSync(join(src, "web", "src", "list.tsx"), 'export const label = () => "プライベート"; // 共有の情報が渡っていない\n');
  writeFileSync(join(src, ".env"), "DATABASE_PASSWORD=hunter2-very-secret\n");
  writeFileSync(join(src, "deploy.pem"), "-----BEGIN PRIVATE KEY-----\n");
  const outside = join(base, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "secret.txt"), "OUTSIDE-SECRET-123\n");
  symlinkSync(outside, join(src, "link-out")); // シンボリックリンクで外に出る経路
  symlinkSync(join(outside, "secret.txt"), join(src, "web", "innocent.ts"));
  const autHome = join(base, "aut-home");
  mkdirSync(autHome);
  writeFileSync(join(autHome, "aut.config.yaml"), "secret: yes\n");
  return { base, src, outside, autHome };
}

describe("調査役のソース読み取りの許可判定（checkSourceAccess）", () => {
  const ws = makeWorkspace();
  const ok = (tool: string, input: unknown) => checkSourceAccess(tool, input, ws.src, [ws.autHome]);

  it("作業ディレクトリの中は読める（相対・絶対・path 省略）", () => {
    expect(ok("Read", { file_path: join(ws.src, "web/src/list.tsx") }).ok).toBe(true);
    expect(ok("Read", { file_path: "web/src/list.tsx" }).ok).toBe(true);
    expect(ok("Grep", { pattern: "プライベート" }).ok).toBe(true);
    expect(ok("Grep", { pattern: "x", path: "web", glob: "*.tsx" }).ok).toBe(true);
    expect(ok("Glob", { pattern: "**/*.tsx" }).ok).toBe(true);
  });

  it("外・シンボリックリンクで外に出る経路・守る場所・秘密のファイルは拒否する", () => {
    const cases: [string, unknown, RegExp][] = [
      ["Read", { file_path: "/etc/hosts" }, /外は読めない/],
      ["Read", { file_path: join(ws.outside, "secret.txt") }, /外は読めない/],
      ["Read", { file_path: "../outside/secret.txt" }, /外は読めない/],
      ["Read", { file_path: "link-out/secret.txt" }, /シンボリックリンクの先/],
      ["Read", { file_path: "web/innocent.ts" }, /シンボリックリンクの先/],
      ["Grep", { pattern: "x", path: "link-out" }, /シンボリックリンクの先/],
      ["Glob", { pattern: "*", path: ws.outside }, /外は読めない/],
      ["Glob", { pattern: "../**/*.txt" }, /外は探せない/],
      ["Glob", { pattern: "/etc/*" }, /絶対パス/],
      ["Grep", { pattern: "x", glob: "../../**" }, /外は探せない/],
      ["Read", { file_path: "~/.ssh/id_rsa" }, /ホームディレクトリ/],
      ["Read", { file_path: ".env" }, /秘密を含みうる/],
      ["Read", { file_path: "deploy.pem" }, /秘密を含みうる/],
      ["Read", { file_path: "" }, /file_path が無い/],
      ["Bash", { command: "ls" }, /使えない/],
    ];
    for (const [tool, input, re] of cases) {
      const r = ok(tool, input);
      expect(r.ok, `${tool} ${JSON.stringify(input)}`).toBe(false);
      if (!r.ok) expect(r.reason).toMatch(re);
    }
    // 守る場所（~/.aut）が作業ディレクトリと重なっていても読ませない
    expect(checkSourceAccess("Read", { file_path: join(ws.autHome, "aut.config.yaml") }, ws.base, [ws.autHome])).toMatchObject({ ok: false, reason: expect.stringMatching(/置き場所/) });
  });

  it("検索結果に混ざった秘密のファイルの行を伏せる", () => {
    const out = dropSecretFileLines(".env:1:DATABASE_PASSWORD=hunter2\nweb/src/list.tsx:1:export const label");
    expect(out).not.toContain("hunter2");
    expect(out).toContain("web/src/list.tsx:1:export const label");
  });
});

/** 本ツールの MCP（Streamable HTTP）の代わり。observe と login_as を持つ。 */
async function startMcp(): Promise<{ url: string; calls: any[]; close: () => void }> {
  const calls: any[] = [];
  const srv: Server = createServer(async (req, res) => {
    let b = "";
    for await (const c of req) b += c;
    if (req.method !== "POST") return void res.writeHead(405).end();
    const m = JSON.parse(b);
    if (m.id === undefined) return void res.writeHead(202).end();
    let result: any = {};
    if (m.method === "initialize") result = { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "aut", version: "0" } };
    else if (m.method === "tools/list")
      result = {
        tools: [
          { name: "login_as", description: "アカウントで入る", inputSchema: { type: "object", properties: { account: { type: "string" } }, required: ["account"] } },
          { name: "snapshot", description: "画面を見る", inputSchema: { type: "object", properties: {} } },
        ],
      };
    else if (m.method === "tools/call") {
      calls.push(m.params);
      result = { content: [{ type: "text", text: m.params.name === "snapshot" ? "- 行「2026年12月 営業会議」 プライベート" : "bob でログインした" }] };
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(srv.address() as any).port}/mcp/token123456`, calls, close: () => srv.close() };
}

function rtOpts(baseUrl: string, extra: Partial<ClaudeCodeRuntimeOptions> = {}): ClaudeCodeRuntimeOptions {
  return { auth: "api_key", apiKey: "dummy", baseUrl, configDir: mkdtempSync(join(tmpdir(), "aut-claude-cfg-")), extraEnv: { CLAUDE_CODE_MAX_RETRIES: "0" }, ...extra };
}

/** 直前の要求に載った tool_result の本文（最後のもの）。 */
function lastToolResult(body: any): string {
  const msgs = body.messages as any[];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const c = msgs[i].content;
    if (!Array.isArray(c)) continue;
    const tr = c.filter((x: any) => x.type === "tool_result");
    if (tr.length) return JSON.stringify(tr[tr.length - 1]);
  }
  return "";
}

const VERDICT = {
  verdict: "real",
  confidence: 0.9,
  summary: "共有済みのフォルダが一覧でプライベートと表示される",
  reproduced: true,
  checks: ["bob で共有済みに出ることを確かめた", "web/src/list.tsx が常にプライベートを返す"],
  root_cause: { explanation: "一覧に共有の情報が渡っていない", locations: ["web/src/list.tsx:1"] },
  cause_of_doubt: "none",
  issue: { title: "共有済みのフォルダが一覧でプライベートと表示される", current: "…", expected: "共有中と表示される", verify: "bob で確かめる" },
};

describe("ClaudeCodeRuntime の調査役（claude CLI → モック Messages API）", () => {
  let ws: ReturnType<typeof makeWorkspace>;
  let mcp: Awaited<ReturnType<typeof startMcp>>;
  beforeAll(async () => {
    ws = makeWorkspace();
    mcp = await startMcp();
    await loadClaudeSdk();
  });
  afterAll(() => mcp.close());

  it("オプション: 組込みツールは Read・Grep・Glob だけ、MCP は本ツールだけ、利用者の設定から隔離する", () => {
    const ctx = claudeAgentContext({ mcpUrl: mcp.url, workdir: ws.src }, { protectedDirs: [ws.autHome] });
    const o = claudeCodeOptions({ role: "investigator", system: "s", prompt: "p" }, "claude-sonnet-5-5", { auth: "subscription" }, "/tmp/x", undefined, ctx);
    expect(o.tools).toEqual(["Read", "Grep", "Glob"]);
    expect(o.allowedTools).toEqual(["mcp__aut", "Read", "Grep", "Glob"]);
    for (const t of ["Bash", "Write", "Edit", "MultiEdit", "NotebookEdit", "WebFetch", "WebSearch", "Task", "Agent", "Skill"]) expect(o.disallowedTools).toContain(t);
    for (const t of ["Read", "Grep", "Glob"]) expect(o.disallowedTools).not.toContain(t);
    expect(o.cwd).toBe(ws.src);
    expect(o.settingSources).toEqual([]);
    expect(o.strictMcpConfig).toBe(true);
    expect(o.permissionMode).toBe("dontAsk");
    expect(o.mcpServers).toEqual({ aut: { type: "http", url: mcp.url, alwaysLoad: true } });
    expect(o.hooks?.PreToolUse?.[0]?.onFailure).toBe("block");
    expect(o.env?.ANTHROPIC_API_KEY).toBeUndefined();
    // ソースが無ければソースの道具も無い
    const none = claudeCodeOptions({ role: "investigator", system: "s", prompt: "p" }, "m", { auth: "subscription" }, "/tmp/x", undefined, claudeAgentContext({ mcpUrl: mcp.url }));
    expect(none.tools).toEqual([]);
    expect(none.allowedTools).toEqual(["mcp__aut"]);
  });

  it("MCP の道具とソースの読み取りが通り、結果は Investigation の形で返る", async () => {
    const script = [
      { toolUse: { name: "mcp__aut__login_as", input: { account: "bob" } } },
      { toolUse: { name: "mcp__aut__snapshot", input: {} } },
      { toolUse: { name: "Grep", input: { pattern: "プライベート", output_mode: "content" } } },
      { toolUse: { name: "Read", input: { file_path: join(ws.src, "web/src/list.tsx") } } },
      { toolUse: { name: "StructuredOutput", input: VERDICT } },
    ];
    const mock = await startMockAnthropic((_b, n) => script[n] ?? { text: "終わり" });
    try {
      const rt = new ClaudeCodeRuntime(rtOpts(mock.url, { protectedDirs: [ws.autHome] }));
      const config = AutConfig.parse({ llm: { runtimes: { "claude-code": { enabled: true } }, roles: { investigator: { runtime: "claude-code", model: "claude-sonnet-5-5" } } } });
      const llm = new Llm(config, undefined, { "claude-code": rt });
      const r = await llm.complete({ role: "investigator", system: "あなたは QA の調査担当です", prompt: "確かめて", schema: Investigation, agent: { mcpUrl: mcp.url, workdir: ws.src } });
      expect(r.data.verdict).toBe("real");
      expect(r.data.root_cause?.locations).toEqual(["web/src/list.tsx:1"]);
      expect(r.violations).toBeUndefined();
      expect(rt.lastDenied).toEqual([]);
      expect(mcp.calls.map((c) => c.name)).toEqual(["login_as", "snapshot"]);
      // モデルに見える道具: Read・Grep・Glob・本ツールの MCP・StructuredOutput だけ
      // DeferredToolPlaceholder は CLI が置く空の枠（道具ではない）
      const names = anthropicToolNames(mock.requests[0]).filter((n) => n !== "DeferredToolPlaceholder").sort();
      expect(names).toEqual(["Glob", "Grep", "Read", "StructuredOutput", "mcp__aut__login_as", "mcp__aut__snapshot"].sort());
      expect(lastToolResult(mock.requests[2])).toContain("プライベート"); // snapshot の結果
      expect(lastToolResult(mock.requests[3])).toContain("list.tsx"); // Grep の結果
      expect(lastToolResult(mock.requests[3])).not.toContain("hunter2"); // .env の中身は混ざらない
      expect(lastToolResult(mock.requests[4])).toContain("共有の情報が渡っていない"); // Read の結果
      expect(JSON.stringify(mock.requests[0].system)).toContain("QA の調査担当");
    } finally {
      await mock.close();
    }
  }, 120_000);

  it("作業ディレクトリの外・シンボリックリンク・秘密のファイルの Read は拒否され、中身はモデルに届かない", async () => {
    const script = [
      { toolUse: { name: "Read", input: { file_path: join(ws.outside, "secret.txt") } } },
      { toolUse: { name: "Read", input: { file_path: join(ws.src, "link-out", "secret.txt") } } },
      { toolUse: { name: "Read", input: { file_path: join(ws.src, ".env") } } },
      { toolUse: { name: "Glob", input: { pattern: "../**/*" } } },
      { toolUse: { name: "StructuredOutput", input: { ...VERDICT, verdict: "needs_human", cause_of_doubt: "unclear", issue: null } } },
    ];
    const mock = await startMockAnthropic((_b, n) => script[n] ?? { text: "終わり" });
    try {
      const rt = new ClaudeCodeRuntime(rtOpts(mock.url, { protectedDirs: [ws.autHome] }));
      const r = await rt.complete({ role: "investigator", system: "s", prompt: "p", schema: Investigation, agent: { mcpUrl: mcp.url, workdir: ws.src } }, "claude-sonnet-5-5");
      expect(r.violations).toBeUndefined(); // 許された道具の範囲外の場所は拒否するだけ（違反ではない）
      expect(rt.lastDenied).toHaveLength(4);
      expect(rt.lastDenied.join("\n")).toMatch(/外は読めない[\s\S]*シンボリックリンクの先[\s\S]*秘密を含みうる[\s\S]*外は探せない/);
      const seen = mock.requests.map((b) => JSON.stringify(b.messages)).join("\n");
      expect(seen).not.toContain("OUTSIDE-SECRET-123");
      expect(seen).not.toContain("hunter2");
      expect(lastToolResult(mock.requests[1])).toContain("外は読めない"); // 拒否の理由はモデルに返る
      expect(JSON.parse(r.text).verdict).toBe("needs_human");
    } finally {
      await mock.close();
    }
  }, 120_000);

  it("Bash など許していない道具を使おうとしたら違反として返し、Llm は RuntimeViolation で止める（codex 版と同じ扱い）", async () => {
    const mock = await startMockAnthropic((_b, n) => (n === 0 ? { toolUse: { name: "Bash", input: { command: "cat ~/.aut/aut.config.yaml" } } } : { toolUse: { name: "StructuredOutput", input: VERDICT } }));
    try {
      const rt = new ClaudeCodeRuntime(rtOpts(mock.url, { protectedDirs: [ws.autHome] }));
      const config = AutConfig.parse({ llm: { runtimes: { "claude-code": { enabled: true } }, roles: { investigator: { runtime: "claude-code", model: "claude-sonnet-5-5" } } } });
      const llm = new Llm(config, undefined, { "claude-code": rt });
      const p = llm.complete({ role: "investigator", system: "s", prompt: "p", schema: Investigation, agent: { mcpUrl: mcp.url, workdir: ws.src } });
      await expect(p).rejects.toBeInstanceOf(RuntimeViolation);
      await expect(p).rejects.toThrow(/tool_use: Bash/);
      expect(JSON.stringify(mock.requests.map((b) => b.messages))).not.toContain("secret: yes");
    } finally {
      await mock.close();
    }
  }, 120_000);
});
