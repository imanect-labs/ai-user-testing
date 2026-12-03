# 調査 04: 所見の分類・重大度・バグ報告の質・重複検出・GitHub 連携

> 調査日 2026-12-01。一次情報を優先し URL を付けた。「二次」は二次情報、「未確認」は確かめられなかったこと。
> 対象: design.md §6（分析）・§9（報告）、requirements.md FR-6/FR-7。

## 1. 分類体系

### 1.1 各体系の要点

| 体系 | 中身 | 信頼性・注意 |
| --- | --- | --- |
| Nielsen 10 ヒューリスティクス | H1 状態の可視性／H2 実世界との一致／H3 ユーザーの制御と自由／H4 一貫性と標準／H5 エラー防止／H6 記憶より認識／H7 柔軟性と効率／H8 美的で最小限のデザイン／H9 エラーの認識・診断・回復／H10 ヘルプとドキュメント（https://www.nngroup.com/articles/ten-usability-heuristics/ 、2024-01-30 改訂） | 専門家 9 人で分類した一致度 κ=.325（Andre et al. 2001、二次: https://measuringu.com/frameworks-for-classifying-ui-problems/ ） |
| Nielsen 重大度 0–4 | 0 問題ではない／1 見た目だけ／2 軽微／3 重大（優先して直す）／4 破滅的（リリース前に必須）。構成要素は頻度・影響・持続性、加えて市場への影響。「評価者 1 人の重大度は信頼できない。3 人の平均なら実用上たいてい十分」（https://www.nngroup.com/articles/how-to-rate-the-severity-of-usability-problems/ ） | 単一評価の不安定さは LLM にもそのまま当てはまる |
| UPT（Keenan et al. 1999） | artifact（見た目・言語・操作）と task（タスク対応・タスク支援）の 2 系統で分類。400 件超の問題記述から作られた | κ は artifact .403、task .095（二次: MeasuringU）。**task 側はほとんど一致しない** |
| UAF（Andre et al. 2001） | Norman の行為サイクル（計画→翻訳→物理操作→結果の評価）に沿った最大 6 階層の決定木 | 階層 1〜2 は κ≈.97、最下層は .299、全体 .583（二次: MeasuringU）。**上位階層は信頼できる** |
| ISO 9241-110:2020 | 7 原則: 5.1 タスクへの適合性／5.2 自己記述性／5.3 ユーザーの期待への一致／5.4 学習性／5.5 制御可能性／5.6 使用エラーへの頑健性／5.7 ユーザーエンゲージメント。2006 年版からの変更点は、個人化を制御可能性へ統合、ユーザーエンゲージメントの新設、「対話原則」から「インタラクション原則」への改称（規格プレビューの目次と序文: https://www.sis.se/api/document/preview/80022217/ ） | 2025 年に見直され、現行版として確認済み（https://www.iso.org/standard/75258.html ） |
| WCAG 2.2 | 2.1 に 9 基準を追加: 2.4.11/2.4.12 フォーカスが隠れない、2.4.13 フォーカスの見た目、2.5.7 ドラッグ操作、2.5.8 ターゲットサイズ（最小）、3.2.6 一貫したヘルプ、3.3.7 冗長な入力、3.3.8/3.3.9 認証のアクセシビリティ。4.1.1 は廃止（https://www.w3.org/WAI/standards-guidelines/wcag/new-in-22/ ） | 下の 1.2 を参照 |
| ISO/IEC 25010:2023 | 9 特性: 機能適合性／性能効率性／互換性／インタラクション能力（旧・使用性）／信頼性／セキュリティ／保守性／柔軟性（旧・移植性）／安全性（新設）。新しい副特性はインクルーシビティ、自己記述性、ユーザーエンゲージメント、抵抗性（セキュリティ）、スケーラビリティ（柔軟性）、無欠陥性（旧・成熟性）。旧「アクセシビリティ」はインクルーシビティとユーザー支援に分割（規格序文: https://cdn.standards.iteh.ai/samples/78176/13ff8ea97048443f99318920757df124/ISO-IEC-25010-2023.pdf ） | 副特性の全一覧は有料本文にあり、序文に書かれていない分は未確認 |

