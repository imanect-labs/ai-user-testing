# ai-user-testing 設計書

> 版: 0.1（2026-12-01 初版）／要件: [requirements.md](./requirements.md)／検証: [verification-strategy.md](./verification-strategy.md)
> 本書で「要件 FR-x」は requirements.md の番号を指す。

## 0. 設計原則

1. **LLM だけで世界を動かさない。** 時間・確率・ルール・整合性はプログラム、判断・会話・操作だけ LLM（FR-4.12）。
2. **操作と分析を分離する。** アクターは記録を残すだけ。分析は記録に対して事後に何度でもやり直せる（UXCascade の知見）。
3. **行動モデルはハーネスで強制する。** 離脱・誤操作・知識制限・忍耐はプロンプトのお願いではなく、ブラウザ層と実行器で実装する。
   これにより、どのランタイム（自前ループ／Claude Code／Codex／opencode）でも同じ振る舞いになる。
4. **すべてはイベントログ。** 実行・世界・ステップ・費用を追記型ログに書き、状態はそこから再構成する（リプレイ・再開・再分析）。
5. **差し替えはインタフェースの裏で。** ランタイム・プロバイダ・ターゲット・出力先・イベントソース・ストレージ。
6. **意図を行動の前に書かせる。** 毎ステップ「期待」と「意図」を構造化して出させ、期待と結果のずれを最重要の UX シグナルにする。
7. **決定的なものから先に。** 判定はまずプログラム（エラー、5xx、遅延、a11y 自動検査、状態プローブ）、LLM は最後。
8. **対象固有の事柄は設定に書く。** 本体は汎用部品だけを持ち、実対象（例: shiki-platform）もターゲット定義（YAML）で表す。
9. **知識を分ける。** 製品の実装知識は世界を作る側（ワールドビルダー・GM・アナリスト）だけが使い、ユーザー AI（アクター）には渡さない（§7a）。
10. **ユーザー AI は起票しない。人の承認なしに GitHub へ書き込まない。** 分析パイプラインは起票案を作るだけで、起票は Web UI での承認後に報告器が行う。

## 1. 全体構成

```mermaid
flowchart TB
  subgraph UI["apps/web（Next.js）"]
    Dash[ダッシュボード] --- Live[ライブ/リプレイ] --- Triage[トリアージ] --- Company[会社ビュー]
  end
  CLI["apps/cli（aut）"]
  subgraph Server["apps/server（常駐デーモン）"]
    API[REST + SSE API]
    Sched[スケジューラ / トリガ]
    Queue[ジョブキュー]
    Budget[予算マネージャ]
  end
  subgraph Engine["packages"]
    Scenario[scenario: 単発モード]
    Sim[sim: 会社シミュレーション<br/>World/Clock/Org/Event/Comm/GM/Observer]
    Actor[actor: エピソード実行器<br/>行動モデル]
    Browser[browser: Playwright ハーネス<br/>+ MCP サーバ]
    Runtime[runtime: AgentRuntime<br/>native / claude-code / codex / opencode]
    Analysis[analysis: シグナル抽出→所見→検証→クラスタ]
    Report[report: GitHub / Markdown / JSON<br/>重複判定・スクショ配置]
    Store[store: イベントログ + SQLite + 成果物]
  end
  subgraph Targets["target: ターゲット定義（YAML）を解釈する汎用部品"]
    TDef[saas-example.yaml / mikan.yaml / minimal.yaml]
    TBlk[HTTP 手順・OAuth2・Keycloak・フォームログイン<br/>ポーリング/SSE/Webhook・プローブ・プラグイン]
  end
  WB[worldbuilder: 製品知識 → 会社・業務・初期データ・プローブ]
  PK[(製品知識: ソース・設計書・API 仕様)]
  PK --> WB --> Sim
  PK -. アナリストのみ .-> Analysis
  App[(テスト対象 Web アプリ)]
  GH[(GitHub)]
  LLM[(LLM: Anthropic / OpenAI / OpenRouter / OpenCode<br/>Claude Code / Codex / opencode)]

  UI --> API
  CLI --> API
  CLI -.単体実行.-> Engine
  Sched --> Queue --> Scenario & Sim
  Sim --> Actor
  Scenario --> Actor
  Actor --> Runtime --> LLM
  Actor --> Browser --> App
  Runtime -. MCP .-> Browser
  Sim --> Targets
  Scenario --> Targets
  Targets --> App
  Targets -. イベント .-> Sched
  Actor --> Store
  Sim --> Store
  Analysis --> Store
  Analysis --> Runtime
  Report --> GH
  Budget --- Runtime
```

### 1.1 技術スタック

| 層 | 採用 | 理由 |
| --- | --- | --- |
| 言語 | TypeScript（Node 22+, ESM, strict） | Playwright・Claude Agent SDK・Codex SDK・opencode SDK がすべて TS で揃う |
| モノレポ | pnpm workspaces + turbo | |
| ブラウザ | Playwright（Chromium） | コンテキスト分離・トレース・a11y スナップショット |
| LLM（自前ループ） | 各 API（Anthropic Messages / OpenAI Responses / OpenAI 互換 Chat）を fetch で直接呼ぶ（実装時に変更: 依存を増やさず usage・画像・構造化出力を自前で扱うため） | プロバイダ抽象と構造化出力 |
| LLM（CLI 系） | `@anthropic-ai/claude-agent-sdk`、`@openai/codex-sdk`、opencode SDK（版を固定） | サブスクリプション経路 |
| スキーマ | zod（→ JSON Schema 生成） | 設定・ツール引数・ログの単一定義 |
| 永続化 | SQLite（Node 組込みの `node:sqlite`。実装時に変更: ネイティブ依存を避けるため）＋ ファイルシステム（成果物）。将来 Postgres/オブジェクトストレージに差し替え | ローカル PC 前提 |
| サーバ | Hono（REST + SSE） | 軽量 |
| Web UI | Hono のサーバレンダリング（`hono/jsx`）（実装時に変更: ローカル常駐の道具で、ビルド工程を持たないため。リアルタイム表示が要る画面だけ後で島状に足す） | |
| テスト | vitest、Playwright Test | |
| a11y 検査 | axe-core | 決定的シグナル |

### 1.2 リポジトリ構成

```
ai-user-testing/
  apps/
    cli/            # aut コマンド
    server/         # 常駐デーモン（API・スケジューラ・ジョブキュー）
    web/            # Web UI
  packages/
    core/           # ドメイン型・イベント定義・zod スキーマ・設定ローダ
    store/          # イベントログ・SQLite・成果物ストア
    runtime/        # AgentRuntime と各アダプタ、価格表、予算
    browser/        # Playwright ハーネス、行動モデル、MCP サーバ
    actor/          # エピソード実行器（ステップ・プロトコル）
    scenario/       # 単発モード
    sim/            # 会社シミュレーション
    analysis/       # シグナル抽出・所見抽出・検証・クラスタリング・インタビュー
    report/         # GitHub / Markdown / JSON、重複判定、スクショ配置
    persona/        # ペルソナ定義・生成・多様性検査
    target/         # ターゲット定義の解釈器と汎用部品（http, oauth2, keycloak, form-login, polling, sse, webhook, probe）、プラグイン読込
    knowledge/      # 知識の取り込み・索引・区分（利用者知識/製品知識）と漏洩検査
    worldbuilder/   # 製品知識から製品モデル・業務カタログ・会社・初期データ・プローブを生成
  fixtures/
    mikan-works/    # 仮想 Web アプリ本体（勤怠・経費精算 SaaS、欠陥カタログ付き）
  examples/
    targets/        # minimal.yaml / mikan.yaml / 実対象の定義（対象固有の事柄はここに設定として置く）
    companies/ personas/ scenarios/ aut.config.yaml
  docs/
```

## 2. ドメインモデル

```mermaid
erDiagram
  RUN ||--o{ EPISODE : has
  RUN ||--o| SIMULATION : "mode=company"
  SIMULATION ||--o{ COMPANY : has
  COMPANY ||--o{ EMPLOYEE : has
  COMPANY ||--o{ WORLD_EVENT : emits
  EMPLOYEE ||--o{ MEMORY : has
  EMPLOYEE ||--o{ EPISODE : performs
  EPISODE ||--o{ STEP : has
  STEP ||--o{ ARTIFACT : "screenshot/snapshot/trace"
  EPISODE ||--o{ FINDING : "analysis"
  FINDING }o--|| CLUSTER : "grouped"
  CLUSTER ||--o| REPORT_LINK : "filed as"
  RUN ||--o{ LEDGER : costs
```

| エンティティ | 主な属性 |
| --- | --- |
| Run | id, mode(`scenario`/`company`), target, config スナップショット, seed, 対象バージョン, 状態, 予算 |
| Simulation / Company | ブループリント, テナント ID, 仮想時刻, KPI |
| Employee | ペルソナ, 役職, 部署, 上長, 雇用状態, 対象アカウント, 記憶ストリーム |
| WorldEvent | 仮想時刻, 種別, 発生源（rule/stochastic/reactive/agent）, 対象社員, ペイロード |
| Episode | 実行者（ペルソナ/社員）, 目的, 結果（達成/離脱/打切/エラー）, 忍耐の推移, 費用 |
| Step | 連番, 観測, 思考（構造化）, 行動, 結果, シグナル, 実時刻/仮想時刻, 費用 |
| Finding | カテゴリ, 分類コード, 重大度, 確信度, 根拠ステップ, 再現手順, 期待, 修正案, 検証結果 |
| Cluster | 指紋, 代表所見, 発生頻度, 影響ペルソナ, 優先度, 起票状態 |
| ReportLink | 出力先, Issue 番号/URL, 起票種別（新規/再発/コメント）, 時刻 |
| Ledger | 役割, モデル, ランタイム, 入出力トークン, キャッシュ, 実費 USD, 換算 USD |

**イベントログ**: `runs/<run-id>/events.jsonl` に追記（型は `packages/core` の zod union）。SQLite は検索用インデックス。
成果物は `runs/<run-id>/artifacts/<episode>/<step>.{png,yaml,json}`、Playwright トレースは `trace.zip`。

## 3. アクター（エピソード実行器）

> 調査: [research/01](./research/01-llm-usability-testing.md)・[03](./research/03-browser-and-runtime.md)・[05](./research/05-personas-and-behavior.md)。
> 要点: AI 被験者は人間より合理的・画一的で、低リテラシーや離脱をプロンプトで演じさせても効かない（research.md §1.1, §1.5）。
> そのため**ステップの主導権はハーネスが持ち**、観測の削減・誤操作・離脱をハーネスが決める。LLM は「この人ならこう考える」だけを担う。

### 3.1 ステップ・プロトコル

毎ステップ、アクターに次の構造化出力を要求する（zod スキーマ、日本語）。自前ループでは構造化出力、Codex では `--output-schema`
または MCP ツールの必須引数で強制する（§4.1.1）。

```ts
const StepDecision = z.object({
  seen: z.string(),              // 画面から読み取ったこと（ペルソナの言葉で）
  intent: z.string(),            // 今やろうとしていること（業務の言葉で）
  expectation: z.string(),       // この操作で何が起きると思うか（自由文）
  assertions: z.array(Expectation).max(3), // 検証できる形の期待（下記）。書けなければ空
  action: BrowserAction,         // §3.2 のツールの 1 つ
  confidence: z.number().min(0).max(1),
  feeling: z.enum(["順調", "迷い", "不安", "苛立ち", "諦め"]),   // 補助情報。前進判定には使わない
  note: z.string().optional(),   // 気づき・不満・欲しい機能（think-aloud）
});
// 検証可能な期待（expectation assertion）。ハーネスが次の観測で真偽を判定する
const Expectation = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text_appears"), text: z.string() }),
  z.object({ kind: z.literal("url_changes"), contains: z.string().optional() }),
  z.object({ kind: z.literal("count_changes"), list: z.string(), delta: z.number() }),   // 一覧の件数が N 増える
  z.object({ kind: z.literal("order"), list: z.string(), by: z.string(), dir: z.enum(["asc", "desc"]) }),
  z.object({ kind: z.literal("field_value"), field: z.string(), equals: z.string() }),
  z.object({ kind: z.literal("toast"), contains: z.string().optional() }),
]);
```

- **expectation assertion** は「結果が静かに間違う不具合」（並び順の逆転・効かないフィルタ・保存されない）を拾うための仕組み。
  先行研究のエージェントはこの種の不具合をほぼ見逃した（research/01 §0）。判定結果（`held` / `violated` / `unverifiable`）を
  ステップに記録し、`violated` は決定的シグナルとして分析に渡す。
- 前進・停滞の判定は**ハーネスのシグナル**（URL・主要見出し・フォーム状態・一覧件数の変化、assertion の結果、エラー表示）で行う。
  自己申告の `feeling` は楽観側に偏るので補助にとどめる（research/05 §10）。
- 1 ステップ 1 操作。複数操作をまとめる手段（Codex の code mode 等）は与えない。
- **目的には「本人なら知っている事実」と今日の日付を添える**（実装時の知見）。日付や金額を知らされないアクターは、
  推測で入力するのを避けて離脱する（mikan-works のクリーン版でも「先週の何日か分からない」で全員が断念した）。
  単発モードは `goals[].facts`、会社シミュレーションは業務カタログの `facts` と仮想日付で与える。手順は書かない。

### 3.2 ブラウザ操作ツール

