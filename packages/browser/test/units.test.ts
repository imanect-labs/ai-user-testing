import { describe, expect, it } from "vitest";
import { PersonaBehavior, Rng } from "@aut/core";
import { parseSnapshot, humanize, skimText } from "../src/snapshot.ts";
import { PatienceModel, waitCost, clickPoint, injectTypos, realisticVariant } from "../src/behavior.ts";
import { evaluate, type PageFacts } from "../src/assertions.ts";
import { normalizeRoute, matchPath, normalizeDateValue } from "../src/session.ts";

const SNAP = `- generic [active] [ref=e1] [box=8,8,1264,2235]:
  - banner [ref=e2] [box=8,8,1264,21]:
    - navigation [ref=e3] [box=8,8,1264,21]:
      - link "経費精算" [ref=e4] [cursor=pointer] [box=8,9,64,17]:
        - /url: /x
      - button "メニュー" [ref=e5] [box=72,8,24,21]: ≡
  - main [ref=e6] [box=8,50,1264,2193]:
    - heading "新規申請" [level=1] [ref=e7] [box=8,50,1264,44]
    - textbox "金額" [ref=e10] [box=40,153,185,21]
    - generic [ref=e12] [cursor=pointer] [box=8,174,1264,21]: クリック可能なdiv
    - button "申請する" [ref=e13] [box=8,195,70,24]
    - button "下のボタン" [ref=e15] [box=8,2219,84,24]`;

const beh = PersonaBehavior.parse({});

describe("観測の人間化", () => {
  const view = humanize(parseSnapshot(SNAP), { viewport: { width: 1280, height: 800 }, readingFactor: 2 });
  it("URL を消し、ビューポート外の要素を出さない", () => {
    expect(view.text).not.toContain("/url");
    expect(view.text).not.toContain("下のボタン");
    expect(view.hiddenBelow).toBe(1);
    expect(view.text).toContain("下にスクロール");
  });
  it("アイコンだけの要素と、意味付けの無いクリック可能要素に印を付ける", () => {
    expect(view.text).toContain("アイコン「≡」（読み上げ名: メニュー）");
    expect(view.text).toContain("クリックできそうな要素「クリック可能なdiv」（ボタンとしての意味付けなし） [ref=e12]");
    expect(view.refs.get("e13")?.name).toBe("申請する");
  });
  it("モーダルがあれば中だけを見せる", () => {
    const s = `- main [ref=e1] [box=0,0,1280,800]:\n  - button "背後" [ref=e2] [box=10,10,50,20]\n  - dialog "確認" [ref=e3] [box=400,200,300,200]:\n    - button "OK" [ref=e4] [box=420,300,40,20]`;
    const v = humanize(parseSnapshot(s), { viewport: { width: 1280, height: 800 }, readingFactor: 2 });
    expect(v.text).toContain("OK");
    expect(v.text).not.toContain("ボタン「背後」");
    expect(v.modal).toBe(true);
  });
  it("入力欄の値（子の text 行）とプレースホルダを入力欄に畳み込む", () => {
    const s = `- main [ref=e1] [box=0,0,1280,800]:\n  - textbox "金額" [ref=e2] [box=10,10,200,30]:\n    - /placeholder: "例: 1200"\n    - text: 1,200\n  - textbox "備考" [ref=e3] [box=10,50,200,30]:\n    - /placeholder: "任意"`;
    const v = humanize(parseSnapshot(s), { viewport: { width: 1280, height: 800 }, readingFactor: 2 });
    expect(v.text).toContain("入力欄「金額」 入力済み: 1,200 [ref=e2]");
    expect(v.text).toContain("入力欄「備考」 （薄い字で「任意」） [ref=e3]");
    expect(v.text).not.toContain("placeholder");
  });
  it("流し読みで長い本文を削る", () => {
    const long = "これは非常に長い説明文です。".repeat(40);
    expect(skimText(long, 1).length).toBeLessThan(long.length);
    expect(skimText("短い", 1)).toBe("短い");
  });
});

