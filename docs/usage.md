# 使い方

> 仕組みは [how-it-works.md](./how-it-works.md)。設定項目の全体は `pnpm aut config schema` で JSON Schema として出せる。

## 1. 準備

```bash
pnpm install                     # Node 22.12 以上、pnpm 10
```

LLM の使い方を 1 つ選ぶ（設定の `llm.profiles`。コマンドに `-p <名前>` を付けて切り替える）。

| 使い方 | 準備 | 指定 |
| --- | --- | --- |
| Codex（ChatGPT のサブスク）※既定 | `CODEX_HOME=~/.aut/codex-home codex login` を一度だけ | なし |
| Haiku（Anthropic の API キー） | `export ANTHROPIC_API_KEY=...` | `-p dev-eval` |
| OpenAI の API キー | `export OPENAI_API_KEY=...` | `-p openai-api` |

## 2. まず動かす（同梱の検証用アプリ mikan-works）

```bash
# 検証用アプリを起動（MIKAN_DEFECTS=all で欠陥を全部 ON、none でクリーン版）
export MIKAN_TEST_TOKEN=mikan-test-token   # テスト API の合言葉。アプリと aut の両方が読む
MIKAN_DEFECTS=all pnpm mikan &

# 単発モード: 5 ペルソナ × 3 つの目的
pnpm aut -c examples/aut.config.yaml run scenario examples/scenarios/mikan-basic.yaml

# 会社シミュレーション: 6 人・仮想 5 営業日（約 35 分）
pnpm aut -c examples/aut.config.yaml sim examples/scenarios/mikan-company.yaml

# Web UI（http://127.0.0.1:4870）
pnpm aut -c examples/aut.config.yaml serve
```

終わると、端末に課題の一覧と費用が出て、`reports/<runId>.md` / `.json` に報告書ができる。
Web UI では、実行の一覧・操作のリプレイ（スクリーンショットと AI の考え）・会社ビュー・費用を見られる。

## 3. 自分のアプリを対象にする

4 つの YAML を用意する。`examples/` をコピーして書き換えるのが早い。

| ファイル | 書くこと | 例 |
| --- | --- | --- |
| 全体設定 | ターゲット定義の場所、LLM、予算、報告先 | `examples/aut.config.yaml` |
| ターゲット定義 | 対象アプリの URL・ログイン方法・テナントやアカウントの作り方・禁止画面・業務の一覧 | `examples/targets/mikan.yaml` |
| シナリオ | 誰に（ペルソナ）何をさせるか（目的） | `examples/scenarios/mikan-basic.yaml` |
| シミュレーション | 会社定義・期間・強制イベント | `examples/scenarios/mikan-company.yaml` ＋ `examples/companies/mikan-trading.yaml` |

### ターゲット定義の最小構成

```yaml
kind: target
id: myapp
base_url: https://myapp.example.com
allowed_origins: [https://cdn.example.com]       # base_url 以外に通信してよいオリジン（ほかは遮断）
secrets:                                         # テンプレートで {{secrets.<名前>}} として使う。未設定なら実行前に止まる
  admin_token: { env: MYAPP_ADMIN_TOKEN }        # { file: ./token.txt } も可（ターゲット定義からの相対パス）

accounts:                                        # 固定アカウントを使う場合
  - { id: user1, username: { env: MYAPP_USER }, password: { env: MYAPP_PASS }, role: member }

auth:
  login:
    form_login:
      start: "{{base_url}}/login"
      selectors: { username: "#email", password: "#password", submit: "button[type=submit]" }
      success: { role: button, name: アカウントメニュー }   # ログイン後に見える要素

actor:
  start_url: "{{base_url}}/"
  blocked:                                       # AI 被験者に操作させない画面
    - { url: "/feedback/**", reason: 不具合報告は本ツールが行う }
```

### シナリオ

```yaml
kind: scenario
id: myapp-basic
target: myapp
personas: [../personas/my-personas.yaml]   # ペルソナの書き方は examples/personas/mikan-personas.yaml
goals:
  - id: invite
    goal: 新しく入ったメンバーをチームに招待したい
    importance: 0.7
    facts: [招待する人のメールアドレスは new@example.com]   # 本人が知っている事実（無いと AI が迷って断念する）
    detailed_steps: [設定を開く, 「メンバー」を開く, 「招待」を押す]  # 対照実行でだけ使う
max_steps: 20
accounts: fixed            # fixed: 固定アカウント / provision: 毎回作る（ターゲット定義の provisioning が必要）
control_runs: true         # 失敗した目的を手順つきでやり直して、発見性の問題かを切り分ける
```