UX の分類体系は**人どうしでも一致度が中程度以下**（κ はおおむね .30〜.58、二次: MeasuringU）。
同じ問題を同じセッションで見ても、評価者 2 人の一致（any-2 agreement）は 33 研究の中央値で 27%（範囲 4〜75%）にとどまる（Hertzum らの evaluator effect、二次: https://measuringu.com/evaluator-effect/ ）。
したがって、**分類コードは報告の補助ラベルとしてだけ使い、重複判定の鍵にしてはならない**。

### 1.2 a11y の自動検査で取れるもの・取れないもの

- axe-core のルールは WCAG 2.0/2.1 A・AA で 63 個ある。WCAG 2.2 に対応するのは `target-size`（2.5.8, `wcag22aa`）の 1 個だけで、しかも**既定で無効**（https://github.com/dequelabs/axe-core/blob/develop/doc/rule-descriptions.md ）。有効にするには `wcag22aa` タグを明示的に指定する必要がある。
- 検出率の公表値は数え方で大きく変わる:
  - Deque は「初回監査の課題件数の 57.38% を自動検査で検出」と発表した（2,000 超の監査、13,000 ページ、約 30 万件。axe-core 使用。ベンダー自身の調査）（https://www.deque.com/automated-accessibility-coverage-report/ ）。半自動のガイド付き検査を加えると 80.39%。
  - 英国 GDS は、意図的に仕込んだ 142 個の障壁のうち aXe が 29%、最良のツールでも 40% を検出したと報告した（2018 年更新: https://alphagov.github.io/accessibility-tool-audit/ ）。
  - 一般に言われる「20〜30%」は、達成基準の数で数えた値である。
- 自動検査で取りやすい基準: 1.1.1 代替テキスト、1.4.3 コントラスト（画像・グラデーション上の文字は `incomplete`）、2.4.2 ページタイトル、3.1.1 ページの言語、4.1.2 名前・役割・値、2.5.8。
- 取れない、または弱い基準: 2.1.1 キーボード、2.4.3 フォーカス順序、2.4.7/2.4.11 フォーカス、2.4.6 見出しの適切さ、3.3.1/3.3.3 エラーの特定と修正提案、3.3.7、3.3.8、3.2.6、2.5.7、1.4.10 リフロー。
  **これらはペルソナの行動（キーボードのみ、a11y ツリーのみ、400% ズーム）で探るのが本ツールの付加価値になる。**

### 1.3 我々のカテゴリとの対応表

| カテゴリ | 主コード（報告に付ける） | 補助コード | ISO/IEC 25010:2023 |
| --- | --- | --- | --- |
| `bug` | 症状種別（クラッシュ/5xx/データ不整合/操作不能/表示崩れ） | UAF 第 1〜2 階層 | 機能適合性（正確性・完全性）、信頼性（無欠陥性） |
| `ux` | Nielsen H1–H9 ＋ UAF 第 1〜2 階層（計画/翻訳/物理操作/評価） | ISO 9241-110 5.1–5.7、UPT artifact 系 | インタラクション能力（認識性・学習性・運用性・ユーザーエラー防止・エンゲージメント） |
| `accessibility` | WCAG 2.2 の達成基準番号＋レベル、検出経路（axe／エージェント／要人手） | — | インタラクション能力（インクルーシビティ） |
| `content` | H10、ISO 9241-110 5.2 自己記述性、WCAG 3.3.2/3.2.6 | — | インタラクション能力（ユーザー支援・自己記述性） |
| `nfr` | ISO 25010 の特性と副特性（性能効率性-時間効率性、信頼性-可用性/回復性、セキュリティ-機密性/抵抗性、柔軟性-スケーラビリティ 等） | — | 該当する特性そのもの |
| `feature_request` | JTBD の「状況・動機・成果」と根拠の種別（離脱/回避策/要望） | ISO 9241-110 5.1 | 機能適合性（機能完全性） |
| `business_flow` | 独自コード: 停滞／引き継ぎ欠落／権限設計／代替手段への逃避／データ整合 | ISO 9241-110 5.1 | 機能適合性（適切性）、安全性（運用制約） |

