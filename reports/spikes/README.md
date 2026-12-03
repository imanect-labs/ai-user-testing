# M1a スパイクの記録（design §14）

計測日 2026-12-01。この環境には ChatGPT ログインが無いため、Codex は **API キー経路**（`auth: api_key`、OpenAI API）で実測した。
ChatGPT サブスク経路での利用枠の消費・5 時間枠は未計測（利用者の手元で `scripts/spikes/codex-live.ts` を `auth: chatgpt` にして再計測する）。

| 項目 | 結果 | 記録 |
| --- | --- | --- |
| ① Codex の 1 ターン（ツール除去・`--output-schema`、`gpt-6-luna`） | 入力 6,503 トークン（固定のベース指示＋スキーマが大半）、出力 122、**11.6 秒**、換算 $0.0007。禁止ツールの使用なし | `codex-live.json` |
| ② ツール面の適合（モック Responses API） | シェル・Web 検索・画像・サブエージェントがツール一覧に**出ない**ことを自動テストで確認（`packages/runtime/test/codex.test.ts`） | テスト |
| ③ ループ方式 | 方式 A（ハーネス主導・1 手ごと）を実装し既定にした。1 手 ≈ 6.5k トークン＋ 11 秒のため、40 手のエピソードは約 7〜8 分。方式 B（MCP への短い委任）は MCP サーバを用意済みで、実アカウントで枠の消費を比べてから判断する | — |
| ④ 観測の量（mikan-works の主要 7 画面） | 人間化した観測は **231〜365 トークン**（生の ai スナップショットは 273〜482）。mikan は小さい画面なので、要素の多い実製品の画面では別途計測が必要 | `snapshot-size.json` |
| ⑤ canvas 画面での座標操作 | `/approvals/board` の canvas に `click_at` で操作できた | `snapshot-size.json` |
| ⑥ CDP による IME 入力 | 備考欄で「変換確定の Enter」を CDP の composition 経由で送ると、欠陥 BUG-08 が ON の mikan では**フォームが送信された**（`fill` では再現しない） | `snapshot-size.json` |
| ⑦ 自前ループ（OpenAI API、`gpt-6-luna`） | 単発シナリオ（5 ペルソナ × 1 目的、最大 14 手）が完走。結果は下記 | — |

再計測: `pnpm exec tsx scripts/spikes/codex-live.ts`、`MIKAN_TEST_TOKEN=… pnpm exec tsx scripts/spikes/snapshot-size.ts http://127.0.0.1:4900`。
