# ai-user-testing

[English](README.md)

ペルソナを持った AI に実際のブラウザで Web アプリを使わせ、その思考と行動の記録を事後に分析して、課題を体系的に取り出すフレームワーク。
取り出すのは、UX の問題・バグ・アクセシビリティ・機能提案・非機能要件の指摘です。
結果は Markdown / JSON の報告書に出します。GitHub の Issue にも出せますが、**Web UI で人が承認したものだけ**です。

B2B 向けには**会社シミュレーション**があります。仮想の会社（部署・上長関係・方針）を宣言的に定義すると、社員エージェントが仮想の営業日の中で日常業務として製品を使います。
「上長の休暇中に承認が止まる」「異動後も承認者が旧上長のまま」のような、組織と時間の中でしか起きない問題を見つけます。

> **状態: 初期版（v0.1）。** 実際の LLM で、同梱のデモアプリと実製品の両方に対して試しています。
> 実製品は、手元で動かした公開の業務 SaaS [shiki-platform](https://github.com/imanect-labs/shiki-platform) です。
> shiki では 17 エピソードの 1 回が約 $0.09。最終回の課題 18 件のうち 8 件は実在の問題でした（共有の表示の不具合、読み上げソフトで読めない表など）。
> 誤検知は 4 件、人の判断が要るものが 6 件でした。
> 同じ 18 件を調査役に確かめ直させた結果、人の仕分けとの一致は 18 件中 13 件でした。本物の問題を捨てた件も、誤検知を本物とした件もありませんでした（1 件あたり約 $0.01）。
> LLM は Codex（ChatGPT ログイン）のほか、Claude Code（利用者本人の Claude のサブスク）でも全役割（調査役を含む）を動かせます。
> **自律モード**（`aut daemon`）で常駐させると、時刻や新しい版の公開をきっかけに巡回し、閉じた課題の修正が効いているかも確かめ直します。
> 対象システムのイベントをきっかけにする巡回と、会社シミュレーションを毎晩少しずつ進める「生きている会社」は未実装です。
> 本番相当の環境、実製品での会社シミュレーションはまだ確かめていません。
> 詳しくは [docs/evaluation-shiki.md](docs/evaluation-shiki.md)。粗い部分や互換性のない変更がありえます。

## 使い方

詳しくは [docs/usage.md](docs/usage.md)（使い方）と [docs/how-it-works.md](docs/how-it-works.md)（仕組み・図解）。

```bash
pnpm install
pnpm exec playwright install chromium

# 検証用の仮想アプリ（勤怠・経費精算）。欠陥 28 件を個別に ON/OFF でき、誤検知の測定用に欠陥でない仕様も 6 件ある
export MIKAN_TEST_TOKEN=mikan-test-token   # テスト API の合言葉（アプリとターゲット定義の secrets の両方が読む）
MIKAN_DEFECTS=all pnpm mikan &              # MIKAN_DEFECTS=none でクリーン版

# 単発モード（ペルソナ × 目的）。-p でモデルの組み合わせを切り替える
pnpm aut -c examples/aut.config.yaml -p openai-api run scenario examples/scenarios/mikan-basic.yaml

# 会社シミュレーション（6 人・仮想 5 営業日。休暇・異動・退職を強制イベントで起こす）
pnpm aut -c examples/aut.config.yaml -p openai-api sim examples/scenarios/mikan-company.yaml

# Web UI（実行・リプレイ・会社ビュー・承認待ち・費用）。起票は承認待ちの「承認して起票」からだけ行う
pnpm aut -c examples/aut.config.yaml serve
```

- 既定のランタイムは **Codex（ChatGPT ログイン）**。一度だけ `CODEX_HOME=~/.aut/codex-home codex login` を実行する。
- `-p openai-api` は OpenAI の API キー、`-p dev-eval` は Anthropic の API キー（Haiku）での自前ループ。
- 実行のたびに `reports/` に Markdown / JSON の報告書が出る（承認不要）。GitHub の起票先を `report.sinks` に書くと、課題が**承認待ち**に積まれる。
- 主なコマンド: `aut runs`、`aut analyze <runId>`（分析だけやり直す）、`aut investigate <runId>`（課題を調査役に確かめさせる）、`aut report build|export|sync`、`aut daemon`（自律モード）、`aut config validate|schema`。
- Claude Code（サブスク）で動かすときは、設定の `llm.runtimes.claude-code.enabled: true` にして、役割ごとにモデルを割り当てる（例: AI 被験者は Haiku、分析・調査役は Sonnet。[docs/usage.md](docs/usage.md#claude-codeサブスクで動かす)）。
- 自律モード（`aut daemon`）は Web UI と同じプロセスで常駐する。時刻（cron）・版の変化・手動をきっかけにジョブを流し、課題は承認待ちに積むだけ。予算・連続エラー・利用枠切れでは一時停止する（[docs/usage.md §6](docs/usage.md#6-自律モードaut-daemon)）。
- 分析で出た課題は、**調査役**（別の AI エージェント）が実際に確かめ直せる。調査役は次のことを行う。
  - 別のアカウントでも入って画面で再現する。
  - DOM を調べる。
  - 製品のソースコードを読み取り専用で読み、原因の箇所を探す。

  そのうえで「実在／誤検知／判断が要る」を判定する。誤検知は起票案にしない（設定の `investigation.enabled`）。

## 安全に使うために

- **自分が管理している、または試験の許可を得たシステムにだけ使う。** 本ツールは実際のブラウザを操作します。ターゲット定義しだいで、テナント・アカウント・データの作成や組織の変更も行います。検証環境で使ってください。
- **AI 被験者は Issue を起票しない。** GitHub への書き込みは一つの経路だけで、Web UI で人が承認したときに限られます。セキュリティ関連の課題は、公開リポジトリには起票しません。
- **秘密情報**（API キー・テスト用トークン・アカウントのパスワード）は、環境変数かファイルでだけ参照します。ログインはハーネスが入力するので、AI 被験者はパスワードを見ません。
- **サブスクのログインは本人のもの。** Codex（ChatGPT ログイン）と Claude Code のランタイムは、利用者本人のアカウントで手元で動きます。各社の利用規約に従ってください。他人へのサービスとして提供しないでください。
  - Claude Code ランタイムは既定で無効です。
  - Claude Code ランタイムが使う `@anthropic-ai/claude-agent-sdk` は任意の依存で、Anthropic の商用利用規約で提供されます。
- **AI の所見は仮説です。** 根拠のステップ・スクリーンショット・確信度が付きます。人が確認してから扱ってください。

## 構成

| ディレクトリ | 内容 |
| --- | --- |
| `packages/core` | 型・スキーマ（設定・ターゲット定義・ペルソナ・会社・シナリオ・イベント） |
| `packages/store` | イベントログ（JSONL）＋ SQLite の索引・台帳・Issue ミラー |
| `packages/runtime` | LLM ランタイム（Codex / 自前ループ / Claude Code / opencode）、予算、モック |
| `packages/browser` | Playwright ハーネス（観測の人間化・行動モデル・IME・座標操作・MCP） |
| `packages/target` | ターゲット定義の解釈器（HTTP 手順・ログイン・ポーリング・プローブ） |
| `packages/actor` | ハーネス主導のエピソード実行 |
| `packages/scenario` | 単発モード、決定的再生 |
| `packages/analysis` | シグナル → 原因分類 → 所見 → 検証 → 重大度 → クラスタ |
| `packages/investigate` | 調査役（再現・DOM の確認・製品のソースコードで原因の特定・判定） |
| `packages/report` | 内部と GitHub の二重照合による重複判定、承認必須の起票、報告書 |
| `packages/persona` | 2 段階のペルソナ生成と多様性検査 |
| `packages/sim` | 会社シミュレーション（仮想時計・GM・社員・Observer・エンジン） |
| `apps/cli`, `apps/server` | CLI、Web UI、自律モード（`aut daemon`: ジョブキュー・スケジュール・版の変化の検知・閉じた課題の再検証） |
| `fixtures/mikan-works` | 欠陥を仕込んだ仮想 Web アプリと欠陥カタログ |
| `examples/` | 設定・ターゲット定義・ペルソナ・シナリオ・会社の例 |

検証: `pnpm typecheck && pnpm test`（LLM を使わないテスト。API キー不要）。開発への参加は [CONTRIBUTING.md](CONTRIBUTING.md)、脆弱性の報告は [SECURITY.md](SECURITY.md)。

## ドキュメント

| 文書 | 内容 |
| --- | --- |
| [docs/usage.md](docs/usage.md) | 使い方 |
| [docs/how-it-works.md](docs/how-it-works.md) | 仕組み（図解） |
| [docs/evaluation-shiki.md](docs/evaluation-shiki.md) | 実製品（shiki-platform）での評価 |
| [docs/implementation-status.md](docs/implementation-status.md) | 実装状況と実測結果 |
| [docs/draft.md](docs/draft.md) | 初期の構想（原文） |
| [docs/requirements.md](docs/requirements.md) | 要件定義書 |
| [docs/design.md](docs/design.md) | 設計書 |
| [docs/verification-strategy.md](docs/verification-strategy.md) | 検証戦略 |
| [docs/research.md](docs/research.md) | 調査の索引・統合要約・設計判断の対応表 |
| [docs/research/](docs/research/) | 詳細調査 |
| [reports/spikes/](reports/spikes/) | 初期スパイクの実測 |

## ライセンス

[Apache License 2.0](LICENSE)
