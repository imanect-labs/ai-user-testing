import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { BrowserAction } from "@aut/core";
import { startBrowserMcpServer, newEpisodeToken, type BrowserMcpServer, type StepMeta } from "../src/mcp.ts";

function fakeHandle(name: string) {
  const calls: { kind: "observe" | "act"; action?: BrowserAction; opts?: unknown; meta: StepMeta }[] = [];
  return {
    calls,
    handle: {
      async observe(opts: { with_screenshot?: boolean }, meta: StepMeta) {
        calls.push({ kind: "observe" as const, opts, meta });
        return `[${name}] - heading "経費精算" [ref=e1]\n- button "申請する" [ref=e2]`;
      },
      async act(action: BrowserAction, meta: StepMeta) {
        calls.push({ kind: "act" as const, action, meta });
        if (action.type === "click" && action.ref === "boom") throw new Error("要素が見つかりません");
        return `[${name}] ${action.type} 完了: 見出しが「申請完了」に変わった`;
      },
    },
  };
}

async function connect(url: string): Promise<Client> {
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  return client;
}

describe("ブラウザ操作 MCP サーバ（Streamable HTTP）", () => {
  let srv: BrowserMcpServer;
  beforeAll(async () => {
    srv = await startBrowserMcpServer({ host: "127.0.0.1", port: 0 });
  });
  afterAll(async () => {
    await srv.close();
  });

  it("ツール一覧: §3.2 のツールがそろい、intent・expectation が必須で、注釈が付く", async () => {
    const a = fakeHandle("A");
    const token = newEpisodeToken();
    const client = await connect(srv.register(token, a.handle));
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual(
        ["back", "check", "click", "click_at", "done", "drag", "give_up", "hover", "navigate", "observe", "press", "scroll", "select", "type", "upload", "wait"].sort(),
      );
      for (const t of tools) {
        expect(t.inputSchema.required).toEqual(expect.arrayContaining(["intent", "expectation"]));
        const props = t.inputSchema.properties ?? {};
        for (const k of ["assertions", "feeling", "note"]) expect(props).toHaveProperty(k);
        if (t.name === "observe") expect(t.annotations?.readOnlyHint).toBe(true);
        else {
          expect(t.annotations?.destructiveHint).toBe(false);
          expect(t.annotations?.openWorldHint).toBe(false);
        }
      }
      const click = tools.find((t) => t.name === "click");
      expect(click?.inputSchema.required).toEqual(expect.arrayContaining(["ref", "intent", "expectation"]));
    } finally {
      await client.close();
      srv.unregister(token);
    }
  });

  it("observe と click を操作先へ転送し、思考の記録（meta）も渡す", async () => {
    const a = fakeHandle("A");
    const token = newEpisodeToken();
    const client = await connect(srv.register(token, a.handle));
    try {
      const obs = await client.callTool({ name: "observe", arguments: { intent: "画面を確認する", expectation: "申請ボタンがある", with_screenshot: false } });
      expect((obs.content as any[])[0].text).toContain('button "申請する"');
      const r = await client.callTool({
        name: "click",
        arguments: {
          ref: "e2",
          intent: "申請する",
          expectation: "完了画面に変わる",
          assertions: [{ kind: "text_appears", text: "申請完了" }],
          feeling: "順調",
          note: "ボタンが小さい",
        },
      });
      expect(r.isError).toBeFalsy();
      expect((r.content as any[])[0].text).toContain("click 完了");
      expect(a.calls[0]).toMatchObject({ kind: "observe", opts: { with_screenshot: false }, meta: { intent: "画面を確認する", expectation: "申請ボタンがある", assertions: [] } });
      expect(a.calls[1]).toMatchObject({
        kind: "act",
        action: { type: "click", ref: "e2" },
        meta: { intent: "申請する", expectation: "完了画面に変わる", assertions: [{ kind: "text_appears", text: "申請完了" }], feeling: "順調", note: "ボタンが小さい" },
      });
      // 操作先の例外はツールのエラー結果として返る（サーバは落ちない）
      const bad = await client.callTool({ name: "click", arguments: { ref: "boom", intent: "x", expectation: "y" } });
      expect(bad.isError).toBe(true);
      expect((bad.content as any[])[0].text).toContain("要素が見つかりません");
      // intent が無い呼び出しは検証で弾かれ、操作先に届かない
      const n = a.calls.length;
      const missing = await client.callTool({ name: "click", arguments: { ref: "e2", expectation: "y" } }).catch((e: Error) => ({ isError: true, content: [{ text: e.message }] }));
      expect(missing.isError).toBe(true);
      expect(a.calls.length).toBe(n);
    } finally {
      await client.close();
      srv.unregister(token);
    }
  });

  it("トークンで分離される: 別エピソードの操作先には届かず、未登録・登録解除済みのトークンは 404", async () => {
    const a = fakeHandle("A");
    const b = fakeHandle("B");
    const ta = newEpisodeToken();
    const tb = newEpisodeToken();
    const ca = await connect(srv.register(ta, a.handle));
    const cb = await connect(srv.register(tb, b.handle));
    try {
      const ra = await ca.callTool({ name: "observe", arguments: { intent: "i", expectation: "e" } });
      const rb = await cb.callTool({ name: "back", arguments: { intent: "i", expectation: "e" } });
      expect((ra.content as any[])[0].text).toContain("[A]");
      expect((rb.content as any[])[0].text).toContain("[B] back");
      expect(a.calls.map((c) => c.kind)).toEqual(["observe"]);
      expect(b.calls.map((c) => c.action?.type)).toEqual(["back"]);

      // 未登録トークン: HTTP 404、MCP クライアントは接続に失敗する
      const res = await fetch(`${srv.url}/mcp/${newEpisodeToken()}`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(res.status).toBe(404);
      await expect(connect(`${srv.url}/mcp/${newEpisodeToken()}`)).rejects.toThrow();
      // トークン無しのパスも 404
      expect((await fetch(`${srv.url}/mcp`, { method: "POST" })).status).toBe(404);

      // 登録解除後は使えない
      srv.unregister(ta);
      await expect(ca.callTool({ name: "observe", arguments: { intent: "i", expectation: "e" } })).rejects.toThrow();
      expect(a.calls.length).toBe(1);
      // 同じトークンの二重登録は拒否
      expect(() => srv.register(tb, a.handle)).toThrow();
    } finally {
      await ca.close().catch(() => {});
      await cb.close();
      srv.unregister(tb);
    }
  });

  it("Host ヘッダが待ち受けと違う要求は拒否する（DNS リバインディング対策）", async () => {
    const a = fakeHandle("A");
    const token = newEpisodeToken();
    const url = srv.register(token, a.handle);
    try {
      const { request } = await import("node:http");
      const status = await new Promise<number>((resolve, reject) => {
        const u = new URL(url);
        const req = request(
          { host: u.hostname, port: u.port, path: u.pathname, method: "POST", headers: { host: "evil.example:80", "content-type": "application/json", accept: "application/json, text/event-stream" } },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
      });
      expect(status).toBe(403);
      expect(a.calls.length).toBe(0);
    } finally {
      srv.unregister(token);
    }
  });
});