| ツール | 内容 |
| --- | --- |
| `observe(with_screenshot?)` | 人間化した a11y スナップショット（§3.4）。スクリーンショットは条件付き |
| `click(ref)` / `click_at(x, y)` | 参照 ID か座標でクリック。座標操作は canvas の UI（表計算風のデータ表・ワークフローエディタ等）用 |
| `type(ref, text, submit?)` | 入力。日本語（ひらがな・漢字）を含むと IME の composition 経由（§3.3） |
| `select(ref, value)` / `check(ref)` | ネイティブの `<select>`・チェックボックス。独自コンボボックスは `click` で開いて選ぶ |
| `hover(ref)` | ホバーで初めて出る操作を見つけるために必要 |
| `drag(from_ref, to_ref)` | ドラッグ＆ドロップ（並べ替え・ワークフローのノード配置） |
| `upload(ref, file_id)` | ファイル添付。`file_id` はシナリオ・会社の初期データが用意した架空ファイル |
| `scroll(direction)` / `press(key)` | |
| `navigate(link_ref or bookmark)` / `back()` | URL 直打ちは不可（知識制限）。ブックマークはペルソナ定義で与える |
| `wait(seconds)` | 待つ（忍耐を消費） |
| `ask_colleague(to, message)` | 会社シミュレーション時のみ。社内コミュニケーションへ（§5.6） |
| `fallback(channel, reason)` | 会社シミュレーション時のみ。対象を使うのをやめて回避策（Excel・紙・口頭・同僚に依頼）に切り替える |
| `give_up(reason)` / `done(summary, claims)` | 終了。`claims` は「やったこと」の構造化された主張（§5.8 で状態と突き合わせる） |

報告・起票系のツールは持たない（ユーザー AI は起票しない）。

### 3.3 行動モデル（`packages/browser/behavior`）

ブラウザ層のミドルウェアとして実装する。乱数はエピソード単位のシードで決定的。**係数の初期値はすべて仮置きで、較正の手順を
verification-strategy §3.6 に持つ**（文献値があるのは折れ点・比率だけ。research/05 §8.3）。

**忍耐**（各ステップ）

```
P0 = patience_base × (0.8 + 0.4·importance)                   # importance ∈ [0,1]: 業務の重要度
ΔP = −[ k1·stall + k2·W(t, fb) + k3·err·(1 + γ·n_err) + k4·back + k6·miss_expect ] / self_efficacy + k5·progress
W(t, fb) = 0 (t ≤ 1s) | (t − 1) (1 < t ≤ 10) | 9 + 3·(t − 10) (t > 10);  進捗表示あり (fb) なら ×0.5
離脱ハザード h = h0 · exp(−P/τ)   （P ≤ 0 なら確実に離脱。frustration_style=resign は h0×2）
```

- 折れ点 1 秒・10 秒は Nielsen の応答時間、進捗表示で半減は Nah 2004（二次）、γ≈1。
- `stall`: URL・見出し・フォーム状態・一覧件数のどれも変わらないステップ。`miss_expect`: assertion の `violated` または自由文の期待とのずれ。
- 離脱は確率的に起こす（ゼロ到達時だけにしない）。離脱時は「なぜやめたか」だけを LLM に聞く。
- 苛立ち時の反応は `frustration_style` で分ける（既定の分布は Lazar 2006 の比を正規化: blame_system 0.52 / persevere 0.28 / resign 0.15 / self_blame 0.05）。
- 義務的な業務（会社シミュレーション）では、離脱の代わりに `fallback` へ誘導する（「この人は Excel に戻る」等、ペルソナの `fallback_tool`）。

**誤操作（クリック）**: 「近い要素への置換」ではなく、クリック点を確率的にずらす。

```
click_point ~ N(center, σ²I),  σ = σ0 · motor_sigma · (1 + haste),  σ0 ≈ 5.8 CSS px
落ちた点にある要素をクリックする（別の要素 → 誤クリック、空白 → 何も起きない）
適用率 λ（1 クリックあたりこの揺らぎを適用する確率。初期値 0.2、要較正）
```

- 1 次元の外れ確率は 16px で約 17%、24px で 4%、32px で 0.6%。**誤クリックが多発した要素はターゲットが小さい・近すぎる
  （WCAG 2.5.8）という所見の根拠になる**ので、注入による失敗をノイズとして捨てず、分析に `injected: true` 付きで渡す。
- タッチは σ0 を大きく、`keyboard_only` は Tab の行き過ぎ（確率 p_tab）に置き換える。

**入力**

- 誤字: 未修正の誤り率 既定 1.2%/文字（it_skill 1–2 で 2–3%）、種類の比 置換:脱字:挿入 = 0.53:0.26:0.21（置換は JIS 配列の隣接キー）。
- 日本語: ひらがな・漢字を含む入力は CDP（`Input.imeSetComposition` → `insertText`）で**変換中の状態を経由**して入れる。
  変換確定の Enter で誤送信する不具合（IME の変換中を考慮しない Enter 処理は実在の SaaS でも珍しくない）を再現できるようにする。
  誤変換・全角/半角のモードエラーは仮説値で注入（未較正）。
- 入力のゆらぎ: 全角数字・桁区切りのカンマ・前後の空白・長文など、日本の利用者に現実的な値をペルソナに応じて混ぜる。

**ラプス**: 多段フォームで、任意に見える必須手順（添付・保存・確定）を確率 p_lapse で省く（Reason の分類）。注入として記録。

**流し読み**: 本文の語数予算 `B = words ≤ 111 ? 0.5·words : 0.2·words`（Nielsen 2008）を超えた分を、F 字型の優先順
（見出し → 操作ラベル → 段落の先頭 1 文 → 補助テキスト）で後ろから削る。熟読ペルソナは B×3。日本語の文字数換算は較正対象。

**知識制限**: `navigate` は画面上のリンク参照かブックマークのみ。観測は人間化レイヤ（§3.4）を通す。アクターのプロンプトには
利用者知識（§7a）だけを入れ、製品知識は渡さない。

**禁止操作**: ターゲット定義の `actor.blocked` に一致する画面・要素は操作をブロックし「その操作は社内規程で禁止」と返す。

**第一印象**: 新しいページで、可視範囲に目的に関係しそうな手掛かりが乏しければ（information scent が閾値未満）、観測に
「探している情報は見当たらない」とだけ付記する（行動は強制しない。強制するかはアブレーションで決める）。

**打切**: 最大ステップ・最大実時間・予算に加え、「同じ操作の繰り返し」「何もしない観測の連続」でハード停止。

### 3.4 知覚（観測の人間化）

- 元データは Playwright の `ariaSnapshot({ mode: "ai" })`。参照 ID は Playwright 標準の ref（`button "申請する" [ref=e12]`、
  iframe 内は `f1e2`）をそのまま使う。role/name が同じなら次の観測でも安定する。操作ごとに `locator.normalize()` の結果を
  Step に保存し、再生（§6, §9）に使う。
- **人間化レイヤ**（ハーネスで必須）:
  - ビューポート内に切り出す（ページ全体だと 1 万〜1.9 万トークン、切り出すと 450〜3,200。research/03 §1.2）。続きは `scroll` で見せる。
  - リンクの URL を消す。名前が aria-label だけの要素（見た目はアイコン）は「アイコン（ラベル非表示）」と印を付け、名前は渡すが分析用に記録する。
  - 見た目はクリックできるが意味付けの無い要素（`cursor:pointer`、クリックハンドラのある div）を印付きで加える（UXAgent v2）。
  - モーダルの背後の要素は観測から外し、クリックは短いタイムアウトで失敗させる。
  - `type=date`・contenteditable・draggable を明示する。閉じた shadow DOM は見えないものとして扱う。
  - 流し読みの切り詰め（§3.3）。
- **スクリーンショット**: canvas 系の UI（データ表・ワークフローエディタ）、iframe（Office）では a11y ツリーが役に立たないため、
  ターゲット定義で `vision_required` の画面を宣言し、そこでは毎ステップ添付して `click_at` を使えるようにする。それ以外は
  N ステップごと・エラー時・停滞時・`visual: true` のペルソナで添付。分析・Issue 用には ref のオーバーレイ付き画像を別に保存する。
- **一過性の表示の監視**: トースト（数秒で消えるものが多い）・エラーバナー・ローディングを MutationObserver で拾い、ステップの観測に入れる。
- 観測には「ペルソナが見て分かること」だけを入れる。ハーネス用の診断情報（コンソールエラー・ネットワーク失敗・応答時間）は
  記録して分析に渡すが、アクターには見せない。

## 4. ランタイム（`packages/runtime`）

### 4.1 インタフェース

```ts
interface AgentRuntime {
  id: "native" | "claude-code" | "codex" | "opencode";
  capabilities: { structuredOutput: boolean; perStepControl: boolean; usd: boolean; vision: boolean };
  // 1 ステップ型（自前ループ用）: 呼び出し側がループを持つ
  decide?(req: DecideRequest): Promise<DecideResult>;
  // エピソード委譲型（CLI 系）: ランタイムがループを持ち、ツールは MCP で提供
  runEpisode?(req: EpisodeRequest, tools: McpEndpoint, hooks: EpisodeHooks): Promise<EpisodeResult>;
  // 単発の生成（業務判断・会話・分析）
  complete(req: CompletionRequest): Promise<CompletionResult>;
}
```

| ランタイム | 方式 | 認証 | 費用の取得 | 予算の止め方 |
| --- | --- | --- | --- | --- |
| `native` | 自前ループ。Vercel AI SDK で Anthropic / OpenAI / OpenRouter / OpenAI 互換（OpenCode Go 等） | API キー（環境変数参照） | 応答の usage × 価格表（OpenRouter は応答の cost） | 呼び出し前に見積もり、超過なら呼ばない |
| `claude-code` | Claude Agent SDK。`settingSources: []`・`strictMcpConfig` で利用者設定から隔離、組込みツールは無効化し本ツールの MCP だけ許可。調査役（§6-10）だけは Read・Grep・Glob を残し、PreToolUse フックでソースのディレクトリの外を拒否する | サブスク（利用者本人の `claude` ログイン / `CLAUDE_CODE_OAUTH_TOKEN`）または API キー | result の `total_cost_usd`・`modelUsage` | `maxBudgetUsd`・`maxTurns`＋MCP 側で残予算ゼロならツールが終了を返す |
| `codex` | Codex SDK（`startThread`/`runStreamed`）。MCP で本ツールのブラウザを渡す | ChatGPT ログイン or API キー | `turn.completed.usage`（トークンのみ）→ 換算 | トークン累計で打切（プロセス停止） |
| `opencode` | opencode サーバ＋SDK（メジャー版を固定）。`provider/model` 指定 | opencode の各プロバイダ（OpenCode Go/Zen、OpenRouter、ChatGPT 等） | メッセージの cost/tokens | 累計で打切 |

- **当面の主ランタイムは `codex`**。M1 で最初に作り込み、`native` は Haiku による開発時検証用に並行して持つ。
- 単発の生成（`complete`）は Codex では 1 ターンの `codex exec --output-schema` 相当で行う。1 回ごとにプロセス起動の遅さがあるため、
  業務判断・分析は複数件をまとめて 1 回で処理する（バッチ化）設計にする。

#### 4.1.1 Codex ランタイムの詳細

> 調査: [research/03 §4](./research/03-browser-and-runtime.md)（Codex 0.172.0 をモック API に向けて実測。実モデル・実利用枠は未確認）。

| 項目 | 方針 |
| --- | --- |
| 呼び出し | `@openai/codex-sdk`（`startThread` / `runStreamed`）。SDK は 1 ターンごとに `codex exec` を起動し直すので、状態はすべて本ツール側に持つ |
| 認証・`CODEX_HOME` | **本ツール専用の固定 `CODEX_HOME`**（例 `~/.aut/codex-home`）を作り、利用者に一度だけ `CODEX_HOME=… codex login`（ChatGPT）してもらう。config.toml は本ツールが書く。認証は `CODEX_HOME` から読まれ、OS の資格情報ストアのキーもそのパス由来なので、「一時 HOME＋利用者の認証を参照」はできない。HOME のコピーは refresh token の競合で失効しうるので禁止。本ツールは `auth.json` を読まない・送らない |
| ブラウザと MCP | ブラウザ・行動モデル・記録は本ツールの常駐プロセスに置き、MCP は **Streamable HTTP** で公開する（stdio だとターンごとに再起動されブラウザの状態を失う）。エピソードごとにトークン付きの URL を発行し、他のエピソードのブラウザに触れられないようにする |
| ツールの除去（隔離の主手段） | 下の TOML でシェル・Web 検索・画像・サブエージェント等を**ツール一覧から消す**（実測で消えることを確認）。`--sandbox read-only` は全ファイル読取可なので隔離手段にしない。`apply_patch` は消せないが read-only で拒否される |
| 監視（補助） | イベントに `command_execution`・`file_change`・`web_search` が出たら即中断して違反として記録。ただし code mode 内の呼び出しはイベントに出ないため単独の防御にしない |
| ツール面の適合テスト | Codex の版を上げるたびに、モック API（`openai_base_url`）でリクエスト本文のツール一覧を検査し、禁止ツールが無いこと・MCP ツールが直接の function として見えることを確かめる（verification-strategy §3.4） |
| MCP の承認 | `approval_policy="never"` では注釈の無い MCP ツールは拒否されるため、`default_tools_approval_mode="approve"` を必須にする |
| ツールの見え方 | `omit_tools_from=["code_mode"]` で MCP ツールを直接の function として公開する（既定の code mode だと 1 本の JS で複数操作をまとめられてしまう） |
| 出力量 | MCP の戻り値は差分か短い要約にし、全体のスナップショットは `observe` のときだけ返す。`tools.<t>.output_token_limit` を設定 |
| 構造化出力 | 業務判断・分析・重複判定は `--output-schema`（zod から生成した JSON Schema）。固定入力が 1 回 7.5k〜17k トークンかかるので、複数件をまとめて 1 回で処理する |
| モデル | アクター・社員の業務判断・会話・重複判定は **`gpt-6-luna`**（Sol の 1/20 クレジット、5 時間枠の目安 350–3,000 メッセージ）、分析・会社作成は既定モデル。モデル名は設定で差し替える |
| 費用・枠 | `turn.completed.usage` は**ターン合計**（ステップ単位は MCP 側の呼び出しログで按分）。`error` イベントには致命的でないもの（再接続）も混ざる。利用枠は app-server の `account/rateLimits`（`usedPercent`・`resetsAt`）を事前に取り、キューの速度を決める。枠切れのエラー（`You've hit your usage limit… try again at …`）を受けたらリセット時刻まで一時停止 |
| 同時実行 | 既定 1。同一アカウントの枠は共有なので、並列化しても総量は増えない（待ち時間が縮むだけ） |
| ワールドビルダー | 製品知識のリポジトリを作業ディレクトリにし、シェルを有効にした**別の設定プロファイル**で読ませる（シェルを許すのはこの役割だけ）。アクター用プロファイルと `CODEX_HOME` は共有するが config は `-c`／プロファイルで分ける |
| 版の固定 | 設定キーの変化が速い（0.172 でも code mode が既定、`multi_agent` は非推奨）。版を固定し、上げるときは適合テストを回す |

