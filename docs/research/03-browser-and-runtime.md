# 03. ブラウザ操作エージェントの技術と Codex ランタイムの実務

調査日 2026-12-01。この環境で実際にインストールして動かした版は次のとおり。
Playwright 1.63.0 / Chromium 158（プリインストール）、`@openai/codex` と `@openai/codex-sdk` 0.172.0（npm）、openai/codex ソースは HEAD `9a8b299`（2026-12-01）、
microsoft/playwright は main `f0d64ab`（2026-11-30）、browser-use は main `211fd14`（1.0 系）、`@anthropic-ai/claude-agent-sdk` 0.3.333 / opencode 1.19.6（npm view で版だけ確認）。
「実測」は本環境で実行して得た結果。ChatGPT ログインは手元に無いため、Codex は **Responses API のモック**（`CODEX_API_KEY=dummy` と `-c openai_base_url=...` を使う。codex 自身のテストハーネス `codex-rs/core/tests/common/test_codex_exec.rs` と同じ方法）に向けて動かし、送られたリクエスト本文（ツール一覧・プロンプト）と `--json` のイベントを観察した。実モデルの振る舞い・実際の利用枠消費は**未確認**。

---

## 1. Playwright の a11y スナップショット

### 1.1 形式と参照 ID（一次: `playwright-core/types/types.d.ts`、`packages/injected/src/ariaSnapshot.ts`）
- `locator.ariaSnapshot()` / `page.ariaSnapshot()` は YAML 風のツリーを返す。`mode: "ai"` にすると AI 向けの出力になり、①参照 `[ref=eN]` を付ける、②要素が無くても待たない、③`<iframe>` の中身を展開する（iframe 内の参照は `f1e2` のように接頭辞が付く）。`boxes: true` で `[box=x,y,w,h]`（ビューポート基準）を付けられ、`depth` で深さも制限できる。
- 参照の振り方（実装）: 注入スクリプト内のグローバルカウンタ `lastRef` を増やして `e<N>` を作り、DOM 要素の `_ariaRef` に `{role,name,ref}` として保存する。**role と name が変わらない限り同じ要素は同じ参照のまま**になる（実測: モーダルを閉じる前と後で `textbox "件名"` は `e12` のまま）。参照が付くのは「ボックスが可視で、かつポインタイベントを受ける」要素だけで（`refs: "interactable"`）、ツリー自体は `visibility: "ariaOrVisible"` なので画面外の要素も出力に含まれる。
- 解決方法: `page.locator("aria-ref=e5")`（または `page.getByRef`）を使う。`await locator.normalize()` で `getByRole('textbox', { name: '…' })` のような安定したロケータに変換できる（1.63 で実測）。これは操作列をリプレイするときの鍵になる（§6）。
- Playwright MCP の `browser_snapshot` の実装（`packages/playwright-core/src/tools/backend/{tab,snapshot,response,utils}.ts`）は `page.ariaSnapshot({mode:'ai', depth, boxes})` を呼ぶだけ。操作系のツールは引数 `target` に `^(f\d+)?e\d+$` を受け取り、`getByRef` で解決できなければ `Ref eN not found in the current page snapshot. Try capturing new snapshot.` を返す。操作後は **500ms 待ってから**、そのあいだに出たリクエストの完了（ナビゲーションなら `load`、最大 10 秒）を待ち、**新しいスナップショットを応答に含める**。ネイティブのダイアログとファイル選択は「modal state」として扱い、それを解消するまで他のツールを止める。

### 1.2 実ページでの量（実測、1280×720、o200k_base で数えた概算トークン数）

| ページ | HTML | 既定 snapshot | ai snapshot | 参照数 | ai＋boxes | ビューポート内だけ※ |
| --- | --- | --- | --- | --- | --- | --- |
| demo.playwright.dev/todomvc（3 件追加後） | 691 | 301 | **569** | 39 | 998 | 451 |
| playwright.dev/docs/aria-snapshots | 61,097 | 10,587 | 15,872 | 858 | 26,093 | 1,835 |
| ja.wikipedia「アクセシビリティ」 | 101,733 | 15,349 | 18,859 | 565 | 25,621 | 2,586 |
| www.digital.go.jp | 36,563 | 8,726 | 10,364 | 375 | 14,906 | 881 |
| github.com/microsoft/playwright | 181,424 | 13,720 | 18,381 | 868 | 28,635 | 3,233 |

