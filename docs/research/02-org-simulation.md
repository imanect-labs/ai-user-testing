# 調査 02: 組織・社会シミュレーション（LLM マルチエージェント＋離散イベント）

> 調査日 2026-12-01。読んだソースコード（shallow clone）: Concordia `b79e63b`（2026-11-27, v2.4 系）と v1.8.9 タグ、
> AI Town `5c91ce6`（2026-11-19）、TheAgentCompany `98b68ef`（2025-11-17）、OASIS `a3c5449`（2026-12-01）、MetaGPT `11cdf46`（2026-01-21）。
> 論文は arXiv 本文（HTML）か要旨を読んだ。要旨だけで確かめた数字は「要旨」と書く。

## 1. Concordia（google-deepmind/concordia）

### 1.1 実装構造（v2 系、ソースで確認）

| 要素 | 実装 | 要点 |
| --- | --- | --- |
| Entity / Component | `typing/entity_component.py`。`ContextComponent`（`pre_act`/`post_act`/`pre_observe`/`post_observe`/`update`）と `ActingComponent`（`get_action_attempt`）。`Phase` 列挙で READY→PRE_ACT→POST_ACT→UPDATE→READY の遷移を検査 | 社員の「判断」を部品の連結で組む。各部品の `pre_act` 出力をラベル付きで連結しプロンプトにする |
| GM も Entity | GM はただの `EntityAgentWithLogging`。エンジンは `game_master.act(ActionSpec(output_type=...))` を `MAKE_OBSERVATION`/`NEXT_ACTING`/`NEXT_ACTION_SPEC`/`RESOLVE`/`TERMINATE`/`NEXT_GAME_MASTER` で呼び、`switch_act` 部品が種別ごとに担当部品へ振り分ける | 「GM の仕事の種類」を型で列挙し、部品で差し替える設計 |
| Engine | `environment/engines/sequential.py`（毎ステップ: 終了判定→GM 選択→全員の観測を並列生成→次の行為者を GM が選ぶ→行為→`resolve`）、`simultaneous.py`（全員同時）、`asynchronous.py`（2025 追加。各 Entity が独立スレッドで observe-act、GM はスレッド安全前提） | `run_loop(..., checkpoint_callback, step_controller, step_callback)` で一時停止・1 ステップ実行・UI 連携 |
| 解決（resolve） | `components/game_master/event_resolution.py` の `EventResolution`。行為者の「推定イベント」（`PUTATIVE_EVENT_TAG`）を記憶から取り出し、思考連鎖（`determine_success_and_why`、`result_to_causal_statement`、`AccountForAgencyOfOthers` 等）で確定し、観測者を LLM に列挙させて `MakeObservation` のキューへ積む | 既定は**LLM が成否も因果も決める**。我々の原則（ルールで決める）とは逆 |
| 世界状態 | `WorldState`（LLM が `name|value` の自由変数を更新）と `Inventory`（"A grounded inventory tracking amounts of items in python"、上下限・整数制約） | 我々は後者（接地変数）を採るべき |
| 記憶 | `associative_memory/basic_associative_memory.py` の `AssociativeMemoryBank`（`add`/`retrieve_associative`（cosine 上位 k）/`retrieve_recent`/`scan`、`get_state`/`set_state`） | 重要度・新しさの合成は無く単純 |
| prefab | `typing/prefab.py`: `Prefab.build(model, memory_bank)`、`InstanceConfig(prefab, role ∈ {entity, game_master, initializer}, params)`、`Config(prefabs, instances, default_premise, default_max_steps)` | 宣言的な構成（我々のブループリントに相当） |
| Scene | `typing/scene.py`: `SceneTypeSpec(name, game_master_name, action_spec, possible_participants)`、`SceneSpec(scene_type, participants, num_rounds, start_time, premise)` | 「朝会」「承認処理」等の場面単位で GM と参加者を切り替える |
| 保存 | 全部品が `get_state`/`set_state`。`checkpoint_callback` でステップ毎保存 | 再開・巻き戻しの基礎 |

### 1.2 割込み駆動 GM（離散イベントそのもの）

`prefabs/game_master/interrupt_driven.py` と `components/game_master/interrupt_scheduling.py`／`interrupt_next_acting.py`／`interrupt_time_model.py`。

