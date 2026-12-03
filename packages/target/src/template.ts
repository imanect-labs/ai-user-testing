/**
 * ターゲット定義の `{{a.b}}` 展開と、簡易 JSONPath（`$.a.b`、`$.items[*]`、`$[0].id`、`$.a ~ $.b` の連結）。
 */
export type Ctx = Record<string, unknown>;

export function lookup(ctx: Ctx, path: string): unknown {
  let cur: unknown = ctx;
  for (const part of path.split(".")) {
    if (cur === null || cur === undefined) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/** 文字列中の {{path}} を展開する。全体が 1 つの {{}} なら値の型を保つ。 */
export function render<T>(v: T, ctx: Ctx): T {
  if (typeof v === "string") {
    const whole = v.match(/^\{\{\s*([\w.-]+)\s*\}\}$/);
    if (whole) {
      const val = lookup(ctx, whole[1]!);
      return (val === undefined ? "" : val) as T;
    }
    return v.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, p: string) => {
      const val = lookup(ctx, p);
      return val === undefined || val === null ? "" : typeof val === "object" ? JSON.stringify(val) : String(val);
    }) as T;
  }
  if (Array.isArray(v)) return v.map((x) => render(x, ctx)) as T;
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = render(x, ctx);
    return out as T;
  }
  return v;
}

/** 簡易 JSONPath。`[*]` は配列展開、`[n]` は添字、` ~ ` は文字列連結（複合キー）。 */
export function jsonPath(data: unknown, path: string): unknown {
  if (path.includes(" ~ ")) return path.split(" ~ ").map((p) => String(jsonPath(data, p.trim()) ?? "")).join("~");
  if (!path.startsWith("$")) throw new Error(`JSONPath は $ で始める: ${path}`);
  const tokens = path.slice(1).match(/\.[^.[\]]+|\[\*\]|\[\d+\]/g) ?? [];
  let cur: unknown[] = [data];
  let spread = false;
  for (const t of tokens) {
    const next: unknown[] = [];
    for (const c of cur) {
      if (t === "[*]") {
        spread = true;
        if (Array.isArray(c)) next.push(...c);
      } else if (t.startsWith("[")) {
        if (Array.isArray(c)) next.push(c[Number(t.slice(1, -1))]);
      } else if (c && typeof c === "object") next.push((c as Record<string, unknown>)[t.slice(1)]);
    }
    cur = next;
  }
  return spread ? cur : cur[0];
}

export function jsonPathAll(data: unknown, path: string): unknown[] {
  const r = jsonPath(data, path);
  return Array.isArray(r) ? r : r === undefined ? [] : [r];
}
