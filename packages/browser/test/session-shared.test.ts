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

describe("画面が落ち着いたかの判定（settle）", () => {
  it("画面を移ったときに取り残されたリクエストと、開いたままの SSE を待たない", async () => {
    const { createServer } = await import("node:http");
    const { BrowserSession } = await import("../src/session.ts");
    const { TargetDef, PersonaBehavior, Rng } = await import("@aut/core");
    const held: import("node:http").ServerResponse[] = [];
    const srv = createServer((req, res) => {
      if (req.url === "/slow") return void held.push(res); // 応答しない（画面を移ると取り残される）
      if (req.url === "/sse") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: hi\n\n");
        return void held.push(res);
      }
      res.writeHead(200, { "content-type": "text/html" });
      if (req.url === "/") res.end(`<p>first</p><script>fetch("/slow")</script>`);
      else res.end(`<p>next</p><script>new EventSource("/sse")</script>`);
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
    const target = TargetDef.parse({ kind: "target", id: "t", base_url: base, auth: { login: { form_login: { start: `${base}/`, selectors: { username: "#u", password: "#p", submit: "#s" }, success: { role: "button", name: "x" } } } } });
    const s = new BrowserSession({ target, behavior: PersonaBehavior.parse({}), rng: new Rng(1), role: "member" });
    try {
      await s.start();
      await s.page.goto(`${base}/`);
      await new Promise((r) => setTimeout(r, 300));
      await s.page.goto(`${base}/next`);
      expect(await s.settle(6000)).toBeLessThan(3000);
    } finally {
      await s.close();
      for (const r of held) r.destroy();
      srv.close();
    }
  });
});

describe("入力欄として見えない編集領域への入力", () => {
  it("本文をクリックしてから ref なしの type で打てる。入力位置は観測に出る。何も選んでいなければ失敗する", async () => {
    const { createServer } = await import("node:http");
    const { BrowserSession } = await import("../src/session.ts");
    const { TargetDef, PersonaBehavior, Rng } = await import("@aut/core");
    const srv = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<h1>ノート</h1><div id="ed" contenteditable="true" style="min-height:80px;border:1px solid #ccc"><p>入力するか、「/」でコマンドを呼び出す…</p></div>`);
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
    const target = TargetDef.parse({ kind: "target", id: "t", base_url: base, actor: { ime: "fill" }, auth: { login: { form_login: { start: `${base}/`, selectors: { username: "#u", password: "#p", submit: "#s" }, success: { role: "button", name: "x" } } } } });
    const s = new BrowserSession({ target, behavior: PersonaBehavior.parse({ typing: { error_rate: 0, ime_error_rate: 0 } }), rng: new Rng(1), role: "member" });
    try {
      await s.start();
      await s.page.goto(`${base}/`);
      const before = await s.act({ type: "type", text: "決定事項" });
      expect(before.ok).toBe(false); // 入力位置が無い
      expect(before.error).toContain("入力できる場所が選ばれていない");
      const box = (await s.page.locator("#ed").boundingBox())!;
      await s.act({ type: "click_at", x: box.x + 20, y: box.y + 20 });
      const obs = await s.observe();
      expect(obs.view.text).toContain("入力位置: 本文の編集領域");
      const r = await s.act({ type: "type", text: "年末のあいさつ回りは12月15日から" });
      expect(r.ok).toBe(true);
      expect(await s.page.locator("#ed").innerText()).toContain("年末のあいさつ回りは12月15日から");
    } finally {
      await s.close();
      srv.close();
    }
  });
});
