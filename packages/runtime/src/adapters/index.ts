import type { LlmConfig } from "@aut/core";
import type { Runtime } from "../types.ts";
import { ClaudeCodeRuntime } from "./claude-code.ts";
import { OpencodeRuntime } from "./opencode.ts";

export * from "./claude-code.ts";
export * from "./opencode.ts";
export * from "./mock-anthropic.ts";
export * from "./source-guard.ts";

export type AdapterRuntimeId = "claude-code" | "opencode";

export interface AdapterRuntimeExtra {
  /** 委任方式（design §4.1.1 方式 B）で使う、エピソード用の MCP URL（/mcp/<token>） */
  mcpUrl?: string;
}

/** claude-code / opencode ランタイムを設定から作る（Llm.runtimeFor から使う）。 */
export function createAdapterRuntime(id: AdapterRuntimeId, llmConfig: LlmConfig, opts: AdapterRuntimeExtra = {}): Runtime {
  if (id === "claude-code") {
    const c = llmConfig.runtimes["claude-code"];
    return new ClaudeCodeRuntime({ auth: c.auth, mcpUrl: opts.mcpUrl });
  }
  if (id === "opencode") {
    const c = llmConfig.runtimes.opencode;
    return new OpencodeRuntime({ baseUrl: c.base_url, mcpUrl: opts.mcpUrl });
  }
  throw new Error(`未対応のランタイム: ${String(id)}`);
}
