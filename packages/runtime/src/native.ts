import { readFileSync } from "node:fs";
import { resolveSecret, type LlmConfig } from "@aut/core";
import type { CompletionRequest, Runtime, Usage } from "./types.ts";
import { RateLimited } from "./types.ts";
import { schemaFor } from "./json.ts";
import { costUsd } from "./prices.ts";

type ProviderCfg = LlmConfig["providers"][string];

const DEFAULT_PROVIDERS: Record<string, ProviderCfg> = {
  anthropic: { kind: "anthropic", base_url: "https://api.anthropic.com", api_key: { env: "ANTHROPIC_API_KEY" } },
  openai: { kind: "openai", base_url: "https://api.openai.com/v1", api_key: { env: "OPENAI_API_KEY" }, api: "responses" },
  openrouter: { kind: "openai_compatible", base_url: "https://openrouter.ai/api/v1", api_key: { env: "OPENROUTER_API_KEY" }, api: "chat" },
  "opencode-go": { kind: "openai_compatible", base_url: "https://opencode.ai/inference/go/v1", api_key: { env: "OPENCODE_API_KEY" }, api: "chat" },
};

/**
 * 自前ループ用のランタイム（API キー）。Anthropic Messages / OpenAI Responses / OpenAI 互換 Chat を直接叩く。
 * 依存を増やさず、構造化出力・画像・usage を自前で扱う。
 */
export class NativeRuntime implements Runtime {
  readonly id = "native" as const;
  readonly subscription = false;
  constructor(private readonly providers: Record<string, ProviderCfg> = {}, private readonly fetchImpl: typeof fetch = fetch) {}

  private provider(name: string): ProviderCfg {
    const p = this.providers[name] ?? DEFAULT_PROVIDERS[name];
    if (!p) throw new Error(`未知のプロバイダ: ${name}`);
    return p;
  }

  async complete(req: CompletionRequest, model: string, providerName = "openai") {
    if (req.agent) throw new Error(`調査役（道具を使うエージェント）は codex ランタイムでだけ動きます（この役割のランタイム: ${this.id}）`);
    const p = this.provider(providerName);
    const key = resolveSecret(p.api_key) ?? "dummy"; // プロキシが資格情報を差し込む環境ではダミーでよい
    let out: { text: string; usage: Usage };
    if (p.kind === "anthropic") out = await this.anthropic(p, key, req, model);
    else if ((p.api ?? (p.kind === "openai" ? "responses" : "chat")) === "responses") out = await this.responses(p, key, req, model);
    else out = await this.chat(p, key, req, model);
    const usd = costUsd(model, out.usage.input, out.usage.output, out.usage.cached);
    return { text: out.text, usage: out.usage, usd, shadowUsd: usd, model, runtime: this.id };
  }