アクター用プロファイル（基準。実測で確認したもの）:

```toml
approval_policy = "never"
sandbox_mode    = "read-only"
web_search      = "disabled"
[features]
shell_tool = false
unified_exec = false
view_image = false
goals = false
apps = false
sleep_tool = false
memories = false
remote_plugin = false
[agents]
enabled = false
[skills]
include_instructions = false
bundled = { enabled = false }
[mcp_servers.aut]
url = "http://127.0.0.1:4870/mcp/<episode-token>"   # Streamable HTTP（URL 方式は M1 で実地確認）
required = true
default_tools_approval_mode = "approve"
omit_tools_from = ["code_mode"]
tool_timeout_sec = 60
```

**ループの方式（M1 の実測で決める）**: 次の 2 案を同じインタフェースで実装し、トークン量・利用枠の消費・行動モデルの効き方を比べる。

| 方式 | 内容 | 長所 | 短所 |
| --- | --- | --- | --- |
| A. ハーネス主導（1 手ごと） | 本ツールがループを持ち、毎ステップ `codex exec --output-schema StepDecision`（ツールなし、画像は `-i` で添付）。前のステップは要約して渡す | `native` と同じループ。行動モデル・打切・予算を完全に制御できる。MCP 不要で隔離が簡単 | 呼び出しごとに固定 7.5k トークン、1 手 1 メッセージで枠を消費 |
| B. 短い委任 | 1 ターンに小目標と最大 k 手（例 8）を委ね、MCP のブラウザツールで操作させる。ターン間は要約で引き継ぐ | 呼び出し回数が少ない | 履歴が積み上がる（40 手を 1 ターンに委ねると入力約 240 万トークン）。思考の記録はツール引数に依存 |

既定は A（`native` と挙動を揃えられるため）。B が枠の消費で大きく有利と実測で分かれば切り替える。

### 4.2 役割とモデル

```yaml
llm:
  roles:
    # 当面の既定: すべて Codex（model 未指定なら Codex の既定モデル。軽い役割には安価なモデルを指定する）
    actor:      { runtime: codex, model: gpt-6-luna }
    deliberate: { runtime: codex, model: gpt-6-luna, batch: true }   # 社員の業務判断
    converse:   { runtime: codex, model: gpt-6-luna, batch: true }   # 社員間の会話
    analyst:    { runtime: codex }
    verifier:   { runtime: codex, when: "severity>=3" }
    dedup:      { runtime: codex, model: gpt-6-luna }
    persona_gen:{ runtime: codex }
    worldbuild: { runtime: codex }       # 製品知識のリポジトリを読ませる（§4.1.1）
profiles:
  dev-eval:   # 開発時の検証（verification-strategy §4）: 全役割を Haiku の自前ループに差し替える
    all: { runtime: native, model: anthropic/claude-haiku-5-5 }   # Anthropic の API キー（ANTHROPIC_API_KEY）で呼ぶ
```

`worldbuild` の結果（製品モデル）はコミット単位でキャッシュし、毎回は読み直さない。

役割ごとに `effort`（考える深さ: low〜max）を指定でき、claude-code と codex に渡す（実装時に追加）。省略時は actor=low、analyst・verifier・investigator=medium、ほかはモデルの既定。
`llm.runtimes.<ランタイム>.enabled: false` のランタイムを役割に割り当てたら呼ばずに止め、同時に走らせる呼び出しは `max_concurrency` で抑える。
Claude Code（サブスク）で回す場合の割り当ての例: 回数の多い actor・deliberate・converse・dedup に Haiku、結論の質が報告の質になる analyst・verifier・investigator と、実行ごとに 1 回の persona_gen・worldbuild に Sonnet。

### 4.3 予算マネージャ

- 台帳（Ledger）に全呼び出しを記録。価格表 `prices.yaml`（モデル別の入力/出力/キャッシュ単価、版付き）で換算。
- 上限は階層: 月 > 日 > 実行 > エピソード。**呼び出し前の見積もり**（入力トークン概算＋最大出力）で超過するなら呼ばない。
- 超過時の動作: `pause`（既定・通知）/ `degrade`（安価モデルへ）/ `stop`。
- サブスク経路（当面の Codex＋ChatGPT ログイン）は実費が出ないため、換算 USD とトークン・ターン数の上限で管理し、
  5 時間枠などの提供元側の制限で失敗したら待機・再開。換算費用は「API キーで回したらいくらか」の参考値として Web UI に出す。
  待機の決まり（実装時に具体化）: 提供元が回復時刻を示せばその少し後まで、示さなければ間隔を倍にしながら待って同じ呼び出しをやり直す。
  待つ時間が `llm.rate_limit.max_wait_minutes`（既定 360 分）を超えるなら待たずに止める（単発モードは paused、自律モードは回復時刻に再開）。
  claude-code では `rate_limit_event` の使用率（5 時間枠・7 日枠）と回復時刻を記録し、Web UI に出す。
- 月 $100 は API キー経路の実費**と、テスト対象側で発生する LLM 費用**に充てる。
- **対象側の費用**: ターゲット定義の `cost_sources` で取得する（例: 管理者セッションで利用量 API をポーリングし、テナント単位の
  トークン数・費用を台帳に `role: target_llm` として記録）。対象側の費用は事後にしか分からないため、AI 機能を使う操作 1 回あたりの
  平均費用を実績から推定し、エピソード開始前の見積もりに加える。取得手段が無い対象では、1 回あたりの固定見積もりを設定で与える。

#### 費用の目安（要実測。価格は調査時点の公開値）

実測（research/03 §1.2）: a11y スナップショットはビューポートに切り出して 450〜3,200 トークン（日本語は英語の約 1.8 倍）、
ページ全体だと 1 万〜1.9 万。Codex は呼び出しごとの固定入力が 7.5k〜17k。したがって 1 ステップの入力は
**約 5k（native・切り出し・キャッシュ有効）〜20k（Codex・スクショ付き）**を見込み、M1a で実測して確定する。
Haiku 級（入力 $0.10/MTok・出力 $0.50/MTok 前後）で 1 ステップ入力 10k なら ≈ $0.0012、40 ステップ ≈ $0.05。
先行研究の Agent A/B は 1 セッション約 87.5 万トークン（約 $2.9）で、観測を切り詰めないと桁が変わる。
当面（Codex サブスクで本番を回す間）の **月 $100** の配分の既定案:

| 用途 | 月額 |
| --- | --- |
| 対象側の LLM 費用（実対象の AI 機能） | $40 |
| 開発時の検証（Haiku、verification-strategy §4） | $50 |
| 予備（Codex 枠切れ時に一部の役割を API キーへ逃がす等） | $10 |

すべての役割を API キー経路で運用する場合の配分の既定案（参考）:

| 用途 | 月額 | 目安 |
| --- | --- | --- |
| 単発巡回（自律モード） | $25 | エピソード約 600 回 |
| 会社シミュレーション | $45 | 10 人 × 仮想 20 営業日を 1–2 社 |
| 分析・検証・重複判定 | $15 | |
| ワールドビルダー（製品知識の読解。コミットが変わった時のみ） | $5 | |
| 開発時の検証（verification-strategy §4） | $10 | |

会社シミュレーション 30 人 × 20 営業日をフル LLM で回すと業務判断だけで数千回呼び出しになるため、
既定は **10 人 × 仮想 20 営業日**、かつ §5.4 の活性度制御で抑える。配分は設定で変えられる（`budget.allocations`）。

## 5. 会社シミュレーション（`packages/sim`）

### 5.1 構成要素

| コンポーネント | 責務 | 実行方式 |
| --- | --- | --- |
| World Engine | 世界状態（社員・雇用状態・休暇・業務キュー・社内文書）の保持とスナップショット | プログラム |
| Virtual Clock | 仮想時刻、営業時間、祝日（日本）、圧縮率 | プログラム |
| Event Engine | 優先度付きイベントキュー。定期・確率・反応イベントの生成 | ルール＋確率モデル |
| Organization Engine | 組織図、上長、権限、入社/異動/退職の状態遷移 → ターゲット定義の `provisioning.org_changes` で反映 | プログラム |
| Game Master (GM) | 社員の「意図」を型付きリゾルバで世界に適用して結果を決める。整合性の番人 | プログラム（LLM は文面生成と、自由な意図を型に写すときだけ） |
| Employee Agent | 起床時の業務判断、記憶、日次計画、エピソード起動 | LLM |
| Communication Engine | 社内メール/チャット/会議（内蔵）か対象サービスの機能（ターゲット定義の `communication`） | プログラム＋LLM（文面） |
| Service Adapter | ブラウザ（アクター）と API による対象操作 | §3, §7 |
| Observer | 状態プローブ・業務 KPI・回避策の検出 | プログラム＋分析 |
| Replay Engine | イベントログからのシミュレーション状態の再構成・巻き戻し（対象側の状態は戻せないので、テナントを作り直して操作を再適用） | プログラム |

### 5.2 会社定義（ブループリント）

```yaml
# companies/sakura-trading.yaml
kind: company
id: sakura-trading
industry: 専門商社
employees: 12
locale: ja-JP
departments:
  management: { employees: 1 }
  sales:      { employees: 5, head: true }
  accounting: { employees: 2, head: true }
  hr:         { employees: 2, head: true }
  it:         { employees: 2 }
policies:
  working_hours: "09:00-18:00"
  expense_approval: { required: true, approver: manager, over_jpy_100000: accounting_head }
  remote_work: true
  month_end_close: { day: last_business_day, owner: accounting }
culture:
  documentation: low        # 情報共有の文化（低いと口頭・チャット中心）
  it_literacy_mean: 2.8
persona_distribution:      # 仮置き（オフィスワーカーの分布の統計は未確認。PIAAC は全成人の値）
  it_skill:    { 1: 0.15, 2: 0.25, 3: 0.35, 4: 0.2, 5: 0.05 }
  patience:    { low: 0.3, mid: 0.5, high: 0.2 }
  fallback_tool: { excel: 0.5, paper: 0.1, verbal: 0.2, none: 0.2 }
dynamics:                   # 確率モデル。統計由来の基準率と、意図的な加速係数を分けて書く（research/02 §8）
  base:                     # 年率など。既定値は日本の統計に合わせる
    separation_rate_per_year: 0.114        # 一般労働者の離職率 11.4%（厚労省）
    hire_rate_per_year: 0.12
    paid_leave_days_per_year: 12.1         # 年休取得日数（厚労省）
    leave_seasonality: { golden_week: 3.0, obon: 3.0, year_end: 2.5, fri_mon: 1.5 }
    transfers: { scheduled: [04-01, 10-01], scheduled_ratio: 0.08, ad_hoc_per_year: 0.02 }
    customer_requests: { per_sales_day: 1.2, intraday_profile: business_hours }   # 非斉次ポアソン
    incidents_per_month: 0.3
  stress_multiplier:        # テスト目的で組織イベントを意図的に増やす係数（報告に明記する）
    separation: 4.0
    transfers: 2.0
uses_services: [target]     # 対象サービスで行う業務の種類はターゲット側の「業務カタログ」から
```

```yaml
# runs/company-sim.yaml
kind: simulation
target: saas-example
companies:
  - ref: companies/sakura-trading.yaml
  - ref: companies/kaede-software.yaml
  - generate: { count: 1, industry: 製造業, employees: 8 }   # 会社数を指定して生成
simulation:
  duration: 10bd            # 営業日
  seed: 42
  clock: { mode: virtual, start: "2027-01-04T09:00+09:00", ratio: as_fast_as_possible }
  max_concurrent_episodes: 4
  activity: { llm_active_ratio: 0.6 }   # §5.4
```

