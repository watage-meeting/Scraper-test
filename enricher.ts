/**
 * SpotFit - enricher.ts
 *
 * gyms-data.json を読み込み、公式サイトの情報をAIで整形してSupabaseに投稿する。
 *
 * 処理フロー（1ジムあたり）:
 *   1. 公式サイトのテキストを取得（トップ + 料金ページ）
 *   2. Claude Haiku で DB用 JSON に整形
 *   3. ロゴ画像を JPG に変換して Supabase Storage にアップロード
 *   4. 住所から緯度経度を取得（Nominatim）
 *   5. Supabase gyms テーブルに upsert（is_published = false）
 *
 * ファイル構成:
 *   enrich-state.json  進捗管理
 *   logs/enrich-YYYY-MM-DD.log  実行ログ
 *
 * セットアップ:
 *   npm install @anthropic-ai/sdk @supabase/supabase-js sharp puppeteer dotenv
 *   npm install typescript ts-node @types/node
 *
 * .env ファイル（scraper.ts と同じフォルダに作成）:
 *   ANTHROPIC_API_KEY=sk-ant-...
 *   SUPABASE_URL=https://xxxx.supabase.co
 *   SUPABASE_SERVICE_KEY=eyJ...
 *
 * 実行:
 *   npx ts-node enricher.ts             通常実行（50件/日）
 *   npx ts-node enricher.ts --limit=5   5件だけ試す
 *   npx ts-node enricher.ts --retry     エラーになったジムを再試行
 *   npx ts-node enricher.ts --reprocess-done --limit=20  完了済みも含め再処理（表示・ロゴ修正後など）
 */

import "dotenv/config";
import puppeteer, { Browser, Page } from "puppeteer";
import Anthropic from "@anthropic-ai/sdk";
import { createClient, SupabaseClient } from "@supabase/supabase-js";
import sharp from "sharp";
import * as fs from "fs";
import * as path from "path";
import * as https from "https";
import * as http from "http";
import * as crypto from "crypto";
import {
  prefectureJapaneseFromSlug,
  prefectureAreaLabelFromSlug,
  stripPrefectureAdministrativeSuffix,
} from "./prefectures";

// ================================================================
// 環境変数チェック
// ================================================================
const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY ?? "";
const SUPABASE_URL  = process.env.SUPABASE_URL ?? "";
const SUPABASE_KEY  = process.env.SUPABASE_SERVICE_KEY ?? "";

[["ANTHROPIC_API_KEY", ANTHROPIC_KEY], ["SUPABASE_URL", SUPABASE_URL], ["SUPABASE_SERVICE_KEY", SUPABASE_KEY]]
  .forEach(([k, v]) => { if (!v) { console.error(`❌ 環境変数未設定: ${k}`); process.exit(1); } });

// ================================================================
// 設定
// ================================================================
const DAILY_LIMIT     = 50;
const DELAY_BETWEEN   = 3000; // ジム間の待機（ms）
const DELAY_NOMINATIM = 1200; // Nominatim は 1req/sec 厳守
const GYM_DATA_PATH   = "./gyms-data.json";
const STATE_PATH      = "./enrich-state.json";
const LOG_DIR         = "./logs";
const LOGO_BUCKET     = "gym-logos";
const USER_AGENT      = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36";
const ANTHROPIC_MODEL = process.env.ANTHROPIC_MODEL ?? "claude-haiku-4-5";
const QUALITY_REVIEW_THRESHOLD = 60;

// ================================================================
// 定義済みリスト（AIへの制約に使う）
// ================================================================
const GENRES = [
  "ブラジリアン柔術（BJJ）", "キックボクシング / ムエタイ", "ボクシング",
  "レスリング", "グラップリング / ノーギ", "総合格闘技（MMA）",
  "空手", "柔道", "テコンドー", "ヨガ", "ピラティス",
  "ウェイトトレーニング", "クロスフィット", "パーソナルトレーニング",
  "フィットネス（総合）", "水泳", "ダンス", "その他",
];
const TAGS = [
  "初心者歓迎", "女性歓迎", "子ども・キッズクラスあり", "シニア歓迎",
  "無料体験あり", "見学可", "駐車場あり", "シャワーあり", "更衣室あり",
  "プロ選手在籍", "道着レンタルあり", "オンラインクラスあり",
  "24時間営業", "年中無休", "グループレッスン", "マンツーマン指導",
];
const FEATURES = [
  "駐車場あり", "シャワー室", "更衣室", "ロッカー", "エアコン", "Wi-Fi",
  "売店・自販機", "マット練習場", "ウェイトエリア", "リング", "ケージ",
  "サンドバッグ", "ミット", "道着レンタル",
];

const GENRE_CANONICAL_MAP: Record<string, string> = {
  "キックボクシング/ムエタイ": "キックボクシング / ムエタイ",
  "キックボクシング": "キックボクシング / ムエタイ",
  "ムエタイ": "キックボクシング / ムエタイ",
  "グラップリング/ノーギ": "グラップリング / ノーギ",
  "グラップリング": "グラップリング / ノーギ",
  "ノーギ": "グラップリング / ノーギ",
  "クラヴマガ/その他護身術": "クラヴマガ / その他護身術",
  "クラヴマガ": "クラヴマガ / その他護身術",
  "その他護身術": "クラヴマガ / その他護身術",
  "ブラジリアン柔術": "ブラジリアン柔術（BJJ）",
  "柔術": "ブラジリアン柔術（BJJ）",
  "BJJ": "ブラジリアン柔術（BJJ）",
  "総合格闘技": "総合格闘技（MMA）",
  "MMA": "総合格闘技（MMA）",
  "空手": "空手（フルコンタクト）",
  "パーソナルトレーニング": "パーソナルジム",
  "フィットネス（総合）": "総合フィットネスジム",
  "水泳": "その他",
  "ダンス": "ヒップホップ",
};

// ================================================================
// エリア → 地方・都道府県コード変換
// ================================================================
const AREA_TO_REGION: Record<string, string> = {
  北海道: "北海道",
  青森: "東北", 岩手: "東北", 宮城: "東北", 秋田: "東北", 山形: "東北", 福島: "東北",
  茨城: "関東", 栃木: "関東", 群馬: "関東", 埼玉: "関東", 千葉: "関東", 東京: "関東", 神奈川: "関東",
  新潟: "甲信越・北陸", 富山: "甲信越・北陸", 石川: "甲信越・北陸", 福井: "甲信越・北陸", 山梨: "甲信越・北陸", 長野: "甲信越・北陸",
  岐阜: "東海", 静岡: "東海", 愛知: "東海", 三重: "東海",
  滋賀: "関西", 京都: "関西", 大阪: "関西", 兵庫: "関西", 奈良: "関西", 和歌山: "関西",
  鳥取: "中国", 島根: "中国", 岡山: "中国", 広島: "中国", 山口: "中国",
  徳島: "四国", 香川: "四国", 愛媛: "四国", 高知: "四国",
  福岡: "九州・沖縄", 佐賀: "九州・沖縄", 長崎: "九州・沖縄", 熊本: "九州・沖縄",
  大分: "九州・沖縄", 宮崎: "九州・沖縄", 鹿児島: "九州・沖縄", 沖縄: "九州・沖縄",
};

const AREA_TO_PREF_CODE: Record<string, number> = {
  北海道: 1,  青森: 2,   岩手: 3,   宮城: 4,   秋田: 5,   山形: 6,   福島: 7,
  茨城: 8,   栃木: 9,   群馬: 10,  埼玉: 11,  千葉: 12,  東京: 13,  神奈川: 14,
  新潟: 15,  富山: 16,  石川: 17,  福井: 18,  山梨: 19,  長野: 20,
  岐阜: 21,  静岡: 22,  愛知: 23,  三重: 24,
  滋賀: 25,  京都: 26,  大阪: 27,  兵庫: 28,  奈良: 29,  和歌山: 30,
  鳥取: 31,  島根: 32,  岡山: 33,  広島: 34,  山口: 35,
  徳島: 36,  香川: 37,  愛媛: 38,  高知: 39,
  福岡: 40,  佐賀: 41,  長崎: 42,  熊本: 43,  大分: 44,  宮崎: 45,  鹿児島: 46,  沖縄: 47,
};

function areaToRegion(area: string | null | undefined): string | null {
  if (!area) return null;
  return AREA_TO_REGION[area] ?? null;
}

function areaToPrefCode(area: string | null | undefined): number | null {
  if (!area) return null;
  return AREA_TO_PREF_CODE[area] ?? null;
}

// ================================================================
// 型定義
// ================================================================
interface GymData {
  name:           string | null;
  thegyms_url:    string;       // ユニークキー
  website:        string | null;
  logo_image_url: string | null;
  address:        string | null;
  access:         string | null;
  tel:            string | null;
  hours:          string | null;
  founded:        string | null;
  capacity:       string | null;
  genres:         string[];
  catch_copy:     string | null;
  description:    string | null;
  features:       string[];
  enrollment_fee_raw?: string | null;
  monthly_fee_raw?:  string | null;
  annual_fee_raw?: string | null;
  thegyms_table?:    Record<string, string>;
  prefecture:     string;
  area_slug:      string;
  gym_slug:       string;
}