※ `boxes:true` の出力から、box がビューポートと重なる行だけを残し、box 表記を消したもの（行単位の粗い近似）。
- 日本語は 1 トークンあたり約 2.3 文字（ja.wikipedia の既定 snapshot は 35,431 字で 15,349 tok）。英語の約 4.2 文字と比べて約 1.8 倍のトークンを使う。
- **ページ全体の ai snapshot は 1 万〜2 万トークンになる。ビューポートに絞ると 1/6〜1/12 に減る。** design §3.4 の「ビューポート内＋ランドマーク要約」は数字の上でも妥当。

## 2. 主要エージェントの知覚・グラウンディング方式

| 方式 | 知覚 | グラウンディング | 出典 |
| --- | --- | --- | --- |
| WebArena（基準線） | a11y ツリー（テキスト） | 要素 ID | GPT-4 が成功率 14.41%、人間は 78.24% https://arxiv.org/abs/2307.13854 |
| Mind2Web / MindAct | 生 HTML を小さな LM で候補要素に絞り、LLM が選ぶ | 候補要素の選択 | https://arxiv.org/abs/2306.06070 |
| SeeAct | スクショ（GPT-4V）＋HTML | 人手で接地すれば実サイトで 51.1%。**SoM は Web では有効でなく**、HTML 構造と視覚を併用する方式が最良だが、オラクル接地との差は大きい | https://arxiv.org/abs/2401.01614 |
| WebVoyager | スクショに JS で操作可能要素の番号を重ねる（SoM 系） | 番号 | 実サイト 15 個で 59.1%。テキストのみ版を上回る https://arxiv.org/abs/2401.13919 |
| VisualWebArena | a11y / スクショ＋a11y / スクショ＋SoM を比較 | ID / SoM 番号 | GPT-4 テキストのみ 7.25% → GPT-4V＋スクショ＋a11y 15.05% → GPT-4V＋SoM 16.37%、人間 88.7%。SoM は要素が密な Classifieds で 12.38→17.14% https://arxiv.org/abs/2401.13649 |
| Agent-E | DOM を抽出・ノイズ除去（テキストのみ）＋「変化の観測」 | 要素 | WebVoyager で既存 SOTA を 10–30% 上回る（abstract）。「73.2%」という数値は本文・二次情報にあるが本調査では未確認 https://arxiv.org/abs/2407.13032 |
| UGround | 純粋に視覚。座標でクリック | 視覚接地モデル | テキスト入力を併用する既存エージェントを上回る https://arxiv.org/abs/2410.05243 |
| browser-use | 0.x は操作可能要素に番号を振った DOM のダンプ（＋任意でスクショ）。**1.0 で方式を全面変更**し、モデルが Python の REPL を書き、CDP の a11y ツリーから作る `bu.state()`（既定 3,000 字）と `bu.click(id)` を使う。file input は別途探す | id | ソース `browser_use/ax.py`、`MIGRATING.md`。WebVoyager の成績は二次情報のみで未確認 |
| Stagehand | CDP の a11y ツリー＋DOM の「ハイブリッドスナップショット」。shadow DOM を貫通（`pierceShadow` 既定 true）、iframe を含む | XPath。`observe()` が実セレクタを返し、`act()` は自己修復 | `packages/extension/understudy/a11y/snapshot/capture.ts`、README |
| Skyvern | Vision LLM＋DOM | 要素 | 自社報告: WebVoyager 85.8%、WebBench 64.4%（README から自社ブログへのリンク。ベンダーの主張） |

