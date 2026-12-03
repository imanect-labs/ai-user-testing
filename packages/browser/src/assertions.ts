import type { AssertionResult, Expectation } from "@aut/core";
import type { Page } from "playwright";

export interface PageFacts {
  url: string;
  text: string; // 本文の可視テキスト
  transient: string[];
  tables: { name: string; headers: string[]; rows: string[][] }[];
  lists: { name: string; count: number }[];
  fields: { label: string; value: string }[];
}

/** 判定に使う事実をページから集める（アクターには見せない）。 */
export async function collectFacts(page: Page, transient: string[]): Promise<PageFacts> {
  const facts = await page.evaluate(() => {
    const vis = (el: Element) => {
      const r = (el as HTMLElement).getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
    };
    const labelOf = (el: Element): string => {
      const id = el.getAttribute("id");
      const l = (id && document.querySelector(`label[for="${id}"]`)) || el.closest("label");
      return (el.getAttribute("aria-label") || l?.textContent || el.getAttribute("name") || el.getAttribute("placeholder") || "").trim();
    };
    const tables = [...document.querySelectorAll("table")].filter(vis).map((t) => {
      const name = (t.getAttribute("aria-label") || t.querySelector("caption")?.textContent || t.previousElementSibling?.textContent || "").trim();
      const headers = [...t.querySelectorAll("thead th, tr:first-child th")].map((h) => (h.textContent ?? "").trim());
      const rows = [...t.querySelectorAll("tbody tr")].map((r) => [...r.querySelectorAll("td,th")].map((c) => (c.textContent ?? "").trim()));
      return { name, headers, rows };
    });
    const lists = [...document.querySelectorAll("ul,ol,[role=list]")].filter(vis).map((l) => ({
      name: (l.getAttribute("aria-label") || l.previousElementSibling?.textContent || "").trim(),
      count: l.querySelectorAll(":scope > li, :scope > [role=listitem]").length,
    }));
    const fields = [...document.querySelectorAll("input,textarea,select")].filter(vis).map((f) => ({ label: labelOf(f), value: (f as HTMLInputElement).value ?? "" }));
    return { url: location.href, text: document.body?.innerText ?? "", tables, lists, fields };
  });
  return { ...facts, transient };
}

function findTable(f: PageFacts, name: string) {
  return f.tables.find((t) => t.name.includes(name) || t.headers.some((h) => h.includes(name))) ?? (f.tables.length === 1 ? f.tables[0] : undefined);
}

function toNum(s: string): number | undefined {
  const n = Number(s.normalize("NFKC").replace(/[^\d.-]/g, ""));
  return Number.isFinite(n) && /\d/.test(s) ? n : undefined;
}

function rowCount(f: PageFacts, list: string): number | undefined {
  const t = findTable(f, list);
  if (t) return t.rows.length;
  const l = f.lists.find((x) => x.name.includes(list)) ?? (f.lists.length === 1 ? f.lists[0] : undefined);
  return l?.count;
}

/** 検証できる期待の判定（design §3.1）。 */
export function evaluate(a: Expectation, before: PageFacts, after: PageFacts): AssertionResult {
  switch (a.kind) {
    case "text_appears": {
      const hit = after.text.includes(a.text) || after.transient.some((t) => t.includes(a.text));
      return { assertion: a, result: hit ? "held" : "violated" };
    }
    case "text_disappears":
      return { assertion: a, result: after.text.includes(a.text) ? "violated" : "held" };
    case "url_changes": {
      const changed = before.url !== after.url && (!a.contains || after.url.includes(a.contains));
      return { assertion: a, result: changed ? "held" : "violated", detail: after.url };
    }
    case "toast": {
      const hit = after.transient.some((t) => !a.contains || t.includes(a.contains));
      return { assertion: a, result: hit ? "held" : "violated", detail: after.transient.join(" / ") };
    }
    case "count_changes": {
      const b = rowCount(before, a.list);
      const c = rowCount(after, a.list);
      if (b === undefined || c === undefined) return { assertion: a, result: "unverifiable", detail: "一覧が見つからない" };
      return { assertion: a, result: c - b === a.delta ? "held" : "violated", detail: `${b} → ${c}` };
    }
    case "order": {
      const t = findTable(after, a.list);
      if (!t) return { assertion: a, result: "unverifiable", detail: "表が見つからない" };
      const col = t.headers.findIndex((h) => h.includes(a.by));
      if (col < 0) return { assertion: a, result: "unverifiable", detail: `列 ${a.by} が無い` };
      const vals = t.rows.map((r) => r[col] ?? "");
      const nums = vals.map(toNum);
      const cmp = nums.every((n) => n !== undefined) ? (x: number, y: number) => (nums[x]! - nums[y]!) : (x: number, y: number) => vals[x]!.localeCompare(vals[y]!, "ja");
      let ok = true;
      for (let i = 1; i < vals.length; i++) {
        const d = cmp(i - 1, i);
        if ((a.dir === "asc" && d > 0) || (a.dir === "desc" && d < 0)) ok = false;
      }
      return { assertion: a, result: vals.length < 2 ? "unverifiable" : ok ? "held" : "violated", detail: vals.slice(0, 6).join(", ") };
    }
    case "field_value": {
      const f = after.fields.find((x) => x.label.includes(a.field));
      if (!f) return { assertion: a, result: "unverifiable", detail: "入力欄が見つからない" };
      return { assertion: a, result: f.value === a.equals ? "held" : "violated", detail: f.value };
    }
  }
}
