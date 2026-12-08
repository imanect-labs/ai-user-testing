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
| Claude Code（Claude のサブスク） | `claude` を起動して `/login`（利用者本人のログイン）。設定で有効にする（下） | 設定の `roles`、または `-p <プロファイル名>` |
| Haiku（Anthropic の API キー） | `export ANTHROPIC_API_KEY=...` | `-p dev-eval` |
| OpenAI の API キー | `export OPENAI_API_KEY=...` | `-p openai-api` |

### Claude Code（サブスク）で動かす

Claude Code ランタイムは既定で無効。使うときは、自分の設定ファイル（例 `~/.aut/aut.config.yaml`）で有効にし、役割ごとにモデルを割り当てる。
呼び出し回数の多い役割（AI 被験者・社員の判断・重複判定）に軽いモデル、結論の質がそのまま報告の質になる役割（分析・検証・調査役）に強いモデル、という分け方の例:

```yaml
llm:
  runtimes:
    claude-code: { enabled: true, auth: subscription, max_concurrency: 2 }   # 同時に走らせる呼び出しの上限
    codex: { enabled: false }
  roles:
    actor:        { runtime: claude-code, model: claude-haiku-5-5, effort: low }
    deliberate:   { runtime: claude-code, model: claude-haiku-5-5 }
    converse:     { runtime: claude-code, model: claude-haiku-5-5 }
    dedup:        { runtime: claude-code, model: claude-haiku-5-5 }
    analyst:      { runtime: claude-code, model: claude-sonnet-5-5, effort: medium }
    verifier:     { runtime: claude-code, model: claude-sonnet-5-5, effort: medium }
    persona_gen:  { runtime: claude-code, model: claude-sonnet-5-5 }
    worldbuild:   { runtime: claude-code, model: claude-sonnet-5-5 }
    investigator: { runtime: claude-code, model: claude-sonnet-5-5, effort: medium }
  profiles:                      # -p で切り替える組み合わせ（存在しない名前を指定すると止まる）
    sonnet-actor:
      roles: { actor: { runtime: claude-code, model: claude-sonnet-5-5, effort: low } }
```

- `effort`（考える深さ: low・medium・high・xhigh・max）は claude-code と codex に渡る。省略時は actor=low、analyst・verifier・investigator=medium、ほかはモデルの既定。
- 設定で `enabled: false` のランタイムを役割に割り当てると、呼ばずに止まる。
- API キー（`ANTHROPIC_API_KEY`）が環境にあっても、`auth: subscription` では渡さない（従量課金に切り替わらない）。
- 利用者の設定・CLAUDE.md・MCP・スキルは読まない（`settingSources` なし・`strictMcpConfig`）。組込みツール（Bash・ファイル編集など）は外す。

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

目的・事実・詳細手順には `{{run.short}}`（実行ごとの 6 桁の英数字）・`{{run.id}}`・`{{persona.id}}`（ペルソナの ID）を書ける。
固定のアカウント・テナントで毎回同じ名前のものを作ると「同じ名前があります」でぶつかる対象で使う（例: `フォルダ名は「営業会議 {{run.short}}」にしたい`）。
同じテナントの複数のペルソナが同じ名前を作るとぶつかる対象では、`{{persona.id}}` も足す。
YAML の `[...]` の中に書くときは、`{` が記法として読まれるので引用符で囲む（例: `detailed_steps: ["「営業会議 {{run.short}}」を作る"]`）。
`aut config validate` は、`schedules`・`triggers` が使うシナリオも読んで確かめる。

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
    investigator: { runtime: codex, model: gpt-6-luna }   # codex か claude-code（例: { runtime: claude-code, model: claude-sonnet-5-5 }）
```

調査役に許す道具は、本ツールのブラウザ（MCP）と、製品のソースコードの読み取りだけ。

- **codex**: 読み取り専用のサンドボックスのシェル（ネットワーク無し）で読む。
- **claude-code**: 組込みツールは Read・Grep・Glob だけを残す。道具を使う直前の判定（PreToolUse フック）で、次のものを拒否する。
  - ソースのディレクトリの外（シンボリックリンクで外に出るものを含む）
  - `~/.aut`
  - `.env`・鍵のファイル
  - `..` や絶対パスを使った検索パターン

  読んだ結果に混ざった秘密の形の文字列は伏せる。Bash などほかの道具を使おうとしたら、規約違反としてその課題の調査を止める。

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
```

1. 実行が終わると、課題が重複判定を経て **起票案** として Web UI の「承認待ち」に積まれる（この時点では GitHub に何も書かない）。
2. Web UI（`aut serve`）の「承認待ち」で内容を確認し、必要なら編集して **「承認して起票」** を押す。却下・保留・統合もここで行う。
3. 承認したものだけが Issue（または既存 Issue への「再現した」コメント）になる。

- セキュリティ関連の課題（認可の抜けなど）は、`security_ok: true` を付けた起票先か `report.approval.security_sink` に指定した起票先で、しかも private のものにだけ起票される（既定ではどこにも起票されず、承認待ちに「要注意」として残る）。public のリポジトリには起票しない。
- スクリーンショットの添付（`gh --attach`）には gh 2.99 以降が必要。古い gh ではリンクだけを本文に書く。