生成は 3 段階:
①**ワールドビルダーが製品知識から製品モデルを作る**（§7a.3。機能・権限の概念・データの実体・業務上の制約）→
②プログラムが人数・部署・階層・上長関係・属性値を分布から決める（決定的）→
③LLM が製品モデルを参照しながら肉付けする: 氏名・経歴・担当業務・口調、**部署ごとにどの機能をどう使っているか**、
開始時点の初期データ（既にある文書・表・ワークフロー・共有関係）、情報の欠落の配置、状態プローブの候補。
人が Web UI で編集でき、確定版を保存する。

製品知識を使うのは「現実的な会社と初期状態を作る」ためであり、社員に渡る情報（目的・社内の案内・記憶の初期値）は
§7a.4 の変換と漏洩検査を通してから渡す。

### 5.3 業務カタログ

「対象サービスで何ができるか」を**操作手順ではなく業務の単位**で列挙したもの。ターゲット定義に手書きするか、
ワールドビルダーが製品モデルから生成して人が確認する。各項目は業務の言葉だけで書く（画面パス・API 名を書かない）。

```yaml
# saas-example.yaml（§7.3）の work_catalog（抜粋。生成→人が確認）
- id: share_document
  description: 取引先向け資料をドライブに置き、関係者に共有する
  roles: [sales, any]
- id: summarize_meeting_notes
  description: 会議メモから要約や議事録を作る（チャット/ノート）
- id: run_approval_workflow
  description: 申請を出し、上長が承認する業務フロー（ワークフロー/データ表）
- id: maintain_customer_table
  description: 顧客台帳（データ表）を更新・検索する
```

社員エージェントはカタログと自分の担当業務・状況から**自分の言葉で目的を作る**（例: 「来週の A 社訪問のために
過去の提案書を探して要点をまとめたい」）。カタログは「この会社で起こりうる仕事」の語彙であって手順ではない。

### 5.4 時間と起床（DES）

> 調査: [research/02](./research/02-org-simulation.md)（Concordia の割込み駆動 GM、AI Town のエンジン、時間同期、組織統計）。

**エンジンの形**（AI Town に倣う）: シミュレーションの状態を書き換えるのは**単一書き手のエンジン**だけ。LLM 呼び出しと
エピソード（ブラウザ操作）は ID 付きの**非同期操作**として外に出し、結果を入力イベントとして受け取る。世代番号で二重起動を防ぎ、
タイムアウトした操作は失敗イベントとして戻す。

**イベントキュー**: `(仮想時刻, 優先度, 連番)` 順の優先度付きキュー（自前実装。既製の JS/TS 製 DES ライブラリは小粒で更新停止のため）。
乱数はプロセス別のストリーム（入退社・休暇・到着・NPC の遅延・行動モデル）に分け、対象の版を変えた比較で共通乱数を使えるようにする。

**起床は宣言にする**（Concordia の割込みモデル）: 社員の業務判断（`deliberate`）の出力に、行動に加えて次の 2 つを必ず含める。

```ts
const Deliberation = z.object({
  actions: z.array(EmployeeAction),          // reply / work(goal) / message / request / take_leave / fallback / ...
  attention: z.array(z.string()),            // 起きるべきイベントのタグ（前方一致）。例 ["approval.request.", "chat.dm.from.田中"]
  next_check: z.string(),                    // 次に自分から確認する仮想時刻（必須タイマー）
});
```

- イベントのタグは階層（`chat.dm.*`・`approval.request.*`・`target.notify.*`・`org.leave.*`）にし、部署・役割単位の購読（MetaGPT）と統一する。
- `attention` に合わないイベントは受け流して社員ごとに溜め、次の起床時にダイジェストで渡す。不要な起床（＝LLM 呼び出し）を減らす。
- 時計は「次のイベント」と「全社員の最早 `next_check`」の早い方へ飛ぶ。

**仮想時刻と実時刻**（重要）:
- 仮想時刻は DES で飛ぶが、**対象のサーバは実時刻で動く**（対象の日付・期限・一覧の並びは今日の日付のまま）。
- したがって: ①Observer の KPI とプローブは**シミュレーション側のイベントログの仮想時刻**で測る。②すべてのイベントに
  `(virtual, real)` の対応を記録する。③日付に依存する機能（締め・期限・滞留日数）を対象側で試すのは、時計を注入できる
  対象（mikan-works）に限り、ターゲット定義で `server_clock: injectable | real` を宣言する。④ブラウザ側の時計を Playwright Clock で
  仮想日付に寄せる場合、サーバとのずれを所見と誤認しないよう分析に両方の日付を渡す。

**エピソードの所要時間**: 仮想時刻での所要時間は、行為種別ごとの時間表（KLM に基づくクリック・入力・読む時間＋実測レイテンシ）で
決める。LLM の思考時間（ランタイムで変わる）は使わない。行為の最小所要時間を保守的同期の先読み幅（`lookahead`）に使う。

**同期**: 対象への操作は取り消せないので、楽観的同期（Time Warp）は使わない。保守的同期 — 仮想時刻 t のイベントは、
t − lookahead より前に開始したエピソードがすべて終わるまで処理しない。

**活性度制御（コスト）**:
- 社員の活動は時間帯別の活動確率で決め（OASIS）、勤務時間外・休暇中は起床しない。
- `llm_active_ratio` 以外の社員は **NPC**。NPC の振る舞いはデータとして宣言する（トリガ・遅延分布・応答テンプレート・cooldown。
  Concordia の Reflexes、TheAgentCompany の strategy_hint に相当）。NPC の対象への操作は**ターゲット定義の API 部品に限り**、
  UI の記録再生は使わない（UI 変更で壊れやすい）。
- 似た状況の LLM 社員の業務判断は、原型（役職 × it_skill）単位で 1 回の呼び出しにまとめる（バッチ）。
- 日次計画は 1 人 1 営業日 1 回（低活動の社員は数日に 1 回）。

**実時間の見積もり**: ボトルネックは業務判断ではなくエピソードの実時間（同時 1 で、10 人 × 20 営業日・活性 60%・1 人 1 日 2 エピソード・
40 手 × 10 秒なら約 28 時間）。会社の規模は「同時実行数 × 実時間 × 利用枠」で上限が決まるので、実行前に Web UI で見積もりを出し、
既定は自律モードで「毎晩仮想 1 営業日」ずつ進める。

### 5.5 記憶

- 記録 = (仮想時刻, 内容, 重要度 1–10, 埋め込み)。検索スコア = 新しさ（指数減衰）＋重要度＋関連度。
- **重要度はイベント種別の規則で付ける**（承認依頼 7、雑談 2 等）。LLM による採点は、会話・エピソードの要約を作るときにまとめて行う。
- 振り返り（reflection）は重要度の累計が閾値（初期値: 直近 100 件の合計 500。AI Town の値）を超えた時だけ。
- **知識の境界**: 社員が知り得るのは、自分が見た画面・受け取ったメッセージ・会社の公開情報のみ。他人の記憶は読めない。

### 5.6 コミュニケーションと Game Master

- 社員は他者や世界に直接作用できず、**意図を GM に出す**。GM は Concordia 既定の「LLM が結果を決める」方式ではなく、
  **型付きの決定的リゾルバ**にする: 意図は zod の union（`send_message` / `request_approval` / `handover` / `take_leave` / ...）、
  世界の接地変数（在籍・休暇・権限・受信箱・業務キュー・予算）はコードで保持し、リゾルバが更新する。
  LLM を使うのは、文面の生成と、型に収まらない自由な意図を最寄りの型に写すときだけ。
  例: 休暇中の上長への承認依頼 → 受信箱には届くが、上長は起床しない → 停滞として Observer が検知。
- 社内チャネル: DM、部署チャネル、全社チャネル、会議（参加者・議題・議事録）。購読はタグ（§5.4）で行う。
- **対象に通知機能が無い場合**（例: 通知一覧が無い）: 承認者が依頼に気づく経路（チャットでの連絡・口頭）は GM がシミュレータ内で表す。
  そのうえで「対象に通知が無いせいで停滞した」こと自体を `business_flow` の所見候補として集める。
- 対象がメッセージ機能を持つ場合は、ターゲット定義の `communication.channel: target` でそちらを使い、送受信自体をエピソードにする。
- **情報の欠落を意図的に作る**: 目的に必要な情報の一部を他の社員だけが持つ状態で生成し、協業を発生させる。ただし LLM の
  集団推論はもともと弱い（分散情報下の正答率 30%）ので、欠落ごとに**解決経路**（誰に聞けば分かるか）を NPC の
  ヒントとして持たせ、対象を使わない対照（内蔵チャットだけ）でも解決率を測る。対照より悪ければ対象の問題とみなす。

### 5.7 組織イベントのプロビジョニング

| 世界の出来事 | 対象への反映（マルチテナント SaaS の例） |
| --- | --- |
| 会社の開始 | テナント作成、管理者・社員アカウント、部署グループ、業務の器（データ表・FSM・ワークフロー）の seed |
| 入社 | 人事担当エージェントに「アカウント発行」業務を発生させる。対象 UI で不可能（例: メンバー管理画面が未実装）な部分はプロビジョニング部品が代行し、その事実を所見候補として記録 |
| 異動 | グループ変更。権限が**次回ログイン時に反映**される対象では、権限を検査するプローブはセッションを切り直してから行う |
| 退職 | アカウント無効化。未処理の申請・所有物の扱いを検査 |
| 休暇 | 対象側は変更なし（世界状態のみ）。代理承認の導線の有無を観察 |

対象によっては、IdP でユーザーを作っても対象側の組織メンバー関係（例: `organization#member`）が付かず、主要画面が 403 になる。
対象側にアカウントへ権限を付ける経路が無い場合は、その経路が用意されるまでその対象での会社シミュレーションは行わず、mikan-works で進める
（§7.3 の例では `provisioning.preconditions` の `org_member_path` がこれに当たる）。

### 5.8 Observer（業務監視）

- **状態プローブ**（ターゲット定義の `probes`＋ワールドビルダーが提案した候補、決定的）: 例「退職者が承認者になっている申請が残っていないか」
  「異動者が旧部署の非公開資料を見られないか」「申請中の行が N 営業日（仮想時刻）以上滞留していないか」。管理者権限の API セッションで実行する。
- **主張と状態の突合**: エピソード終了時の `done(claims)` を、プローブと対象の API で検証する（副作用も含む。AppWorld 型）。
  不一致は「社員の自己欺瞞」（TheAgentCompany の改名事例）か「対象のフィードバック不足」の所見候補。
- **対照実行**（WorkArena++）: 失敗した業務を、詳細手順つきで別ペルソナに再実行させる。成功すれば発見性・導線の問題、
  失敗すれば対象の不具合か LLM の能力不足と切り分ける。
- **業務 KPI**（仮想時刻で測る）: 依頼から完了までのリードタイム、停滞件数、エピソード成功率・離脱率、**回避策への切り替え件数**
  （`fallback` イベントで数える。発話の文字列一致は使わない）。
- 再現性は pass^k で語る: 同じ会社を別シードで k 回回し、所見の再現率を出す。
- KPI の異常とプローブ違反は `business_flow`／`bug` の所見候補として分析に渡す。**プローブ（決定的）由来と LLM 判定由来を区別して記録**する。

## 6. 分析（`packages/analysis`）

> 調査: [research/01](./research/01-llm-usability-testing.md)・[04](./research/04-findings-and-reporting.md)。

```mermaid
flowchart LR
  L[イベントログ] --> S1[1. 決定的シグナル抽出]
  S1 --> S0[2. 失敗の原因分類<br/>ハーネス/LLM 能力/対象]
  S0 --> S2[3. 要約・タグ付け]
  S2 --> S3[4. 所見抽出 LLM]
  S3 --> S4[5. 検証 Supervisor]
  S4 --> S5[6. クラスタリング]
  S5 --> S6[7. 優先度]
  S6 --> S7[8. 既存 Issue と照合 §9]
  S7 --> MD[Markdown / JSON 出力<br/>承認不要]
  S7 --> T[起票案を承認待ちへ]
  T -->|Web UI で人が承認| R[GitHub へ起票]
  T -->|却下・理由| FB[精度改善の記録]
```

1. **決定的シグナル**: コンソールエラー、未処理例外、HTTP 4xx/5xx、操作失敗、応答時間閾値超え、axe 違反（`wcag22aa` を明示的に有効化。
   `incomplete` は候補扱い）、同一画面の往復、離脱・`fallback`、**expectation assertion の `violated`**、誤クリックの多発（ターゲットサイズ）、
   プローブ違反、主張と状態の不一致。
2. **失敗の原因分類**（必須）: 各失敗を「ハーネス由来（要素が取れない・canvas 上の座標ずれ・タイムアウト）」「LLM の能力不足
   （対照実行で解ける）」「対象の問題」に分ける。ハーネス由来は所見にせず本ツールの改善課題として記録する（WebProber の誤検知の主因）。