**どれが「人間らしい利用者の観察」に向くか。** 成功率だけを見れば視覚との併用が有利で（VWA で +7.8pt）、SoM の上積みは要素が密な画面に限られる（全体では +1.3pt）。ただ我々の目的は成功率ではなく**人間がつまずく箇所の再現**であり、a11y ツリーには次の 2 方向の歪みがある。
1. **人間に見えない情報が漏れる**: アイコンだけのボタンの `aria-label`（人間にはゴミ箱の絵しか見えない）、リンクの `/url:`、画面外や視覚的に隠したテキスト。結果として「発見しにくい」という問題を見落とす（偽陰性）。
2. **人間に見える情報が欠ける**: 配置・色・強調・重なり・はみ出し。実測では、todomvc の削除ボタン「×」はホバーするまで不可視なので、参照の無い `text: ×` としか出ない。
→ **a11y を主にしつつ、「人間化」の変換を通す**のが向く。具体的には、ビューポートで切る、`/url` を消す、名前の出所が aria-label だけの要素に印を付ける（または名前を伏せる）。視覚が重要なペルソナと N ステップごとにはスクショを併用する。コントラストなど決定的に判定できるものは axe-core に任せる。

## 3. 典型的な失敗と対策（実測は Chromium 上のローカル HTML で確認）

| 事象 | 実測・一次情報 | 対策 |
| --- | --- | --- |
| ポップアップ／オーバーレイ | 全面を覆う `role=dialog` があっても、**背後の要素に参照が付く**。背後の要素へのクリックは actionability のリトライでタイムアウトする（2 秒で実測） | クリックのタイムアウトを短くし、`intercepts pointer events` のログから遮っている要素を特定して「〜に遮られた」と観測に返す。ネイティブの `dialog` は Playwright の既定で自動的に dismiss されるので、明示的にハンドラを置いて記録する（https://playwright.dev/docs/dialogs） |
| 無限スクロール | ai snapshot はスクロールで読み込まれていない要素を含まない | `scroll` のたびに差分だけを返す。前進判定に「新しい要素の数」を使う |
| 日付ピッカー | `<input type=date>` は `textbox "日付"` としか出ず、型が分からない | 観測に `[type=date]` などの属性を追記する。`fill('2026-12-01')` は通る（実測）。独自のカレンダー UI は SoM／スクショ併用が必要 |
| iframe | 同一オリジンの srcdoc は `iframe [ref=e18]` の下に `f1e2` として展開され、クリックもできた | 異なるオリジンの iframe は未検証。参照の接頭辞を保持する |
| shadow DOM | **open は出る。closed は snapshot にも `getByRole` にも出ない**（件数 0） | closed shadow の中身が必要なら CDP の `DOM.getDocument({pierce:true})` 系（Stagehand 方式）。「見えない」こと自体を所見の候補にする |
| ドラッグ＆ドロップ | `draggable` は `generic` になり、操作できる手がかりが無い。`dragTo` は HTML5 DnD で成功（実測） | `drag(ref, ref)` ツールを用意する。アクターが「ドラッグできる」と気づけないこと自体が UX シグナル |
| ファイルアップロード | file input は `button "添付"` と出る。`setInputFiles` は成功（実測） | `filechooser` イベントを modal state として扱い（Playwright MCP 方式）、ペルソナの「手元ファイル」から選ばせる |
| contenteditable | aria-label 付きの div が **`generic "メモ"`**（textbox ではない）と出る | 観測に「編集可」の印を付ける |
| 日本語 IME | `fill()` は composition イベントを出さない。CDP の `Input.imeSetComposition` → `insertText` では `compositionstart/end` と `isComposing=true` の input が出た。**変換中に `press('Enter')` すると `keyCode=13`（実機は 229）で、フォームが送信された** | 「変換確定の Enter で誤送信」系のバグは `fill` では再現できない。日本語入力のペルソナでは `type` を CDP の composition 列（読み→変換→確定）で実装し、確定の Enter を keyCode 229 相当で送る手段を検証する（CDP の `Input.dispatchKeyEvent` の `windowsVirtualKeyCode` 指定は未検証） |
| 参照の陳腐化 | MCP は再スナップショットを促すエラーを返す | ハーネス側で「直前の snapshot の参照のみ有効」とし、エラーは忍耐を減らす要因として記録する |

## 4. Codex CLI / SDK の実務詳細