## 6. 自律モード（aut daemon）

常駐して、時刻や新しい版の公開をきっかけに自動で巡回する。Web UI も同じプロセスで動く（`http://127.0.0.1:4870/autonomous`）。
自律モードでも **GitHub には書き込まない**。課題は承認待ちに積むだけで、起票は Web UI で人が承認した後だけ。

### きっかけ

| きっかけ | 何をするか |
| --- | --- |
| 時刻（`schedules`） | cron 式とタイムゾーンで、指定のジョブを積む。PC のスリープ中に過ぎた予定は、復帰後に 1 回だけ流す（溜まった回数分は流さない） |
| 版の変化（`triggers` の `on: deploy`） | ターゲット定義の `version` を一定間隔で取り、前回と変わったら、回帰シナリオ（`regression`）と、閉じた課題の再検証（`reverify_closed`）を積む。版が取れなかったときは「変わった」と見なさない。最初に取った版は記録だけ |
| 手動 | Web UI の「手で投入する」、または `aut daemon enqueue <シナリオ>`・`aut daemon reverify <ターゲット>` |

同じきっかけでジョブを二重に積まない（冪等キー）。同時に走らせるジョブの数（既定 1）と予算は、積むときと始めるときの両方で確かめる。

```yaml
# 全体設定（パスは設定ファイルからの相対）
schedules:
  - id: weekday-patrol
    cron: "0 10 * * 1-5"          # 平日 10 時
    tz: Asia/Tokyo
    job: { scenario: scenarios/patrol.yaml }   # ほかに { reverify: <ターゲット> }・{ analyze: <runId> }・{ investigate: <runId> }
triggers:
  - on: deploy
    target: myapp
    action: [regression, reverify_closed]
    scenarios: [scenarios/regression.yaml]
    poll_interval_sec: 300        # 版を確かめる間隔（既定 5 分）
daemon:
  max_concurrent_jobs: 1          # 同時に走らせるジョブ
  max_consecutive_errors: 3       # これだけ続けて失敗したら止める
  health_check: { enabled: true, retry_sec: 600 }   # ジョブの前に base_url を確かめ、だめなら止めて間隔を置いて確かめ直す
```

```yaml
# ターゲット定義: 版の取り方と、閉じた課題の修正の見つけ方
version:
  commit: { method: GET, url: "{{base_url}}/api/version", extract: { commit: "$.commit" } }   # 動いているコミット
  repo: your-org/your-app         # そのコミットがあるリポジトリ（修正が入っているかを compare API で確かめる）
fix_detection:
  # 修正を報告するコメントの書式（正規表現。名前付きグループ repo・number で PR を、sha でコミットを指す）。
  # 課題のタイムライン（close したコミット・取り込まれた PR）は書かなくても見る
  comment_patterns: ["(?<repo>[\\w.-]+/[\\w.-]+)#(?<number>\\d+) で直しました"]
```

### 閉じた課題の再検証

本ツールが起票して closed（completed）になった課題について、次の順で確かめる。`aut daemon reverify <ターゲット> --issue owner/repo#12` のように、課題を指定することもできる。

1. 修正のコミットを集め、動いている版に入っているかを GitHub の compare API で確かめる（GitHub は読むだけ）。入っていなければ「未反映」と記録して終わる。
2. 入っていれば、その課題の元になった実行の手順をもう一度流す。
   - 決定的なシグナル（5xx・JS エラー・期待の違反）の課題: 記録した操作をそのまま再生する。
   - 再生できない・LLM が見つけた課題: 同じペルソナ・同じ目的で AI 被験者にやり直させる。
   - 手元に記録が無い課題: 調査役に「まだ起きるか」を確かめさせる。
3. 再現しなければ「直った」と記録する。再現すれば、再発の起票案を承認待ちに積む（元の課題を参照）。

### 止まるとき・再開

| 止まる理由 | 再開 |
| --- | --- |
| 予算の上限 | 人が再開する |
| ジョブの連続エラー（既定 3 回） | 人が再開する |
| 対象の健康チェックの失敗 | `retry_sec` 後に自動で確かめ直す |
| 提供元の利用枠切れ（Claude Code の usage limit など） | 回復時刻が分かれば、その後に自動で再開する |

- 止まった理由と時刻は Web UI に出る。再開は Web UI の「再開する」か `aut daemon resume`。
- 利用枠に当たったとき、回復までの時間が `llm.rate_limit.max_wait_minutes`（既定 360 分）以内なら、ジョブの中でそのまま待って続ける。それより長いときに止める。
- 再起動したときの扱い: 途中で終わったジョブのうち、分析・調査・再検証は続きから流す。単発実行は失敗として記録し、やり直しを積む。
- 終了シグナル（Ctrl+C・`SIGTERM`）を受けたら、実行中のジョブを中断し、ブラウザを閉じてから終わる。
- 二重起動はロックファイル（`<storage.dir>/daemon.lock`）で防ぐ。