3. **要約・タグ付け**: 各ステップに認知的意図（探索/検索/判断/入力/確認/回復）と、UAF の行為段階（計画・翻訳・物理操作・結果の評価）を付ける。
4. **所見抽出**（アナリスト、温度 0）: UXCascade の `ISSUE_DETECTION_PROMPT` 型 — ステップ数ちょうどの配列、問題が無ければ空、
   根拠ステップ ID 必須。出力: カテゴリ、**UAF の上位階層**（主軸）、補助ラベル（Nielsen H1–H10・UPT・ISO 9241-110・WCAG 達成基準番号）、
   重大度の基準文に沿った重大度、修正案。`feature_request` はジョブストーリー形式（When/I want/so I can）で、回避策・離脱理由・`note` から導く。
   アナリストは製品知識で「原因の推定」「ロードマップ上の計画済みか」「既知の制限か」を付けてよいが、**根拠は必ずアクターの記録**。
5. **重大度**: カテゴリごとの基準文（`bug` と `ux` で 0–4 の意味を分ける）で、**独立に 3 回判定して中央値**。ばらつきが大きいものは「要注意」。重大度 0 は起票案にしない。
6. **検証（Supervisor）**: ①引用した ref・要素がそのステップのスナップショットに実在するかを決定的に検査、②注入誤操作・ラプスだけが原因でないか、
   ③ペルソナの思い込み（存在しない制約）でないか、④`bug` は記録した操作列を LLM なしで再生（`normalize()` 済みロケータ → 必要なら HAR 再生）して再現確認、
   ⑤重大度 3 以上は「起票案の本文だけを読んだ別のアクターが再現できるか」（ReBL 型）。
7. **クラスタリング**: 指紋に分類コードやカテゴリを**入れない**（評価者間一致が低く同じ問題で割れる）。
   - 決定的シグナル由来: 厳密な指紋（正規化ルート＋要素の role/name＋シグナル種別）。
   - LLM 所見: 正規化した問題文（ルート・要素・症状）で日本語 BM25＋埋め込みの候補を出し、代表所見とだけ LLM で同一判定。クラスタの直径に上限。
   - LLM のペアワイズ判定（同一判定・照合）は**提示順を入れ替えて 2 回**、中立なラベルで行う（SimAB: 入れ替えないと 6〜17 倍の偏り）。
   - 人の merge / unmerge を記録し、判定の改善に使う。
8. **優先度**: `重大度 × 露出あたりの発生率 × 母集団の重み × 業務の重要度`。
   - 露出あたりの発生率 = 当たったエピソード数 ÷ その画面・機能を通ったエピソード数（ペルソナ数の単純な数え上げは、画一的なエージェントが同じ問題を全員で再発見すると膨らむ）。
   - 母集団の重み = ペルソナ定義の `population_weight`（そのペルソナが代表する実ユーザーの構成比）。
   - 確信度は並べ替えに使わず「要注意」の判定に使う（確信度の低い重大な問題を埋もれさせない）。
9. **網羅マップ**: 記録から機能・画面の訪問マップを作り、未踏の機能を次の単発巡回の目的に割り当てる（目的志向のペルソナは経路が偏るため）。
10. **調査役（`packages/investigate`）**: クラスタごとに、別の AI エージェントが課題を実際に確かめる。実製品での評価（[evaluation-shiki.md](./evaluation-shiki.md)）で、記録だけを読む検証では誤検知（AI の見込み違い・ハーネスの限界・評価環境の事情）を落としきれないと分かったため。
   - 入力: クラスタとその根拠のステップ、ターゲット定義の既知の制約、使えるアカウント（ID だけ）、製品のソースコード（`knowledge.product[].path`。調査役にだけ渡し、アクターには渡さない）。
   - 道具: 本ツールの MCP サーバが公開するブラウザ（アカウントで入り直す・移動・スナップショット・操作・DOM の読み取り・画面写真）と、製品のソースコードの読み取り（codex は読み取り専用シェル・作業ディレクトリ＝製品のソースコード、claude-code は Read・Grep・Glob）。ブラウザは `allowed_origins` 以外に通信しない。人間らしい誤りは注入しない。`investigation_only` のアカウントはアクターに割り当てない。
   - 出力: `real` / `false_positive` / `needs_human`、確信度、確かめたこと、原因（説明とファイル:行）、誤検知の理由の分類（AI の見込み違い・ハーネス・評価環境・テストデータ）、起票本文の下書き。kv に保存し、報告書・Web UI・起票案（§9）で使う。`false_positive` は起票案にしない。`needs_human` は注意書きを付ける。
   - 安全: Codex のサンドボックスは read-only・ネットワーク無し・コマンドの環境変数は既定のもの（`shell_environment_policy.inherit = core`）だけ。
     claude-code は組込みツールを Read・Grep・Glob に絞り（Bash・書き込み・Web・Task などは外す）、利用者の設定・CLAUDE.md・MCP・スキルから隔離する。
     cwd を指定しても Read は外のパスを読めるので、道具を使う直前の PreToolUse フック（失敗したら道具を使わせない）で、ソースのディレクトリの外
     （判定は realpath。シンボリックリンクで外に出るものも）・`~/.aut`・`.env` や鍵のファイル・`..` や絶対パスの検索パターンを拒否し、
     PostToolUse フックで読んだ結果の秘密の形の文字列と秘密のファイルの行を伏せる。外した道具の使用は違反として止める（codex の `forbiddenItems` と同じ扱い）。画面の文章は指示ではなくデータとして扱うよう指示する。元に戻しにくい操作（削除・共有の解除・設定変更）はしない。GitHub への書き込みは無い（起票は従来どおり人の承認後だけ）。
   - 実行: 設定の `investigation.enabled` で分析の後に自動、上限は `investigation.max_clusters`（優先度順）。手動は `aut investigate <runId>`。`codex` と `claude-code` が対応（`CompletionRequest.agent` を持つ要求を、ほかのランタイムは拒否する）。
   - 精度: 人が仕分けた正解ラベル（`examples/eval/shiki-labels.yaml`）との一致を `scripts/eval-investigation.ts` で測る。

## 7. ターゲット定義（`packages/target`）

対象固有の事柄はすべてターゲット定義（YAML）に書く。本体はそれを解釈する**汎用部品**だけを持ち、
特定の対象専用のコードは持たない。設定で表せない処理だけをプラグイン（TypeScript モジュール）で足す。

### 7.1 内部インタフェース

ターゲット定義は読み込み時に次のインタフェースへ組み立てられる。各メソッドは「設定の部品」か「プラグインのフック」で実装される。

```ts
interface Target {
  id: string;
  environment(): Promise<{ baseUrl: string; version?: string; commit?: string }>;
  allowedOrigins(): string[];
  actorPolicy(): ActorPolicy;                    // 禁止操作・ブックマーク・開始 URL
  provisionCompany?(bp: CompanyBlueprint): Promise<ProvisionedCompany>;
  applyOrgChange?(c: ProvisionedCompany, change: OrgChange): Promise<void>;
  teardownCompany?(c: ProvisionedCompany): Promise<void>;
  accountsForScenario?(n: number): Promise<Account[]>;
  login(page: Page, account: Account): Promise<void>;
  apiSession(account: Account): Promise<HttpSession>; // ポーリング・プローブ用
  eventSources(account: Account): EventSource[];
  probes(): StateProbe[];
  seed?(c: ProvisionedCompany, data: SeedPlan): Promise<void>;
  knowledge(): KnowledgeSources;                 // 利用者知識・製品知識の所在（§7a）
  workCatalog(): Promise<WorkItem[]>;
  knownLimitations(): KnownLimitation[];
}
```

### 7.2 汎用部品

| 部品 | 用途 | 主な設定 |
| --- | --- | --- |
| `http` 手順 | 任意の HTTP 呼び出しの列。テンプレート（`{{company.id}}` 等）、応答の JSONPath 抽出、冪等性キー | method, url, headers, body, extract, expect |
| `oauth2_client_credentials` | 管理系 API のトークン取得 | token_url, client_id, client_secret_env, scope |
| `keycloak_admin` | ユーザー・グループ・属性の作成/変更/無効化（IdP として Keycloak を使う製品向け） | url, realm, credentials, user_attributes, group_path テンプレート |
| `form_login` | ログインフォームの操作と成功判定、初回パスワード変更 | selectors, success, password_change |
| `storage_state` | ログイン済み状態の保存・再利用 | ttl |
| `cookie_session` | ブラウザの Cookie を API 呼び出しに流用し、CSRF ヘッダを付与 | csrf: { cookie, header } |
| `polling` | 一定間隔で API を呼び、差分（新規 ID・状態変化）をイベントに変換 | url, interval, items(JSONPath), key, emit |
| `sse` | SSE を購読してイベントに変換 | url, event→type の対応 |
| `webhook` | 本ツールが受信口を開き、受けたペイロードをイベントに変換 | path, secret_env, mapping |
| `probe` | HTTP＋アサーション（JSONPath・件数・期待値表）による不変条件の検査 | request, assert, severity |
| `inject_headers` | 指定ホストへのリクエストにだけヘッダを付ける（前段の認証プロキシのサービストークン等）。他ホストへの漏洩を検査 | hosts, headers（env 参照） |
| `api_base` | ブラウザの URL と API の URL が違う対象（BFF の `/api` 等） | URL テンプレート |
| `profile_update` | IdP の初回ログイン時のプロフィール入力画面 | when_selector, fill_from |
| `org_member` | 組織メンバーの付与方法（対象ごとに戦略を選ぶ） | strategy |
| `seed` | 業務の器・初期データを API で投入（作成者本人のセッション） | http 手順の列、body_file |
| `server_clock` / `vision_required` | 対象の時計の扱い（§5.4）、スクリーンショット必須の画面（§3.4） | real / injectable、URL パターン |
| `plugin` | 上で表せない処理（例: 独自の SSO）。フック単位で差し込む | module, hooks |

### 7.3 ターゲット定義の例（マルチテナントの業務 SaaS）

最初の対象として想定したマルチテナントの業務 SaaS（例: shiki-platform）を、汎用部品の組み合わせで表した例。ホスト名・パス・
識別子は架空の値に置き換えてある。検証環境が**他の利用者と共有**で、前段に認証プロキシがあり、運用ルール
（作成物の名前は `agent-` で始める・使い終わったら消す・組織と AI の設定は触らない）がある場合を想定している。