UAF の上位階層は、design §6 の 2 段目で付けるステップの認知的意図（探索/検索/判断/入力/確認/回復）とほぼ対応する。
LLM に分類させるなら、**一致度の高い粗い軸（UAF 上位・カテゴリ）を主に、細かいコードを従に**するのがよい。

## 2. 良いバグ報告

### 2.1 人のバグ報告研究

Zimmermann, Premraj, Bettenburg et al. "What Makes a Good Bug Report?"（IEEE TSE 36(5), 2010。Apache・Eclipse・Mozilla の開発者と報告者 2,226 人に送り 466 回答）（https://thomas-zimmermann.com/publications/files/zimmermann-tse-2010.pdf ）:

- 開発者が最も重視するのは**再現手順**で、次がスタックトレースとテストケース。観測された挙動もその次に重視される。
- スクショの評価は高いが、役に立つのは主に GUI の不具合。
- 期待動作・バージョン・OS は、意外にも重要度が低かった。
- 最も深刻な問題は「**再現手順の誤り**」と「**情報の欠落**」。開発者の言葉では「遅れの最大の原因は誤った情報ではなく、無い情報」。
- 重複報告は悪いことばかりではない。重複は平均で追加情報（スクショ等）を足しており、「重複はむしろ役立つ」という回答もあった。
- 品質を推定する CUEZILLA の精度は 31〜48%。

本ツールでの読み替え:

- スタックトレースの代わりになるのは、**失敗したリクエスト（メソッド・正規化パス・ステータス・応答の抜粋）とコンソールエラー**。
- テストケースの代わりになるのは、**決定的再生用の Playwright スクリプト**。
- 再現手順は LLM に言い換えさせず、**行動ログから機械的に生成する**。手順の誤りが最も深刻な問題だからである。

### 2.2 LLM による報告からの再現

| 研究 | 結果 |
| --- | --- |
| LIBRO（Kang et al. ICSE 2023） | Defects4J の 750 件のうち 251 件（33%）で失敗を再現するテストを生成した。学習期限後のデータでも 32.2%（https://arxiv.org/abs/2209.11515 ） |
| AdbGPT（Feng & Chen, ICSE 2024） | 報告文から再現手順を抽出する精度 90.4%、要素抽出 90.8%。81.3% を平均 253.6 秒で再現（https://arxiv.org/abs/2306.01987 ） |
| ReBL（Wang et al. ISSTA 2024） | 報告全文を GPT-4 に渡し、実行結果をフィードバックしながら再現する方式。96 件中 87 件（90.63%、クラッシュ以外の不具合 23 件を含む）を平均 75 秒で再現（https://arxiv.org/abs/2407.05165 ） |

ここから言えること:

- 自然文の再現手順でも、LLM エージェントなら高い割合で再現できる。
- 逆に使えば「**起票案の本文だけを読んだ新しいアクターが再現できるか**」で報告の質を測れる。
  closed Issue の再検証（design §8）も、同じ仕組みで本文から行える。

## 3. 重複検出

### 3.1 精度の推移