interface RankingFields {
  base_monthly_price: number | null;
  base_monthly_plan_name: string | null;
  base_monthly_price_confidence: number;
  enrollment_fee: number | null;
  annual_fee: number | null;
  monthly_price_min: number | null;
  monthly_price_max: number | null;
  rating_avg: number | null;
  rating_count: number | null;
  popularity_score_raw: number | null;
  has_trial_free: boolean;
  has_enrollment_free: boolean;
  campaign_text: string | null;
  content_completeness_score: number;
  access_score: number;
  recommend_score: number;
  duplicate_candidate: boolean;
}

type Status = "pending" | "done" | "error" | "no_website";

interface StateEntry {
  thegyms_url: string;
  gym_slug:    string;
  website:     string | null;
  status:      Status;
  supabase_id: number | null;
  error:       string | null;
  done_at:     string | null;
  /** raw + 公式テキストから作ったハッシュ（デバッグ・将来の差分用） */
  input_hash: string | null;
  /** gyms-data.json の当該ジムに対応する内容指紋（scraper 更新で再エンリッチ） */
  scraped_payload_hash: string | null;
}

interface EnrichState {
  last_run:   string | null;
  total_done: number;
  gyms:       Record<string, StateEntry>; // key = thegyms_url
}

interface RunArgs {
  retry: boolean;
  reprocessDone: boolean;
  limit: number;
  prefs: string[] | null;
}

type ErrorType =
  | "none"
  | "network_timeout"
  | "official_site_unreachable"
  | "ai_parse_error"
  | "supabase_error"
  | "geocode_failed"
  | "unknown";

interface QualityReport {
  score: number;
  needs_review: boolean;
  issues: string[];
}

// ================================================================
// ロガー
// ================================================================
function makeLogger() {
  if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
  const file = path.join(LOG_DIR, `enrich-${today()}.log`);
  const w = (line: string) => { console.log(line); fs.appendFileSync(file, line + "\n"); };
  return {
    info:    (m: string) => w(`[${now()}] ${m}`),
    ok:      (m: string) => w(`[${now()}] ✅ ${m}`),
    err:     (m: string) => w(`[${now()}] ❌ ${m}`),
    section: (m: string) => w(`\n${"─".repeat(55)}\n  ${m}\n${"─".repeat(55)}`),
  };
}
const now   = () => new Date().toISOString();
const today = () => new Date().toISOString().slice(0, 10);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const log   = makeLogger();
const RETRY_MAX_ATTEMPTS = 4;
const RETRY_BASE_DELAY_MS = 3000;

function qualityLogPath() {
  return path.join(LOG_DIR, `quality-${today()}.jsonl`);
}

function summaryLogPath() {
  return path.join(LOG_DIR, `daily-summary-${today()}.json`);
}

function writeJsonLine(filePath: string, record: Record<string, unknown>) {
  if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
  fs.appendFileSync(filePath, JSON.stringify(record) + "\n");
}

function errorText(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "string") return e;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

function isTransientError(e: unknown): boolean {
  const m = errorText(e).toLowerCase();
  return (
    m.includes("fetch failed") ||
    m.includes("rate limit") ||
    m.includes("429") ||
    m.includes("503") ||
    m.includes("timeout") ||
    m.includes("etimedout") ||
    m.includes("econnreset") ||
    m.includes("temporarily unavailable") ||
    m.includes("overloaded")
  );
}

async function withRetry<T>(
  label: string,
  work: () => Promise<T>,
  maxAttempts = RETRY_MAX_ATTEMPTS
): Promise<T> {
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await work();
    } catch (e) {
      lastErr = e;
      const retryable = isTransientError(e);
      if (!retryable || attempt === maxAttempts) throw e;
      const waitMs = RETRY_BASE_DELAY_MS * attempt;
      log.err(`${label} 失敗（${attempt}/${maxAttempts}）: ${errorText(e)} / ${waitMs}ms後に再試行`);
      await sleep(waitMs);
    }
  }
  throw lastErr ?? new Error(`${label} failed`);
}

function cleaned(v: string | null | undefined): string | null {
  if (!v) return null;
  const s = v.trim();
  return s ? s : null;
}

type ExistingGymMeta = {
  id: number;
  data_entry_source: string | null;
  last_editor_type: string | null;
};

function isHumanManagedGym(meta: ExistingGymMeta | null): boolean {
  if (!meta) return false;
  return (
    meta.last_editor_type === "human" ||
    meta.data_entry_source === "manual_created" ||
    meta.data_entry_source === "manual_edited"
  );
}

async function fetchGymMetaById(
  supabase: SupabaseClient,
  id: number,
  gymSlugForLog: string
): Promise<ExistingGymMeta | null> {
  const { data, error } = await withRetry(
    `Supabase select gym meta by id: ${gymSlugForLog}`,
    async () =>
      await supabase
        .from("gyms")
        .select("id,data_entry_source,last_editor_type")
        .eq("id", id)
        .limit(1)
  );
  if (error) throw new Error(`Supabase: ${error.message}`);
  const row = data?.[0];
  if (!row) return null;
  return {
    id: Number(row.id),
    data_entry_source: typeof row.data_entry_source === "string" ? row.data_entry_source : null,
    last_editor_type: typeof row.last_editor_type === "string" ? row.last_editor_type : null,
  };
}

async function findExistingGymIdByNameAddress(
  supabase: SupabaseClient,
  raw: GymData
): Promise<number | null> {
  const name = cleaned(raw.name);
  const address = cleaned(raw.address);
  if (!name || !address) return null;

  const { data, error } = await withRetry(
    `Supabase select name+address: ${raw.gym_slug}`,
    async () => await supabase
      .from("gyms")
      .select("id")
      .eq("name", name)
      .eq("address", address)
      .limit(1)
  );
  if (error) throw new Error(`Supabase: ${error.message}`);
  return data?.[0]?.id ?? null;
}

async function findExistingGymId(
  supabase: SupabaseClient,
  raw: GymData
): Promise<number | null> {
  // 1. thegyms_url が最も確実なキー
  if (raw.thegyms_url) {
    const { data, error } = await withRetry(
      `Supabase select thegyms_url: ${raw.gym_slug}`,
      async () => await supabase
        .from("gyms")
        .select("id")
        .eq("thegyms_url", raw.thegyms_url)
        .limit(1)
    );
    if (error) throw new Error(`Supabase: ${error.message}`);
    const urlId = data?.[0]?.id ?? null;
    if (urlId != null) return urlId;
  }

  // 2. website + name で照合
  const name = cleaned(raw.name);
  if (raw.website && name) {
    const { data, error } = await withRetry(
      `Supabase select website+name: ${raw.gym_slug}`,
      async () => await supabase
        .from("gyms")
        .select("id")
        .eq("website", raw.website)
        .eq("name", name)
        .limit(1)
    );
    if (error) throw new Error(`Supabase: ${error.message}`);
    const websiteId = data?.[0]?.id ?? null;
    if (websiteId != null) return websiteId;
  }

  // 3. name + address フォールバック
  return findExistingGymIdByNameAddress(supabase, raw);
}

// ================================================================
// 状態の読み書き
// ================================================================
function loadState(): EnrichState {
  if (fs.existsSync(STATE_PATH))
    return JSON.parse(fs.readFileSync(STATE_PATH, "utf-8"));
  return { last_run: null, total_done: 0, gyms: {} };
}
function saveState(s: EnrichState) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(s, null, 2));
}

// ================================================================
// 公式サイトからテキスト取得（トップ + 優先キーワードで加点した内部リンク最大3件）
// ================================================================
const OFFICIAL_LINK_SCORE_PATTERNS: { re: RegExp; w: number }[] = [
  { re: /料金|会費|入会|月額|メニュー|コース|プラン|price|fee|membership/i, w: 10 },
  { re: /初めて|はじめて|初心者|体験|trial|free/i, w: 7 },
  { re: /よくある質問|faq|q\s*&\s*a/i, w: 6 },
  { re: /アクセス|道順|地図|map|駐車/i, w: 5 },
  { re: /施設|設備|フロア|インストラクター|コーチ/i, w: 4 },
  { re: /スケジュール|時間割|schedule/i, w: 3 },
];

function scoreOfficialLink(href: string, anchorText: string): number {
  const s = `${href} ${anchorText}`;
  let sc = 0;
  for (const { re, w } of OFFICIAL_LINK_SCORE_PATTERNS) {
    if (re.test(s)) sc += w;
  }
  return sc;
}