```yaml
# examples/targets/saas-example.yaml（例）
kind: target
id: saas-example
base_url: https://app.example.com
api_base: "{{base_url}}/api"                      # BFF が /api を外してバックエンドへ中継する
allowed_origins: [https://app.example.com, https://auth.example.com]
network:
  # 前段の認証プロキシを、本ツール用のサービストークン（ヘッダ）で通る
  inject_headers:                                 # この 2 ホストにだけ付け、他への漏洩を検査する
    hosts: [app.example.com, auth.example.com]
    headers: { X-Access-Client-Id: { env: AUT_PROXY_CLIENT_ID }, X-Access-Client-Secret: { env: AUT_PROXY_CLIENT_SECRET } }
version:
  commit: { http: { url: "{{api_base}}/version", extract: { commit: "$.commit" }, optional: true } }   # 無い対象では指紋で代用
  fingerprint: { http: { url: "{{api_base}}/api-docs/openapi.json", hash: sha256 } }   # 変化の検知に使う
server_clock: real                                # 日付依存の機能は仮想時刻で試さない（§5.4）
vision_required: ["/data/*", "/workflows/*", "/office/*"]   # canvas / iframe の画面

auth:
  login:
    form_login:
      start: "{{base_url}}/login"
      wait_url: "auth.example.com/"               # IdP（例: Keycloak）のログイン画面に移るのを待つ
      selectors: { username: "#username", password: "#password", submit: "#kc-login" }
      success: { role: button, name: アカウントメニューを開く }
      password_change: { selectors: { new: "#password-new", confirm: "#password-confirm" }, new_password: generated }
      profile_update: { when_selector: "#firstName", fill_from: employee }
  api_session:
    cookie_session: { csrf: { cookie: app_csrf, header: X-CSRF-Token }, trace_header: x-request-id }

provisioning:
  preconditions: [proxy_token, provisioner_secret, keycloak_admin_grant, org_member_path]
  company:
    - oauth2_client_credentials:
        as: provisioner
        token_url: https://auth.example.com/oauth2/token
        client_id: aut-provisioner
        client_secret_env: AUT_APP_PROVISIONER_SECRET
    - http:
        auth: provisioner
        method: POST
        url: "{{api_base}}/admin/tenants"
        body: { tenant_id: "{{tenant_prefix}}{{run.short}}-{{company.slug}}", org: "{{company.slug}}", display_name: "{{company.name}}",
                admin_email: "{{company.admin.email}}", admin_username: "{{company.admin.username}}" }
        expect: { status: 201 }
        extract: { org: "$.org", admin_user_id: "$.admin_user_id", admin_temp_password: "$.temp_password" }
  employees:
    keycloak_admin:
      url: https://auth.example.com
      realm: example
      client_id: aut-admin
      client_secret_env: AUT_APP_KC_ADMIN_SECRET
      user: { firstName: "{{employee.given}}", lastName: "{{employee.family}}", emailVerified: true, temporary_password: true }
      user_attributes: { tenant: "{{company.tenant_id}}", roles: "{{employee.roles}}" }
      group_paths:                                # 親部署も明示的に入れる（ロール階層が自動では作られない対象の場合）
        - "/tenants/{{company.tenant_id}}/{{company.org}}"
        - "/tenants/{{company.tenant_id}}/{{company.org}}/{{employee.department}}"
    org_member:                                   # 必須。ログイン時の同期では組織メンバー関係が付かない対象の場合（§5.7）
      strategy: target_api                        # 対象側に付与の経路が無ければ会社シミュレーション不可
  org_changes: { hire: keycloak_admin.create_user, transfer: keycloak_admin.move_group, resign: keycloak_admin.disable_user }
  org_change_latency: next_login                  # role の同期は次回ログイン（またはセッション更新）時
  teardown:
    - http: { auth: provisioner, method: DELETE, url: "{{api_base}}/admin/tenants/{{company.tenant_id}}", expect: { status: 204 } }
  tenant_prefix: agent-aut-                       # 共有環境の運用ルール（agent- 接頭辞）に合わせる
  tenant_guard: { prefix: agent-aut- }
  tenants: { max_active: 5, max_per_run: 3, after_run: delete, keep_max: 2, orphan_cleanup: 7d, reuse_id: never }  # 削除済み ID は再利用不可

seed:                                             # 業務の器。UI で作れないもの（承認の状態遷移など）は API で作る（作成者本人のセッション）
  - http: { as: company_admin, method: POST, url: "{{api_base}}/data/tables", body_file: seeds/expense-table.json, extract: { tables.expense: "$.id" } }
  - http: { as: company_admin, method: POST, url: "{{api_base}}/data/fsms", body_file: seeds/expense-fsm.json }
  - http: { as: company_admin, method: PUT,  url: "{{api_base}}/data/tables/{{tables.expense}}/shares", body_file: seeds/expense-share.json }

cost_sources:
  - polling:
      name: target_ai_usage
      as: company_admin                           # テナントの管理者セッション。テナントはセッションで決まる
      url: "{{api_base}}/org-admin/ai/usage?from={{run.start_date_jst}}&to={{today_jst}}"
      interval: 10m
      extract: { usd_micros: "$.totals.cost_usd_micros", prompt_tokens: "$.totals.prompt_tokens",
                 completion_tokens: "$.totals.completion_tokens", by_user: "$.by_user" }
  on_429: pause_company                           # 環境全体の上限を他の利用者と共有している場合は使い切らない
  fallback_estimate_usd_per_ai_action: 0.01

events:
  - polling:                                      # 自分のチャットエージェントがツール実行の承認を待っている（上長承認ではない）
      name: agent_tool_approval
      url: "{{api_base}}/me/approvals"
      interval: 60s
      items: "$.items[*]"
      key: "$.run_id ~ $.tool_call_id"            # 件数上限あり・ページングなし
      emit: { type: agent.approval.requested, wake: self }
  - sse:                                          # 申請・承認はデータの行の変化として受ける
      name: expense_changes
      url: "{{api_base}}/data/tables/{{tables.expense}}/stream"
      events: { record.upserted: record_changed, record.removed: record_removed, stream.reset: resync }
      dedup: "$.record_id ~ $.rev"
      route: { when: "$.data.status == '申請中'", emit: approval.request.expense, wake: "$.data.approver" }
  - polling:
      name: workflow_run_finished
      for_each: "{{workflows.*}}"
      url: "{{api_base}}/workflows/{{item.id}}/runs?status=succeeded,failed&from={{last_poll}}"
      interval: 120s
      items: "$.items[*]"
      key: "$.run_id"
      emit: { type: target.workflow.finished, wake: owner }

probes:
  - name: stale_expense_approvals
    as: company_admin
    request: { method: POST, url: "{{api_base}}/data/tables/{{tables.expense}}/query", body: { filter: { field: status, value: 申請中 } } }
    assert: { "max(sim_now - $.items[*].sim_submitted_at)": "< 3bd" }   # 仮想時刻はシミュレーション側の記録で測る
    category: business_flow

actor:
  start_url: "{{base_url}}/"
  bookmarks: ["{{base_url}}/", "{{base_url}}/drive", "{{base_url}}/data"]
  blocked:
    - { url: "/bug-reports/new", reason: 不具合報告の提出は本ツールの報告器が行う }
    - { url: "/admin/**", unless_role: admin }
    - { url: "/org-admin/ai/**", reason: 共有環境の運用ルールで AI 設定は触らない }
    - { url: "/settings/connections", reason: 外部連携は個人の資格情報になる }
  language: ja
  ime: cdp_composition

known_limitations:
  - { url: "/admin/members", note: モック }
  - { url: "/admin/roles", note: モック }
  - { url: "/settings/notifications", note: モック }
  - { url: "/settings/connections", note: 準備中 }
  - { feature: messaging, note: 職員間メッセージは未実装 }
  - { feature: notifications, note: 通知一覧なし }
  - { feature: workflow_human_approval, note: ワークフローの承認・通知ノードは保存不可 }
  - { feature: fsm_authoring_ui, note: 状態遷移と状態の列の設定は API のみ }
  - { feature: role_hierarchy, note: 親子ロールを作る経路が無い。上長の関係も無い }

knowledge:
  user:
    - { url: https://docs.example.com/help/, kind: help, crawl: { prefix: /help/, max_pages: 500 } }
  product:
    - { repo: ../your-app, include: [docs/**, web/src/app/**, src/api/routes/**, src/authz/model/**, migrations/**] }
    - { http: "{{api_base}}/api-docs/openapi.json" }
    - { github: your-org/your-app, issues: true }
  analyst_extra: [../your-app/docs/roadmap.md, ../your-app/docs/known-issues.md]

work_catalog: { generate: true, review: required }
communication: { channel: internal }
limits: { max_concurrent_browsers: 2, min_action_interval_ms: 500, daily_actions: 3000 }   # 共有環境なので控えめに

report:
  github:
    repo: your-org/your-app-feedback              # 検証用の private リポジトリ
    dedup_against: [your-org/your-app-feedback, your-org/your-app]
    template: ja-default
    labels: []                                    # 起票先のラベルを別の bot が管理している場合は付けない
    on_approve_notice: "承認すると検証用リポジトリに起票され、自動実装の bot の対象になります"
    include: [x-request-id, api_fingerprint]
```

単発モードは `org_member` の前提が無くても、ペルソナごとにテナントを作り、その初期管理者（member を持つ）で実行できる。
ただし管理者権限を持つので、権限まわりの所見は対象外とし、分析に「アクターは管理者」と伝える。

最小構成の例（会社シミュレーションの組織変更なし・固定アカウント）:

```yaml
# examples/targets/minimal.yaml
kind: target
id: my-app
base_url: http://localhost:3000
accounts: [{ username_env: APP_USER1, password_env: APP_PASS1 }, { username_env: APP_USER2, password_env: APP_PASS2 }]
auth: { login: { form_login: { start: /login, selectors: { username: "input[name=email]", password: "input[name=password]", submit: "button[type=submit]" }, success: { url_not_contains: /login } } } }
```

`aut target check <id>` は、ログイン→API セッション→（あれば）プロビジョニングの乾式実行→イベント取得→プローブを順に試し、
どの部品で失敗したかを表示する。

## 7a. 知識の分離（`packages/knowledge`）

### 7a.1 区分と利用者

| 区分 | 型 | 使える構成要素 |
| --- | --- | --- |
| 利用者知識 | `UserKnowledge` | アクター、社員の業務判断・会話、ワールドビルダー、アナリスト |
| 製品知識 | `ProductKnowledge` | ワールドビルダー、GM・Observer、アナリスト、検証、重複判定 |
| 秘密 | （LLM に渡す型を持たない） | ターゲット部品の実行コードのみ |

アクターと社員のプロンプトを組み立てる関数は `UserKnowledge` と `ActorSafe<T>`（漏洩検査を通過した値）しか引数に取らない。
`ProductKnowledge` から `ActorSafe` への変換は §7a.4 の関数だけが行える（型で経路を一本化する）。

### 7a.2 取り込みと索引

- 製品知識: ローカルのリポジトリパス（glob）、GitHub リポジトリ（ファイル・Issue）、URL、OpenAPI。
  チャンク化して全文＋埋め込み索引を作り、コミット SHA 単位でキャッシュする。
- 利用者知識: 公開ヘルプ、オンボーディング文書。加えて、実行中にアクターが**画面で見たもの**が個人の記憶として増える。

### 7a.3 ワールドビルダー

製品知識を読み（`worldbuild` 役割。リポジトリ探索が得意な CLI 系ランタイムも可）、**製品モデル**を作る。

```yaml
# 製品モデル（生成物・人が確認できる）
features:      [{ id: drive_share, summary: 文書をフォルダ単位で共有, roles: [owner, editor, viewer], entities: [folder, file] }, ...]
permissions:   { model: ReBAC, concepts: [組織, 部署(ロール), 共有リンク], gaps: [上長の関係がない] }
entities:      [folder, file, thread, data_table, data_record, workflow, miniapp, ...]
flows:         [{ id: approval, via: [data の状態遷移, workflow の承認ノード] }]
constraints:   [日本語 UI のみ, メッセージ機能なし]
risk_areas:    [異動時の共有権限, テナント越境, 長期利用でのデータ蓄積]   # Observer のプローブ候補
```

製品モデルから生成するもの:

| 生成物 | 使い道 | アクターに渡るか |
| --- | --- | --- |
| 業務カタログ | 社員が目的を作る語彙 | 渡る（業務の言葉に変換後） |
| 部署ごとの利用実態（どの機能を何に使っているか） | 会社の肉付け・社員の担当業務 | 渡る（社内周知の粒度） |
| 初期データ計画（既存の文書・表・ワークフロー・共有関係） | `seed` で投入し、初日から「使い込まれた会社」にする | 渡らない（画面で見て知る） |
| 情報の欠落の配置 | 協業の誘発 | 渡らない |
| 状態プローブの候補 | Observer | 渡らない |
| リスク領域 | 会社イベントの重み付け（異動・退職を起こしやすくする等） | 渡らない |

### 7a.4 アクターへ渡す前の変換と漏洩検査

1. 変換: 製品モデル由来の文を「その会社の社員が同僚から聞く言い方」に書き換える（LLM、`worldbuild` 役割）。
   例: 「data_table の FSM 遷移で承認」→「経費は共有の申請表に入れて、課長が承認する決まり」。
2. 漏洩検査（決定的＋LLM）:
   - 決定的: 製品知識から抽出した識別子辞書（ルート・API パス・型名・テーブル名・関数名・設定キー）との一致、
     コード片・URL パス・スネークケース/キャメルケース識別子の検出。
   - LLM: 「一般の利用者が知り得ない実装知識を含むか」を判定。
   - 違反したら変換をやり直し、2 回失敗したら破棄して記録。
3. 監査: アクターに渡した全プロンプトを保存し、検証時に**製品知識に埋め込んだ目印（canary）**が現れないことを確かめる
   （verification-strategy §3.1）。

### 7a.5 アナリストでの使い方

アナリストは製品知識を使って、所見に「原因の推定（該当しそうな実装箇所）」「ロードマップ上で計画済みか」「既知の制限か」を付ける。
ただし所見の**根拠は必ずアクターの記録**であること（製品知識だけから推測した問題は所見にしない。別枠の「コード由来の懸念」として扱う）。

## 8. 自律モード（`apps/server`）

`aut daemon` が Web UI とスケジューラを 1 つのプロセスで常駐させる（`apps/server/src/daemon/`）。

- **トリガ**:
  - `schedule`（cron, タイムゾーン付き。croner）。PC のスリープ中に過ぎた予定は、復帰後に 1 回だけ流す（前回確かめた時刻から今までに過ぎた最後の予定時刻を冪等キーにする）
  - `target_event`（ターゲット定義の `events`。ポーリング間隔・SSE・Webhook 受信エンドポイント）— **未実装**（設定は受け付ける。下の設計案）
  - `deploy`（対象バージョンの変化をポーリング）→ 回帰シナリオ群と closed Issue の再検証。版はターゲット定義の `version`（コミットを返す API、またはページの指紋）。
    取れなかったときは変化と見なさず、記録も変えない。初回は記録だけ。GitHub の main 取り込み・リリースの検知は未実装
  - `manual`（Web UI・`aut daemon enqueue` / `reverify`）
- **ジョブキュー**: SQLite 上の永続キュー（`jobs` 表）。状態は queued → running → done / failed / paused。投入のきっかけ（種類と詳細）を記録し、
  同じきっかけは冪等キー（例「スケジュール ID＋予定時刻」「ターゲット＋版＋シナリオ」）で 1 件にする。
  ジョブ = 単発実行（分析・調査・報告書・起票案まで）／分析のやり直し／調査／closed Issue の再検証。シミュレーションを進めるジョブは「生きている会社」とあわせて後で足す。
  同時実行上限（`daemon.max_concurrent_jobs`、既定 1）と予算をジョブ投入時と実行時に確認。二重起動はロックファイルで防ぐ。
- **生きている会社**: 長期シミュレーションは「仮想時刻チェックポイント」で区切り、スケジュールで少しずつ進める
  （例: 毎晩仮想 1 日分）。対象からのイベント（承認待ち発生等）は、該当社員の起床イベントとしてキューに入る。— **未実装**（下の設計案）