| 手法 | 数値 |
| --- | --- |
| REP（Sun et al. ASE 2011。BM25F を拡張し、製品やコンポーネントなどの項目も使う） | https://cs.uwaterloo.ca/~cnsun/publication/ase11/ase11.pdf 。Rakha et al.（TSE 2017）は、従来の評価法が BM25F と REP の性能を中央値で 17〜42% 過大評価していると指摘した（二次: 検索結果の要約） |
| Zhang et al. "DBRD: How Far Are We?"（TOSEM 2023） | データの新しさや課題管理システムの違いを補正したベンチマークで、10 年前の REP が深層学習系（SABD・Siamese・DC-CNN・HINDBR）を多くのプロジェクトで上回った。VSCode の実運用ボットも多くの研究手法より良かった（https://arxiv.org/abs/2212.00548 ） |
| CUPID（Zhang et al. 2023） | ChatGPT で報告からキーワードを抽出してから REP にかける。RR@10 は 0.602〜0.654 で、改善幅は 5〜8%。1 件あたり 5 秒未満（https://arxiv.org/abs/2308.10022 ） |
| 埋め込みモデルの比較 | 類似報告の検索では BERT > ADA > Gensim > FastText > TF-IDF（https://arxiv.org/abs/2308.09193 ） |
| SETU（"Images Don't Lie", IST 2019） | クラウドテストの報告 3,689 件で、スクショと本文の両方を使い recall@1=0.44〜0.79、recall@5=0.66〜0.92。報告の 82% が重複で、94% にスクショがあった（https://arxiv.org/abs/1805.02763 ） |
| Sentry | 1 段目は指紋で、優先順位は「明示の fingerprint → スタックトレース（アプリのフレームだけ）→ 例外 → メッセージ」。新しいハッシュが出たときだけ埋め込みの近傍検索で既存の課題に寄せる。既存の課題を割ることはしない。手動の merge/unmerge があり、unmerge したものは再びまとめない（https://docs.sentry.io/concepts/data-management/event-grouping/ ）。埋め込みは 1.61 億パラメータの微調整モデル（768 次元）、pgvector の HNSW で、しきい値は「非常に保守的」。新規課題が約 40% 減り、誤統合は「ほぼゼロ」（https://blog.sentry.io/how-sentry-decreased-issue-noise-with-ai ） |

**結論:**

- 古典的な語彙検索（BM25 系）は今も強い基準線である。
- LLM は候補の上位を再判定する役か、検索語の正規化（CUPID）に使うのが費用対効果がよい。
- 自動統合のしきい値は保守的にし、**人が分割（unmerge）できること**が必須（Sentry）。
- スクショは UI 不具合の重複判定に効く（SETU）。

### 3.2 UX 所見のクラスタリング

- UXCascade には明示的な統合処理が無い（docs/research.md）。UXAgent も、論文の要約からは統合方法を確認できなかった（未確認）。
- Lubos et al.（PACMSE FSE 2026）は、課題の説明文を all-MiniLM-L6-v2 で埋め込み、コサイン類似度 0.7 を超えるものを束ねて LLM で要約している。ただし**束ね方の精度は評価していない**（https://arxiv.org/html/2604.25420 ）。
- 人による問題の照合でさえ、照合の手法によって群の数も一致度も大きく変わる（Hornbæk & Frøkjær 2008, IwC 20(6)、https://dblp.org/rec/journals/iwc/HornbaekF08 ）。

**含意:** UX 所見の「正しいクラスタ」は人でも定まらない。目標は自動での完全一致ではなく、次の 2 点に置く。

- **誤った統合を少なくする**（関係のない問題が隠れないようにする）。
- **人が統合・分割しやすい UI にする**。

### 3.3 「指紋＋埋め込み＋LLM 判定」の評価と改善案

現設計（§6.5）は「正規化ルート＋要素の役割と名前＋カテゴリ＋分類コード」を指紋にしている。

問題点:

1. **指紋にカテゴリと分類コードが入っている。** 1.1 のとおり分類は揺れる（κ≈.1〜.4）ため、同じ問題でも指紋が割れる。同じ症状が `bug` と `ux` に分かれることもある。
2. 要素の名前に件数や日付が入る（例: 「承認待ち (3)」）と、指紋が割れる。
3. LLM の所見と決定的シグナルを同じ指紋で扱っている。

改善案:

- **決定的シグナル**は Sentry 型の厳密な指紋で束ねる。
  - HTTP: メソッド＋正規化した API パス＋ステータス。
  - コンソール: メッセージから数値・ID・URL を除いたテンプレート。
  - axe: ルール ID＋正規化ルート（＋対象要素の役割）。1 ページで多数の要素が違反しても 1 件にまとめる。
- **LLM の所見**では、指紋を「近い候補を絞り込むための鍵」に格下げする。鍵は「正規化ルート＋ランドマーク＋要素の役割＋正規化した名前（数字を除く）」とする。そのうえで次の順に判定する。
  1. 所見ごとに、LLM で決まった型の「正規化した問題文」（どこで・何をしようとして・何が起きて・何を期待したか）を作る。表現の揺れを吸収するためである（CUPID の考え方）。
  2. その問題文を **BM25（日本語の形態素/n-gram）と多言語埋め込みのハイブリッド**で検索し、候補の上位 k 件を出す。
  3. LLM が「同一/関連/別」と理由を構造化して出す。UI 系の所見はスクショも渡す。
