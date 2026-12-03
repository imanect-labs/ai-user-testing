import type { Page } from "playwright";

/** 日本語（ひらがな・カタカナ・漢字・全角記号）を含むか。 */
export function needsIme(text: string): boolean {
  return /[　-ヿ㐀-鿿＀-￯]/.test(text);
}

/**
 * IME の変換中の状態を経由して入力する（design §3.3、research/05・06）。
 * Playwright の fill/type は composition を出さないため、変換確定の Enter で誤送信する不具合を再現できない。
 * CDP: Input.imeSetComposition（変換中）→ 確定の Enter（keyCode 229、isComposing）→ Input.insertText（確定）。
 */
export async function imeType(page: Page, text: string, opts: { pressEnterToCommit?: boolean } = { pressEnterToCommit: true }): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  try {
    // 文節ごとに変換するイメージで、句読点で区切る
    const chunks = text.split(/(?<=[、。，．\s])/).filter(Boolean);
    for (const chunk of chunks) {
      if (!needsIme(chunk)) {
        await page.keyboard.type(chunk);
        continue;
      }
      await cdp.send("Input.imeSetComposition", { text: chunk, selectionStart: chunk.length, selectionEnd: chunk.length });
      if (opts.pressEnterToCommit !== false) {
        // 変換確定の Enter。実ブラウザでは keydown(keyCode=229, isComposing=true) が届く
        await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 });
      }
      await cdp.send("Input.insertText", { text: chunk });
      if (opts.pressEnterToCommit !== false) {
        await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
      }
    }
  } finally {
    await cdp.detach().catch(() => {});
  }
}
