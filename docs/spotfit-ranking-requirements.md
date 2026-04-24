# SpotFit 並び順・正規化 要件定義（投入版）

## 1. 目的
- ユーザーが最短で「自分に合うジム」に到達できる検索体験を実現する。
- 表示用データと比較用データを分離し、ソート精度を安定化する。

## 2. 基本ポリシー
- 不明値は推測で埋めず `null` を使う。
- 料金比較は `base_monthly_price` のみで行う（一般会員フルタイム相当）。
- 取得元に根拠がない評価・人気は生成しない。
- 重複候補は `duplicate_candidate` で明示管理する。

## 3. データ契約（gyms テーブル）
- 表示用
  - `name`, `catch_copy`, `description`, `address`, `access`, `tel`, `hours`
  - `logo_image_url`, `image_urls`, `tags`, `features`, `menu_items`, `blog_sections`
- 比較用
  - `base_monthly_price` (number, nullable)
  - `base_monthly_plan_name` (string, nullable)
  - `base_monthly_price_confidence` (0.0-1.0)
  - `rating_avg` (nullable), `rating_count` (nullable), `popularity_score_raw` (nullable)
  - `has_trial_free`, `has_enrollment_free`, `campaign_text` (nullable)
  - `content_completeness_score` (0-100)
  - `access_score` (0-100)
  - `recommend_score` (0-100)
  - `duplicate_candidate` (boolean)
  - `price_normalized_items` (jsonb): 比較用に正規化した料金カード
  - `price_needs_review` (boolean): 料金判定の曖昧さフラグ
  - `data_entry_source` (text): `ai_scraper` / `manual_created` / `manual_edited` / `imported`
  - `last_editor_type` (text): `ai` / `human` / `system`

## 4. 正規化ルール
- 電話番号は国内ハイフン形式へ正規化。
- 画像URLは絶対URL化。
- 料金抽出は `menu_items` を優先し、なければ raw 月額文字列から最低限抽出。
- 除外料金: キッズ、パーソナル、回数券、都度、学生向け。

## 5. おすすめ順スコア
- 暫定重み
  - `content_completeness_score`: 45%
  - `access_score`: 25%
  - キャンペーン加点: 最大 15点
  - `popularity_score_raw`: 15%
- 計算結果は `recommend_score` として保存し、デフォルト並びで利用。

## 6. メインサイトのソート仕様
- デフォルト: `recommend_score DESC`
- 切替
  - 近い順: 距離昇順（距離未算出時は末尾）
  - 安い順: `base_monthly_price ASC NULLS LAST`
  - 評価順: `rating_avg DESC, rating_count DESC`
  - 新着順: `updated_at DESC`（なければ `created_at DESC`）

## 7. フィルター仕様
- 目的別: ダイエット / 初心者 / 選手志望 / キッズ
- 設備別: シャワー / 女性専用クラス / レンタルウェア / 駐車場
- 指導形態: グループ / パーソナル / セミパーソナル

## 7.1 ジャンル整合ルール
- `genres` は portal 側の `spotfit-main/data/genres.ts` にある語彙へ正規化して保存する。
- `genre`（単一）も同じ canonical 語彙に正規化して保存する。
- 正規化は「検索時」ではなく「保存前（upsert直前）」で必ず実行する。
- 未対応語彙はそのまま保存せず、マッピングテーブルで既存語彙へ寄せる。
- 新規語彙が必要な場合は、scraper 側だけ先行追加せず portal 側定義を先に更新する。

## 7.2 公開フロー
- enricher 保存時は `is_published = false` のままにする。
- 公開は portal 管理画面でのレビュー後に `is_published = true` へ変更する。
- `is_published = false` のデータは一覧表示対象外。

## 8. 段階導入手順
1. 新規カラムをマイグレーション適用。
2. 1県のみ `enrich --reprocess-done --prefs=<pref>` で再エンリッチ。
3. 欠損率、`base_monthly_price_confidence`、`recommend_score` 分布を確認。
4. 問題なければ全国再処理。
5. 検索UIのデフォルト順を `recommend_score` に切り替える。