- **連鎖的な肥大を防ぐ。** ペアごとの「同一」判定を推移的につなぐと、クラスタが際限なく広がる。比較は代表所見とだけ行い、クラスタの直径（最小類似度）に上限を設ける。
- **しきい値は mikan の欠陥カタログで校正する。** 既知の重複ペアを用意し、誤統合率と取りこぼし率を L2 指標にする。
  Web UI での人の分割（unmerge）と統合（merge）は、負例・正例として記録する。

## 4. GitHub API の実務（公式ドキュメントで確認）

### 4.1 Search API（`GET /search/issues`）

https://docs.github.com/en/rest/search/search

- **レート制限:** 認証時は検索系全体で 30 回/分、未認証は 10 回/分。
- **結果の上限:** 1 回の検索で最大 1,000 件、1 ページ最大 100 件。
- **クエリの制約:** 演算子と修飾子を除いて 256 文字まで、AND/OR/NOT は 5 個まで。時間切れになると `incomplete_results: true` が返る。
- **意味検索:** 2026-04 に GA。`search_type=semantic|hybrid`、10 回/分、要認証。題名と本文を索引し、修飾子だけのクエリや引用符付きのクエリは字句検索に戻る。戻った理由は `lexical_fallback_reason` に入る（https://github.blog/changelog/2026-04-02-improved-search-for-github-issues-is-now-generally-available/ ）。日本語の扱いと private リポジトリでの可否は未確認。
- **修飾子:** `in:title|body|comments`、`is:closed reason:completed`／`reason:"not planned"`。`reason:duplicate` の修飾子は、ドキュメントで確認できなかった（https://docs.github.com/en/search-github/searching-on-github/searching-issues-and-pull-requests ）。
- **GitHub App のユーザートークン:** `is:issue` も `is:pull-request` も付けないクエリは 422 になる。
- **索引の遅延は公式に記載が無い（未確認）。** HTML コメント内の文字列が索引されるか、`aut:fingerprint=…` がどう分かち書きされるかも未確認。

### 4.2 `state_reason`

- 値は `completed` / `not_planned` / `duplicate` / `reopened` / `null`。更新時は state を変えたときだけ反映される。
- 重複として閉じた場合は、`duplicate_issue_id` で重複先を指定する（https://docs.github.com/en/rest/issues/issues ）。
- GraphQL の enum に DUPLICATE が加わったのは 2024-10-11。それより前に重複として閉じられた Issue は `not_planned` として返ると考えられる（推測、未確認）。

### 4.3 画像添付

| 方式 | 可否・リスク |
| --- | --- |
| **`gh --attach`（公式）** | gh 2.99.0（2026-09-01）で GA。`gh issue create/edit/comment` で使える。必要なのはリポジトリへの push 権限で、画像は 10MB まで。トークンは「`gh auth login` の OAuth トークンか classic PAT」とされ、fine-grained PAT と GitHub App のトークンへの言及は無い。GHES は非対応（https://github.blog/changelog/2026-09-01-github-cli-media-in-issues-pull-requests-and-comments/ 、https://docs.github.com/en/github-cli/github-cli/attaching-files-with-github-cli ）。private/internal リポジトリにアップロードしたファイルは「リポジトリにアクセスできる人だけが見られる」（https://docs.github.com/en/get-started/writing-on-github/working-with-advanced-formatting/attaching-files ）。中で使われているアップロードの仕組みは公開 REST API ではないため、**直接呼ぶと非公式扱いになる。gh の CLI 経由なら公式。** |
| 専用ブランチ＋`blob/…?raw=true`（現設計） | アクセス権のある人がログイン中のブラウザで見れば表示される、という報告が複数ある（二次・未確認。https://github.com/coldteadotai/pr-lens/issues/67 等）。`raw.githubusercontent.com` を直接書いた場合や外部ホストの画像は Camo プロキシ経由で取得されるが、Camo は認証付きの画像を取得できない（https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/about-anonymized-urls ）。通知メールやモバイルで表示されるかは未確認。リスクは 3 点: **Contents: write 権限が必要**（main を含むコードへの書き込み権限になる）、削除コミットでは履歴の容量が減らない、`on: push` のワークフローやルールセットに当たる（shiki-platform の push トリガは main だけなので現状は無害）。 |
| Gist | secret gist でも URL を知っていれば誰でも見られる。**不可。** |
| リリースのアセット | タグとリリース通知が増えて対象リポジトリを汚す。private での表示は未確認。**不採用。** |

