/**
 * 仕込み欠陥のフラグ。ID は docs/verification-strategy.md §2.2（fixtures/mikan-works/defects.yaml）と一致させる。
 * すべて OFF にすると正しく動く「クリーン版」になる。
 */
export const ALL_DEFECTS = [
  "BUG-01",
  "BUG-02",
  "BUG-03",
  "BUG-04",
  "BUG-05",
  "BUG-06",
  "BUG-07",
  "BUG-08",
  "UX-01",
  "UX-02",
  "UX-03",
  "UX-04",
  "UX-05",
  "UX-06",
  "UX-07",
  "UX-08",
  "A11Y-01",
  "A11Y-02",
  "NFR-01",
  "NFR-02",
  "FEAT-01",
  "FEAT-02",
  "ORG-01",
  "ORG-02",
  "ORG-03",
  "ORG-04",
  "ORG-05",
  "SEC-01",
] as const;
export type DefectId = (typeof ALL_DEFECTS)[number];

export type DefectSpec = "all" | "none" | readonly string[];

export class Defects {
  private readonly on = new Set<string>();

  constructor(spec: DefectSpec = "all") {
    this.set(spec);
  }

  set(spec: DefectSpec): void {
    this.on.clear();
    if (spec === "all") for (const d of ALL_DEFECTS) this.on.add(d);
    else if (spec === "none") return;
    else for (const d of spec) this.enable(d);
  }

  enable(id: string): void {
    this.on.add(assertKnown(id));
  }

  disable(id: string): void {
    this.on.delete(assertKnown(id));
  }

  has(id: DefectId): boolean {
    return this.on.has(id);
  }

  list(): DefectId[] {
    return ALL_DEFECTS.filter((d) => this.on.has(d));
  }
}

function assertKnown(id: string): string {
  const v = id.trim().toUpperCase();
  if (!(ALL_DEFECTS as readonly string[]).includes(v)) throw new UnknownDefectError(`未知の欠陥 ID です: ${id}`);
  return v;
}

export class UnknownDefectError extends Error {}

/** `MIKAN_DEFECTS` 形式（all | none | カンマ区切り）を解釈する。 */
export function parseDefectSpec(raw: string | undefined): DefectSpec {
  const v = (raw ?? "all").trim();
  if (v === "" || v === "all") return "all";
  if (v === "none") return "none";
  return v.split(",").map((s) => s.trim()).filter(Boolean);
}