  private async post(url: string, headers: Record<string, string>, body: unknown, signal?: AbortSignal): Promise<any> {
    for (let attempt = 0; ; attempt++) {
      const res = await this.fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal });
      if (res.ok) return res.json();
      const text = await res.text();
      if ((res.status === 429 || res.status >= 500) && attempt < 3) {
        const ra = Number(res.headers.get("retry-after") ?? "0");
        await new Promise((r) => setTimeout(r, Math.max(ra * 1000, 1000 * 2 ** attempt)));
        continue;
      }
      if (res.status === 429) throw new RateLimited(`LLM のレート制限: ${text.slice(0, 200)}`);
      throw new Error(`LLM API エラー ${res.status}: ${text.slice(0, 500)}`);
    }
  }

  private async anthropic(p: ProviderCfg, key: string, req: CompletionRequest, model: string) {
    const content: unknown[] = [];
    for (const img of req.images ?? []) {
      content.push({ type: "image", source: { type: "base64", media_type: "image/png", data: readFileSync(img.path).toString("base64") } });
    }
    content.push({ type: "text", text: req.prompt });
    const body: Record<string, unknown> = {
      model,
      max_tokens: req.maxOutputTokens ?? 2000,
      system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content }],
    };
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.schema) {
      // 構造化出力はツール呼び出しを強制して得る
      body.tools = [{ name: req.schemaName ?? "output", description: "結果をこの形式で返す", input_schema: schemaFor(req.schema) }];
      body.tool_choice = { type: "tool", name: req.schemaName ?? "output" };
    }
    const r = await this.post(`${p.base_url ?? "https://api.anthropic.com"}/v1/messages`, { "x-api-key": key, "anthropic-version": "2023-06-01" }, body, req.signal);
    const tool = (r.content as any[]).find((c) => c.type === "tool_use");
    const text = tool ? JSON.stringify(tool.input) : (r.content as any[]).filter((c) => c.type === "text").map((c) => c.text).join("");
    const u = r.usage ?? {};
    return { text, usage: { input: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), output: u.output_tokens ?? 0, cached: u.cache_read_input_tokens ?? 0 } };
  }

  private async responses(p: ProviderCfg, key: string, req: CompletionRequest, model: string) {
    const content: unknown[] = [{ type: "input_text", text: req.prompt }];
    for (const img of req.images ?? []) {
      content.push({ type: "input_image", image_url: `data:image/png;base64,${readFileSync(img.path).toString("base64")}` });
    }
    const body: Record<string, unknown> = {
      model,
      instructions: req.system,
      input: [{ role: "user", content }],
      // 推論モデルは推論トークンも出力上限に数えるため、小さい上限だと本文が空になる。下限を設ける
      max_output_tokens: reasoningModel(model) ? Math.max(req.maxOutputTokens ?? 2000, 2500) : req.maxOutputTokens ?? 2000,
    };
    if (reasoningModel(model)) body.reasoning = { effort: "low" };
    if (req.temperature !== undefined && !reasoningModel(model)) body.temperature = req.temperature;
    if (req.schema) body.text = { format: { type: "json_schema", name: req.schemaName ?? "output", schema: schemaFor(req.schema), strict: false } };
    const r = await this.post(`${p.base_url ?? "https://api.openai.com/v1"}/responses`, { authorization: `Bearer ${key}` }, body, req.signal);
    const text: string =
      r.output_text ??
      ((r.output ?? []) as any[]).flatMap((o) => o.content ?? []).filter((c: any) => c.type === "output_text").map((c: any) => c.text).join("");
    const u = r.usage ?? {};
    return { text, usage: { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cached: u.input_tokens_details?.cached_tokens ?? 0 } };
  }

  private async chat(p: ProviderCfg, key: string, req: CompletionRequest, model: string) {
    const content: unknown[] = [{ type: "text", text: req.prompt }];
    for (const img of req.images ?? []) {
      content.push({ type: "image_url", image_url: { url: `data:image/png;base64,${readFileSync(img.path).toString("base64")}` } });
    }
    const body: Record<string, unknown> = {
      model,
      max_tokens: req.maxOutputTokens ?? 2000,
      messages: [
        { role: "system", content: req.system },
        { role: "user", content },
      ],
    };
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.schema) body.response_format = { type: "json_schema", json_schema: { name: req.schemaName ?? "output", schema: schemaFor(req.schema), strict: false } };
    const r = await this.post(`${p.base_url}/chat/completions`, { authorization: `Bearer ${key}` }, body, req.signal);
    const text: string = r.choices?.[0]?.message?.content ?? "";
    const u = r.usage ?? {};
    return { text, usage: { input: u.prompt_tokens ?? 0, output: u.completion_tokens ?? 0, cached: u.prompt_tokens_details?.cached_tokens ?? 0 } };
  }
}

/** 推論モデル（温度を受け付けず、推論トークンが出力上限に含まれる）。 */
export function reasoningModel(model: string): boolean {
  return /luna|sol|astra|terra|gpt-5|o\d/.test(model);
}