async function fetchOfficialText(page: Page, url: string): Promise<string> {
  const extractText = () => {
    document.querySelectorAll("script,style,nav,footer,header").forEach(e => e.remove());
    return document.body?.innerText?.trim().slice(0, 4000) ?? "";
  };

  await page.goto(url, { waitUntil: "networkidle2", timeout: 25000 });
  await sleep(2000);
  const topText = await page.evaluate(extractText);

  const origin = new URL(url).origin;
  const evaluated = await page.evaluate((originArg) => {
    const out: { href: string; anchor: string }[] = [];
    const seen = new Set<string>();
    document.querySelectorAll("a[href]").forEach(a => {
      const href = (a as HTMLAnchorElement).href.split("#")[0];
      if (!href.startsWith(originArg)) return;
      if (seen.has(href)) return;
      seen.add(href);
      out.push({ href, anchor: (a.textContent ?? "").trim() });
    });
    return out;
  }, origin);

  const scored: { href: string; score: number }[] = [];
  for (const { href, anchor } of evaluated) {
    let sc = scoreOfficialLink(href, anchor);
    if (/\.(pdf|jpg|jpeg|png|gif|zip)(\?|$)/i.test(href)) sc -= 50;
    scored.push({ href, score: sc });
  }

  scored.sort((a, b) => b.score - a.score);
  const extraUrls = scored.filter(x => x.score >= 4 && x.href !== url.split("#")[0]).slice(0, 3).map(x => x.href);

  let extra = "";
  for (const subUrl of extraUrls) {
    try {
      await page.goto(subUrl, { waitUntil: "networkidle2", timeout: 18000 });
      await sleep(1500);
      const t = await page.evaluate(extractText);
      extra += `\n\n【関連ページ】\n${subUrl}\n${t}`;
    } catch { /* 失敗は無視 */ }
  }

  return (topText + extra).slice(0, 9000);
}

// ================================================================
// Claude Haiku で情報を整形
// ================================================================
function enrichInputHash(raw: GymData, officialText: string): string {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        thegyms_url: raw.thegyms_url,
        name: raw.name,
        website: raw.website,
        address: raw.address,
        access: raw.access,
        tel: raw.tel,
        hours: raw.hours,
        genres: raw.genres,
        description: raw.description,
        enrollment_fee_raw: raw.enrollment_fee_raw ?? null,
        monthly_fee_raw: raw.monthly_fee_raw ?? null,
        thegyms_table: raw.thegyms_table ?? {},
        official_text: officialText,
      })
    )
    .digest("hex");
}

/** scraper.ts の fingerprint と同じ項目（重複検知用） */
function hashScrapedGym(g: GymData): string {
  const subset = {
    name: g.name,
    website: g.website,
    address: g.address,
    access: g.access,
    tel: g.tel,
    hours: g.hours,
    genres: g.genres,
    features: g.features,
    enrollment_fee_raw: g.enrollment_fee_raw ?? null,
    monthly_fee_raw: g.monthly_fee_raw ?? null,
    thegyms_table: g.thegyms_table ?? {},
  };
  return crypto.createHash("sha256").update(JSON.stringify(subset)).digest("hex");
}

async function enrichWithAI(
  client: Anthropic,
  raw: GymData,
  officialText: string
): Promise<Record<string, unknown>> {
  const tableJson = raw.thegyms_table ? JSON.stringify(raw.thegyms_table, null, 0) : "{}";
  const prompt = `
あなたはフィットネス・格闘技ジムの情報をまとめるアシスタントです。
以下の情報をもとに、初心者・格闘技に興味がある人・女性・未経験者向けに読みやすいジム情報のJSONを出力してください。

## thegyms.jpから取得した情報（施設情報テーブル優先）
名前: ${raw.name ?? "不明"}
住所: ${raw.address ?? "不明"}
アクセス: ${raw.access ?? "不明"}
電話: ${raw.tel ?? "不明"}
営業時間: ${raw.hours ?? "不明"}
ジャンル: ${raw.genres.join(", ") || "不明"}
説明: ${raw.description ?? "不明"}
入会金・年会費など: ${raw.enrollment_fee_raw ?? "不明"}
月会費など: ${raw.monthly_fee_raw ?? "不明"}
テーブル行（抜粋）: ${tableJson}

## 公式サイトから取得したテキスト
${officialText || "（公式サイト情報なし）"}

## ルール（厳守）
- 公式サイトに書かれている事実を最優先。次に thegyms の数値・住所・設備を参照してよいが、文章のコピペは禁止（必ず言い換え・要約）。
- 入力にない情報は推測・補完しない。不明なら null / [] にする（「ありそう」という想像で埋めない）。
- 料金はソースに数字がある場合のみ menu_items に反映。曖昧なら menu_items は null。
 - catch_copy: 60文字以内。初心者・女性でも気軽に通えそうな一言
 - description: 260文字以内。どんな人向きか・雰囲気・特徴を中心に、情報が豊富な場合は具体例（クラス構成、料金帯、指導体制、通いやすさ）を含めて濃く書く
- genre（1つ）とgenres（複数）は以下のリストからのみ選ぶ:
  ${GENRES.join(" / ")}
- tags は以下のリストからのみ選ぶ:
  ${TAGS.join(" / ")}
- features は以下のリストからのみ選ぶ:
  ${FEATURES.join(" / ")}
- menu_items は以下の kind で各プランを分類した配列として出力（体験料金は一切含めない）
  各エントリ: { "kind": string, "name": string, "price": number }
  kind の種類と判断基準:
    "monthly_main_plan" : 毎月払う定期会員料。フルタイム/一般/通い放題/女性会員など「利用回数・時間に制限のない」プランが該当。
                          「月会費など」欄に記載の金額は必ずこれとして含める。
                          ⚠️ 「週1回コース」「週2回コース」「月4回コース」「デイタイムコース」「ナイトコース」など
                             利用回数・時間に制限があるプランは "other" にすること（monthly_main_plan にしない）
    "enrollment_fee"    : 入会金・登録料・事務手数料（入会時に一度だけ払うもの）
                          「入会金・年会費など」欄の金額はこれとして扱う
                          「一般（入会金）」のような複合名も enrollment_fee
    "annual_fee"        : 年会費（年1回払いのもの）
    "ticket_dropin_private": 回数券・都度払い・パーソナルトレーニング・体験以外の単発利用
    "other"             : 利用回数・時間が限定された月額プラン（週〇回コース等）、レンタル・オプション等
  ※ 月会費と入会金が同額でも、別エントリとして両方出力すること
  ※ price は税込の通常料金のみ・数値（¥マーク・カンマなし）
- blog_sections: 「ジム選びに直結する情報」だけ最大5件。情報が薄ければ []。
  優先: 料金体系 / クラス・対象者 / 体験・入会フロー / 持ち物・設備 / アクセス。
  除外: キャンペーン告知、GW等の期間営業告知、YouTube更新告知、単なるお知らせ、求人、イベント速報、SNS更新通知。
- area: **後処理で thegyms の都道府県スラッグから上書きされる**（県・都・府は付けない。例: 高知、愛知、東京）。JSON の area はダミーでもよい。
- city: **市区町村・区まで**（例: 「高知市」「名古屋市東区」）。県名は含めない。住所から判断できる場合は必ず入れる。不要なら null。
- base_monthly_price: フルタイム・通い放題・一般会員など「利用回数・時間に制限のない」メインプランの月額（円, 数値）。
  ⚠️ 「週1回コース」「デイタイムコース」等の制限付きプランは選ばないこと。該当なしは null。
- base_monthly_plan_name: base_monthly_price に対応するプラン名。該当なしは null。
- base_monthly_price_confidence: 0.0-1.0。明確な一般会員月額なら高く、曖昧なら低くする。
- rating_avg/rating_count/popularity_score_raw: ソースに根拠がなければ null。
- has_trial_free/has_enrollment_free: 原文根拠がある時のみ true。
- campaign_text: キャンペーン文言の原文要約。なければ null。
- image_urls: 画像URL配列。不明なら []。
- duplicate_candidate: ここでは常に false を返す（最終判定は後処理）。

## 出力形式
以下のJSONのみ出力してください。説明文・コードブロックは不要です。
{
  "name": string,
  "genre": string | null,
  "genres": string[],
  "area": string,
  "city": string | null,
  "address": string | null,
  "access": string | null,
  "tel": string | null,
  "hours": string | null,
  "founded": string | null,
  "capacity": string | null,
  "catch_copy": string | null,
  "description": string | null,
  "logo_image_url": string | null,
  "image_urls": string[],
  "tags": string[],
  "features": string[],
  "menu_items": [
    { "kind": "monthly_main_plan" | "enrollment_fee" | "annual_fee" | "ticket_dropin_private" | "other", "name": string, "price": number }
  ] | null,
  "blog_sections": [
    { "title": string, "content": string }
  ],
  "base_monthly_price": number | null,
  "base_monthly_plan_name": string | null,
  "base_monthly_price_confidence": number,
  "rating_avg": number | null,
  "rating_count": number | null,
  "popularity_score_raw": number | null,
  "has_trial_free": boolean,
  "has_enrollment_free": boolean,
  "campaign_text": string | null,
  "content_completeness_score": number,
  "access_score": number,
  "recommend_score": number,
  "duplicate_candidate": boolean
}
`.trim();

  const res  = await client.messages.create({
    model:      ANTHROPIC_MODEL,
    max_tokens: 2000,
    messages:   [{ role: "user", content: prompt }],
  });

  const text = res.content[0].type === "text" ? res.content[0].text : "{}";
  return JSON.parse(text.replace(/```json|```/g, "").trim());
}

