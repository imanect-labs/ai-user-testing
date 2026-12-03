import { chromium } from "playwright";
const b = await chromium.launch(); const p = await b.newPage({viewport:{width:1280,height:720}});
await p.setContent(`<header><nav><a href="/x">経費精算</a><button aria-label="メニュー">≡</button></nav></header><main><h1>新規申請</h1><p>説明文です。長い補助テキストがここに入ります。</p><label>金額<input name=a></label><input type=date aria-label=日付><div style="cursor:pointer" onclick="1">クリック可能なdiv</div><button>申請する</button><div style="height:2000px"></div><button>下のボタン</button><dialog open><p>モーダル</p><button>OK</button></dialog></main>`);
const s = await p.locator("body").ariaSnapshot({mode:"ai", boxes:true});
console.log(s);
const loc = p.locator("aria-ref=e8"); console.log("count", await loc.count());
console.log(String(await loc.normalize().catch(e=>e.message)));
await b.close();
