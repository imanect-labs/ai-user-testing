import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { CodexRuntime, startMockResponses, visibleToolNames, strictify } from "../src/index.ts";
import { schemaFor } from "../src/json.ts";

describe("CodexRuntime（モック Responses API）", () => {
  it("ツールを除去した設定で 1 ターン実行し、構造化出力と usage を返す", async () => {
    const mock = await startMockResponses(() => ({ text: JSON.stringify({ answer: "はい", score: 3 }), usage: { input: 1234, output: 56, cached: 1000 } }));
    try {
      const rt = new CodexRuntime({ auth: "api_key", apiKey: "dummy", codexHome: mkdtempSync(join(tmpdir(), "aut-ch-")), baseUrl: mock.url });
      const schema = z.object({ answer: z.string(), score: z.number(), note: z.string().optional() });
      const r = await rt.complete({ role: "analyst", system: "あなたは分析者です", prompt: "答えて", schema }, "gpt-6-luna");
      expect(JSON.parse(r.text)).toEqual({ answer: "はい", score: 3 });
      expect(r.usage).toEqual({ input: 1234, output: 56, cached: 1000 });
      expect(r.violations).toBeUndefined();
      // ツール面の適合テスト（research/03 §4.2）: シェル・Web 検索・画像・サブエージェントがモデルに見えない
      const tools = visibleToolNames(mock.requests[0]);
      const serialized = JSON.stringify(mock.requests[0]?.tools ?? []);
      for (const banned of ["exec_command", "write_stdin", "web__run", "view_image", "spawn_agent"]) {
        expect(tools).not.toContain(banned);
        expect(serialized).not.toContain(`"${banned}"`);
      }
      // 構造化出力のスキーマが渡っている
      expect(JSON.stringify(mock.requests[0]?.text ?? {})).toContain("answer");
    } finally {
      await mock.close();
    }
  }, 120_000);

  it("strictify は任意フィールドを null 許容の required にする", () => {
    const s = strictify(schemaFor(z.object({ a: z.string(), b: z.number().optional() })));
    expect(s.required).toEqual(["a", "b"]);
    expect(s.additionalProperties).toBe(false);
    expect(s.properties.b.anyOf).toBeDefined();
  });
});