/** 住所先頭の都道府県表記（漢字） */
function prefectureFromJapaneseAddress(address: string | null): string | null {
  if (!address) return null;
  const m = address.match(/^(北海道|東京都|京都府|大阪府|[\u4e00-\u9faf]{1,4}県|[\u4e00-\u9faf]{1,3}道)/u);
  return m?.[1] ?? null;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * SpotFit 用:
 * - area は thegyms の都道府県スラッグから必ず正式名（例: 高知県）に固定（AI 誤りを排除）
 * - city は市区町村・区（AI + 住所から補完）
 */
function resolveSpotFitLocation(raw: GymData, enrichedCity: unknown): { area: string; city: string | null } {
  const prefFull = prefectureJapaneseFromSlug(raw.prefecture);
  const area = prefectureAreaLabelFromSlug(raw.prefecture);

  let city =
    enrichedCity == null || String(enrichedCity).trim() === ""
      ? null
      : String(enrichedCity).trim();

  if (city) {
    city = city.replace(/^北海道\s*[・･]?\s*/u, "");
    city = city.replace(/^東京都\s*[・･]?\s*/u, "");
    city = city.replace(/^京都府\s*[・･]?\s*/u, "");
    city = city.replace(/^大阪府\s*[・･]?\s*/u, "");
    city = city.replace(new RegExp(`^${escapeRegExp(prefFull)}`), "");
    city = city.replace(new RegExp(`^${escapeRegExp(area)}`), "");
    city = city.replace(/^[\u4e00-\u9faf]{2,4}県/u, "");
    city = city.trim() || null;
    if (city && /^(北海道|東京都|京都府|大阪府|[\u4e00-\u9faf]{1,4}県)$/.test(city)) city = null;
  }

  if (!city && raw.address) {
    if (raw.address.startsWith(prefFull)) {
      const tail = raw.address.slice(prefFull.length).trim();
      const m = tail.match(/^(.+?(?:市|区|町|村))/u);
      if (m) city = m[1];
    }
    if (!city) {
      const m2 = raw.address.match(/県(.+?(?:市|区|町|村))/u);
      if (m2?.[1]) city = m2[1];
    }
    if (!city) {
      const m3 = raw.address.match(/^(東京都|京都府|大阪府|北海道)(.+?(?:市|区|町|村))/u);
      if (m3?.[2]) city = m3[2];
    }
  }

  return { area, city };
}

type FlatMenuItem = { name: string; price: number; kind?: NormalizedPriceKind };
type NormalizedPriceKind =
  | "monthly_main_plan"
  | "enrollment_fee"
  | "annual_fee"
  | "ticket_dropin_private"
  | "other";

type NormalizedPriceItem = {
  kind: NormalizedPriceKind;
  label: string;
  price: number;
  source_name: string;
  confidence: number;
};

type PriceNormalizationResult = {
  items: NormalizedPriceItem[];
  needsReview: boolean;
  baseMonthlyPrice: number | null;
  baseMonthlyPlanName: string | null;
  baseMonthlyConfidence: number;
  enrollmentFee: number | null;
  annualFee: number | null;
  monthlyPriceMin: number | null;
  monthlyPriceMax: number | null;
};

function sanitizeBlogSections(enriched: Record<string, unknown>): void {
  const src = Array.isArray(enriched.blog_sections) ? enriched.blog_sections : [];
  const deny = [
    /キャンペーン/i,
    /gw|ゴールデンウィーク/i,
    /youtube|ユーチューブ/i,
    /更新|お知らせ|ニュース/i,
    /求人|採用/i,
    /イベント/i,
    /sns|instagram|x\b|twitter/i,
  ];
  const allow = [
    /料金|会費|月謝|費用|price|fee/i,
    /体験|見学|入会|初心者|はじめて|初めて|flow|trial/i,
    /クラス|コース|対象|女性|キッズ|ジュニア|ビギナー/i,
    /アクセス|駅|駐車|所在地|地図/i,
    /設備|シャワー|更衣室|ロッカー|持ち物/i,
  ];

  const cleaned: Array<{ title: string; content: string }> = [];
  for (const row of src) {
    if (!row || typeof row !== "object") continue;
    const t = String((row as { title?: unknown }).title ?? "").trim();
    const c = String((row as { content?: unknown }).content ?? "").trim();
    if (!t || !c) continue;
    const s = `${t} ${c}`;
    if (deny.some((re) => re.test(s))) continue;
    if (!allow.some((re) => re.test(s))) continue;
    cleaned.push({ title: t, content: c });
  }
  enriched.blog_sections = cleaned.slice(0, 5);
}

function normalizePrice(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return Math.max(0, Math.round(v));
  if (typeof v !== "string") return null;
  const n = Number(v.replace(/[^\d.-]/g, ""));
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : null;
}

function parsePriceFromText(v: string | null | undefined): number | null {
  if (!v) return null;
  const m = v.match(/(\d[\d,]{2,})/);
  return m ? normalizePrice(m[1]) : null;
}

function canonicalizeGenreName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const raw = v.trim();
  if (!raw) return null;
  const normalizedKey = raw.replace(/\s+/g, "");
  return GENRE_CANONICAL_MAP[normalizedKey] ?? GENRE_CANONICAL_MAP[raw] ?? raw;
}

function normalizeGenresForDb(enriched: Record<string, unknown>, raw: GymData): { genre: string | null; genres: string[] } {
  const sourceGenres = Array.isArray(enriched.genres)
    ? enriched.genres
    : (Array.isArray(raw.genres) ? raw.genres : []);
  const canonicalGenres = Array.from(
    new Set(
      sourceGenres
        .map((x) => canonicalizeGenreName(x))
        .filter((x): x is string => !!x)
    )
  );

  const canonicalGenre = canonicalizeGenreName(enriched.genre) ??
    canonicalGenres[0] ??
    null;

  if (canonicalGenres.length === 0 && canonicalGenre) {
    canonicalGenres.push(canonicalGenre);
  }

  return { genre: canonicalGenre, genres: canonicalGenres };
}

function relabelMenuItemsByRawFees(
  flat: FlatMenuItem[],
  raw: GymData
): FlatMenuItem[] {
  const enrollment = parsePriceFromText(raw.enrollment_fee_raw);
  const monthly = parsePriceFromText(raw.monthly_fee_raw);
  const enrollmentLike = /(入会|登録|事務手数料|初期費用)/i;
  const monthlyLike = /(月会費|月額|会費|一般|レギュラー|フルタイム|通い放題|会員)/i;

  const out = flat.map((x) => ({ ...x }));
  let enrollmentTagged = false;
  let monthlyTagged = false;

  for (const item of out) {
    if (enrollment != null && !enrollmentTagged && item.price === enrollment && !enrollmentLike.test(item.name)) {
      item.name = `${item.name}（入会金）`;
      enrollmentTagged = true;
      continue;
    }
    if (monthly != null && !monthlyTagged && item.price === monthly && !monthlyLike.test(item.name)) {
      item.name = `${item.name}（月会費）`;
      monthlyTagged = true;
    }
  }
  return out;
}

function normalizePlanLabel(name: string): string {
  const n = name.trim();
  if (!n) return "その他プラン";
  if (/(一般|レギュラー|フルタイム|月額|月会費|通い放題|会員)/i.test(n)) return "一般会員";
  if (/(入会|登録|事務手数料|初期費用)/i.test(n)) return "入会金";
  if (/年会費/i.test(n)) return "年会費";
  if (/(回数|チケット|都度|ビジター|プライベート|パーソナル|個別)/i.test(n)) return n;
  return n;
}

function classifyPriceKind(name: string): NormalizedPriceKind {
  const n = name.replace(/\s+/g, "");
  if (/(入会|登録|事務手数料|初期費用)/i.test(n)) return "enrollment_fee";
  if (/年会費/i.test(n)) return "annual_fee";
  if (/(回数|チケット|都度|ビジター|プライベート|パーソナル|個別)/i.test(n)) return "ticket_dropin_private";
  if (/(キッズ|ジュニア|学生|学割)/i.test(n)) return "other";
  if (/(週[0-9１-９]+回|月[0-9１-９]+回|回\/月|回\/週|デイタイム|ナイト|朝活|平日)/i.test(n)) return "other";
  if (/(月会費|月額|一般会員|フルタイム|レギュラー|通い放題|会員)/i.test(n)) return "monthly_main_plan";
  return "other";
}