### 4.1 呼び出しとイベント
- **SDK の正体**（`sdk/typescript/src/exec.ts`）: `startThread()` から `run()` / `runStreamed()` するたびに、`codex exec --experimental-json` を**子プロセスとして 1 ターンごとに起動**し、プロンプトを stdin に書いて閉じる。2 ターン目以降は `resume <thread_id>` を付ける。`CodexOptions.env` を渡すと `process.env` は**継承されない**。`config` はドット区切りの `--config` に展開される。`TurnOptions.outputSchema` は一時ファイルの `--output-schema` になる。
- CLI を自前で使う場合、**stdin を閉じないと `Reading additional input from stdin...` で止まる**（実測）。`< /dev/null` で回避できる。
- JSONL のイベント（`sdk/typescript/src/{events,items}.ts`、`codex-rs/exec/src/exec_events.rs` 準拠）: `thread.started{thread_id}`／`turn.started`／`turn.completed{usage:{input_tokens,cached_input_tokens,cache_write_input_tokens,output_tokens,reasoning_output_tokens}}`／`turn.failed{error}`／`item.{started,updated,completed}`／`error{message}`。item の種類は `agent_message`・`reasoning`（**要約文**）・`command_execution`・`file_change`・`mcp_tool_call{server,tool,arguments,result,error,status}`・`web_search`・`todo_list`・`error`。
- 実測で分かった注意点:
  - (a) `turn.completed.usage` は**そのターンの全モデル呼び出しの合計**。6 回の呼び出しで 5,000×6=30,000 になった。ステップ単位の値は出ない。
  - (b) トップレベルの `error` イベントは致命的とは限らない（WebSocket→HTTPS の再接続 `Reconnecting... 2/5` が `error` として流れた）。致命的なのは `turn.failed`。SDK の `run()` も `turn.failed` だけで例外を投げる。
  - (c) 既定ではツールが **Code Mode** にまとめられる（後述）。そのため code mode の中から呼ばれた `exec_command` や `apply_patch` の**失敗は item として現れない**。MCP 呼び出しだけは `mcp_tool_call` として出る。
- `--output-schema` で最終メッセージを JSON Schema に従わせられる。`-o` は最終メッセージをファイルに書く。`codex exec resume <id>`／`--last` で再開でき、作業ディレクトリ・sandbox は元のセッションのものを引き継ぐ。`--ephemeral` は rollout を保存しないので、その場合は resume できない（https://learn.chatgpt.com/docs/non-interactive-mode.md）。
- 長時間・常駐で使う場合の代替として **app-server**（JSON-RPC）がある。プロセスが常駐し、`thread/tokenUsage/updated` でトークン使用量を、`account/rateLimits/read`／`updated` で枠ごとの `usedPercent`・`windowDurationMins`・`resetsAt` を受け取れる。experimental な `dynamicTools` を使えば、MCP を介さずにクライアントが直接ツールを提供することもできる（https://learn.chatgpt.com/docs/app-server.md）。

### 4.2 組込みツールは無効化できるか（モックで実測）
既定（設定なし、`gpt-6.2-sol`）のときにモデルへ渡ったツールは次のとおり。`functions.exec`（Code Mode。JS で他のツールを呼ぶ）の配下に `exec_command`・`write_stdin`・`apply_patch`・`view_image`・`web__run`・goal 系・MCP リソース系がある。そのほかに `wait`・`request_user_input`・`clock.sleep`・`collaboration.spawn_agent` など。固定の入力は **約 16.7k トークン**（ベース指示 5.4k、ツール定義 9.1k）。

次の設定で **シェル（`exec_command`/`write_stdin`）・画像・Web 検索・サブエージェント・goal を除去できた**。固定入力は約 7.5k〜9.6k トークンに減った（luna で 7.5k、sol で 9.4k）。

```toml
approval_policy = "never"          # 非対話で使う値。`untrusted` は非サポート、`on-failure` は非推奨（config-reference）
sandbox_mode    = "read-only"
web_search      = "disabled"
[features]
shell_tool = false                 # exec_command / write_stdin が消える（実測）
unified_exec = false
view_image = false
goals = false
apps = false
sleep_tool = false
memories = false
remote_plugin = false              # 未検証。今回 CODEX_HOME/.tmp/plugins に取得物が残っていた
[agents]
enabled = false                    # features.multi_agent は非推奨（警告が error item として出る）
[skills]
include_instructions = false
bundled = { enabled = false }
[mcp_servers.aut]
command = "node"; args = ["…"]     # またはURL（Streamable HTTP。未検証）
env = { PLAYWRIGHT_BROWSERS_PATH = "…" }   # stdio の MCP サーバは親の環境変数を継承しない（実測で Chromium が見つからず失敗）
required = true
default_tools_approval_mode = "approve"   # これが無いと never ポリシーの下で拒否される（下記）
omit_tools_from = ["code_mode"]           # MCP ツールを直接の function として公開（実測）
tool_timeout_sec = 60
```

