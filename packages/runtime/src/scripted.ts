import type { CompletionRequest, Runtime } from "./types.ts";

/**
 * テスト・カセット再生用の偽ランタイム。台本（関数）から応答を返す。LLM を使わずにアクター・分析・シミュレーションを動かす。
 */
export type Script = (req: CompletionRequest, call: number) => string | object | Promise<string | object>;

export class ScriptedRuntime implements Runtime {
  readonly id = "scripted" as const;
  readonly subscription = false;
  calls: CompletionRequest[] = [];
  constructor(private readonly script: Script) {}

  async complete(req: CompletionRequest, model = "scripted") {
    this.calls.push(req);
    const r = await this.script(req, this.calls.length - 1);
    const text = typeof r === "string" ? r : JSON.stringify(r);
    const input = Math.ceil((req.system.length + req.prompt.length) / 3);
    return { text, usage: { input, output: Math.ceil(text.length / 3), cached: 0 }, usd: 0, shadowUsd: 0, model, runtime: this.id };
  }
}