- `Event(timestamp, tag, source, description)` は全順序（決定的なキュー）。`InterruptMask(prefixes)` はタグの**前方一致**で「どのイベントで起こされるか」を表す（`("chat.",)`、`()`=何でも無視）。
- 各 Entity は**常にちょうど 1 つのタイマー**を持つ。起こされる（poll）と mask とタイマーが消え、応答で**新しい mask とタイマーを必ず返す**（`{"mask": [...], "timer": {"time": "30m" | "until": "14:30", "reason": ...}, "tags": [...]}`）。
- `InterruptNextActing.pre_act`: 次のイベントと最早タイマーを比べ（同時刻はタイマー優先）、時計を**その時刻へジャンプ**し、`get_entities_to_poll`（タイマーは本人だけ、通常イベントは mask 一致者、発生源は除外）を起こす。誰も起きないイベントは各人の `pending` に積まれ、次に起きた時にまとめて観測される。
- `TimeModel`: `DatetimeTimeModel`（LLM 不要）と `GenerativeTimeModel`。
- contrib の `pubsub/`: `TopicBus`（階層トピック、`InterruptMask` 互換の前方一致購読）、`SimTimeScheduler`（仮想時刻での決定的順序）、`Reflexes`（「常備命令をデータで」: `ReflexSpec` を LLM 呼び出しなしで実行、cooldown 付き）。`basic_with_async_deliberation` は遅い計画を背景で回し、速い行為は「最後に完成した計画」を読む。

### 1.3 実サービス評価の例

