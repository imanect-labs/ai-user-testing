import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { type BrowserAction, type TargetDef, PersonaBehavior, Rng, resolveSecret } from "@aut/core";
import { BrowserSession } from "@aut/browser";

/**
 * 調査役のブラウザ（design §6.5）。ターゲット定義のアカウントで入り直して、別の立場から状態を確かめられる。
 * 人間らしい誤り（押し間違い・誤字）は入れない（exact）。通信できる先はターゲット定義の allowed_origins のまま。
 * パスワードは道具の外に出さない（アカウントは ID で指定する）。
 */
export class InvestigatorBrowser {
  private readonly sessions = new Map<string, BrowserSession>();
  private current?: BrowserSession;
  currentAccount?: string;

  constructor(
    readonly target: TargetDef & { __dir?: string },
    private readonly artifactDir?: string,
  ) {}

  accounts(): { id: string; role: string }[] {
    return this.target.accounts.map((a) => ({ id: a.id, role: a.role }));
  }

  /** 未ログインのブラウザ（ログイン画面・公開ページの確認用） */
  async anonymous(): Promise<BrowserSession> {
    return this.use("__anonymous__", async (s) => s);
  }

  async loginAs(accountId: string): Promise<BrowserSession> {
    const a = this.target.accounts.find((x) => x.id === accountId);
    if (!a) throw new Error(`アカウント ${accountId} はターゲット定義に無い（使えるもの: ${this.accounts().map((x) => x.id).join(", ") || "なし"}）`);
    return this.use(accountId, async (s) => {
      await s.login(resolveSecret(a.username) ?? "", resolveSecret(a.password) ?? "");
      return s;
    });
  }

  private async use(key: string, init: (s: BrowserSession) => Promise<BrowserSession>): Promise<BrowserSession> {
    let s = this.sessions.get(key);
    if (!s) {
      s = new BrowserSession({ target: this.target, behavior: PersonaBehavior.parse({}), rng: new Rng(1), role: this.target.accounts.find((x) => x.id === key)?.role, artifactDir: this.artifactDir, axe: false, exact: true });
      await s.start();
      await init(s);
      this.sessions.set(key, s);
    }
    this.current = s;
    this.currentAccount = key;
    return s;
  }

  session(): BrowserSession {
    if (!this.current) throw new Error("先に login_as でアカウントを選ぶ（ログインしない確認なら login_as に anonymous を指定）");
    return this.current;
  }

  async close(): Promise<void> {
    for (const s of this.sessions.values()) await s.close().catch(() => {});
    this.sessions.clear();
    this.current = undefined;
  }
}

/** ページ全体のアクセシビリティ・スナップショット（参照 ID 付き。座標は省く）。長すぎれば切る。 */
export async function snapshotText(s: BrowserSession, maxChars = 14000): Promise<string> {
  const obs = await s.observe({ maxLines: 400 });
  const raw = obs.raw.replace(/\s*\[box=[^\]]*\]/g, "");
  const head = `URL: ${new URL(obs.url).pathname}${new URL(obs.url).search}\nタイトル: ${obs.title}\n`;
  return head + (raw.length > maxChars ? `${raw.slice(0, maxChars)}\n…（${raw.length - maxChars} 文字を省略。dom_query で絞って調べる）` : raw);
}

/**
 * DOM を読み取り専用で調べる処理（ブラウザ内で実行）。文字列で渡す: 関数で渡すと、変換ツール（tsx/esbuild）が付ける
 * 補助関数（__name 等）がブラウザ側に無く、実行時に失敗するため。
 */
const DOM_QUERY_SCRIPT = `(sel, lim) => {
  let els;
  try { els = Array.from(document.querySelectorAll(sel)); } catch (e) { return { error: "セレクタが不正: " + e.message }; }
  const keep = /^(id|role|name|type|href|for|tabindex|contenteditable|disabled|title|placeholder|alt)$|^aria-|^data-testid$/;
  return {
    count: els.length,
    elements: els.slice(0, lim).map((el) => {
      const attrs = {};
      for (const a of Array.from(el.attributes)) if (keep.test(a.name)) attrs[a.name] = a.value.slice(0, 120);
      const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      return {
        tag: el.tagName.toLowerCase(),
        attrs,
        class: String(el.className || "").slice(0, 80),
        text: String(el.innerText || el.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 160),
        editable: !!el.isContentEditable,
        visible: !!rect && rect.width > 0 && rect.height > 0,
        children: el.children.length,
      };
    }),
  };
}`;

/** DOM を読み取り専用で調べる（要素の数・属性・役割・文字）。 */
export async function domQuery(s: BrowserSession, selector: string, limit = 20): Promise<string> {
  const lim = Math.min(Math.max(1, limit), 50);
  const r = await s.page.evaluate(`(${DOM_QUERY_SCRIPT})(${JSON.stringify(selector)}, ${lim})`);
  return JSON.stringify(r, null, 1).slice(0, 12000);
}

