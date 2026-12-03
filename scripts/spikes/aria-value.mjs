import { chromium } from "playwright";
const b = await chromium.launch(); const p = await b.newPage();
await p.setContent(`<label>金額<input id=a></label><label>備考<textarea id=t></textarea></label><select aria-label=科目><option>A</option><option selected>B</option></select><input type=checkbox aria-label=確認 checked>`);
await p.fill("#a", "1,200"); await p.fill("#t", "メモ");
console.log(await p.locator("body").ariaSnapshot({mode:"ai"}));
console.log("---default"); console.log(await p.locator("body").ariaSnapshot());
await b.close();