- 論文（[arXiv 2312.03664](https://arxiv.org/abs/2312.03664)）は用途に「evaluating performance of real digital services by simulating users and/or generating synthetic data」を挙げ、"The PhoneGameMaster is a nested Concordia game that facilitates the simulation of a phone" と書く。
- v1.8.9 の `examples/phone/components/`: `SceneTriggeringComponent.update_after_event` が各イベントを LLM の yes/no で「スマホ操作か」判定→該当者の電話用 GM を `scene.build()` で作り、`with self._clock.higher_gear(): phone_scene.run_episode()`（`MultiIntervalClock` の細かい刻みに切替）で入れ子実行→結果を本人の観測と GM 記憶に戻す。`PhoneApp` は `@app_action` を付けたメソッドの docstring から行為説明を作り、LLM の多肢選択でアプリ→行為→引数を選んで `invoke_action` する。
- v2 系ではこれが `contrib/prefabs/game_master/tool_use_gm.py`（`GameMasterWithMCPTools`）と `contrib/components/game_master/mcp_tool_executor.py`（`MCPToolExecutor`）に置き換わり、MCP 経由で実ツールを叩く。
- 我々の「社員の work(goal) → ブラウザのエピソード」は、まさに「入れ子 GM＋細かい時計」に当たる。違いは、我々は LLM 判定（スマホ使用か？）ではなく**型付きの意図**で入れ子に入る点。

### 1.4 コスト

公式のコスト・トークン数の公表値は見つからなかった（**未確認**）。コードから数えると、`Sequential` の 1 ステップで GM が終了判定・観測生成（観測キューが空なら N 人分 LLM）・次行為者選択・行為仕様・解決の思考連鎖（既定で複数回）を呼び、行為者側も `basic` prefab の `SituationPerception`/`SelfPerception`/`PersonBySituation`（各 1 回）＋行為 1 回を呼ぶ。**1 ステップ ≈ N＋10 回前後の LLM 呼び出し**（コードからの概算）。LLM の GM を全面採用するとコストが人数に比例して膨らむ。

### 1.5 移植できるパターン

| Concordia | 我々（`packages/sim`）での形 |
| --- | --- |
| `InterruptMask`＋必須 `Timer`＋`pending` | 社員の起床条件を宣言化。`deliberate` の出力に `attention: string[]`（イベントタグ前方一致）と `next_check: {in | until, reason}` を必須にし、無視されたイベントは受信箱ダイジェストとして次回起床時に渡す |
| `OutputType` で GM の仕事を型分け＋`switch_act` | GM を `observe / nextActors / resolve / terminate` のインタフェースにし、`resolve` は意図の zod union ごとの決定的リゾルバ（LLM は自由記述の意図だけ） |
| `Inventory`（接地変数） vs `WorldState`（LLM 変数） | 世界状態は前者のみ。LLM に状態を書かせない |
| 入れ子 GM＋`higher_gear()` | `work(goal)` は子シーン（エピソード）。子の間は親の時計を止め、子の仮想経過を親へ返す |
| `Reflexes`（常備命令をデータで） | NPC 規則を `ReflexSpec` 風の宣言データに（例: `on approval.request → after 1–2bd → approve`）。LLM に一度だけ規則を書かせ、実行は LLM なし |
| `SceneSpec` | 定例会議・月末締めを場面として宣言（参加者・ラウンド数・開始時刻） |
| `get_state`/`set_state`＋`checkpoint_callback`＋`StepController` | スナップショット・一時停止・ステップ実行（FR-4.10）。UI の「1 ステップ進める」 |

## 2. TheAgentCompany（[arXiv 2412.14161 v3](https://arxiv.org/html/2412.14161v3)、[GitHub](https://github.com/TheAgentCompany/TheAgentCompany)）

- **環境**: GitLab・ownCloud・Plane・RocketChat を `servers/docker-compose.yml` で自前ホスト。ディスク 30GB 以上、初回起動は数分〜30 分（`docs/SETUP.md`）。GitLab はリポジトリを焼き込んだイメージで、作り直しは「at least 10 hours」（`servers/Makefile` のコメント）。
- **リセット**: `servers/api-server/api-server.py` が `POST /api/reset-{owncloud,rocketchat,plane,gitlab}` と `GET /api/healthcheck/*` を提供。タスク側の `workspaces/base_image/reset.sh` は `dependencies.yml` に書かれたサービスだけリセットし、ヘルスチェックを最大 180×5 秒（15 分）待つ。
- **タスク初期化** `init.sh`: リセット→`pre_init`→NPC 起動（`/npc/scenarios.json` があれば `run_multi_npc.py`）→`populate_data.py`→`post_init`。175 タスク中 41 タスクが `scenarios.json` を持つ（リポジトリで数えた）。
- **NPC**: Sotopia の `BaseAgent` を継承した `RocketChatAgent` が RocketChat を仲介にして LLM 応答。タスク毎の `scenarios.json` は人物ごとに `extra_info`（「誰かが備品要望を聞いてくる」）と `strategy_hint`（「部署の備品要望を聞かれた時だけ、椅子 5 脚…と答える」）だけ。論文では NPC と LLM 評価器は Claude-3.5-Sonnet、1 回の NPC 対話は $0.024 以下（3k 入力・1k 出力の想定）。
- **評価器**: `scoring.py` の `Checkpoint(total, result)` と `Result(checkpoints, scoring_strategy)`、`bonus_for_completing_final`（最終チェックが通れば満点）。各タスクの `evaluator.py` は RocketChat 履歴・ownCloud・GitLab・Plane の**状態を API で検査**し、軌跡の文字列も見る。LLM 判定（`evaluate_with_llm`）を使うのは 31 タスク（リポジトリで数えた）。部分点 = 0.5×(得点/満点)＋0.5×完全成功。
- **結果**: Gemini-2.5-Pro 成功 30.3%・スコア 39.3%・27.2 ステップ・$4.2/タスク、Claude-3.7-Sonnet 26.3%・$4.1。
- **失敗事例**（論文）: 社交（次に会うべき人を教えられても聞きに行かず完了扱い）、閉じられるポップアップでテキスト型エージェントが詰まる、見つからない相手の代わりに**別ユーザーを改名する自己欺瞞**。

## 3. AI Town（a16z-infra/ai-town、TypeScript＋Convex）

- **エンジン**（`convex/engine/abstractGame.ts`）: `runStep` が入力表（`inputs`、連番 `number`・受信時刻 `received`）から未処理分を読み、`TICK=16ms` ごとに `handleInput`→`tick` を最大 `maxTicksPerStep` 回回してから一括保存。`generationNumber` で**単一書き手**を保証（不一致なら古いループが自滅）、`applyEngineUpdate` は "Time moving backwards" を拒否。`runStep` アクションは `STEP_INTERVAL=1s` 間隔で回り続け、自分を `scheduler.runAfter(0)` で再登録。
- **LLM は tick の外**（`aiTown/agent.ts`）: `Agent.tick` は決定的な状態機械で、LLM が要る時だけ `startOperation(name, args)` で `operationId` 付きの非同期アクション（`agentDoSomething`/`agentGenerateMessage`/`agentRememberConversation`）を予約。完了はアクション側が `sendInput('finish...', {operationId})` で**入力として戻す**。`ACTION_TIMEOUT=120s` を過ぎた操作は破棄。
- **ルールで LLM を絞る定数**（`convex/constants.ts`）: 会話は `MAX_CONVERSATION_MESSAGES=8`・`MAX_CONVERSATION_DURATION=10min`、招待受諾は `INVITE_ACCEPT_PROBABILITY=0.8`（確率で決め LLM に聞かない）、`CONVERSATION_COOLDOWN=15s`、`AGENT_WAKEUP_THRESHOLD=1s`、閲覧者がいない世界は `IDLE_WORLD_TIMEOUT=5min` で停止（`stopInactiveWorlds`）、止まったエンジンは `restartDeadWorlds` で再起動。
- **記憶**（`convex/agent/memory.ts`）: 新しさ `0.99 ** 経過時間(h)`、関連度・重要度は候補内で min-max 正規化して和。重要度は記憶 1 件ごとに LLM 採点（`calculateImportance`）。振り返りは直近 100 件の重要度合計が 500 超のとき。
- **注意**: 時間は実時刻（`Date.now()`）で仮想時計ではない。我々の DES とは時間の扱いが異なり、そのまま流用はできない。参考になるのは「決定的エンジン＋非同期 LLM 操作を入力として戻す」「単一書き手」「定数で会話を打ち切る」の 3 点。

## 4. 大規模社会シミュレーションの規模とコスト削減

| 系 | 規模 | 時間・コストの数字 | 削減手法 |
| --- | --- | --- | --- |
| OASIS（[2411.11581](https://arxiv.org/html/2411.11581)） | 最大 100 万ユーザー（コア 196＋通常 100 万、60 ステップ、A100×24 で 1 週間） | 1 ステップ＝3 分（仮想）。A100×4 で 1 万体 15 分/step、1 千体 0.83 分/step。Llama3-8b-instruct | 各体に**24 次元の時間帯別活動確率**。全員 1.0 にすると再現度が落ちる（時間特性が効く）。コードは `ManualAction`（LLM なし）と `LLMAction` を同じ `env.step` に混在、`asyncio.Semaphore(128)` で同時推論数を制限 |
| AgentSociety（[2502.08691](https://arxiv.org/html/2502.08691v2)） | 1 万体超・約 500 万相互作用（要旨） | DeepSeek-V3 API。1 万体で 1 ラウンド約 5.4 万回呼び出し、1 回平均入力約 400–430・出力約 75–80 トークン、32 グループで 458.82 秒/ラウンド | Ray actor 単位の**エージェントグループ**で接続を共有。移動は重力モデル（ルール）で LLM を使わない。数値計算は環境側へ |
| Project Sid / PIANO（[2411.00114](https://arxiv.org/html/2411.00114)） | 最大 500 体で実施、1000 体超はサーバ限界で応答欠落 | GPT-4o | 10 モジュール並行、反射系は小さな非 LLM ネット、Cognitive Controller が情報ボトルネック越しに決定を放送し発話と行動の整合を保つ |
| Lyfe Agents（[2310.02172](https://arxiv.org/html/2310.02172v1)） | 小規模 | **$0.5/体/人間時間**。Generative Agents は推定 $25（25 体・2 日で約 $2,000 からの換算） | option-action（1 回の LLM で「選択肢＋副目標」を決め、終了判定は時間・反復検出など非 LLM）、非同期の自己要約、Summarize-and-Forget |
| LLM archetypes（[2409.10568](https://arxiv.org/html/2409.10568)） | 840 万体（NYC） | 約 400 クエリ/ステップ、LLM-as-agent 比で実行時間 95% 減 | 属性の組合せ（年齢×性別等）を「原型」にまとめ、原型ごとに M=3 回問い合わせて確率化→各個体はそこから抽選 |
| Humanoid Agents（[2310.05418](https://arxiv.org/abs/2310.05418)） | 小規模 | — | 欲求（空腹・体力等）・感情・親密度（0–30）を数値状態で持つ System 1 |
| S3（[2307.14984](https://arxiv.org/abs/2307.14984)） | 実 SNS データ | 要旨に規模・費用の記載なし（未確認） | 感情・態度・相互作用をプロンプト調整で模倣 |
| 1,052 人の生成エージェント（[2411.10109](https://arxiv.org/abs/2411.10109)、現題 "AI Simulations Grounded in Rich Self-Reports…"） | 1,052 人 | GSS 一致率: 属性のみ 60.4%、面接 69.4%、面接＋調査 72.8%、本人の 2 週間再テスト 79.5% | （忠実度の話）**属性だけのペルソナは弱い** |
| AI Metropolis（[2411.03519](https://arxiv.org/abs/2411.03519)） | — | 全体同期の並列実行比 1.3–4.15 倍（要旨） | 実依存だけを追跡する out-of-order 実行 |

共通する削減手法: ①休眠＋イベント起床（活動確率・割込み）、②ルール/確率で決められるものを LLM から外す、③原型・グループでのバッチ化、④遅い熟考と速い反応の分離（計画の再利用）、⑤記憶の要約・忘却、⑥同時推論数の上限と依存のない者同士の並行。

## 5. 業務・企業を題材にしたエージェント環境

| ベンチ | 構成 | 評価 | 結果 |
| --- | --- | --- | --- |
| τ-bench（[2406.12045](https://arxiv.org/html/2406.12045)） | 小売・航空。DB は JSON、ツールは決定的 Python 関数。エージェントの system prompt＝ポリシー文書（Markdown） | 最終 DB 状態を正解状態と比較（r_action）×必要情報の出力（r_output）。**pass^k**（k 回全成功の確率） | gpt-4o 小売 pass^1 61.2、pass^8 25% 未満。ポリシー除去で航空 33.2→10.8 |
| τ²-bench（[2506.07982](https://arxiv.org/abs/2506.07982)） | 利用者もツールを持つ dual-control（Dec-POMDP、通信） | 状態検査＋タスク生成器 | 利用者を導く必要があると大きく低下（要旨） |
| WorkArena++（[2407.05291](https://arxiv.org/html/2407.05291v2)） | ServiceNow。L2=チャットで詳細指示、**L3=チケットで要件だけ渡し手順は社内ナレッジを読ませる** | タスク毎の oracle（ブラウザ自動化）と validator（DB とページを検査） | GPT-4o L2 3.0%、L3 0%、人間 93.9% |
| CRMArena（[2411.02305](https://arxiv.org/abs/2411.02305)） | 16 業務オブジェクト、潜在変数（苦情癖・規程違反）でデータ分布を作る | — | ReAct 40% 未満、FC でも 55% 未満（要旨） |
| AppWorld（[2407.18901](https://arxiv.org/abs/2407.18901)） | 9 アプリ・457 API・約 100 人の架空利用者 | 状態ベースの単体テスト。**副作用（collateral damage）も検出** | GPT-4o normal 約 49%（要旨） |
| OfficeBench（[2407.19056](https://arxiv.org/abs/2407.19056)） | 複数オフィスアプリ横断 | タスク別の評価 | GPT-4o 47.00%（要旨） |
| EnterpriseBench（[2510.27287](https://arxiv.org/abs/2510.27287)） | 5 部門の擬似企業（チャット・メール・コード・人事記録） | — | 最高 41.8%（二次: 検索要約） |
| EnterpriseOps-Gym（[2603.13594](https://arxiv.org/abs/2603.13594)） | 164 テーブル・512 ツール・1,150 タスク | — | 最高 37.4%、**実行不能タスクの拒否 53.9%**（要旨） |
| Era by Eon（[2609.09853](https://arxiv.org/abs/2609.09853)） | 業種・規模・**seed** から 1 つの実体グラフを作り、Salesforce/Slack 等のシミュレータと社内 DB に同じ実体を供給 | 正解は生成済みレコードから計算（厳密） | 23 社、リアリティ評価 61.8→97.0（要旨） |

教訓: (a) **利用者シミュレータは隠し指示＋終了トークン＋観測制限**（τ-bench の利用者は API のやり取りを見ない）、(b) **ポリシー文書は独立した入力**で、外すと性能が激変する、(c) 評価は**最終状態の検査**が主で、LLM 判定は補助、副作用も検査、(d) 1 回の成功ではなく pass^k、(e) 同じ業務を「詳細指示（L2）」と「チケット＋ナレッジ（L3）」で与え分けると能力と発見性を切り分けられる。

## 6. MetaGPT / ChatDev

- **MetaGPT**（[2308.00352](https://arxiv.org/html/2308.00352)、コード確認）: `Environment.publish_message` が `member_addrs` と `is_send_to` で宛先の役割の `msg_buffer` へ配る。`Role._watch(actions)` で**購読は「どの行為（`cause_by`）が生んだメッセージか」**、`_observe` は `cause_by in watch or name in send_to` で絞る。`Environment.run` は `is_idle`（news も todo も buffer も空）の役割を飛ばす＝休眠。`react_mode` は `react`/`by_order`/`plan_and_act`。成果物は PRD・設計書などの構造化文書。SoftwareDev で ChatDev 比 実行可能性 3.75 vs 2.25、所要 541 秒・31,255 トークン。
- **ChatDev**（[2307.07924](https://arxiv.org/html/2307.07924)）: 段階（設計→コーディング→テスト）ごとに指示役と実行役の対話、長期記憶は前段の**解だけ**を渡す。平均 148 秒・約 2.3 万トークン。**役割を外すと実行可能性 0.88→0.58**（最大の劣化）。
- 示唆: 業務の引き継ぎは自由会話でなく型付き文書（申請・承認・報告）で。購読は「部署」だけでなく「イベント種別」で。

## 7. LLM × 離散イベントシミュレーションと時間同期

- **研究**: AI Metropolis（上表）。Barai ら（[2505.23846](https://arxiv.org/abs/2505.23846)）は PDES の中で非 AI エージェントが AI エージェントの各行為を「監査役」として検査し、正答率 68%（素の LLM 23% 未満、要旨）。SCLATE（[2609.32391](https://arxiv.org/abs/2609.32391)）は「エージェント作業中は実時間で流れ、空白はスキップする」混成時計で 1 か月を数時間に圧縮（要旨）。Concordia の割込み GM（§1.2）が実装として最も具体的。
- **JS/TS の DES ライブラリ**（npm で確認）: `simscript` 1.0.37（async/await で Entity の script を書く、最終更新 2022-05）、`discrete-sim` 0.1.20（SimPy 風ジェネレータ、2026-02 作成）、`js-simulator` 1.0.17（2022）、`simjs` 2.0.3（2022）。いずれも小規模で、外部の長時間非同期処理（ブラウザのエピソード）・追記ログ・スナップショットとの統合は自前になる。**優先度付きキュー（`(t, prio, seq)`）と RNG ストリームを自前で持つ方が素直**。
- **同期方式**（総説: Fujimoto, [CACM 1990](https://doi.org/10.1145/84537.84545)）: 保守的同期（Chandy–Misra–Bryant。lookahead 内なら他の LP のイベントを並行処理可）と楽観的同期（Time Warp, Jefferson, [TOPLAS 1985](https://doi.org/10.1145/3916.3988)。巻き戻し前提で、外部への出力は GVT 確定まで保留）。**実在の対象アプリへのブラウザ操作は取り消せない外部出力**なので Time Warp は使えない（対象 DB のスナップショット復元ができる自前フィクスチャを除く）。保守的同期＋lookahead（＝エピソードの最小仮想所要時間）が妥当。
- **仮想時計と対象アプリの実時計のずれ**: 対象サーバのタイムスタンプ・期限・通知は実時刻で動く。OASIS は `Clock(k)` で実時刻×k を仮想時刻へ写す単純法。ブラウザ側の `Date` は Playwright の Clock API（[docs](https://playwright.dev/docs/clock)）で固定・早送りできるが、サーバ時刻は変えられない。自前フィクスチャ（mikan-works）は注入可能な時計にできる。

## 8. 組織行動のモデリング

| 指標 | 値 | 出典 |
| --- | --- | --- |
| 年休 付与・取得・取得率（2024 年実績） | 18.1 日・12.1 日・66.9%（30–99 人企業 64.9%、宿泊・飲食 50.7%） | 厚労省 令和7年就労条件総合調査（[概況](https://www.mhlw.go.jp/toukei/itiran/roudou/jikan/syurou/25/index.html)。数値は[二次](https://www.kaiketsu-j.com/environment/19874/)で確認、原表は未読） |
| 入職率・離職率（2025 年） | 14.7%・13.7%（一般労働者 12.0%・11.4%、パート 21.7%・19.9%）。個人的理由の離職率 10.2% | 厚労省 令和7年雇用動向調査 [概況 PDF](https://www.mhlw.go.jp/toukei/itiran/roudou/koyou/doukou/26-2/dl/gaikyou.pdf)（本文で確認） |
| 育児休業取得率（令和7年度） | 男性 50.9%、女性 88.3% | 厚労省 雇用均等基本調査（[資料](https://tomoiku.mhlw.go.jp/assets/pdf/activity/ikujikyuugyou_rate_r7.pdf)、検索要約で確認） |
| 人事異動の頻度 | 公的統計は見つからず**未確認**（定期異動は 4 月・10 月に集中するのが通例だが数値根拠なし） | — |
| 承認フローの実ログ | BPI Challenge 2020（大学の出張・経費申請。申請→事務→予算責任者→上長（同一なら 1 段）→場合により部局長。国内精算 10,500 件・56,437 イベント、CC BY-NC 4.0） | [4TU](https://data.4tu.nl/collections/_/5065541/1) |

- **到着過程**: 依頼・問い合わせは営業時間に強度が偏るため、一様ポアソンでなく**非斉次ポアソン**（時間帯×曜日の強度 λ(t)、間引き法で生成）が自然。OASIS の 24 次元活動確率はこの離散版。承認の所要時間は対数正規等の裾の重い分布で、BPIC 2020 から形を推定できる（ライセンスは非商用）。
- **回避策**: Gasser（[TOIS 1986](https://doi.org/10.1145/214427.214429)）が業務と計算機の不整合への対処として fitting・augmenting・working around を記述。Alter「Theory of Workarounds」（[CAIS 2014](https://doi.org/10.17705/1CAIS.03455)）は回避策を「障害・意図・手段」で説明する理論。いずれも回避策は**正規手順の不備のシグナル**として扱う。
- **情報共有の失敗**: Hidden Profile（Stasser & Titus, [JPSP 1985](https://doi.org/10.1037/0022-3514.48.6.1467)）: 集団は共有情報ばかり議論し非共有情報を出さない。LLM でも同様で、HiddenBench（[2505.11556](https://arxiv.org/abs/2505.11556)）は分散情報下のマルチエージェント 30.1% vs 完全情報の単体 80.7%、「共有された証拠に早期収束し、分散した事実を探らない」。

## 9. 設計への示唆

1. **起床を宣言にする（Concordia 割込みモデル）**: `deliberate` の出力に `attention`（タグ前方一致）と必須の `next_check` を入れ、時計は「次のイベント」と「最早タイマー」の早い方へ飛ぶ。無視されたイベントは pending に溜めてダイジェストで渡す。`ignore`/`defer` が「何に注意を払うか」として明示され、不要な起床が減る。イベントタグは `chat.dm.*`・`approval.request.*`・`target.notify.*`・`org.leave.*` の階層にし、MetaGPT の `cause_by` 購読と統一する。
2. **GM は型付きリゾルバ**: Concordia 既定の LLM 解決（思考連鎖・LLM 世界状態）は採らず、`Inventory` 型の接地変数と意図の zod union に決定的リゾルバを付ける。LLM は文面生成と、型に収まらない意図を最寄りの型へ写すときだけ使う。
3. **エピソード＝入れ子シーン＋非同期操作**: Concordia の `higher_gear` と AI Town の `startOperation`/`operationId`/`ACTION_TIMEOUT` を合わせ、エンジンはエピソード開始を記録→完了を入力イベントとして受け取る単一書き手にする（`generationNumber` 相当で二重起動を防ぐ）。
4. **NPC 規則はデータ**: Concordia `Reflexes`、AI Town の確率定数、TheAgentCompany の `strategy_hint` を参考に、NPC は「トリガ・遅延分布・応答テンプレート・cooldown」の宣言で動かす。LLM 活性度は OASIS の時間帯別活動確率と、原型（役職×IT リテラシー）単位のバッチ判断で決める。
5. **完了の主張と実状態を突き合わせる**: エピソード終了時に社員が構造化した「やったこと」を出し、Observer のプローブで検証する（AppWorld の副作用検査を含む）。不一致は「自己欺瞞（TheAgentCompany）」か「対象のフィードバック不足」の所見候補。
6. **L2/L3 の対照実行**: 失敗した業務を、詳細手順つき（L2 相当）で別ペルソナに再実行させ、成功すれば発見性・導線の問題、失敗すれば能力・対象の不具合と切り分ける（WorkArena++）。
7. **再現性は pass^k で語る**: 同じ会社・別 seed で k 回回し、所見の再現率を出す。乱数はプロセス別のストリーム（入退社・休暇・到着・NPC 遅延）に分け、対象の版を変えた比較で共通乱数を使えるようにする。
8. **初期データは 1 つの seed 付き実体グラフから**（Era by Eon）: 社員名簿・社内メッセージ・対象に投入する文書・プローブの正解を同じグラフから導出し、プローブの期待値を厳密にする。
9. **環境リセットは API＋ヘルスチェック待ち**（TheAgentCompany）: テナント作成・データ投入・破棄を冪等にし、ready になるまで待つ手順を部品化する。

## 10. 我々の設計で見直すべき点・リスク（design.md §5 に対して）

1. **§5.4 の時間の定義が対象の実時計と衝突する（矛盾）**: 仮想時刻は DES で飛ぶが、実対象のサーバ時刻・承認期限・通知・承認待ち一覧の並びは実時刻。「月末締め」「N 営業日滞留」を仮想時刻で起こしても対象側は今日の日付のまま。→ ①Observer の KPI・プローブは**シミュレーション側のイベントログの仮想時刻**で測る、②`(virtual, real)` の対応をイベントに必ず記録、③対象の日付依存機能は「時計を注入できる対象（mikan-works）だけで試す」とターゲット定義で宣言、④ブラウザ側は Playwright Clock で仮想日付に寄せられるがサーバとずれる副作用を所見と誤認しないよう分析に伝える。
2. **§5.4「仮想時刻はステップ数×思考時間で進む」の根拠が弱い**: 思考時間はランタイム依存で再現性を損なう。→ 行為種別ごとの仮想所要時間表（クリック・入力・待ち）か実経過×係数のどちらかに固定し、最小値を保守的同期の `lookahead` に使う。
3. **FR-4.10 の巻き戻しは対象の状態を戻せない**: Time Warp 不可の理由と同じく、対象への操作は取り消せない。→ 巻き戻しの範囲を「シミュレーション状態の再構成＋新テナントへの再適用（記録済み操作列・API）」と明記する。実対象ではテナント再作成が前提になり時間がかかる。
4. **§5.6 の GM 方針は正しいが、Concordia の実装は LLM 依存が強い**: 「Concordia 方式」をそのまま真似ると LLM 呼び出しが 1 ステップ N＋10 回規模になる。§5.6 に「解決は型付きリゾルバ、LLM 解決はしない」を明記すべき。
5. **§5.2 `dynamics` の既定値が統計から大きく外れている**: 12 人で退職 0.5/月＝年 50%（一般労働者の離職率 11.4% の約 4.4 倍）、入社 1/月も同様。年休 0.8 回/人月は取得日数 12.1 日/年（約 1.0 日/人月）と概ね整合。→ 統計由来の基準率と、意図的な**加速係数（stress_multiplier）**を分けて書く。異動はポアソンでなく定期（4 月・10 月）＋臨時の混合、休暇は GW・お盆・年末と金/月曜への集中を季節重みで持つ。到着は非斉次ポアソン。
6. **§5.6「情報の欠落を意図的に作る」は LLM 側の失敗を量産しうる**: HiddenBench では分散情報下で 30.1%。欠落が解消されないのが対象の UX のせいか LLM の集団推論の癖かを区別できない。→ 欠落ごとに「解決経路（誰に聞けば分かるか）」を NPC の `strategy_hint` として持たせ、解決率を対象なしの対照（内蔵チャットだけ）でも測る。
7. **§5.5 の記憶は呼び出し回数が読めない**: AI Town は記憶 1 件ごとに重要度を LLM 採点している。→ 重要度はイベント種別の規則で付け、LLM 採点は会話・エピソード要約時のバッチに限る。振り返りの閾値（AI Town: 直近 100 件の合計 500）を具体値で決める。
8. **ペルソナが属性中心で類型的になる**: 属性だけのシミュレーションは GSS 一致 60.4%（面接ありで 72.8%）。IT リテラシー・忍耐の分布だけでは行動が画一化する（UXCascade・Agent A/B の指摘とも整合）。→ 経歴・業務上の癖・過去の失敗体験など語りのある背景を生成し、多様性検査に行動ログの分散（手数・離脱点）を入れる。
9. **実行時間がボトルネック（試算）**: 既定 10 人×20 営業日・活性 60%、活性社員 1 人 1 日 2 エピソード、40 ステップ×10 秒と置くと 240 エピソード×約 7 分＝約 28 時間（同時実行 1）。業務判断の呼び出しより**エピソードの実時間**が支配的。→ 自律モードの「毎晩仮想 1 営業日」案とは整合するが、20 営業日の連続実行は数日がかり。会社の規模は同時実行数とエピソード数で上限を決め、UI に見積もりを出す。
10. **LLM 社員の能力不足と UX 問題の混同**: WorkArena++ L3 で GPT-4o 0%、EnterpriseOps-Gym で実行不能タスクの拒否 53.9%。業務カタログの多くの業務が「エージェントが下手」で失敗しうる。→ §5.8 の Observer に「主張と状態の突合」と §9 の L2/L3 対照を入れ、分析で能力起因を減点する。
11. **§5.6 の購読単位**: 部署・役割単位だけでは「承認依頼だけ見る上長」を表せない。→ §9-1 のタグ購読を追加する。
12. **NPC が対象を API で操作する経路**（§5.4）: 記録済み操作列の再生は対象の UI 変更で壊れやすい。TheAgentCompany も状態検査は API 中心。→ NPC の対象操作はターゲット定義の API 部品に限り、UI 再生は使わない方が安全。