- 残るのは `exec`（V8 isolate。fs・network・require は無い。`typeof fetch/require/process` はすべて `undefined` だった）、`wait`、`request_user_input(_async)`、`send_message_to_user_async`、code mode 配下の `apply_patch`・MCP リソース系・`clock__curr_time`。
- **`apply_patch` を消す設定は見つからない**。ただし read-only では `patch rejected: writing is blocked by read-only sandbox` で拒否された（実測）。
- 無効化したツールを名指しで呼ばせても `unsupported call: exec_command`、code mode 内からも `tools.exec_command is not a function` になった（実測）。
- **`--sandbox read-only` は「全ファイル読取可」**。モデルに渡る環境文脈は `<entry access="read"><special>:root</special>` だった。ネットワーク制限は「sandbox 内のコマンド」に対するもので、**Web 検索・MCP・apps は対象外**（config-reference の `features.network_proxy` / `permissions.<name>.network.domains` の説明）。つまりシェルを残すと、製品リポジトリも読めてしまう。
- MCP ツールの露出（実測）:
  - 既定: tool search 用の「deferred namespace」になり、モデルは探さないと見えない。
  - `omit_tools_from=["deferred"]`: code mode 配下に並ぶ。
  - `["code_mode"]`: `mcp__aut.observe` のような**直接の function** になる。
  1 ステップ 1 操作の観測には直接公開が向く。code mode だと、1 本の JS で複数の操作をまとめて実行できてしまう。
- **MCP の承認**（`codex-rs/core/src/mcp_tool_call.rs`）: `approval_policy=never` のとき、承認が必要と判定されたツールは即座に拒否される（`MCP tool call requires approval, but approval policy is never`。実測では `mcp_tool_call` の `status:failed` として出た）。既定のモード `auto` では、`readOnlyHint=true`、または `destructiveHint=false` かつ `openWorldHint=false` のツールだけが承認不要になる。対処は、ツールに annotations を付けるか、`default_tools_approval_mode="approve"`／`tools.<t>.approval_mode="approve"` にする（後者で実行されることを実測）。
- trusted project: `codex exec` は trusted なプロジェクトの場合だけプロジェクトの `.codex/config.toml` とプロジェクト定義の MCP を読む。`--trust` は信頼を永続化する。`--ignore-user-config` は `$CODEX_HOME/config.toml` を読まないが、**認証は CODEX_HOME から読む**。`--ignore-rules` もある（non-interactive-mode.md、`codex exec --help`）。

### 4.3 CODEX_HOME・認証
- `CODEX_HOME`（既定 `~/.codex`。指定する場合はディレクトリが既に存在している必要がある）に、config・auth・sessions・SQLite・skills・logs が入る。`CODEX_SQLITE_HOME` で DB だけ別の場所に置ける（environment-variables.md）。
- 資格情報の保存先は `cli_auth_credentials_store = file|keyring|auto|ephemeral`。
  - file のとき `auth.json`（平文のトークン）。ChatGPT ログインのトークンは使用中に自動更新される。`last_refresh` が約 8 日を超えるか 401 を受けると更新し、`auth.json` に書き戻す（auth.md、auth/ci-cd-auth.md）。
  - **keyring のキーは CODEX_HOME の正規化パスの SHA-256**（`codex-rs/login/src/auth/storage.rs: compute_store_key`）。別の CODEX_HOME からは利用者の資格情報を参照できない。
  - file 保存の書き込みは symlink を辿ったうえで rename する（`storage_file::resolve_auth_file`。HEAD のソースで確認）。
  - 更新時の排他は `CODEX_HOME/auth.lock` と、比較してから保存する方式で行う。