describe("行動モデル", () => {
  it("待ち時間のコストは 1 秒・10 秒で折れ、進捗表示で半分", () => {
    expect(waitCost(0.5, false)).toBe(0);
    expect(waitCost(5, false)).toBe(4);
    expect(waitCost(12, false)).toBe(15);
    expect(waitCost(5, true)).toBe(2);
  });
  it("停滞とエラーが続くと離脱する", () => {
    const m = new PatienceModel({ ...beh, patience_base: 40 }, 0.5, new Rng(1));
    let abandoned = false;
    for (let i = 0; i < 20 && !abandoned; i++) abandoned = m.update({ stall: true, waitSeconds: 0, feedback: false, error: true, back: false, progress: false, missExpect: true }).abandon;
    expect(abandoned).toBe(true);
  });
  it("前進が続けば忍耐は減らない", () => {
    const m = new PatienceModel(beh, 0.5, new Rng(1));
    const v0 = m.value;
    for (let i = 0; i < 10; i++) m.update({ stall: false, waitSeconds: 0.3, feedback: false, error: false, back: false, progress: true, missExpect: false });
    expect(m.value).toBeGreaterThan(v0);
  });
  it("クリック点のずれ: 小さいターゲットほど外れやすい（λ=1 で計測）", () => {
    const rng = new Rng(7);
    const miss = (size: number) => {
      let m = 0;
      for (let i = 0; i < 2000; i++) {
        const p = clickPoint({ x: 100, y: 100, w: size, h: size }, beh, rng, 1);
        if (p.x < 100 || p.x > 100 + size || p.y < 100 || p.y > 100 + size) m++;
      }
      return m / 2000;
    };
    const m16 = miss(16);
    const m44 = miss(44);
    expect(m16).toBeGreaterThan(m44);
    expect(m44).toBeLessThan(0.05);
  });
  it("誤字と入力のゆらぎは決定的（シード固定）", () => {
    const a = injectTypos("abcdefghijklmnop".repeat(10), { ...beh, typing: { error_rate: 0.1, ime_error_rate: 0 } }, new Rng(3));
    const b = injectTypos("abcdefghijklmnop".repeat(10), { ...beh, typing: { error_rate: 0.1, ime_error_rate: 0 } }, new Rng(3));
    expect(a).toEqual(b);
    expect(a.injected.length).toBeGreaterThan(0);
    const v = realisticVariant("12000", { ...beh, it_skill: 1 }, new Rng(11));
    expect(["12000", "12,000", "１２０００"]).toContain(v.text);
  });
});

describe("検証できる期待", () => {
  const facts = (rows: string[][], text = ""): PageFacts => ({ url: "u", text, transient: [], tables: [{ name: "経費一覧", headers: ["日付", "金額"], rows }], lists: [], fields: [] });
  it("並び順の逆転を violated にする（静かに誤る不具合）", () => {
    const r = evaluate({ kind: "order", list: "経費", by: "金額", dir: "asc" }, facts([]), facts([["1", "3,000"], ["2", "1,000"]]));
    expect(r.result).toBe("violated");
    const ok = evaluate({ kind: "order", list: "経費", by: "金額", dir: "asc" }, facts([]), facts([["1", "1,000"], ["2", "3,000"]]));
    expect(ok.result).toBe("held");
  });
  it("件数の変化", () => {
    expect(evaluate({ kind: "count_changes", list: "経費", delta: 1 }, facts([["a"]]), facts([["a"], ["b"]])).result).toBe("held");
    expect(evaluate({ kind: "count_changes", list: "経費", delta: 1 }, facts([["a"]]), facts([["a"]])).result).toBe("violated");
  });
});

describe("日付入力の正規化", () => {
  it("表記ゆれを input の値の形式にする", () => {
    expect(normalizeDateValue("2026-11-24", "date")).toBe("2026-11-24");
    expect(normalizeDateValue("2026/1/5", "date")).toBe("2026-01-05");
    expect(normalizeDateValue("２０２６年１１月２４日", "date")).toBe("2026-11-24");
    expect(normalizeDateValue("9時30分", "time")).toBe("09:30");
    expect(normalizeDateValue("来週", "date")).toBeUndefined();
  });
});

describe("ルート", () => {
  it("ID を正規化し、パターン照合する", () => {
    expect(normalizeRoute("http://x/expenses/123/edit")).toBe("/expenses/:id/edit");
    expect(matchPath("/admin/**", "/admin/users/1")).toBe(true);
    expect(matchPath("/bug-reports/new", "/bug-reports/new")).toBe(true);
    expect(matchPath("/bug-reports/new", "/bug-reports")).toBe(false);
  });
});