### 4.4 書き込み・権限・制限

- **孤立ブランチの作り方:** Contents API の `branch` は既存のブランチを指定するもので、作成できるとは書かれていない。Git Data API で作る:
  1. `POST git/blobs`
  2. `POST git/trees`（`base_tree` を付けない）
  3. `POST git/commits`（`parents` を空にすると root commit になる）
  4. `POST git/refs`
  （https://docs.github.com/en/rest/git/commits ）
- **Contents API の制約:** PUT のサイズ上限は記載が無い（未確認）。GET は 1MB 超だと raw でしか取れず、100MB 超は非対応。**並列に実行すると競合するので直列で使う**（https://docs.github.com/en/rest/repos/contents ）。
- **一次レート制限:** PAT は 5,000 回/時。App のインストールトークンは最低 5,000 回/時で、最大 12,500 回/時まで増える（https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api ）。
- **二次レート制限:**
  - 同時 100 リクエスト、REST で 900 点/分（GET は 1 点、書き込みは 5 点）。
  - **コンテンツ作成は 80 回/分・500 回/時**（Web UI での操作も数に入る）。
  - 制限にかかったら、`retry-after` があればその秒数待つ。無ければ `x-ratelimit-reset` まで、それも無ければ 1 分以上待ち、続くなら指数バックオフ。
  - 公式の推奨は、書き込みを直列にして 1 秒以上空けること。ETag を使った条件付きリクエストが 304 を返した場合は一次制限に数えない（https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api ）。
- **最小権限（fine-grained PAT と App で同じ）**（https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens ）:
  - Issues: write（Issue 作成、コメント、ラベル作成・付与）
  - Contents: write（専用ブランチ方式を使うときだけ）
  - Metadata: read
- **ラベル等が黙って捨てられる:** Issue 作成時の labels・assignees・type・milestone は、**push 権限が無いと黙って捨てられる**。作成後に応答を読み返して確かめる必要がある。
- **GitHub App と PAT の違い:** App は短命のトークンを使い、ユーザーと独立した bot として動き、対象リポジトリを選べ、seat を消費しない（https://docs.github.com/en/apps/creating-github-apps/about-creating-github-apps/deciding-when-to-build-a-github-app ）。一方、`gh --attach` は App のトークンに対応していない可能性がある。
  - **画像添付を `--attach` にするなら、起票者は人のアカウント**になる（人が承認した操作なので、意味は通る）。
  - **bot 名義にこだわるなら App＋専用ブランチ方式**になる。
- **ラベル作成:** `POST /repos/{o}/{r}/labels`。色は `#` なしの 16 進、説明は 100 文字まで（https://docs.github.com/en/rest/issues/labels ）。存在しないラベルを Issue 作成時に指定したときの挙動は未確認なので、初回に作っておく。
- **Issue Forms:** `.github/ISSUE_TEMPLATE/*.yml` に置く。public preview（https://docs.github.com/en/communities/using-templates-to-encourage-useful-issues-and-pull-requests/syntax-for-issue-forms ）。API で作る Issue にフォームが適用されるとは書かれていない。フォームで自動付与されるラベルは、こちらで付ける必要がある。shiki-platform にはテンプレートが無い（`.github/` を確認済み）。

## 5. 優先度付け