function buildNormalizedPriceItems(flat: FlatMenuItem[], raw: GymData): PriceNormalizationResult {
  const effectiveKind = (x: FlatMenuItem): NormalizedPriceKind =>
    x.kind ?? classifyPriceKind(x.name);

  const monthlyOptionLike = /(レンタル|ロッカー|オプション|追加|共済|保険|水素|ウェア|サプリ)/i;
  const monthlyCandidates = flat
    .filter((x) => effectiveKind(x) === "monthly_main_plan")
    .filter((x) => !monthlyOptionLike.test(x.name))
    .sort((a, b) => a.price - b.price);
  const enrollmentCandidates = flat
    .filter((x) => effectiveKind(x) === "enrollment_fee")
    .sort((a, b) => a.price - b.price);
  const annualCandidates = flat
    .filter((x) => effectiveKind(x) === "annual_fee")
    .sort((a, b) => a.price - b.price);
  const ticketCandidates = flat
    .filter((x) => effectiveKind(x) === "ticket_dropin_private")
    .sort((a, b) => a.price - b.price);
  const otherCandidates = flat
    .filter((x) => effectiveKind(x) === "other")
    .sort((a, b) => a.price - b.price);

  const monthlyPriority = /(一般|レギュラー|フルタイム|全日|通い放題|マスター)/i;
  const preferredMonthly = monthlyCandidates.find((x) => monthlyPriority.test(x.name)) ?? monthlyCandidates[0] ?? null;
  const monthlyPrices = monthlyCandidates.map((x) => x.price).sort((a, b) => a - b);
  const monthlyPriceMin = monthlyPrices[0] ?? null;
  const monthlyPriceMax = monthlyPrices[monthlyPrices.length - 1] ?? null;

  let baseMonthlyPrice: number | null = preferredMonthly?.price ?? null;
  let baseMonthlyPlanName: string | null = preferredMonthly?.name ?? null;
  let baseMonthlyConfidence = preferredMonthly ? (monthlyCandidates.length > 1 ? 0.82 : 0.95) : 0;

  const rawMonthly = parsePriceFromText(raw.monthly_fee_raw);
  const rawEnrollment = parsePriceFromText(raw.enrollment_fee_raw);
  let usedRawMonthlyFallback = false;
  if (baseMonthlyPrice == null && rawMonthly != null) {
    baseMonthlyPrice = rawMonthly;
    baseMonthlyPlanName = "月会費（raw）";
    baseMonthlyConfidence = 0.35;
    usedRawMonthlyFallback = true;
  }

  const enrollmentFee = enrollmentCandidates[0]?.price ?? rawEnrollment ?? null;
  const annualFee = annualCandidates[0]?.price ?? parsePriceFromText(raw.annual_fee_raw) ?? null;

  const items: NormalizedPriceItem[] = [];
  if (baseMonthlyPrice != null) {
    items.push({
      kind: "monthly_main_plan",
      label: "一般会員",
      price: baseMonthlyPrice,
      source_name: baseMonthlyPlanName ?? "base_monthly_price",
      confidence: baseMonthlyConfidence,
    });
  }
  if (enrollmentFee != null) {
    items.push({
      kind: "enrollment_fee",
      label: "入会金",
      price: enrollmentFee,
      source_name: enrollmentCandidates[0]?.name ?? "raw.enrollment_fee_raw",
      confidence: enrollmentCandidates[0] ? 0.9 : 0.35,
    });
  }
  if (annualFee != null) {
    items.push({
      kind: "annual_fee",
      label: "年会費",
      price: annualFee,
      source_name: annualCandidates[0]?.name ?? "annual_fee",
      confidence: 0.9,
    });
  }

  const dedupTicket = new Set<string>();
  for (const t of ticketCandidates) {
    const label = normalizePlanLabel(t.name);
    const key = `${label}:${t.price}`;
    if (dedupTicket.has(key)) continue;
    dedupTicket.add(key);
    items.push({
      kind: "ticket_dropin_private",
      label,
      price: t.price,
      source_name: t.name,
      confidence: 0.82,
    });
  }

  for (const o of otherCandidates) {
    items.push({
      kind: "other",
      label: normalizePlanLabel(o.name),
      price: o.price,
      source_name: o.name,
      confidence: 0.65,
    });
  }

  const hasConflictingRawMonthly =
    rawMonthly != null &&
    baseMonthlyPrice != null &&
    !usedRawMonthlyFallback &&
    rawMonthly !== baseMonthlyPrice;
  const monthlyEqualsEnrollment =
    baseMonthlyPrice != null &&
    enrollmentFee != null &&
    baseMonthlyPrice === enrollmentFee;
  const needsReview =
    monthlyCandidates.length > 1 ||
    usedRawMonthlyFallback ||
    baseMonthlyConfidence < 0.8 ||
    hasConflictingRawMonthly ||
    monthlyEqualsEnrollment;

  return {
    items,
    needsReview,
    baseMonthlyPrice,
    baseMonthlyPlanName,
    baseMonthlyConfidence,
    enrollmentFee,
    annualFee,
    monthlyPriceMin,
    monthlyPriceMax,
  };
}

function toAbsoluteUrl(maybeUrl: string, baseUrl: string): string | null {
  const u = maybeUrl.trim();
  if (!u) return null;
  try {
    return new URL(u, baseUrl).toString();
  } catch {
    return null;
  }
}

function normalizePhoneJP(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const digits = v.replace(/\D/g, "");
  if (!digits) return null;
  if (digits.startsWith("0120") && digits.length === 10) {
    return `${digits.slice(0, 4)}-${digits.slice(4, 7)}-${digits.slice(7)}`;
  }
  if (digits.length === 10) return `${digits.slice(0, 2)}-${digits.slice(2, 6)}-${digits.slice(6)}`;
  if (digits.length === 11) return `${digits.slice(0, 3)}-${digits.slice(3, 7)}-${digits.slice(7)}`;
  return v.trim();
}

function extractWalkMinutes(access: string | null): number | null {
  if (!access) return null;
  const m = access.match(/徒歩\s*(\d{1,2})\s*分/u);
  if (!m) return null;
  return Number(m[1]);
}

function computeAccessScore(access: string | null): number {
  const mins = extractWalkMinutes(access);
  if (mins == null) return 50;
  if (mins <= 3) return 100;
  if (mins <= 5) return 90;
  if (mins <= 10) return 75;
  if (mins <= 15) return 60;
  if (mins <= 20) return 45;
  return 30;
}

function computeContentCompletenessScore(
  enriched: Record<string, unknown>,
  officialText: string
): number {
  let score = 0;
  const imageUrls = Array.isArray(enriched.image_urls) ? enriched.image_urls : [];
  const menuItems = Array.isArray(enriched.menu_items) ? enriched.menu_items : [];
  const desc = typeof enriched.description === "string" ? enriched.description.trim() : "";
  const catchCopy = typeof enriched.catch_copy === "string" ? enriched.catch_copy.trim() : "";

  if (officialText.trim().length > 300) score += 15;
  if (typeof enriched.address === "string" && enriched.address.trim()) score += 10;
  if (typeof enriched.access === "string" && enriched.access.trim()) score += 8;
  if (typeof enriched.tel === "string" && enriched.tel.trim()) score += 8;
  if (typeof enriched.hours === "string" && enriched.hours.trim()) score += 8;
  if (catchCopy.length >= 12) score += 6;
  if (desc.length >= 80) score += 15;
  if (menuItems.length > 0) score += 15;
  if (imageUrls.length >= 1) score += 5;
  if (imageUrls.length >= 5) score += 10;
  return Math.max(0, Math.min(100, score));
}

function extractCampaignFlags(
  enriched: Record<string, unknown>,
  officialText: string
): { hasTrialFree: boolean; hasEnrollmentFree: boolean; campaignText: string | null } {
  const body = [
    String(enriched.catch_copy ?? ""),
    String(enriched.description ?? ""),
    officialText,
  ].join("\n");
  const hasTrialFree = /(体験.{0,4}無料|無料体験)/iu.test(body);
  const hasEnrollmentFree = /(入会金.{0,4}(無料|0円)|登録料.{0,4}無料)/iu.test(body);
  const campaignText = (hasTrialFree || hasEnrollmentFree)
    ? body.slice(0, 200).replace(/\s+/g, " ").trim()
    : null;
  return { hasTrialFree, hasEnrollmentFree, campaignText };
}

function buildRankingFields(
  enriched: Record<string, unknown>,
  officialText: string,
  normalized: PriceNormalizationResult
): RankingFields {
  const accessScore = computeAccessScore(typeof enriched.access === "string" ? enriched.access : null);
  const contentScore = computeContentCompletenessScore(enriched, officialText);
  const c = extractCampaignFlags(enriched, officialText);
  const popularity = typeof enriched.popularity_score_raw === "number" ? enriched.popularity_score_raw : null;
  const popularityScore = popularity == null ? 50 : Math.max(0, Math.min(100, popularity));
  const recommend = Math.round(
    contentScore * 0.45 +
    accessScore * 0.25 +
    (c.hasTrialFree || c.hasEnrollmentFree ? 15 : 0) +
    popularityScore * 0.15
  );
  return {
    base_monthly_price: normalized.baseMonthlyPrice,
    base_monthly_plan_name: normalized.baseMonthlyPlanName,
    base_monthly_price_confidence: normalized.baseMonthlyConfidence,
    enrollment_fee: normalized.enrollmentFee,
    annual_fee: normalized.annualFee,
    monthly_price_min: normalized.monthlyPriceMin,
    monthly_price_max: normalized.monthlyPriceMax,
    rating_avg: null,
    rating_count: null,
    popularity_score_raw: popularity,
    has_trial_free: c.hasTrialFree,
    has_enrollment_free: c.hasEnrollmentFree,
    campaign_text: c.campaignText,
    content_completeness_score: contentScore,
    access_score: accessScore,
    recommend_score: Math.max(0, Math.min(100, recommend)),
    duplicate_candidate: false,
  };
}

/**
 * 管理画面互換: menu_items は常に [{ name, price }] のフラット配列で保存する。
 * AI が categories 形式を返しても平坦化して保存する。
 */