const ACT = {
  click: { description: "参照 ID の要素をクリックする（snapshot の [ref=…]）", shape: { ref: z.string() } },
  click_at: { description: "座標をクリックする（canvas の画面など）", shape: { x: z.number(), y: z.number() } },
  type: { description: "文字を入力する。ref を省くと、いま入力位置がある所に打つ", shape: { ref: z.string().optional(), text: z.string(), submit: z.boolean().optional() } },
  select: { description: "選択欄で選ぶ（表示文字列か値）", shape: { ref: z.string(), value: z.string() } },
  press: { description: "キーを押す（Enter・Escape・Tab など）", shape: { key: z.string() } },
} as const;

/** 調査役の道具（MCP）。書き込みは対象のアプリの画面操作だけ。GitHub やファイルには触れない。 */
export function buildInvestigatorMcp(ib: InvestigatorBrowser): McpServer {
  const server = new McpServer({ name: "aut-investigator", version: "0.1.0" }, { capabilities: { tools: {} } });
  const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
  const guard = async (fn: () => Promise<ReturnType<typeof text> | { content: unknown[] }>) => {
    try {
      return (await fn()) as never;
    } catch (e) {
      return { isError: true, content: [{ type: "text" as const, text: `失敗: ${(e as Error).message ?? String(e)}` }] } as never;
    }
  };
  server.registerTool(
    "accounts",
    { description: "ログインに使えるアカウント（ID と役割）を一覧する", inputSchema: z.object({}), annotations: { readOnlyHint: true } },
    async () => guard(async () => text(JSON.stringify(ib.accounts()))),
  );
  server.registerTool(
    "login_as",
    { description: "指定のアカウントでログインしたブラウザに切り替える（別の利用者から見た状態を確かめる）。anonymous で未ログイン", inputSchema: z.object({ account_id: z.string() }) },
    async ({ account_id }: { account_id: string }) =>
      guard(async () => {
        const s = account_id === "anonymous" ? await ib.anonymous() : await ib.loginAs(account_id);
        return text(`${account_id} のブラウザに切り替えた（URL: ${new URL(s.page.url() || ib.target.base_url).pathname}）`);
      }),
  );
  server.registerTool(
    "goto",
    { description: "対象のアプリのパスを開く（例: /drive）。他のサイトには行けない", inputSchema: z.object({ path: z.string() }) },
    async ({ path }: { path: string }) =>
      guard(async () => {
        const s = ib.session();
        const url = new URL(path, ib.target.base_url);
        if (url.origin !== new URL(ib.target.base_url).origin) throw new Error("対象のアプリの中のパスだけ開ける");
        await s.goto(url.toString());
        return text(await snapshotText(s));
      }),
  );
  server.registerTool(
    "snapshot",
    { description: "いまの画面のアクセシビリティ・スナップショット（ページ全体・参照 ID 付き）", inputSchema: z.object({}), annotations: { readOnlyHint: true } },
    async () => guard(async () => text(await snapshotText(ib.session()))),
  );
  server.registerTool(
    "dom_query",
    { description: "CSS セレクタで DOM を読み取り専用で調べる（要素数・役割・aria 属性・文字・編集可能か）", inputSchema: z.object({ selector: z.string(), limit: z.number().int().optional() }), annotations: { readOnlyHint: true } },
    async ({ selector, limit }: { selector: string; limit?: number }) => guard(async () => text(await domQuery(ib.session(), selector, limit))),
  );
  server.registerTool(
    "screenshot",
    { description: "いまの画面の画像（canvas で描かれた表などを目で確かめる）", inputSchema: z.object({}), annotations: { readOnlyHint: true } },
    async () =>
      guard(async () => {
        const png = await ib.session().page.screenshot();
        return { content: [{ type: "image" as const, data: png.toString("base64"), mimeType: "image/png" }] };
      }),
  );
  server.registerTool(
    "wait",
    { description: "秒数待つ（非同期の表示を待つ。最大 10 秒）", inputSchema: z.object({ seconds: z.number() }), annotations: { readOnlyHint: true } },
    async ({ seconds }: { seconds: number }) =>
      guard(async () => {
        await new Promise((r) => setTimeout(r, Math.min(Math.max(0, seconds), 10) * 1000));
        return text(await snapshotText(ib.session()));
      }),
  );
  for (const [name, def] of Object.entries(ACT)) {
    server.registerTool(name, { description: def.description, inputSchema: z.object(def.shape) }, async (args: Record<string, unknown>) =>
      guard(async () => {
        const s = ib.session();
        const r = await s.act({ type: name, ...args } as BrowserAction);
        const after = await snapshotText(s);
        return text(`${r.ok ? "成功" : `失敗: ${r.error ?? ""}`}\n${after}`);
      }),
    );
  }
  return server;
}