- **Nielsen の考え方:** 重大度は頻度・影響・持続性から決める。ここでの頻度は「何人が当たったか」ではなく、「**その画面や機能を通ったエピソードのうち何割が当たったか**」（分母は露出の数）と解すべき。
- **RICE:** Reach × Impact（3/2/1/0.5/0.25）× Confidence（100/80/50%）÷ Effort（https://www.intercom.com/blog/rice-simple-prioritization-for-product-managers/ 。式は画像で示されているため、文章からは確認できない）。
  本ツールでは Effort は分からないので、人が判断する。Reach は「影響したペルソナ数」ではなく、**ペルソナが代表する実ユーザーの構成比**で重み付けすべき。ペルソナ数は我々が決めた標本数にすぎないからである。
- **機能提案:**
  - JTBD のジョブストーリー（状況・動機・期待する成果）で書き、解決策は任意にする。
  - Ulwick の機会スコア「重要度 + max(重要度 − 満足度, 0)」（https://strategyn.com/outcome-driven-innovation/market-opportunity/ ）を次の値で近似する。
    - 重要度: 業務カタログ上の頻度・重要性
    - 満足度: そのジョブの成功率・所要時間・回避策の発生率
  - 回避策（Excel、口頭）、離脱の直前の意図、「欲しい」というメモを根拠にする。
  - 要件・ロードマップとの差分（ギャップ分析）で「計画済み」かを注記する。

## 6. 人の承認キュー（先行例から取り入れる点）

| 先行例 | 取り入れる点 |
| --- | --- |
| Linear Triage（https://linear.app/docs/triage 、https://linear.app/docs/triage-intelligence ） | 受理・却下・重複・スヌーズを 1 キーで操作できる。スヌーズした案件は新しい動きがあると戻ってくる。AI の提案に「なぜそう提案したか」を表示し、受け入れも却下もできる。外れが続くときは指示（ガイダンス）で直す |
| Sentry（https://docs.sentry.io/product/issues/states-triage/ ） | 「エスカレートするまでアーカイブ」（N 回の再観測で戻る）。「次のリリースで解決」は、**修正が入った版より後でだけ再発と判定**する。未確認の案件だけを集めたキュー（for_review）がある。merge/unmerge できる |
| Renovate Dependency Dashboard（https://docs.renovatebot.com/key-concepts/dashboard/ ） | 承認待ちを一覧し、閉じた・無視した案件もチェックボックスで再提示できる。公式も「全件承認制は見忘れやすい」と注意している → 承認待ちの滞留日数を通知・計測する |

## 設計への示唆

1. 分類コードは補助ラベルにとどめ、指紋から外す。主な軸はカテゴリと UAF の上位階層にする。
2. 重大度は LLM を 3 回独立に呼んで中央値を取る（Nielsen の「3 人平均」に倣う）。ばらつきが大きいものは「要注意」にする。重大度 0 は起票案にしない。
3. 本文は「再現手順（行動ログから機械生成）→ 実際の結果 → 失敗した要求とコンソール → 期待動作」の順にする。Playwright の再現スクリプト、思考ログ、ペルソナの情報は `<details>` に折りたたむ。再現手順はペルソナ名ではなく、権限ロールとアカウント種別で書く。
4. 「本文だけを読んだアクターが再現できるか」を、重大度 3 以上の起票案の検査に加える（ReBL 型）。
5. 重複検出は、既存 Issue を**ローカルにミラー**して行う。`GET /repos/{o}/{r}/issues?state=all&since=…`＋ETag で取り込み、日本語 BM25＋埋め込みで検索する。これで次の 3 つを回避できる。
   - Search API の 30 回/分の制限
   - 索引の遅延
   - 日本語の分かち書きが不明なこと

   GitHub の semantic/hybrid 検索は、補助の候補源として使う。
6. 画像添付は `ScreenshotPlacement` として差し替え可能にする（`gh-attach`／`branch`／`none`）。検証用の private リポジトリで両方を実際に検証してから既定を決める。

## 我々の設計で見直すべき点・リスク

### design.md §6（分析）への修正案