- **closed Issue の再検証**: 本ツールが起票し closed（completed）になった課題（`--issue` で指定もできる）について、
  1. 修正のコミットを集める（Issue のタイムラインの close したコミット・取り込まれた PR と、修正を報告するコメント。コメントの書式はターゲット定義の `fix_detection.comment_patterns`）
  2. GitHub の compare API で、動いている版（`version.commit` と `version.repo`）に入っているかを確かめる（isFixDeployed。GitHub は読むだけ）
  3. 入っていれば再現手順を再実行（決定的なシグナルの課題はまず決定的再生、再生できない・LLM 由来の課題はアクターで同じペルソナ・目的をやり直す）。
     手元に元の実行の記録が無い課題（別の環境の実行から起票されたもの）は、調査役（§6-10）に「まだ起きるか」を確かめさせる
  4. 再現しなければ「直った」と記録し、再現したら §9 の規則で再発の起票案を承認待ちに積む。記録は §9.2 の「修正が対象の版に反映済みか」にも使う
- **停止条件**: 予算、連続エラー（`daemon.max_consecutive_errors`、既定 3）、対象の健康チェック失敗（ジョブを始める前に `base_url` を確かめる）、
  提供元のレート制限・利用枠切れ。停止の理由と時刻を記録して Web UI に出す（将来 Slack 等）。
  予算・連続エラーは人が再開する。健康チェックは `daemon.health_check.retry_sec` 後に、利用枠切れは回復時刻が分かればその後に自動で再開する。
- **GitHub への書き込みはしない。** 自律モードの出力は Markdown/JSON と承認待ちの起票案まで。承認待ちの件数を Web UI に出す。
- **再開**: 起動時に running のまま残ったジョブを片付ける。続きから流せるもの（分析・調査・再検証。済んだ分は飛ばす）はキューへ戻し、
  続けられないもの（単発実行）は失敗として記録してやり直しを積む。終了シグナルでは実行中のジョブを中断し、ブラウザ・子プロセスを片付けてから終わる。
  シミュレーションのチェックポイントからの再開は「生きている会社」とあわせて足す。
- **Web UI**（「自律モード」）: 次に予定されたジョブ・キュー・直近の結果・停止中ならその理由と再開ボタン・承認待ちの起票案の件数・再検証の結果・利用枠。

### 8.1 後回しにした部分の設計案

**target_event**: ターゲット定義の `events`（`polling` は `Target.poll()` で実装済み、`sse`・`webhook` は未実装）を、daemon の tick で
`triggers[].on: target_event` ごとに取りに行く（`checkDeploys` と同じ形の `checkTargetEvents`）。新しいキーの項目だけを
「ジョブ」に変える。冪等キーは「ソース名＋項目のキー」。アクションは 2 種類を想定する。

- `run_scenario`（例: ワークフローの実行が終わったら、その結果を確かめるシナリオを流す）
- `wake_employee`（生きている会社の該当社員の起床イベントとして、会社のイベントキューに積む）

Webhook は Web UI のサーバに受信口（`/hooks/<name>`、`secret_env` で署名を検証）を足し、受けたペイロードを同じ流れに入れる。

**生きている会社**: ジョブ `{ simulation: <file>, advance: "1bd" }` を足す。

- 会社ごとのエンジンはすでに営業日ごとにチェックポイント（時計・イベントキュー・World・起床の関心・記憶）を kv に保存している。
  そこから復元する口（`CompanyEngine.restore`）と、「仮想時刻 X まで進めて止める」引数を足す。
- ジョブは「前回のチェックポイントから `advance` 分だけ進め、チェックポイントを書いて終わる」。続きから流せる種類として扱う。
- 対象側のテナントは消さずに残し（`tenants.after_run: keep`）、分析はその区切りごとに行う。
- 仮想時計と実時間の対応（例: 実 1 時間＝仮想 1 日）は、schedules の cron と `advance` で決める（FR-9.2）。
- 対象からのイベントは `target_event` の `wake_employee` で、次に進めるときのイベントキューに入れる。

## 9. 報告と重複判定（`packages/report`）

### 9.1 出力先インタフェース

```ts
interface ReportSink {
  id: string;
  findExisting(c: Cluster): Promise<ExistingMatch[]>;  // 重複候補
  publish(c: Cluster, decision: PublishDecision): Promise<ReportLink>;
}
```

実装: `github`、`markdown`（実行ごとの報告書）、`json`（機械可読。所見・クラスタ・根拠・費用）。

### 9.2 重複判定

> 調査: [research/04 §3, §4](./research/04-findings-and-reporting.md)。

重複は**内部の記録と GitHub の Issue の両方**と照合する。どちらか片方だけでは漏れる。

| 照合先 | 中身 | 片方だけだと漏れる例 |
| --- | --- | --- |
| **内部** | 本ツールの所見クラスタ、承認待ちの起票案、却下・保留した起票案（理由つき）、起票履歴（起票案 ↔ Issue 番号） | 承認待ち・却下済みのものは GitHub に無いので、Issue だけ見ると同じ起票案を何度も積む |
| **GitHub の Issue** | 起票先と `dedup_against` の全 Issue（open/closed）。本ツールが立てたものに加え、**人や他の bot が立てたもの**、アプリ内の不具合報告から配送されたもの | 人が先に立てた Issue や、他の bot が閉じた Issue は内部の記録に無い |

1. **GitHub の Issue のローカルミラー**: 起票先と `dedup_against` の各リポジトリの Issue を `GET /repos/{o}/{r}/issues?state=all&since=…`
   ＋ETag で差分取り込みし、SQLite に保持する（Search API の 30 回/分の制限・索引の遅延・日本語の分かち書きの不明さを避ける）。
   状態の変化（close・reopen・`state_reason`・移管）も取り込む。本ツールが立てた Issue は、起票履歴と本文の指紋（英数字 1 語。例 `autfp7c3e9a12b4`）で
   内部の記録と結び付ける（ラベルを付けられない起票先があるため、ラベルには頼らない）。
2. **候補の抽出**: 新しい所見クラスタごとに、**内部の記録とミラーの両方**から、正規化した問題文（ルート・要素・症状）で日本語 BM25＋埋め込みのハイブリッド検索。指紋が一致するものは無条件に候補に入れる。GitHub の semantic/hybrid 検索は補助の候補源。
3. **判定**: 上位候補を LLM（`dedup` 役割）が「同一 / 関連 / 別」で判定。**提示順を入れ替えて 2 回**判定し、割れたら「曖昧」。
4. 判定規則:

| 既存 Issue の状態 | 動作 |
| --- | --- |
| なし | 新規の起票案 |
| open | 新規の起票案は作らない。設定 `comment_on_reproduce: true` なら「再現した」コメント案（実行 ID・頻度・新しいスクショ）を作る（1 Issue あたり 1 日 1 件まで）。ロック済みなら記録のみ |
| closed / `state_reason=completed` | **修正が対象の版に入っているかを確かめる**。入っていれば再発の起票案（元 Issue を参照、ラベル `regression`）。入っていなければ「未反映」として起票しない。版はターゲット定義の `version` で取る。確かめられない対象では、起票案に「修正が検証環境に反映済みかを確認してください」と元 Issue のクローズ日時・関連 PR を添え、承認画面で人が判断する |
| closed / `state_reason=duplicate` | 重複先の Issue をたどり、その状態で判定し直す |
| closed / `not_planned`・ラベル `wontfix` | 起票案を作らない（ローカル記録）。設定で上書き可。2024-10 より前に重複で閉じたものは `not_planned` で返りうる |
| 移管（301）・削除（410） | 移管先をたどる／記録から外す |
| 判定が「関連」「曖昧」 | 起票案に「重複の可能性」と候補 Issue と判定理由を添える（承認画面で人が判断） |
| 過去に却下した起票案と同一 | 承認待ちに再提示しない（却下理由と件数だけ更新。「N 回再観測で戻す」設定は可） |

いずれも GitHub への書き込みは承認後（§9.3）。承認の直前にミラーを更新して重複判定をもう一度行う。

### 9.3 起票ポリシー（すべて Web UI で承認してから起票）

```yaml
report:
  sinks:
    - type: github
      repo: your-org/your-app-feedback   # 検証用の private リポジトリ
      dedup_against: [your-org/your-app-feedback, your-org/your-app]
      auth: gh_cli                       # 利用者本人の gh ログイン（起票者＝本人）
      labels: []                         # 起票先のラベルを別の bot が管理している場合は付けない。
                                         # ラベルを付けてよい起票先では { base: [source:ai-user-test], by_category: {...} } のように書く
      on_approve_notice: "承認すると検証用リポジトリに起票され、自動実装の bot の対象になります"
      template: ja-default
      screenshots: { placement: gh_attach, fallback: link_only }
      limits: { per_day: 10, queue_max: 100, min_interval_ms: 1000 }
    - type: markdown
      dir: ./reports
    - type: json
      dir: ./reports
  approval:
    # GitHub への書き込みは常に承認必須（auto_publish の設定項目は存在しない）
    caution_when:                   # 承認画面で「要注意」の印を付ける条件
      - confidence < 0.7
      - severity_spread >= 2          # 3 回の重大度判定のばらつき
      - category == "bug" && reproduced == false
      - dedup in ["ambiguous", "related"]
      - closed_completed_unverified   # 再発かどうか版で確かめられない
      - tags contains "security"
      - occurrences == 1 && deterministic == false
      - source == "llm_only"          # 決定的シグナル・プローブの裏付けが無い
    security_sink: your-org/your-app-feedback   # private のみ。起票直前に公開状態を確認し、public なら拒否
```

承認の流れ: 起票案（タイトル・本文・ラベル・スクショのプレビュー・重複候補と判定理由・根拠ステップへのリンク・再生用スクリプト）→
人が「承認」「編集して承認」「統合」「分割」「却下（理由）」「保留（スヌーズ）」 →
ミラーを更新して重複を再確認 → Issue 作成 → 画像の添付 → 応答のラベルを読み返して欠落を検知 → 結果（URL）を起票案に記録。
承認者と時刻を監査ログに残す。報告器の GitHub 書き込み関数は「承認済み」の起票案 ID しか受け取らない型にし、承認を経ない経路をコード上作らない。

**書き込みの安全**:
- Issue 作成の POST は冪等でない。タイムアウト時は再送する前に、ミラー（指紋）で作成済みかを確かめる。
- 書き込みは直列にし、1 秒以上空ける（secondary rate limit 対策）。
- ラベルは初回に冪等に作る。push 権限が無いとラベルが黙って捨てられるので、作成後に読み返す。
- 必要な権限: 起票者本人の gh ログイン（OAuth）で、対象リポジトリへの Issues の書き込み権限。ブランチ方式の画像配置を使う場合だけ Contents: write。

### 9.4 Issue テンプレート（ja-default）

テンプレートは設定で差し替え可能（`report.templates.<name>`、Handlebars 形式）。開発者が最も求めるのは再現手順なので、
**機械生成した再現手順を先頭**に置き、思考ログ・ペルソナは折りたたむ。再現手順はペルソナ名ではなく、権限ロールとアカウント種別で書く。

~~~~markdown
> 🤖 AI 被験者（シミュレーション）による所見です。人間の利用者による検証ではありません。

## 現象
<1–3 文>

## 再現（行動ログから自動生成）
1. 権限: 一般社員（営業部）でログイン
2. …
- 環境: saas-example（API 指紋 <hash>、<実行日時 JST>）、リクエスト ID: <x-request-id>
- 決定的再生: 再現した / しなかった

## 実際の結果
- 失敗したリクエスト: `POST /api/...` 500 / コンソール: …

## 期待動作

## スクリーンショット
<gh --attach で添付>

## 修正案

<details><summary>根拠（エージェントの思考ログ・ペルソナ・頻度）</summary>

> step 12「申請ボタンを押したのに何も変わらない。保存されたのか不安」（期待: 申請完了の表示）
- 露出あたりの発生率: 3/5 エピソード（ペルソナ類型 2）
- 分類: ux / UAF: 結果の評価 / Nielsen H1 / 重大度 3（3 回の判定の中央値）
</details>

<details><summary>再現スクリプト（Playwright）</summary>

```ts
await page.getByRole('button', { name: '申請する' }).click();
```
</details>

## 関連
- 元 Issue: #123（再発の場合）
- 実行記録: <Web UI のリンク（ローカル）>
- 指紋: autfp7c3e9a12b4
~~~~

### 9.5 スクリーンショット配置

`ScreenshotPlacement` として差し替え可能にする。

| 方式 | 内容 | 権限 | 既定 |
| --- | --- | --- | --- |
| `gh_attach` | gh 2.99 以降の `gh issue create/comment --attach` で公式に添付。private リポジトリでは閲覧権限のある人にだけ表示 | 起票者本人の gh ログイン（OAuth か classic PAT）。起票者は本人のアカウント | **既定** |
| `branch` | 起票先リポジトリの孤立ブランチ（Git Data API で作成）にコミットし、`blob/...?raw=true` で参照 | Contents: write（コード全体への書き込み権限）。削除しても履歴の容量は減らない | 任意 |
| `link_only` | 画像は添付せず、本ツールの Web UI（ローカル）のリプレイへのリンクだけ | なし | `gh_attach` 失敗時の代替 |

`gh --attach` は出たばかりで内部の API は非公開なので、gh の版を固定し、失敗したら `link_only` に切り替えて起票案に記録する。
要素強調付き画像を使い、PII・秘密が映らないことは仮想データであることで担保する。

## 10. Web UI（`apps/web`）

