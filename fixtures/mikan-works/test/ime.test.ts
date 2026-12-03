import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunningMikan } from "../src/index.ts";
import { makeTenant, requests, setDefects, start } from "./helpers.ts";

// playwright は packages/browser の依存として入っているので、そこから解決する（本パッケージには依存を足さない）
const require = createRequire(fileURLToPath(new URL("../../../packages/browser/package.json", import.meta.url)));

interface CdpSession {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
}
interface PwPage {
  goto(url: string): Promise<unknown>;
  fill(sel: string, v: string): Promise<void>;
  click(sel: string): Promise<void>;
  focus(sel: string): Promise<void>;
  selectOption(sel: string, v: string): Promise<unknown>;
  waitForURL(url: string | RegExp, o?: { timeout?: number }): Promise<void>;
  waitForTimeout(ms: number): Promise<void>;
  inputValue(sel: string): Promise<string>;
  url(): string;
  keyboard: { press(key: string): Promise<void> };
  evaluate<T>(fn: string): Promise<T>;
}
interface PwBrowser {
  newContext(): Promise<{ newPage(): Promise<PwPage>; newCDPSession(p: PwPage): Promise<CdpSession>; close(): Promise<void> }>;
  close(): Promise<void>;
}
const { chromium } = require("playwright") as { chromium: { launch(): Promise<PwBrowser> } };

let m: RunningMikan;
let browser: PwBrowser;
beforeAll(async () => {
  m = await start();
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
  await m?.close();
});

/** 備考欄で IME 変換中に Enter を押し、送信されたかを返す。 */
async function composeAndEnter(withDefect: boolean, commitFirst = false): Promise<{ submitted: boolean; count: number }> {
  await setDefects(m.url, withDefect ? ["BUG-08"] : []);
  const { t, u } = await makeTenant(m.url);
  const ctx = await browser.newContext();
  try {
    const page = await ctx.newPage();
    await page.goto(`${m.url}/login`);
    await page.fill("#username", u("alice"));
    await page.fill("#password", "pw");
    await page.click("#login");
    await page.waitForURL(`${m.url}/`);
    await page.goto(`${m.url}/expenses/new`);
    await page.fill("#date", "2026-12-01");
    await page.selectOption("#category", "旅費交通費");
    await page.fill("#amount", "1200");
    await page.focus("#note");
    const cdp = await ctx.newCDPSession(page);
    // 「えきまで」と打って変換中（未確定）の状態を作り、変換確定の Enter を押す
    await cdp.send("Input.imeSetComposition", { text: "えきまで", selectionStart: 4, selectionEnd: 4 });
    if (commitFirst) await cdp.send("Input.insertText", { text: "駅まで" }); // 変換を確定してから改めて Enter
    await page.keyboard.press("Enter");
    await page.waitForTimeout(500);
    const submitted = !page.url().endsWith("/expenses/new");
    return { submitted, count: (await requests(m.url, t)).length };
  } finally {
    await ctx.close();
  }
}

describe("BUG-08: 変換確定の Enter", () => {
  it("欠陥ありでは変換中の Enter で送信される", async () => {
    const r = await composeAndEnter(true);
    expect(r.submitted).toBe(true);
    expect(r.count).toBe(1);
  });
  it("クリーン版では送信されない", async () => {
    const r = await composeAndEnter(false);
    expect(r.submitted).toBe(false);
    expect(r.count).toBe(0);
  });
  it("クリーン版でも変換確定後の Enter は申請のショートカットとして働く", async () => {
    const r = await composeAndEnter(false, true);
    expect(r.submitted).toBe(true);
    expect(r.count).toBe(1);
  });
});