function ensureFlatMenuItems(
  enriched: Record<string, unknown>,
  raw: GymData
): void {
  let mi = enriched.menu_items;
  if (typeof mi === "string") {
    try {
      mi = JSON.parse(mi) as unknown;
    } catch {
      mi = null;
    }
  }

  const flat: FlatMenuItem[] = [];
  const trialLike = /(体験|トライアル|trial|初回)/i;
  const VALID_KINDS = new Set<string>(["monthly_main_plan", "enrollment_fee", "annual_fee", "ticket_dropin_private", "other"]);
  const pushItem = (name: unknown, price: unknown, kind?: unknown) => {
    const nm = typeof name === "string" ? name.trim() : "";
    const pr = normalizePrice(price);
    if (!nm || pr == null) return;
    // 体験料金はSpotFitの料金表示対象外なので保存しない
    if (trialLike.test(nm)) return;
    const resolvedKind = typeof kind === "string" && VALID_KINDS.has(kind)
      ? (kind as NormalizedPriceKind)
      : undefined;
    flat.push({ name: nm, price: pr, ...(resolvedKind ? { kind: resolvedKind } : {}) });
  };

  if (Array.isArray(mi)) {
    for (const row of mi) {
      if (!row || typeof row !== "object") continue;
      // 新フォーマット: { name, price, kind } の flat 配列（AI が kind で分類済み）
      const obj = row as { name?: unknown; price?: unknown; kind?: unknown };
      pushItem(obj.name, obj.price, obj.kind);
    }
  } else if (mi && typeof mi === "object" && "categories" in mi) {
    const categories = (mi as { categories?: unknown }).categories;
    if (Array.isArray(categories)) {
      for (const cat of categories) {
        if (!cat || typeof cat !== "object") continue;
        const items = (cat as { items?: unknown }).items;
        if (!Array.isArray(items)) continue;
        for (const item of items) {
          if (!item || typeof item !== "object") continue;
          const obj = item as { name?: unknown; price?: unknown; kind?: unknown };
          pushItem(obj.name, obj.price, obj.kind);
        }
      }
    }
  }

  if (flat.length > 0) {
    const relabeled = relabelMenuItemsByRawFees(flat, raw).sort((a, b) => a.price - b.price);
    enriched.menu_items = relabeled;
    return;
  }

  const fallback: FlatMenuItem[] = [];
  if (raw.enrollment_fee_raw?.trim()) {
    fallback.push({ name: `入会・年会等: ${raw.enrollment_fee_raw.trim()}`, price: 0 });
  }
  if (raw.monthly_fee_raw?.trim()) {
    fallback.push({ name: `月会費等: ${raw.monthly_fee_raw.trim()}`, price: 0 });
  }
  enriched.menu_items = fallback;
}

function parseArgs(argv: string[]): RunArgs {
  let retry = false;
  let reprocessDone = false;
  let limit = DAILY_LIMIT;
  let prefs: string[] | null = null;

  for (const a of argv) {
    if (a === "--retry") retry = true;
    if (a === "--reprocess-done") reprocessDone = true;
    if (a.startsWith("--limit=")) {
      limit = parseInt(a.split("=")[1] ?? String(DAILY_LIMIT), 10);
    }
    if (a.startsWith("--prefs=")) {
      const v = a.split("=")[1]?.trim().toLowerCase() ?? "";
      if (!v || v === "all") {
        prefs = null;
      } else {
        prefs = v
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean);
      }
    }
  }

  return { retry, reprocessDone, limit, prefs };
}

function classifyErrorMessage(msg: string): ErrorType {
  const m = msg.toLowerCase();
  if (!m) return "unknown";
  if (m.includes("timeout") || m.includes("navigation")) return "network_timeout";
  if (m.includes("supabase")) return "supabase_error";
  if (m.includes("json") || m.includes("parse")) return "ai_parse_error";
  if (m.includes("nominatim") || m.includes("geocode")) return "geocode_failed";
  if (m.includes("official") || m.includes("site")) return "official_site_unreachable";
  return "unknown";
}

function evaluateQuality(
  raw: GymData,
  enriched: Record<string, unknown>,
  officialText: string,
  lat: number | null,
  lng: number | null
): QualityReport {
  let score = 0;
  const issues: string[] = [];
  const area = typeof enriched.area === "string" ? enriched.area : "";
  const city = typeof enriched.city === "string" ? enriched.city : null;
  const prefArea = prefectureAreaLabelFromSlug(raw.prefecture);
  const tel = typeof enriched.tel === "string" ? enriched.tel : null;
  const hours = typeof enriched.hours === "string" ? enriched.hours : null;
  const menuItems = Array.isArray(enriched.menu_items) ? enriched.menu_items : [];
  const recommendScore =
    typeof enriched.recommend_score === "number" ? enriched.recommend_score : null;

  if (officialText.trim().length > 0) score += 30;
  else issues.push("公式HPテキスト取得なし");

  if (raw.address) score += 10;
  else issues.push("住所なし");

  if (tel && tel.trim()) score += 10;
  else if (raw.tel) issues.push("rawにTELありだが整形後TEL欠落");

  if (hours && hours.trim()) score += 10;
  else issues.push("営業時間なし");

  if (menuItems.length > 0) score += 15;
  else if (raw.monthly_fee_raw || raw.enrollment_fee_raw) issues.push("料金情報の構造化が弱い");

  if (recommendScore != null && recommendScore >= 60) score += 5;

  if (lat != null && lng != null) score += 10;
  else if (raw.address) issues.push("ジオコーディング失敗");

  if (area && prefArea && area !== prefArea) {
    issues.push(`areaがスラッグ由来(${prefArea})と不一致: ${area}`);
  }

  const addrPref = prefectureFromJapaneseAddress(raw.address ?? null);
  const addrArea = addrPref ? stripPrefectureAdministrativeSuffix(addrPref) : null;
  if (raw.address && addrArea && addrArea !== prefArea) {
    score -= 20;
    issues.push(`住所の都道府県(${addrPref})と一覧都道府県ラベル(${prefArea})が不一致`);
  }

  if (raw.address && (!city || !city.trim())) {
    issues.push("cityが空（市区町村・区の補完推奨）");
  }

  score = Math.max(0, Math.min(100, score));
  return {
    score,
    needs_review: score < QUALITY_REVIEW_THRESHOLD || issues.length > 0,
    issues,
  };
}

/** DB 用: フロントでそのまま img に使える絶対 URL */
function publicLogoUrl(supabase: SupabaseClient, pathOrUrl: string | null): string | null {
  if (!pathOrUrl) return null;
  const s = pathOrUrl.trim();
  // 外部サイト直リンクは保持しない（ホットリンク回避）。
  // 自前Storageの公開URLのみ許可し、それ以外は null に落とす。
  if (s.startsWith("http://") || s.startsWith("https://")) {
    if (s.includes("/storage/v1/object/public/")) return s;
    return null;
  }
  const { data } = supabase.storage.from(LOGO_BUCKET).getPublicUrl(s);
  return data.publicUrl;
}

// ================================================================
// ロゴ: ダウンロード → JPG変換 → Supabase Storage → 公開 URL
// ================================================================
async function uploadLogo(
  supabase: SupabaseClient,
  logoUrl: string,
  gymSlug: string
): Promise<string | null> {
  // ダウンロード
  const buf = await new Promise<Buffer | null>(resolve => {
    const client = logoUrl.startsWith("https") ? https : http;
    client.get(logoUrl, { headers: { "User-Agent": USER_AGENT } }, res => {
      if (res.statusCode !== 200) return resolve(null);
      const chunks: Buffer[] = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => resolve(Buffer.concat(chunks)));
    }).on("error", () => resolve(null));
  });
  if (!buf) { log.err("ロゴのダウンロード失敗"); return null; }

  // JPG変換（最大400x400）
  const jpg = await sharp(buf)
    .resize(400, 400, { fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 85 })
    .toBuffer();

  // アップロード
  const filePath = `${gymSlug}.jpg`;
  const { error } = await supabase.storage
    .from(LOGO_BUCKET)
    .upload(filePath, jpg, { contentType: "image/jpeg", upsert: true });

  if (error) { log.err(`Storage アップロード失敗: ${error.message}`); return null; }
  const { data } = supabase.storage.from(LOGO_BUCKET).getPublicUrl(filePath);
  log.info(`ロゴ保存: ${filePath} → ${data.publicUrl}`);
  return data.publicUrl;
}