### 会社シミュレーション

ターゲット定義に `provisioning`（テナント・社員・組織変更・片付けの HTTP 手順）と `work_catalog`（業務の一覧）が必要。
`events`（通知のポーリング）、`probes`（状態の不変条件）、`server_clock`（時計の注入）、`npc_actions`、`claims_source` は、あれば使う。

```yaml
# ターゲット定義の work_catalog（製品側の知識。AI 被験者には description の業務の言葉だけが伝わる）
work_catalog:
  - id: approve_requests
    description: 部下から届いた申請を確認し、承認するか理由を添えて差し戻す
    roles: [manager]                 # 担当できる対象側の権限ロール（any で全員）
    frequency_per_day: 1.5
  - id: onboard_employee
    description: 新しく入社した社員のアカウントを用意する
    roles: [hr]
    frequency_per_day: 0
    on: [org.hire]                   # 入社が決まったら担当者に発生（ほかに month_end・org.transfer など）
    facts:                           # {{event.*}} に入社者の情報が入る（name・username・password・department・title・manager）
      - "入社するのは {{event.name}} さん。配属は {{event.department}}、上長は {{event.manager}} さん"
      - "ユーザー名は {{event.username}}、初期パスワードは {{event.password}}"
```

入社は、担当者が画面で登録できたかをそのアカウントでのログインで確かめ、できなければ `provisioning.org_changes.hire` で代行する（[how-it-works.md §5.5](./how-it-works.md#55-組織イベント)）。

会社定義では、部署ごとに表示名・対象側の権限ロール・担当業務・その部署だけが知っていることを書く（[how-it-works.md §5.2](./how-it-works.md#52-会社の生成)、例は `examples/companies/mikan-trading.yaml`）。
`role` が `work_catalog[].roles` と合う社員に、その業務が発生する。

## 4. 課題を確かめる（調査役）

分析で出た課題を、**調査役**（別の AI エージェント）が実際に確かめ、「実在／誤検知／判断が要る」を根拠つきで判定する（仕組みは [how-it-works.md §6.5](./how-it-works.md#65-調査役-課題を実際に確かめる)）。
誤検知と判定したものは起票案にしない。実在と判定したものは、原因の箇所（ファイル:行）つきの本文になる。

```yaml
# 全体設定
investigation:
  enabled: true        # 実行の分析の後に自動で調べる（false でも aut investigate で手動で調べられる）
  max_clusters: 8      # 1 回の実行で調べる上限（優先度の高い順）
llm:
  roles:
    investigator: { runtime: codex, model: gpt-6-luna }   # いまは codex でだけ動く
```

```yaml
# ターゲット定義
knowledge:
  product:
    - { path: ../../../my-app }   # 製品のソースコード（調査役だけが読み取り専用で読む。AI 被験者には渡さない）
accounts:
  - { id: alice, username: alice, password: { env: MYAPP_ALICE_PASSWORD } }
  # 調査役だけが使うアカウント（共有された側から見えるかなど、別の立場から確かめる）
  - { id: bob, username: bob, password: { env: MYAPP_BOB_PASSWORD }, investigation_only: true }
```

```bash
pnpm aut investigate <runId>                 # 優先度の高い課題から上限まで調べる
pnpm aut investigate <runId> --cluster <id>  # 特定の課題だけ
pnpm aut investigate <runId> --redo          # 調べ済みも調べ直す
```

結果は Web UI の実行の画面（「調査」の列）、報告書（Markdown / JSON）、`~/.aut/runs/<runId>/investigations.json` に出る。
ソースコードが無くても、画面と DOM だけで判定する（原因の箇所は出ない）。

## 5. 課題を GitHub に起票する

全体設定の `report.sinks` に GitHub を足す。

```yaml
report:
  sinks:
    - { type: markdown, dir: ./reports }
    - { type: json, dir: ./reports }
    - type: github
      repo: owner/repo                 # 起票先
      dedup_against: [owner/other]     # 重複を照合するだけのリポジトリ
      auth: gh_cli                     # 本人の gh ログインを使う（token_env も可）
      limits: { per_day: 10 }
      title_prefix: { feature_request: "【要望】" }   # 既定。分類ごとの題名の接頭辞（{} で付けない）
```

1. 実行が終わると、課題が重複判定を経て **起票案** として Web UI の「承認待ち」に積まれる（この時点では GitHub に何も書かない）。
2. Web UI（`aut serve`）の「承認待ち」で内容を確認し、必要なら編集して **「承認して起票」** を押す。却下・保留・統合もここで行う。
3. 承認したものだけが Issue（または既存 Issue への「再現した」コメント）になる。

- 承認待ちの各起票案には分類（不具合・使いにくさ・新機能の提案 など）が表示され、上の「すべて／不具合など／新機能の提案」で絞り込める。
  新機能の提案は色を変えて表示し、本文は「求められている機能」「困った場面（回避策・あきらめた理由）」から始まる。
  ラベルを付けられない起票先でも見分けられるよう、新機能の提案の題名には既定で【要望】が付く。
- 起票先が public のリポジトリでは、セキュリティ関連の課題は起票されない。
- スクリーンショットの添付（`gh --attach`）には gh 2.99 以降が必要。古い gh ではリンクだけを本文に書く。

## 6. コマンド

全コマンド共通のオプション: `-c <設定ファイル>`（既定 `aut.config.yaml`）、`-p <プロファイル>`。

| コマンド | 内容 |
| --- | --- |
| `aut run scenario <file> [--no-analyze]` | 単発モード |
| `aut sim <file> [--no-analyze]` | 会社シミュレーション |
| `aut analyze <runId>` | 記録から分析だけやり直す（終了コード 2 は分析が一部失敗） |
| `aut investigate <runId> [--cluster id] [--limit n] [--redo]` | 課題を調査役に確かめさせる |
| `aut runs` | 実行の一覧 |
| `aut report build <runId>` | 起票案を作り、報告書を出力する |
| `aut report export <runId> [-o dir]` | 報告書（Markdown / JSON）だけを出力する |
| `aut report sync` | 起票先の Issue をローカルにミラーする |
| `aut serve [--port n]` | Web UI |
| `aut config validate` / `aut config schema` | 設定の検証 / JSON Schema の出力 |

リポジトリ内では `pnpm aut ...` で実行する。

## 7. 予算

```yaml
budget:
  monthly_usd: 100
  daily_usd: 8
  per_run_usd: 5
  allocations: { target_llm: 40, dev_eval: 50, reserve: 10 }   # 用途ごとの月額
```

LLM を呼ぶ前に見積もり、どれかの上限を超えるなら呼ばずに止める（エピソードは `budget` で終わり、シミュレーションは途中で停止する）。
サブスクの Codex は実費ゼロだが、API 換算額が Web UI の「費用」に出る。
目安（OpenAI API・`gpt-6-luna` での実測）: 単発 5 エピソードで約 $0.03、会社 6 人 × 5 営業日で約 $0.14。

## 8. 困ったとき

| 症状 | 対処 |
| --- | --- |
| 全員が「何をすればいいか分からない」で断念する | 目的に `facts`（日付・金額など本人が知っているはずの事実）を足す |
| `analyze` が終了コード 2・401 で失敗する | API キーの環境変数を確認する。プロキシ環境では `NODE_USE_ENV_PROXY=1`（`pnpm aut` には付いている） |
| 予算で止まった | `budget` を上げるか、`aut runs` と Web UI の「費用」で使用額を確認する |
| ログインに失敗する | ターゲット定義の `auth.login.form_login.selectors` と `success` を、実際の画面に合わせる |
| 調査役が「codex ランタイムでだけ動きます」で止まる | 役割 `investigator` に `codex` を割り当てる（プロファイルの `all` が native でも、`roles.investigator` で上書きできる） |
| 誤検知が多い（とくに「期待した結果にならない」） | 調査役を有効にする。開発用ビルドで遅さの指摘が出るなら、ターゲット定義の `slow_response_ms` を上げる |

## 9. 現状の制約

- 定期実行（設定の `schedules`）と Webhook による自律実行は未実装。
- Claude Code / opencode ランタイムは既定で無効（`llm.runtimes` で有効にする）。実アカウントでは未検証。
