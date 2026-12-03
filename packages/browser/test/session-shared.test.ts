import { afterAll, describe, expect, it } from "vitest";
import { closeSharedBrowser, sharedBrowser } from "../src/session.ts";

afterAll(async () => closeSharedBrowser());

describe("共有ブラウザ", () => {
  it("同時に呼んでも 1 つしか起動せず、閉じたら次の呼び出しで起動し直す", async () => {
    const [a, b, c] = await Promise.all([sharedBrowser(), sharedBrowser(), sharedBrowser()]);
    expect(a).toBe(b);
    expect(b).toBe(c);
    await closeSharedBrowser();
    expect(a.isConnected()).toBe(false);
    const d = await sharedBrowser();
    expect(d).not.toBe(a);
    expect(d.isConnected()).toBe(true);
  });
});

describe("選択肢の選び方（人が一覧を見て選ぶように）", () => {
  it("表示文字列の一部でも、当てはまるのが 1 つなら選ぶ。曖昧・該当なしは選択肢を並べて失敗する", async () => {
    const { selectByText } = await import("../src/session.ts");
    const b = await sharedBrowser();
    const page = await b.newPage();
    await page.setContent(`<select id="m"><option value="">（上長なし）</option><option value="u1">井上 智子（営業部・上長）</option><option value="u2">井上 智也（開発部・上長）</option><option value="u3">山本 浩一（開発部・上長）</option></select>`);
    const loc = page.locator("#m");
    expect(await selectByText(loc, "山本 浩一")).toBe("山本 浩一（開発部・上長）");
    expect(await loc.inputValue()).toBe("u3");
    expect(await selectByText(loc, "井上 智子")).toBe("井上 智子（営業部・上長）"); // 「井上 智也」とは区別できる
    expect(await loc.inputValue()).toBe("u1");
    expect(await selectByText(loc, "u3")).toBe("山本 浩一（開発部・上長）"); // 値でも選べる
    await expect(selectByText(loc, "井上")).rejects.toThrow(/複数.*井上 智子.*井上 智也/);
    await expect(selectByText(loc, "佐藤")).rejects.toThrow(/選択肢に「佐藤」は無い（選択肢: （上長なし） \/ 井上 智子/);
    await page.close();
  });
});

describe("選択欄の見え方と操作", () => {
  it("<select> は選択中と選べるものを 1 行で見せ、datalist つきの入力欄とは区別する。選択欄への type は選ぶ操作になる", async () => {
    const { parseSnapshot, humanize } = await import("../src/snapshot.ts");
    const b = await sharedBrowser();
    const page = await b.newPage();
    await page.setContent(`<label for=d>部署</label><input id=d list=dl value="営業部"><datalist id=dl><option value="営業部"><option value="開発部"></datalist>
      <label for=r>役割</label><select id=r><option value="member">一般社員</option><option value="manager">上長</option></select>`);
    const view = humanize(parseSnapshot(await page.locator("body").ariaSnapshot({ mode: "ai" } as never)), { viewport: { width: 1280, height: 800 }, readingFactor: 2 }).text;
    expect(view).toContain("入力欄「部署」 入力済み: 営業部");
    expect(view).toMatch(/選択欄「役割」（選択中: 一般社員／選べるもの: 一般社員 \/ 上長）/);
    expect(view).not.toContain("選択肢「上長」"); // 選択肢を別の行に散らさない
    await page.close();
  });
});
