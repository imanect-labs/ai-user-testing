import { z } from "zod";
import { jsonSchemaOf } from "@aut/core";

/** 応答テキストから JSON を取り出す（コードフェンスや前置きが付いても拾う）。 */
export function extractJson(text: string): unknown {
  const t = text.trim();
  try {
    return JSON.parse(t);
  } catch {
    /* fallthrough */
  }
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence?.[1]) {
    try {
      return JSON.parse(fence[1]);
    } catch {
      /* fallthrough */
    }
  }
  const start = t.search(/[[{]/);
  if (start >= 0) {
    const open = t[start];
    const close = open === "{" ? "}" : "]";
    const end = t.lastIndexOf(close);
    if (end > start) return JSON.parse(t.slice(start, end + 1));
  }
  throw new Error("応答に JSON が見つかりません");
}

/**
 * プロバイダの構造化出力に渡す JSON Schema。OpenAI の strict モードの制約（全プロパティ required・
 * additionalProperties:false）は zod 由来のスキーマで満たせないことがあるため strict は使わない。
 */
export function schemaFor(schema: z.ZodTypeAny): Record<string, unknown> {
  const js = jsonSchemaOf(schema) as Record<string, unknown>;
  delete js.$schema;
  return js;
}

export function parseStructured<T extends z.ZodTypeAny>(schema: T, text: string): z.infer<T> {
  const raw = extractJson(text);
  const r = schema.safeParse(raw);
  if (!r.success) {
    const msg = r.error.issues.slice(0, 5).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new StructuredOutputError(`構造化出力の検証に失敗: ${msg}`, text);
  }
  return r.data;
}

export class StructuredOutputError extends Error {
  constructor(message: string, readonly raw: string) {
    super(message);
  }
}