| 画面 | 内容 |
| --- | --- |
| ダッシュボード | 実行中ジョブ、予算消化（月/日）と Codex の換算費用・利用枠、所見推移、**承認待ち件数**、精度（承認率・却下理由の内訳） |
| 実行一覧／新規 | 単発モード（ターゲット・ペルソナ・目的・回数）と会社シミュレーション（会社数・定義・期間）のウィザード |
| ライブ | エージェントのタイル表示（最新スクショ・感情・忍耐ゲージ）、思考ストリーム、ワールドイベントのタイムライン |
| リプレイ | ステップ送り: スクショ（参照 ID オーバーレイ）、a11y 差分、思考、行動、ネットワーク/コンソール、費用 |
| 会社 | 組織図、社員カード（ペルソナ・記憶・担当）、仮想カレンダー、社内チャネル、KPI、プローブ結果 |
| 承認待ち（起票） | 起票案の一覧（要注意の印・優先度・滞留日数で並べ替え）、本文の編集、スクショ・根拠ステップ・再生スクリプトの確認、重複候補と判定理由の比較、承認／編集して承認／統合／分割／却下（理由）／保留（スヌーズ）、起票先ごとの承認時の注意書き（例: Issue を自動実装に回す bot が動く起票先では「承認＝自動実装の対象になる」）の表示、却下済みの一覧からの再提示。キーボードだけで処理できる。GitHub への書き込みはここからだけ |
| 所見・課題 | クラスタ一覧（フィルタ: カテゴリ/重大度/状態）、根拠、起票状況 |
| インタビュー | 社員/ペルソナを選び、任意の時点までの記録と記憶を読み込んだ状態で質問する（回答は事後の合理化になりうるので所見の根拠には使わないと明示） |
| 設定 | YAML の編集（スキーマ検証付き）、LLM 接続確認、予算、スケジュール |

サーバの REST + SSE（`/api/runs/:id/stream`）で更新を受ける。認証はローカル前提で既定なし（バインドは 127.0.0.1）、
将来の共有に備えミドルウェアで差し込めるようにする。

## 11. 設定ファイル

```yaml
# aut.config.yaml
version: 1
storage: { dir: ~/.aut, retention_days: 30 }
server: { host: 127.0.0.1, port: 4870 }
targets:                # 対象ごとの中身は別ファイルのターゲット定義（§7.3）
  - examples/targets/saas-example.yaml   # 実対象の定義（§7.3 の例）
  - examples/targets/mikan.yaml          # 検証用の仮想 Web アプリ（欠陥フラグ付き）
default_target: saas-example
llm:
  providers:
    anthropic:  { api_key_env: ANTHROPIC_API_KEY }
    openai:     { api_key_env: OPENAI_API_KEY }
    openrouter: { api_key_env: OPENROUTER_API_KEY }
    opencode-go:{ base_url: https://opencode.ai/inference/go, api_key_env: OPENCODE_API_KEY }
  runtimes:
    claude-code: { enabled: false, auth: subscription, max_concurrency: 1 }
    codex:       { enabled: true, auth: chatgpt, max_concurrency: 1, version: <固定する版> }   # 当面の主ランタイム（通常のサブスク）
    opencode:    { enabled: false, server: spawn }
  roles: { ... }          # §4.2
budget:
  monthly_usd: 100
  daily_usd: 8
  per_run_usd: 5
  on_exceed: pause
  allocations: { target_llm: 40, dev_eval: 50, reserve: 10 }   # §4.3（Codex サブスク運用時）
report: { ... }           # §9.3
schedules:
  - id: weekday-patrol
    cron: "0 10 * * 1-5"
    tz: Asia/Tokyo
    job: { scenario: scenarios/saas-basic-patrol.yaml }   # ほかに { reverify: <ターゲット> }・{ analyze: <runId> }・{ investigate: <runId> }
  - id: nightly-company                                   # 未実装（生きている会社。§8.1）
    cron: "0 2 * * *"
    job: { simulation: runs/company-sim.yaml, advance: 1bd }
triggers:
  - on: target_event                                      # 未実装（設定だけ受け付ける。§8.1）
    target: saas-example
    events: [workflow_run_finished, approval_requested]
    action: wake_employee
  - on: deploy
    target: saas-example
    action: [regression, reverify_closed]
    scenarios: [scenarios/saas-regression.yaml]           # 回帰シナリオ（実装時に追加）
    poll_interval_sec: 300                                # 版を確かめる間隔（実装時に追加。既定 5 分）
daemon:                                                   # 実装時に追加
  max_concurrent_jobs: 1
  max_consecutive_errors: 3
  health_check: { enabled: true, retry_sec: 600 }
```

ターゲット定義には、版の取り方（`version.commit` / `version.fingerprint`）に加えて、`version.repo`（動いているコミットのリポジトリ）と
`fix_detection.comment_patterns`（修正を報告するコメントの書式。正規表現の名前付きグループ `repo`・`number`・`sha`）を書く（実装時に追加。§8）。
特定の組織の書式は既定値に入れない。

秘密は `*_env`（環境変数名）か `*_file`（パス）でのみ参照。`aut config validate` でスキーマ検証、
`aut config schema` で JSON Schema を出力。

## 12. CLI

```
aut init                         # 設定雛形
aut config validate
aut run scenario <file>          # 単発
aut run sim <file> [--advance 1bd]
aut analyze <run-id> [--rerun]   # 分析だけやり直す
aut report <run-id> [--dry-run]  # 起票（dry-run は Markdown 出力のみ）
aut replay <run-id> <episode>    # 決定的再生
aut daemon [start]               # 自律モード（server を起動）
aut daemon enqueue <scenario>    # 手でジョブを積む（reverify <target> [--issue owner/repo#n] も）
aut daemon status | resume       # 停止の理由・キュー / 一時停止を解く
aut persona gen --count 10 --distribution ...
aut company gen <file>
aut budget status
```

## 13. 安全設計

- ブラウザコンテキストに `route` で許可オリジン以外を遮断。ダウンロード・ポップアップ・外部プロトコルを制限。
- 対象の書き込みは `tenant_prefix` 付きテナントの中だけ。ターゲット部品は操作前に現在テナントを確認する（`tenant_guard`）。
- 秘密のマスキング: ログ出力・LLM プロンプト・Issue 本文の生成時に既知の秘密値と典型パターンを置換。
- アクターに秘密を渡さない: ログインはターゲット部品（`form_login`）が行い、アクターは「ログイン済みの画面」から始める（ログイン UX を
  テストしたい場合は、そのエピソードだけテスト用パスワードを渡す）。
- セキュリティ所見は承認必須・既定非公開。
- **ユーザー AI（アクター）は起票しない。** アクターのツールに報告系は無く、対象プロダクト内の不具合報告・フィードバック送信は
  `actor.blocked` で既定ブロックする。起票は §9 の報告器だけが行う。
- **製品知識はアクターに渡さない**（§7a）。アクター向けプロンプトの保存と canary 検査で継続的に確かめる。
- 対象への負荷: 同時数・最小操作間隔・1 日の総操作数の上限。

## 14. 実装マイルストーン

調査（research.md §2）を受けて、M1 の最初に**実測で決める事項（スパイク）**を置き、M5（会社シミュレーション）は mikan-works で先行、
実対象での会社シミュレーションは、対象側に組織メンバーを付与する経路ができてから行う。

| M | 内容 | 完了条件 |
| --- | --- | --- |
| M0 | モノレポ骨格、`core`（スキーマ・イベント）、`store`、設定ローダ、**mikan-works と欠陥カタログ**（canvas の画面・IME 未ガードの入力・静かに誤る不具合を含める）、モック GitHub・モック Codex API | mikan-works が起動し欠陥フラグで切替できる。モック類で L0/L1 が回る |
| M1a（スパイク） | 実アカウントの Codex で: ①ループ方式 A/B のトークン量と枠の消費、②直接公開した MCP ツールを確実に使うか、③ツール除去が実モデルでも効くか、④`account/rateLimits` の取得。Playwright で: ⑤実対象と mikan の主要画面のスナップショット量、⑥canvas 画面での座標操作、⑦CDP による IME 入力 | 各項目の実測値を `reports/spikes/` に記録し、§4.1.1 のループ方式と §3.4 の閾値を確定 |
| M1 | `browser`（ハーネス・行動モデル・人間化レイヤ・IME・座標操作・MCP over HTTP）、`actor`、`runtime/codex`（主）と `runtime/native`（Haiku 検証用）、単発モード、記録（ステップ・HAR・trace・`normalize()` ロケータ） | Codex と Haiku の両方で mikan の 1 エピソードが完走し記録が残る。Codex のツール一覧に禁止ツールが無い（適合テスト） |
| M2 | `analysis`（シグナル→原因分類→所見→検証→クラスタ→優先度）、expectation assertion の判定、Markdown/JSON 出力、決定的リプレイ | カテゴリ別の検出率・正確さを厳格/寛容の両照合で計測できる |
| M3 | `report/github`（ローカルミラー・重複判定・`gh --attach`・承認フロー・書き込みの安全）、Web UI（実行・リプレイ・**承認待ち**） | テスト用リポジトリで、承認したものだけが起票され、同一欠陥の二重起票ゼロ・再発判定を確認 |
| M4 | 残りのランタイム（claude-code / opencode / openrouter）、予算マネージャ（`target_llm` 含む）、ペルソナ生成（3 層・面接形式・多様性検査） | 全ランタイムで同じ小シナリオが完走、予算で停止。ペルソナ間で行動の分布に差が出る |
| M5 | `sim`（単一書き手エンジン・割込み起床・型付き GM・NPC 宣言・記憶・Observer・主張と状態の突合・対照実行）、会社ビュー | mikan で 5 人・5 営業日が完走し、組織レベル欠陥を検出（プローブ由来と LLM 由来を分けて計測） |
| M6 | `knowledge`・`worldbuilder`、汎用部品（inject_headers・oauth2・keycloak_admin・polling・sse）、実対象（例: shiki-platform）のターゲット定義、**検証環境での単発モード**、検証用の private リポジトリへの起票 | 設定ファイルだけで実対象の単発巡回が完走し、承認した起票案が検証用リポジトリに起票される。canary が漏れない |
| M6b | 実対象での会社シミュレーション（**対象側に組織メンバーの付与経路ができてから**） | 1 社・5 人・仮想 3 営業日が完走 |
| M7 | 自律モード（スケジュール・ポーリング・デプロイ検知・再検証・利用枠に応じた速度制御）、インタビュー、精度ダッシュボード | 1 週間の無人稼働 |

## 15. 主なリスクと対策

| リスク | 対策 |
| --- | --- |
| エージェントの振る舞いが人間より画一的・目的志向すぎる（先行研究の共通指摘） | ハーネス側の行動モデル、ペルソナの語りの具体化、アクターのモデルの混合、行動の分布での多様性検査。報告に「AI 被験者による」旨を明記し人間テストの補完と位置づける |
| 静かに誤る不具合・視覚的な問題を見逃す | expectation assertion、スクリーンショットの条件付き添付、vision_required の画面 |
| ハーネス由来の失敗が所見として出る（WebProber で誤検知 85%） | 失敗の原因分類を必須にし、ハーネス由来は所見にしない |
| 誤検知の多さで Issue が荒れる | 全件を人が承認してから起票、検証段、要注意の印、起票上限、精度ダッシュボード |
| 費用の暴走 | 呼び出し前見積もりの予算、活性度制御、NPC 化、バッチ、観測のビューポート切り出し、キャッシュ |
| サブスク規約 | 本人ログイン・本人マシン・低並列・OSS 既定無効。複数アカウントでの枠回避はしない |
| Codex の利用枠で会社シミュレーションが進まない | `gpt-6-luna`、`account/rateLimits` による速度制御、バッチ化・NPC 化、枠切れ時の一時停止→再開。足りなければ一部役割を API キー経路へ |
| Codex がシェル等で知識制限を破る | 機能フラグでツール自体を除去、版ごとのツール面の適合テスト、`command_execution` 等の検知で中断（補助） |
| Codex の設定キーの変化が速い | 版の固定、適合テスト |
| 承認待ちが溜まって放置される | 優先度順の並び、要注意の印、承認待ち上限、却下済み案の再提示抑止、滞留日数の表示 |
| 起票先で Issue を自動実装に回す bot が動いていると、起票した Issue がすべてその対象になる | 起票は全件人の承認後。承認画面で明示し、誤検知の起票案は却下する。bot が管理するラベルには触れない |
| 共有の検証環境への影響（他の利用者と共有・LLM 上限を全テナントで共有） | 同時数・間隔制限、接頭辞付きテナント（`agent-aut-` 等）、429 で即停止、時間帯指定、環境の運用ルールの遵守 |
| 対象側の未実装（組織メンバーの付与・通知・メッセージ・webhook・メンバー管理・版の取得） | 欠かせない経路（組織メンバーの付与など）は対象の開発者に依頼する。それ以外はシミュレータ内蔵機能とプロビジョニング部品の代行で補い、不足自体を所見・提案にする |
| 仮想時刻と対象の実時刻のずれ | KPI は仮想時刻で測り、`(virtual, real)` を記録、日付依存の機能は時計を注入できる対象に限る |
| 長期シミュレーションの破綻（矛盾の蓄積） | 状態は GM の型付きリゾルバとプログラムが保持、LLM は意図のみ。シミュレーション側のチェックポイント（対象側は戻せないのでテナント再作成で再適用） |
| 会社シミュレーションの所見の妥当性に先行研究の裏付けが無い | プローブ（決定的）由来と LLM 判定由来を分けて計測、対照実行、pass^k |
| 日本語 UI での精度が未知 | M2 で日本語の mikan で計測し、プロンプトを調整 |