// ================================================================
// 住所 → 緯度経度（Nominatim）
// ================================================================
async function geocode(address: string): Promise<{ lat: number; lng: number } | null> {
  return new Promise(resolve => {
    const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(address)}&format=json&limit=1`;
    https.get(url, {
      headers: { "User-Agent": "SpotFit/1.0 (spotfit.jp)", Accept: "application/json" },
    }, res => {
      let data = "";
      res.on("data", c => data += c);
      res.on("end", () => {
        try {
          const r = JSON.parse(data);
          resolve(r[0] ? { lat: parseFloat(r[0].lat), lng: parseFloat(r[0].lon) } : null);
        } catch { resolve(null); }
      });
    }).on("error", () => resolve(null));
  });
}

// ================================================================
// メイン
// ================================================================
async function main() {
  const { retry, reprocessDone, limit, prefs } = parseArgs(process.argv.slice(2));

  log.section("SpotFit enricher.ts 開始");
  log.info(`モデル: ${ANTHROPIC_MODEL}（ANTHROPIC_MODEL で変更可）`);
  if (prefs && prefs.length > 0) {
    log.info(`対象都道府県フィルタ: ${prefs.join(", ")}`);
  }

  // gyms-data.json チェック
  if (!fs.existsSync(GYM_DATA_PATH)) {
    log.err("gyms-data.json が見つかりません。先に scraper.ts を実行してください");
    process.exit(1);
  }
  const allGyms: GymData[] = JSON.parse(fs.readFileSync(GYM_DATA_PATH, "utf-8"));
  log.info(`gyms-data.json: ${allGyms.length}件`);

  const ai       = new Anthropic({ apiKey: ANTHROPIC_KEY });
  const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
  const state    = loadState();

  if (reprocessDone) {
    for (const k of Object.keys(state.gyms)) {
      const e = state.gyms[k];
      if (e.status === "done") {
        e.status = "pending";
        e.input_hash = null;
        e.scraped_payload_hash = null;
        e.error = null;
      }
    }
    saveState(state);
    log.info("--reprocess-done: 完了済みを再処理キューに戻しました");
  }

  // 新規ジムを state に追加（thegyms_url がユニークキー）
  let added = 0;
  for (const gym of allGyms) {
    if (state.gyms[gym.thegyms_url]) continue;
    state.gyms[gym.thegyms_url] = {
      thegyms_url: gym.thegyms_url,
      gym_slug:    gym.gym_slug,
      website:     gym.website,
      status:      gym.website ? "pending" : "no_website",
      supabase_id: null,
      error:       null,
      done_at:     null,
      input_hash:  null,
      scraped_payload_hash: null,
    };
    added++;
  }
  if (added > 0) log.info(`新規エントリ追加: ${added}件`);

  // 旧形式の state や scraper 更新の検知
  let invalidated = 0;
  for (const gym of allGyms) {
    const e = state.gyms[gym.thegyms_url];
    if (!e) continue;
    if (e.input_hash === undefined) e.input_hash = null;
    if (e.scraped_payload_hash === undefined) e.scraped_payload_hash = null;
    const hs = hashScrapedGym(gym);
    if (
      e.status === "done" &&
      e.scraped_payload_hash != null &&
      e.scraped_payload_hash !== hs
    ) {
      e.status = "pending";
      e.input_hash = null;
      e.error = null;
      invalidated++;
      log.info(`scraper 更新を検知 → 再エンリッチ: ${gym.gym_slug}`);
    }
  }
  if (invalidated > 0) log.info(`再キュー: ${invalidated}件`);
  saveState(state);

  // 統計
  const cnt = Object.values(state.gyms).reduce(
    (a, g) => ({ ...a, [g.status]: (a[g.status] ?? 0) + 1 }), {} as Record<string, number>
  );
  log.info(`待機=${cnt.pending ?? 0} / 完了=${cnt.done ?? 0} / エラー=${cnt.error ?? 0} / 公式サイトなし=${cnt.no_website ?? 0}`);
  log.info(`前回実行: ${state.last_run ?? "初回"}`);

  // 対象を選定
  const targets = Object.values(state.gyms)
    .filter(g => retry ? g.status === "error" : g.status === "pending")
    .filter(g => {
      if (!prefs || prefs.length === 0) return true;
      const raw = allGyms.find(x => x.thegyms_url === g.thegyms_url);
      return raw ? prefs.includes(raw.prefecture) : false;
    })
    .slice(0, limit);

  if (targets.length === 0) {
    log.info("処理対象なし（すべて完了しています）");
    return;
  }
  log.info(`本日の対象: ${targets.length}件`);

  const browser: Browser = await puppeteer.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });

  try {
    const page: Page = await browser.newPage();
    await page.setUserAgent(USER_AGENT);
    await page.setViewport({ width: 1280, height: 800 });

    let doneToday = 0;
    let errorToday = 0;
    let reviewToday = 0;
    const errorTypes: Record<string, number> = {};

    for (let i = 0; i < targets.length; i++) {
      const entry = targets[i];
      const raw   = allGyms.find(g => g.thegyms_url === entry.thegyms_url)!;

      log.section(`[${i + 1}/${targets.length}] ${raw.name ?? raw.gym_slug}`);
      log.info(`公式サイト: ${raw.website ?? "なし"}`);

      try {
        // 0. 既存データが DB にある場合は重複登録を避けるためスキップ
        const existingIdAtStart = await findExistingGymId(supabase, raw);
        if (existingIdAtStart != null) {
          entry.status = "done";
          entry.supabase_id = existingIdAtStart;
          entry.done_at = now();
          entry.error = null;
          entry.scraped_payload_hash = hashScrapedGym(raw);
          if (!entry.input_hash) entry.input_hash = null;
          doneToday++;
          state.total_done++;
          log.ok(`既存データを検知してスキップ: ${raw.gym_slug}（ID: ${existingIdAtStart}）`);
          saveState(state);
          await sleep(DELAY_BETWEEN);
          continue;
        }

        // 1. 公式サイトのテキスト取得
        let officialText = "";
        let officialFetchError: string | null = null;
        if (raw.website) {
          try {
            officialText = await fetchOfficialText(page, raw.website);
            log.info(`テキスト取得: ${officialText.length}文字`);
          } catch (e) {
            officialFetchError = (e as Error).message;
            log.err(`公式サイト取得失敗（thegyms情報のみで続行）: ${(e as Error).message}`);
          }
        }

        // 2. AI で整形
        log.info("Claude Haiku で整形中...");
        const enriched = await withRetry(
          `AI整形: ${raw.gym_slug}`,
          () => enrichWithAI(ai, raw, officialText)
        );

        const loc = resolveSpotFitLocation(raw, enriched.city);
        enriched.area = loc.area;
        enriched.city = loc.city;
        enriched.tel = normalizePhoneJP(enriched.tel ?? raw.tel);
        const sourceBase = raw.website ?? raw.thegyms_url;
        if (!enriched.logo_image_url && raw.logo_image_url) {
          enriched.logo_image_url = raw.logo_image_url;
        }
        if (Array.isArray(enriched.image_urls)) {
          enriched.image_urls = (enriched.image_urls as unknown[])
            .map((x) => (typeof x === "string" ? toAbsoluteUrl(x, sourceBase) : null))
            .filter((x): x is string => !!x);
        } else {
          enriched.image_urls = [];
        }
        ensureFlatMenuItems(enriched as Record<string, unknown>, raw);
        const normalizedPrices = buildNormalizedPriceItems(
          Array.isArray(enriched.menu_items) ? (enriched.menu_items as FlatMenuItem[]) : [],
          raw
        );
        enriched.price_normalized_items = normalizedPrices.items;
        enriched.price_needs_review = normalizedPrices.needsReview;
        enriched.data_entry_source = "ai_scraper";
        enriched.last_editor_type = "ai";
        sanitizeBlogSections(enriched as Record<string, unknown>);
        const ranking = buildRankingFields(enriched as Record<string, unknown>, officialText, normalizedPrices);
        Object.assign(enriched, ranking);
        const normalizedGenres = normalizeGenresForDb(enriched as Record<string, unknown>, raw);

        // 3. ロゴをアップロードし、DB には自前Storageの公開URLのみを保存する
        //    （外部サイトへの直リンクはホットリンクになるため禁止）
        let logoForDb: string | null = null;
        if (raw.logo_image_url && !raw.logo_image_url.includes("no-img")) {
          const uploaded = await uploadLogo(supabase, raw.logo_image_url, raw.gym_slug);
          logoForDb = uploaded;
          if (!uploaded) {
            log.err("ロゴ保存失敗: 外部URLの直リンクは保存せず null にします");
          }
        }
        logoForDb = publicLogoUrl(supabase, logoForDb);

        // 4. ジオコーディング
        let lat: number | null = null;
        let lng: number | null = null;
        const address = enriched.address as string | null;
        if (address) {
          await sleep(DELAY_NOMINATIM);
          const coords = await geocode(address);
          if (coords) { lat = coords.lat; lng = coords.lng; log.info(`座標: ${lat}, ${lng}`); }
        }

        // 5. Supabase に保存（website に UNIQUE が無い場合があるため insert / update で分岐）
        const resolvedArea: string = typeof enriched.area === "string" ? enriched.area : "";
        const record = {
          name: enriched.name ?? raw.name,
          genre: normalizedGenres.genre,
          genres: normalizedGenres.genres,
          area: resolvedArea,
          city: enriched.city ?? null,
          address: enriched.address ?? raw.address,
          access: enriched.access ?? raw.access,
          tel: enriched.tel ?? raw.tel,
          hours: enriched.hours ?? raw.hours,
          founded: enriched.founded ?? null,
          capacity: enriched.capacity ?? null,
          catch_copy: enriched.catch_copy ?? null,
          description: enriched.description ?? raw.description ?? null,
          logo_image_url: logoForDb,
          image_urls: Array.isArray(enriched.image_urls) ? enriched.image_urls : [],
          tags: Array.isArray(enriched.tags) ? enriched.tags : [],
          features: Array.isArray(enriched.features) ? enriched.features : raw.features,
          menu_items: Array.isArray(enriched.menu_items) ? enriched.menu_items : [],
          price_normalized_items: Array.isArray(enriched.price_normalized_items) ? enriched.price_normalized_items : [],
          price_needs_review: Boolean(enriched.price_needs_review),
          data_entry_source: enriched.data_entry_source ?? "ai_scraper",
          last_editor_type: enriched.last_editor_type ?? "ai",
          blog_sections: Array.isArray(enriched.blog_sections) ? enriched.blog_sections : [],
          base_monthly_price: enriched.base_monthly_price ?? null,
          base_monthly_plan_name: enriched.base_monthly_plan_name ?? null,
          base_monthly_price_confidence: enriched.base_monthly_price_confidence ?? 0,
          enrollment_fee: enriched.enrollment_fee ?? null,
          annual_fee: enriched.annual_fee ?? null,
          monthly_price_min: enriched.monthly_price_min ?? null,
          monthly_price_max: enriched.monthly_price_max ?? null,
          rating_avg: enriched.rating_avg ?? null,
          rating_count: enriched.rating_count ?? null,
          popularity_score_raw: enriched.popularity_score_raw ?? null,
          has_trial_free: Boolean(enriched.has_trial_free),
          has_enrollment_free: Boolean(enriched.has_enrollment_free),
          campaign_text: enriched.campaign_text ?? null,
          content_completeness_score: enriched.content_completeness_score ?? 0,
          access_score: enriched.access_score ?? 0,
          recommend_score: enriched.recommend_score ?? 0,
          duplicate_candidate: Boolean(enriched.duplicate_candidate),
          website:          raw.website,
          latitude:         lat,
          longitude:        lng,
          is_published:     false,
          // ── 新規フィールド（STEP 2 の SQL 実行後に有効） ──
          thegyms_url:      raw.thegyms_url,
          region:           areaToRegion(resolvedArea),
          prefecture_code:  areaToPrefCode(resolvedArea),
        };

        let rowId: number | null = null;
        const cleanedName = cleaned(raw.name);
        if (raw.website && cleanedName) {
          const { data: existingRows, error: selErr } = await withRetry(
            `Supabase select website+name: ${raw.gym_slug}`,
            async () => await supabase
              .from("gyms")
              .select("id")
              .eq("website", raw.website)
              .eq("name", cleanedName)
              .limit(1)
          );
          if (selErr) throw new Error(`Supabase: ${selErr.message}`);
          const existingId = existingRows?.[0]?.id;
          if (existingId != null) {
            const meta = await fetchGymMetaById(supabase, existingId, raw.gym_slug);
            if (isHumanManagedGym(meta)) {
              rowId = existingId;
              log.info(`人手管理レコードのため更新スキップ: ${raw.gym_slug}（ID: ${existingId}）`);
            } else {
              const { data: updRows, error: upErr } = await withRetry(
                `Supabase update: ${raw.gym_slug}`,
                async () => await supabase
                  .from("gyms")
                  .update(record)
                  .eq("id", existingId)
                  .select("id")
              );
              if (upErr) throw new Error(`Supabase: ${upErr.message}`);
              rowId = updRows?.[0]?.id ?? null;
              if (rowId == null)
                throw new Error(
                  "Supabase: update が 0 行（RLS で更新拒否の可能性）"
                );
            }
          } else {
            const fallbackId = await findExistingGymIdByNameAddress(supabase, raw);
            if (fallbackId != null) {
              const meta = await fetchGymMetaById(supabase, fallbackId, raw.gym_slug);
              if (isHumanManagedGym(meta)) {
                rowId = fallbackId;
                log.info(`人手管理レコードのため更新スキップ: ${raw.gym_slug}（ID: ${fallbackId}）`);
              } else {
                const { data: updRows, error: upErr } = await withRetry(
                  `Supabase update(name+address fallback): ${raw.gym_slug}`,
                  async () => await supabase
                    .from("gyms")
                    .update(record)
                    .eq("id", fallbackId)
                    .select("id")
                );
                if (upErr) throw new Error(`Supabase: ${upErr.message}`);
                rowId = updRows?.[0]?.id ?? null;
                if (rowId == null) {
                  throw new Error("Supabase: fallback update が 0 行");
                }
              }
            } else {
            const { data: insRows, error: inErr } = await withRetry(
              `Supabase insert(new website): ${raw.gym_slug}`,
              async () => await supabase
                .from("gyms")
                .insert(record)
                .select("id")
            );
            if (inErr) throw new Error(`Supabase: ${inErr.message}`);
            rowId = insRows?.[0]?.id ?? null;
            if (rowId == null)
              throw new Error(
                "Supabase: insert が 0 行（RLS で挿入拒否の可能性）"
              );
            }
          }
        } else {
          const fallbackId = await findExistingGymIdByNameAddress(supabase, raw);
          if (fallbackId != null) {
            const meta = await fetchGymMetaById(supabase, fallbackId, raw.gym_slug);
            if (isHumanManagedGym(meta)) {
              rowId = fallbackId;
              log.info(`人手管理レコードのため更新スキップ: ${raw.gym_slug}（ID: ${fallbackId}）`);
            } else {
              const { data: updRows, error: upErr } = await withRetry(
                `Supabase update(no website fallback): ${raw.gym_slug}`,
                async () => await supabase
                  .from("gyms")
                  .update(record)
                  .eq("id", fallbackId)
                  .select("id")
              );
              if (upErr) throw new Error(`Supabase: ${upErr.message}`);
              rowId = updRows?.[0]?.id ?? null;
              if (rowId == null) throw new Error("Supabase: fallback update が 0 行");
            }
          } else {
            const { data: insRows, error: inErr } = await withRetry(
              `Supabase insert(no website): ${raw.gym_slug}`,
              async () => await supabase
                .from("gyms")
                .insert(record)
                .select("id")
            );
            if (inErr) throw new Error(`Supabase: ${inErr.message}`);
            rowId = insRows?.[0]?.id ?? null;
          }
        }
        const data = { id: rowId };

        entry.status      = "done";
        entry.supabase_id = data.id;
        entry.done_at     = now();
        entry.error       = null;
        entry.input_hash = enrichInputHash(raw, officialText);
        entry.scraped_payload_hash = hashScrapedGym(raw);
        state.total_done++;
        doneToday++;

        const quality = evaluateQuality(raw, enriched, officialText, lat, lng);
        if (quality.needs_review) reviewToday++;
        writeJsonLine(qualityLogPath(), {
          at: now(),
          prefecture: raw.prefecture,
          gym_slug: raw.gym_slug,
          thegyms_url: raw.thegyms_url,
          website: raw.website,
          status: "done",
          quality_score: quality.score,
          needs_review: quality.needs_review,
          issues: quality.issues,
          official_text_length: officialText.length,
          official_fetch_error: officialFetchError,
          geocode_ok: lat != null && lng != null,
          error_type: officialFetchError ? classifyErrorMessage(officialFetchError) : "none",
        });

        log.ok(`投稿完了: ${enriched.name}（ID: ${data?.id}）`);

      } catch (e) {
        entry.status = "error";
        entry.error  = (e as Error).message;
        errorToday++;
        const et = classifyErrorMessage((e as Error).message);
        errorTypes[et] = (errorTypes[et] ?? 0) + 1;
        log.err(`失敗: ${entry.gym_slug} → ${(e as Error).message}`);

        writeJsonLine(qualityLogPath(), {
          at: now(),
          prefecture: raw.prefecture,
          gym_slug: raw.gym_slug,
          thegyms_url: raw.thegyms_url,
          website: raw.website,
          status: "error",
          quality_score: 0,
          needs_review: true,
          issues: ["enrich失敗"],
          official_text_length: 0,
          geocode_ok: false,
          error_type: et,
          error_message: (e as Error).message,
        });
      }

      saveState(state); // 1件ごとに保存（クラッシュ対策）
      await sleep(DELAY_BETWEEN);
    }

    state.last_run = now();
    saveState(state);

    log.section("完了");
    log.info(`本日処理: ${doneToday}件`);
    log.info(`本日エラー: ${errorToday}件`);
    log.info(`要レビュー: ${reviewToday}件（score<${QUALITY_REVIEW_THRESHOLD} または不整合）`);
    log.info(`累計完了: ${state.total_done}件`);
    const remaining = Object.values(state.gyms).filter(g => g.status === "pending").length;
    log.info(`残り pending: ${remaining}件`);

    fs.writeFileSync(
      summaryLogPath(),
      JSON.stringify(
        {
          date: today(),
          mode: retry ? "retry" : "normal",
          prefs: prefs ?? "all",
          limit,
          processed_done: doneToday,
          processed_error: errorToday,
          review_count: reviewToday,
          threshold: QUALITY_REVIEW_THRESHOLD,
          remaining_pending: remaining,
          state_total_done: state.total_done,
          top_error_types: errorTypes,
          generated_at: now(),
        },
        null,
        2
      )
    );

  } finally {
    await browser.close();
  }
}

main().catch(e => { log.err(`致命的エラー: ${e}`); process.exit(1); });