```bash
pnpm aut -c ~/.aut/aut.config.yaml daemon           # 常駐を始める（Ctrl+C で止める）
pnpm aut -c ~/.aut/aut.config.yaml daemon status    # 停止の理由・キュー・直近の結果
pnpm aut -c ~/.aut/aut.config.yaml daemon enqueue scenarios/patrol.yaml
pnpm aut -c ~/.aut/aut.config.yaml daemon resume
```

macOS で常駐させたいときは、launchd の LaunchAgent（`~/Library/LaunchAgents/*.plist`）で、ログイン時に `aut daemon` を起動する（`KeepAlive` を付ける。終了時は launchd が `SIGTERM` を送る）。

- リポジトリが `~/Documents`・`~/Desktop` などの保護されたフォルダの中にあると、launchd から起動したプロセスはファイルへのアクセスの許可待ちで止まる。保護されたフォルダの外に daemon 用の作業コピーを置く（例: `git worktree add --detach ~/.local/share/aut/ai-user-testing`）。手元で開発を続けても、動いている daemon のコードが変わらない利点もある。
- launchd の PATH は短いので、node は絶対パスで指定し（`node --import tsx apps/cli/src/main.ts -c <設定> daemon`）、`gh` の場所を PATH に入れる。

## 7. コマンド

全コマンド共通のオプション: `-c <設定ファイル>`（既定 `aut.config.yaml`）、`-p <プロファイル>`（設定の `llm.profiles` に無い名前なら止まる）。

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
| `aut daemon [start] [--port n]` | 自律モード（Web UI も同じプロセスで動く） |
| `aut daemon enqueue <scenario>` / `aut daemon reverify <target> [--issue owner/repo#n...]` | ジョブを手で積む |
| `aut daemon status` / `aut daemon resume` | 自律モードの状態 / 一時停止を解く |
| `aut daemon cancel <jobId>` | まだ始まっていないジョブを取り消す |
| `aut config validate` / `aut config schema` | 設定の検証 / JSON Schema の出力 |

リポジトリ内では `pnpm aut ...` で実行する。

## 8. 予算と利用枠

```yaml
budget:
  monthly_usd: 100
  daily_usd: 8
  per_run_usd: 5
  allocations: { target_llm: 40, dev_eval: 50, reserve: 10 }   # 用途ごとの月額
```

LLM を呼ぶ前に見積もり、どれかの上限を超えるなら呼ばずに止める（エピソードは `budget` で終わり、シミュレーションは途中で停止する）。
サブスクの Codex・Claude Code は実費ゼロだが、API 換算額が Web UI の「費用」に出る。
Claude Code では、提供元が知らせる利用枠の使用率（5 時間枠・7 日枠）と回復時刻も記録し、自律モードの画面に出す。

```yaml
llm:
  rate_limit:
    wait: true              # 利用枠・レート制限に当たったら待って続ける
    max_wait_minutes: 360   # 回復までこれより長いなら待たずに止める（自律モードは回復時刻に再開する）
    backoff_sec: 30         # 回復時刻が分からないときの最初の待ち（再試行ごとに倍）
    max_retries: 6
```
目安（OpenAI API・`gpt-6-luna` での実測）: 単発 5 エピソードで約 $0.03、会社 6 人 × 5 営業日で約 $0.14。

## 9. 困ったとき

| 症状 | 対処 |
| --- | --- |
| 全員が「何をすればいいか分からない」で断念する | 目的に `facts`（日付・金額など本人が知っているはずの事実）を足す |
| `analyze` が終了コード 2・401 で失敗する | API キーの環境変数を確認する。プロキシ環境では `NODE_USE_ENV_PROXY=1`（`pnpm aut` には付いている） |
| 予算で止まった | `budget` を上げるか、`aut runs` と Web UI の「費用」で使用額を確認する |
| ログインに失敗する | ターゲット定義の `auth.login.form_login.selectors` と `success` を、実際の画面に合わせる |
| 調査役が動かない | 役割 `investigator` に `codex` か `claude-code` を割り当てる（プロファイルの `all` が native でも、`roles.investigator` で上書きできる）。native では動かない |
| 「ランタイム claude-code は設定で無効です」 | `llm.runtimes.claude-code.enabled: true` にする |
| 自律モードが止まったまま | Web UI の「自律モード」か `aut daemon status` で理由を見る。予算・連続エラーは人が `aut daemon resume` で再開する |
| 誤検知が多い（とくに「期待した結果にならない」） | 調査役を有効にする。開発用ビルドで遅さの指摘が出るなら、ターゲット定義の `slow_response_ms` を上げる |

## 10. 現状の制約

- 自律モードの「対象システムのイベント」（`triggers` の `on: target_event`。ポーリング・SSE・Webhook）と、会社シミュレーションを少しずつ進める「生きている会社」は未実装（設定は受け付けるが動かない）。
- Claude Code / opencode ランタイムは既定で無効（`llm.runtimes` で有効にする）。opencode は実アカウントでは未検証。
