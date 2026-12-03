/**
 * 価格表（USD / 100 万トークン）。調査時点（2026-12-01）の公開値。実装時・運用時に再確認すること（research/03 §6 の注意）。
 * 未知のモデルは保守的に高めの既定値で換算する。
 */
export interface Price {
  input: number;
  output: number;
  cached?: number;
}

const TABLE: Record<string, Price> = {
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cached: 0.01 },
  "claude-sonnet-5-5": { input: 2, output: 10, cached: 0.1 },
  "claude-opus-5-5": { input: 4, output: 20, cached: 0.2 },
  "gpt-6-luna": { input: 0.1, output: 0.5, cached: 0.01 },
  "gpt-5.6-luna": { input: 0.1, output: 0.5, cached: 0.01 },
  "gpt-6.1-terra": { input: 1, output: 5, cached: 0.1 },
  "gpt-6.2-sol": { input: 2, output: 10, cached: 0.2 },
  "gpt-6.2-astra": { input: 8, output: 40, cached: 0.8 },
  "gpt-5.4-nano": { input: 0.05, output: 0.4, cached: 0.005 },
  "gpt-5.4-mini": { input: 0.25, output: 2, cached: 0.025 },
};
const DEFAULT: Price = { input: 2, output: 10, cached: 0.2 };

export function priceOf(model: string): Price {
  const bare = model.replace(/^.*\//, "");
  // OpenRouter 等は "claude-haiku-5.5" のように版をドットで書くので、Anthropic の ID に揃える
  const key = bare.startsWith("claude-") ? bare.replace(/\./g, "-") : bare;
  return TABLE[key] ?? DEFAULT;
}

export function costUsd(model: string, input: number, output: number, cached = 0): number {
  const p = priceOf(model);
  const uncached = Math.max(0, input - cached);
  return (uncached * p.input + cached * (p.cached ?? p.input) + output * p.output) / 1_000_000;
}

/** 呼び出し前の見積もり（文字数から概算。日本語は 1 文字 ≈ 1 トークン、英数字は 4 文字 ≈ 1 トークン）。 */
export function estimateTokens(text: string): number {
  let jp = 0;
  for (const ch of text) if (ch.charCodeAt(0) > 0x2fff) jp++;
  return Math.ceil(jp + (text.length - jp) / 4);
}