- **§6.5:** 指紋からカテゴリと分類コードを外す。「決定的シグナルの厳密な指紋」と「LLM 所見の絞り込み鍵」の 2 系統に分け、正規化問題文のハイブリッド検索 → LLM 判定の順にする。比較は代表所見とだけ行い、クラスタの直径に上限を設ける。人の merge/unmerge を学習データとして記録する。
- **§6.6:** 優先度の式 `重大度 × log(1+ペルソナ数) × 確信度` を次のように改める。
  - 頻度を「当たった数 ÷ 露出の数」にする。
  - ペルソナ数を実ユーザー構成比の重みに置き換える（設定 `personas[].population_weight`）。
  - 業務カタログ上のタスクの重要度を掛ける。
  - 確信度は並べ替えに使わず「要注意」の判定だけに使う案も検討する。確信度の低い重大な問題が埋もれるのを防ぐためである。
- **§6.3:** 重大度の定義をカテゴリごとに具体的な基準文で与える（`bug` と `ux` で同じ 0–4 を使うと解釈が割れる）。3 回呼んで中央値を取る。`accessibility` には WCAG の達成基準番号と検出経路を必須にする。axe は `wcag22aa` を明示的に有効にし、`incomplete` は所見ではなく候補として渡す。
- **§6.3:** `feature_request` をジョブストーリーの形式にし、機会スコアの近似値を付ける。

### design.md §9（報告）への修正案

- **§9.2-2:** 本文の HTML コメントを Search API で引けるかは未確認。**主な手段を「ラベル `source:ai-user-test` での一覧取得＋ローカルのミラー」に変え、Search は人が立てた Issue を探す補助にする。** 指紋の文字列は英数字だけにし（例: `autfp7c3e9a12b4`）、もし検索する場合も 1 語として扱われるようにする。
- **§9.2 の判定表:**
  - **closed/completed の再現を即「再発」としない。** 修正がまだデプロイされていないだけかもしれない（Sentry の「次のリリースで解決」と同じ考え方）。閉じた PR やコミットが対象の版に含まれているかを compare API で確かめ、含まれていない場合は「未反映」として起票しない。
  - `state_reason=duplicate` の場合は重複先の Issue をたどり、その状態で判定し直す。
  - 2024-10 より前に重複として閉じた Issue は `not_planned` として返る可能性がある。
  - ロックされた Issue（コメント不可）、移管された Issue（301）、削除された Issue（410）の扱いを足す。
- **§9.3:**
  - POST は冪等でない。タイムアウトしたら再送する前に、ラベル一覧で指紋を確かめる（NFR-REL-3）。
  - 書き込みは直列にし、1 秒以上空ける。
  - 作成後に応答のラベル・type を読み返す（push 権限が無いと黙って捨てられる）。
  - ラベルは初回に冪等に作る。
  - トークンの最小権限（Issues: write、Metadata: read、ブランチ方式のときだけ Contents: write）を設定ドキュメントに明記する。
- **§9.5:**
  - `gh --attach` の方式を追加し、既定の候補にする。Contents: write を対象リポジトリに与えない分、安全である。
  - ブランチ方式を残す場合は、Contents: write がコード全体への書き込み権限になること、削除しても履歴の容量は減らないこと、push トリガとルールセットに当たることを明記する。孤立ブランチは Git Data API で作る。
  - 起票者を人にするか bot にするかは human に確認する（トークン方式の選択に直結する）。
- **§9.4:** テンプレートを「再現手順（機械生成）」中心に並べ替え、根拠ステップ、ペルソナ、思考ログは折りたたむ。「AI 被験者による所見」と明記する。
- **§10 の承認待ち画面:**
  - キー操作で処理できるようにする。
  - スヌーズは「N 回再観測で戻る」方式にする。
  - 重複候補の判定理由を表示する。
  - merge/unmerge できるようにする。
  - 却下・無視した案件の一覧から再提示できるようにする。
  - 承認待ちの滞留日数を出す。

### リスク

- UX 所見の重複判定の正解は人でも一致しない（any-2 一致の中央値 27%）ため、L2 指標「重複 0」は厳しすぎる。合格基準は「同一欠陥の二重起票 0」（欠陥カタログ基準）と「誤統合率」で定義し直すことを提案する。
- `gh --attach` は 3 か月前に出たばかりで、内部で使う API は非公開。版を固定し、失敗したらブランチ方式か画像なしに切り替える。