- 公式の注意（ci-cd-auth.md）: 「同じ auth.json を並行ジョブや複数マシンで共有しない」「別ジョブが先に更新すると失効しうる」。
- ChatGPT ログインでの自動実行: 公式は「自動化の既定は API キー」としている。ただし信頼できる私有の実行環境なら、ChatGPT 管理の認証で CI を回す手順が案内されている。公開・OSS のリポジトリでは使わないこと、とも書かれている。

### 4.4 モデル・利用枠・規約
- モデルは `-m` / `model=` で指定する。ChatGPT ログインで使えるのは `gpt-6.2-astra`・`gpt-6.2-sol`（Plus 以上）、`gpt-6.1-sol`、`gpt-6.1-terra`、`gpt-6-luna` など（models.md、pricing.md）。gpt-5.4 系・5.5 は ChatGPT ログインでは退役済み。
- 公表されている利用枠（pricing.md）: Plus と Standard Business の 5 時間あたりの local message 数の目安は次のとおり。Astra 6.2: 6–50、Sol 6.2: 17–180、Sol 6.1: 15–160、Terra 6.1: 35–285、**Luna 6: 350–3,000**。Pro は 5 時間枠なし。**週次の上限は「適用される場合がある」とだけあり、数値は非公表**。
  - クレジット単価（入力/キャッシュ/出力、1M あたり）は Sol 6.2 が 50/2.5/250、Luna が 2.5/0.25/12.5 で、**Luna は Sol の 1/20**。
  - 枠に達すると、実行中のターンは完了まで続けられる。超過分は credits を購入するか API キーで続ける。
  - 枠に達したときのエラー文は `You've hit your usage limit… try again at …`（`codex-rs/protocol/src/error.rs`。`resets_at` を含む）。
- 規約（OpenAI Terms of Use https://openai.com/policies/row-terms-of-use/）: 「資格情報の共有・アカウントを他者に使わせることの禁止」「レート制限の回避の禁止」「Automatically or programmatically extract data or Output の禁止」。Codex CLI は自動化用途を公式にサポートしているが、**OSS 配布で他人のサブスクを大量自動消費させる設計**や、複数アカウントでの枠回避は避けるべき。

### 4.5 並列実行
- 同一アカウントの利用枠はセッション間で共有される（並列にしても枠は増えない）。
- 同じ CODEX_HOME を同じマシン上の複数プロセスで使う場合は、`auth.lock` で更新を直列化できる。一方、**CODEX_HOME をコピーして分けると更新の競合**（片方の refresh token が失効する）のおそれがある。
- SQLite はローカルディスクの WAL なら複数プロセスで共有して問題ない。NFS では壊れる（network-file-systems.md）。バッチ用途には「ジョブ専用の CODEX_HOME＋`--ephemeral`」が推奨されている。
- CLI はバックグラウンドの daemon に接続しうる（`daemon_auto_start`、`--no-daemon`）。分離したい場合は `--no-daemon` にする（未検証）。

## 5. Claude Agent SDK と opencode（要点）

| 観点 | Claude Agent SDK（TS 0.3.333、https://code.claude.com/docs/en/agent-sdk/ ） | opencode 1.19.6（https://opencode.ai/docs/ ） |
| --- | --- | --- |
| 組込みツールの無効化 | `tools: string[]` で提供するツールを列挙する（空配列で全部外せるかは未実測）。`disallowedTools` に素の名前を書くとコンテキストから除去される。**`allowedTools` は自動承認するだけで制限にはならない**。`permissionMode:'dontAsk'` で、許可していないものはすべて拒否になる | permission ルール `{action, resource, effect}`。`read/edit/glob/grep/shell/webfetch/websearch/subagent/skill/execute/external_directory` を deny する。**Code Mode の `execute` は `fetch`（ネットワーク）を持つ**ので deny する（deny すると MCP ツールが直接列挙される）。MCP は既定で code mode 経由。サーバ側の `codemode:false` で直接公開になる |
| MCP | `mcpServers`、`strictMcpConfig:true`（.mcp.json・プラグイン・claude.ai コネクタを無視）、`settingSources: []` | 設定の `mcp`。権限の action は `<server>_<tool>` |
| 費用 | result の `total_cost_usd`・`modelUsage` は**同梱価格表によるクライアント側の推定**。`maxBudgetUsd` は超えることがある | 既存調査では「メッセージの cost/tokens」。今回は未確認 |
| サブスク規約 | 「事前承認なしに、第三者の製品が claude.ai ログインやレート制限を提供することは認めない」と明記。商用規約が適用される | プロバイダごとの規約に従う |

## 6. 決定的リプレイ

- 実測: `recordHar`（embed）と `tracing.start({screenshots,snapshots})` で記録したところ、todomvc で HAR 1.06MB、trace 31KB だった。続いて別コンテキストで `routeFromHAR(…, {notFound:'abort'})` を有効にし、`page.clock.install()` で時刻を固定した。この状態で `getByRole` の操作列を再生し、**オフラインで 114ms で同じ結果**（項目「牛乳」）を得た。
- 参照 `eN` は**セッションごとのカウンタ**なので再生には使えない。記録時に `locator.normalize()` で得た role＋name のロケータ（例 `getByRole('textbox', { name: 'What needs to be done?' })`）を操作ごとに残す。Playwright MCP も応答に「Ran Playwright code」として同等のコードを返している。
- 所見の再現確認には 3 段階で使う。
  - ①**操作列の再生（実サーバ）**: 修正前後で現象が残っているか、ステージング環境で確認する。
  - ②**HAR の再生（ネットワークを固定）**: フロントエンドの不具合を、サーバ状態から切り離して決定的に再現する。LLM・SSE など時刻に依存する応答は `notFound:'fallback'` と `context.route` で個別にモックする。
  - ③**trace**: 人が Trace Viewer でその時点の DOM・ネットワーク・コンソールを見る（Issue 添付用）。
- 限界: SSE・WebSocket は HAR での再生が不完全（Playwright 公式の制約は未確認）。認証 Cookie の期限、サーバ側の状態（DB）は HAR では固定できない。対象側のデータはシードとスナップショットで戻す必要がある。

---

## 設計への示唆

1. **ブラウザは我々のプロセスに常駐させ、MCP は Streamable HTTP で出す。** Codex SDK は 1 ターン＝1 プロセスなので、stdio の MCP サーバはターンごとに起動し直されブラウザの状態を失う。行動モデル（忍耐・誤操作）も同じプロセスにあるのが自然。
2. **アクター用の Codex 設定は「消す」方式にする。** §4.2 の TOML（`shell_tool=false`、`omit_tools_from=["code_mode"]`、`default_tools_approval_mode="approve"`）を基準にする。read-only sandbox は「全ファイル読取可」なので、隔離の手段として頼らない。
3. **ツール面の適合テストをモックで自動化する。** `CODEX_API_KEY=dummy`＋`openai_base_url` のモックで、①リクエスト本文のツール一覧に `exec_command`・`web__run`・`view_image`・`spawn_agent` が無いこと、②スクリプト化したモデルが MCP を呼べることを、Codex の版を上げるたびに検査する（verification-strategy §3.4 に追加）。費用ゼロ・認証不要で回せる。
4. **トークンの二乗的な増加に備える。** エピソードを Codex の 1 ターンに委ねると、全ステップの観測が履歴に積み上がる。試算すると、固定 9k＋観測 2.5k×k を 40 ステップ回して入力は約 240 万トークン（大半はキャッシュ）。MCP の戻り値は差分か短い要約にし、全体のスナップショットは `observe` のときだけ返す。`tools.<t>.output_token_limit` を設定する。アクターは **`gpt-6-luna`**（Sol の 1/20 クレジット、5 時間枠の目安は Sol の約 17 倍）を既定にする。
5. **予算は app-server の `account/rateLimits` で事前に制御する。** エラーを検知してから止めるより、`usedPercent` と `resetsAt` でキューの速度を決めるほうがよい。exec の usage はターン合計しか出ないので、ステップ単位の台帳は MCP 側の呼び出しログと合わせて按分する。
6. **観測の「人間化」レイヤを置く。** ビューポートで切る、`/url` を消す、名前が aria-label だけの要素に印を付ける、`type=date`・contenteditable・draggable を明示する、遮られた要素はクリックを短いタイムアウトで失敗させる、closed shadow は見えないものとして扱う。IME は CDP の composition 列で入力する。
7. **再現のためのログを出す。** 操作ごとに `normalize()` したロケータ、HAR、trace を保存し、所見の検証を「操作列の再生 → HAR の再生」の 2 段で行う。

## 我々の設計で見直すべき点・リスク

**§3（アクター）への修正案**
- §3.4「参照 ID を振る（`[e12] button "申請する"`）」→ Playwright の ai モードが持つ参照（`button "申請する" [ref=e12]`、iframe は `f1e2`、role/name が同じなら安定）をそのまま使う。自前で ID を振らない。リプレイ用に `normalize()` の結果を Step に保存する列を §2 の Step に追加する。
- §3.2 のツールに `drag(from,to)`・`upload(ref, file_id)` を追加する。`select` は `<select>` 以外（独自コンボボックス）に効かないことを明記する。`hover` は「ホバーで初めて出る操作」を見つけるために必須（todomvc の × は参照なし）。
- §3.3「非表示要素は観測に出さない」→ ai モードは画面外も出力するので、boxes を使ったビューポートでの切り出しを**ハーネス側で必須**にする。モーダルの背後に参照が付く問題への対処も書く。
- §3.3 の誤操作「近い別要素に置換」は boxes で距離を計算できる（実装手段を明記）。
- 日本語 IME の行動モデル（変換中の Enter、全角/半角の誤り）を §3.3 の機構に加える。

**§4（ランタイム）への修正案**
- §4.1.1「設定の隔離: 実行ごとに一時 CODEX_HOME…認証情報だけは利用者の既定の場所を参照」は**この形では実現できない**。認証は CODEX_HOME から読まれ、keyring のキーも CODEX_HOME のパスから作られる。案は次の 2 つ。
  - (A) **本ツール専用の固定 CODEX_HOME**（例 `~/.aut/codex-home`）を作り、利用者に一度だけ `CODEX_HOME=… codex login` してもらう。config は本ツールが書く。並列実行は同じ HOME を共有し、`auth.lock` で直列化される。
  - (B) 利用者の `~/.codex` のまま、`--ignore-user-config`＋`-c` ですべてを指定する（sessions は利用者の HOME に混ざるので `--ephemeral`）。
  - コピーや symlink で HOME を分ける方式は、更新の競合の危険があるので避ける。(A) を推奨（実認証では未検証）。
- 「`--sandbox read-only`、ネットワーク無効」で隔離するのではなく、**機能フラグでツールそのものを消す**方式にする（§4.2）。「`command_execution` が現れたら中断」は監視としては残す。ただし code mode 内の呼び出しは item に出ないため、**単独の防御としては不十分**。
- MCP の承認（`approve`）と環境変数（stdio は継承しない）、`omit_tools_from=["code_mode"]` を必須項目として表に追加する。
- 「`turn.completed.usage`（入力・キャッシュ・出力・推論トークン）を台帳へ」は**ターン合計**であることを明記する。`error` イベントを致命的とみなさない。
- `complete` を `codex exec --output-schema` で行う場合でも、固定入力は約 7.5–17k トークンかかる（ツール定義＋ベース指示）。バッチ化の方針は妥当で、むしろ強めるべき。
- 同時実行数「設定で 2 まで」: 枠を共有するので、並列にしても総量は増えない。設定値の根拠を「待ち時間の短縮」に限定する。
- `claude-code` の行に `strictMcpConfig:true`・`permissionMode:'dontAsk'`・`tools` での列挙を追記する（`allowedTools` は制限ではない）。

**リスク**
- Codex の設定キーは変化が速い（`multi_agent` が非推奨、docs の移転、0.172 でも code mode が既定）。版の固定と §示唆3 の適合テストが前提になる。
- 実モデルでの挙動（`omit_tools_from` で直接公開したツールを確実に使うか、`request_user_input` を呼んで止まらないか）、ChatGPT ログイン時の WebSocket 経路、週次の枠は未確認。M1 の最初に実アカウントで 1 エピソードを流して確認する。
- OSS 配布時は、ChatGPT サブスク経路を既定で無効にする方針（NFR-SEC-4）を維持する。規約の「programmatically extract Output」条項との関係は、利用者本人がローカルで正規の CLI を使う範囲に限定して説明する。
