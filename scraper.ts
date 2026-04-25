/**
 * SpotFit - scraper.ts
 *
 * thegyms.jp からジムの基本情報を収集し gyms-data.json に保存する。
 *
 * 巡回方針（併用）:
 *   1) 都道府県トップのページネーション: https://thegyms.jp/{pref}/page/{n}/
 *      （page/1 は /{pref}/ にリダイレクトされるため、1 ページ目は /{pref}/ を取得）
 *   2) エリア一覧（例: /kochi/area01/）とそのページネーション
 *      ※ 高知など、トップの page だけではジム直リンクが出ない県があるため必須。
 *
 * ジム詳細URLの判定: パス内に area数字 があり、その直後が page でない最初のセグメントをジムslugとみなす。
 *
 * ファイル:
 *   scraper-state.json   進捗・ハッシュ（差分スキップ用）
 *   gyms-data.json       収集結果
 *   logs/scraper-*.log
 *
 * 依存: puppeteer は公式の Chromium を同梱。npm のパッケージはレジストリの署名付き tarball。
 *   npm install 前に package-lock を確認し、不明なスクリプトは npm audit / 手元でレビュー推奨。
 *
 * Linux で Chrome が起動しない（libnspr4.so が無い等）場合:
 *   npx puppeteer browsers install chrome
 *   sudo apt-get update && sudo apt-get install -y libnspr4 libnss3 libatk1.0-0 libatk-bridge2.0-0 \
 *     libcups2 libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 \
 *     libasound2t64 libpango-1.0-0 libcairo2 libxss1 libgtk-3-0
 * （Debian/Ubuntu 系。不足ライブラリはエラーメッセージに従い追加）
 *
 * 実行例:
 *   npx ts-node scraper.ts --prefs=kochi --limit=20
 *   npx ts-node scraper.ts --prefs=all --limit=100
 */

import puppeteer, { Browser, Page } from "puppeteer";
import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import { PREFECTURES_47 } from "./prefectures";

// ================================================================
// 設定
// ================================================================
const DAILY_LIMIT = 100;
const BASE_URL = "https://thegyms.jp";
const USER_AGENT =
  "Mozilla/5.0 (compatible; SpotFitBot/1.0; +https://www.spotfit.jp/) AppleWebKit/537.36";

const PATHS = {
  state: "./scraper-state.json",
  results: "./gyms-data.json",
  logDir: "./logs",
};

const DELAY = {
  page: 2500,
  between: 2000,
};

// ================================================================
// 型
// ================================================================
interface GymData {
  name: string | null;
  thegyms_url: string;
  website: string | null;
  logo_image_url: string | null;
  address: string | null;
  access: string | null;
  tel: string | null;
  hours: string | null;
  founded: string | null;
  capacity: string | null;
  genres: string[];
  catch_copy: string | null;
  description: string | null;
  features: string[];
  /** table.cft の「入会金」行 */
  enrollment_fee_raw: string | null;
  /** table.cft の「月会費」行 */
  monthly_fee_raw: string | null;
  /** table.cft の「年会費」行 */
  annual_fee_raw: string | null;
  /** table.cft から取得した主な行（デバッグ・AI用） */
  thegyms_table: Record<string, string>;
  prefecture: string;
  area_slug: string;
  gym_slug: string;
  scraped_at: string;
}

type GymStatus = "pending" | "done" | "error";

interface StateEntry {
  url: string;
  prefecture: string;
  area_slug: string;
  gym_slug: string;
  status: GymStatus;
  done_at: string | null;
  error: string | null;
  scraped_at: string | null;
  content_hash: string | null;
}

interface State {
  last_run: string | null;
  total_done: number;
  gyms: Record<string, StateEntry>;
}

// ================================================================
// ロガー
// ================================================================
function makeLogger() {
  if (!fs.existsSync(PATHS.logDir)) fs.mkdirSync(PATHS.logDir, { recursive: true });
  const file = path.join(PATHS.logDir, `scraper-${today()}.log`);
  const w = (line: string) => {
    console.log(line);
    fs.appendFileSync(file, line + "\n");
  };
  return {
    info: (m: string) => w(`[${now()}] ${m}`),
    ok: (m: string) => w(`[${now()}] ✅ ${m}`),
    err: (m: string) => w(`[${now()}] ❌ ${m}`),
    section: (m: string) => w(`\n${"─".repeat(55)}\n  ${m}\n${"─".repeat(55)}`),
  };
}
const now = () => new Date().toISOString();
const today = () => new Date().toISOString().slice(0, 10);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = makeLogger();

// ================================================================
// 状態
// ================================================================
function loadState(): State {
  if (fs.existsSync(PATHS.state)) return JSON.parse(fs.readFileSync(PATHS.state, "utf-8"));
  return { last_run: null, total_done: 0, gyms: {} };
}

function saveState(s: State) {
  fs.writeFileSync(PATHS.state, JSON.stringify(s, null, 2));
}

function loadResults(): GymData[] {
  if (fs.existsSync(PATHS.results)) return JSON.parse(fs.readFileSync(PATHS.results, "utf-8"));
  return [];
}

function saveResults(r: GymData[]) {
  fs.writeFileSync(PATHS.results, JSON.stringify(r, null, 2));
}

function fingerprintGym(g: GymData): string {
  const subset = {
    name: g.name,
    website: g.website,
    address: g.address,
    access: g.access,
    tel: g.tel,
    hours: g.hours,
    genres: g.genres,
    features: g.features,
    enrollment_fee_raw: g.enrollment_fee_raw,
    monthly_fee_raw: g.monthly_fee_raw,
    annual_fee_raw: g.annual_fee_raw,
    thegyms_table: g.thegyms_table,
  };
  return crypto.createHash("sha256").update(JSON.stringify(subset)).digest("hex");
}

// ================================================================
// URL 判定（ブラウザ外でも使う）
// ================================================================
function normalizeGymListUrl(href: string, siteHost: string, pref: string): string | null {
  try {
    const u = new URL(href);
    if (u.hostname !== siteHost) return null;
    const parts = u.pathname.replace(/\/$/, "").split("/").filter(Boolean);
    if (parts[0] !== pref) return null;
    const idx = parts.findIndex((p) => /^area\d+$/i.test(p));
    if (idx < 0) return null;
    const after = parts[idx + 1];
    if (!after || after === "page") return null;
    if (["tag", "search", "author", "feed", "category"].some((x) => parts.includes(x)))
      return null;
    return u.href.split("#")[0].replace(/\/$/, "") + "/";
  } catch {
    return null;
  }
}

// ================================================================
// Phase 1a: /{pref}/ と /{pref}/page/n/ からジムURL収集
// ================================================================
async function collectFromPrefecturePagination(page: Page, pref: string): Promise<string[]> {
  const siteHost = new URL(BASE_URL).hostname;
  const found = new Set<string>();
  let pageNum = 1;
  let stagnant = 0;

  while (pageNum < 500) {
    const listUrl =
      pageNum === 1 ? `${BASE_URL}/${pref}/` : `${BASE_URL}/${pref}/page/${pageNum}/`;
    log.info(`  [一覧 p${pageNum}] ${listUrl}`);

    let status = 200;
    const resp = await page.goto(listUrl, { waitUntil: "networkidle2", timeout: 45000 });
    status = resp?.status() ?? 200;
    await sleep(DELAY.page);

    if (status === 404) break;

    const batch = await page.evaluate(
      (base, prefSlug, host) => {
        const out = new Set<string>();
        document.querySelectorAll("a[href]").forEach((a) => {
          const href = (a as HTMLAnchorElement).href.split("#")[0];
          try {
            const u = new URL(href);
            if (u.hostname !== host) return;
            const parts = u.pathname.replace(/\/$/, "").split("/").filter(Boolean);
            if (parts[0] !== prefSlug) return;
            const idx = parts.findIndex((p) => /^area\d+$/i.test(p));
            if (idx < 0) return;
            const after = parts[idx + 1];
            if (!after || after === "page") return;
            if (["tag", "search", "author", "feed", "category"].some((x) => parts.includes(x)))
              return;
            out.add(href.split("#")[0].replace(/\/$/, "") + "/");
          } catch {
            /* skip */
          }
        });
        return [...out];
      },
      BASE_URL,
      pref,
      siteHost
    );

    const before = found.size;
    batch.forEach((u: string) => {
      const n = normalizeGymListUrl(u, siteHost, pref);
      if (n) found.add(n);
    });
    if (found.size === before) stagnant++;
    else stagnant = 0;

    log.info(`    +${found.size - before} 件（累計 ${found.size}）`);

    if (stagnant >= 2) break;
    pageNum++;
    await sleep(DELAY.between);
  }

  return [...found];
}

// ================================================================
// Phase 1b: エリア一覧 → ジムURL（エリア内ページネーション対応）
// ================================================================
async function getAreaUrls(page: Page, pref: string): Promise<string[]> {
  const url = `${BASE_URL}/${pref}/`;
  await page.goto(url, { waitUntil: "networkidle2", timeout: 45000 });
  await sleep(DELAY.page);
  const siteHost = new URL(BASE_URL).hostname;

  return page.evaluate(
    (base, prefSlug, host) => {
      const out = new Set<string>();
      document.querySelectorAll("a[href]").forEach((a) => {
        const href = (a as HTMLAnchorElement).href.split("#")[0];
        try {
          const u = new URL(href);
          if (u.hostname !== host) return;
          const parts = u.pathname.replace(/\/$/, "").split("/").filter(Boolean);
          if (parts[0] !== prefSlug) return;
          const idx = parts.findIndex((p) => /^area\d+$/i.test(p));
          if (idx < 0) return;
          // エリアインデックス: .../areaNN/ のみ（ジムslugなし）
          if (idx === parts.length - 1) out.add(href.replace(/\/$/, "") + "/");
        } catch {
          /* skip */
        }
      });
      return [...out];
    },
    BASE_URL,
    pref,
    siteHost
  );
}

async function getGymUrlsFromArea(page: Page, areaUrl: string, pref: string): Promise<string[]> {
  const siteHost = new URL(BASE_URL).hostname;
  const allUrls = new Set<string>();
  let currentUrl = areaUrl;
  let pageNum = 1;

  while (true) {
    log.info(`  取得中: ${currentUrl}`);
    await page.goto(currentUrl, { waitUntil: "networkidle2", timeout: 45000 });
    await sleep(DELAY.between);

    const gymUrls = await page.evaluate(
      (base, areaUrlFull, host, prefSlug) => {
        const areaPath = new URL(areaUrlFull).pathname.replace(/\/$/, "");
        const found = new Set<string>();
        document.querySelectorAll("a[href]").forEach((a) => {
          const href = (a as HTMLAnchorElement).href.split("#")[0];
          try {
            const u = new URL(href);
            if (u.hostname !== host) return;
            if (!u.pathname.replace(/\/$/, "").startsWith(areaPath)) return;
            const parts = u.pathname.replace(/\/$/, "").split("/").filter(Boolean);
            if (parts[0] !== prefSlug) return;
            const idx = parts.findIndex((p) => /^area\d+$/i.test(p));
            if (idx < 0) return;
            const after = parts[idx + 1];
            if (!after || after === "page") return;
            found.add(href.split("#")[0].replace(/\/$/, "") + "/");
          } catch {
            /* skip */
          }
        });
        return [...found];
      },
      BASE_URL,
      areaUrl,
      siteHost,
      pref
    );

    gymUrls.forEach((u) => {
      const n = normalizeGymListUrl(u, siteHost, pref);
      if (n) allUrls.add(n);
    });
    log.info(`    ${gymUrls.length}件（エリア ${pageNum} ページ目）`);

    const hasNext = await page.evaluate(() => {
      return !!document.querySelector("a.next, a[rel='next'], .nav-next a, .pagination a.next");
    });

    if (!hasNext) break;
    pageNum++;
    currentUrl = `${areaUrl.replace(/\/$/, "")}/page/${pageNum}/`;
    await sleep(DELAY.between);
  }

  return [...allUrls];
}

async function discoverGymUrlsForPrefecture(page: Page, pref: string): Promise<string[]> {
  const fromListing = await collectFromPrefecturePagination(page, pref);
  log.info(`  [${pref}] 都道府県一覧ページから: ${fromListing.length} 件`);

  const areaUrls = await getAreaUrls(page, pref);
  log.info(`  [${pref}] エリア数: ${areaUrls.length}`);

  const fromAreas: string[] = [];
  for (const au of areaUrls) {
    const urls = await getGymUrlsFromArea(page, au, pref);
    urls.forEach((u) => fromAreas.push(u));
    await sleep(DELAY.between);
  }

  const merged = [...new Set([...fromListing, ...fromAreas])];
  log.ok(`  [${pref}] マージ後ユニーク: ${merged.length} 件（一覧+エリア）`);
  return merged;
}

function parseArgs(argv: string[]) {
  let limit = DAILY_LIMIT;
  let prefs: string[] = ["kochi"];
  let forceRescrape = false;

  for (const a of argv) {
    if (a.startsWith("--limit=")) limit = parseInt(a.split("=")[1] ?? String(DAILY_LIMIT), 10);
    if (a.startsWith("--prefs=")) {
      const v = a.split("=")[1]?.trim().toLowerCase();
      if (v === "all") prefs = [...PREFECTURES_47];
      else prefs = v?.split(",").map((x) => x.trim()).filter(Boolean) ?? ["kochi"];
    }
    if (a === "--force-rescrape") forceRescrape = true;
  }

  for (const p of prefs) {
    if (!PREFECTURES_47.includes(p as (typeof PREFECTURES_47)[number])) {
      log.err(`不明な都道府県スラッグ: ${p}（prefectures.ts を確認）`);
      process.exit(1);
    }
  }

  return { limit, prefs, forceRescrape };
}

// ================================================================
// Phase 2: ジム詳細（table.cft を優先）
// ================================================================
function pathSegments(urlStr: string): { pref: string; area_slug: string; gym_slug: string } {
  const u = new URL(urlStr);
  const parts = u.pathname.replace(/\/$/, "").split("/").filter(Boolean);
  const pref = parts[0] ?? "";
  const idx = parts.findIndex((p) => /^area\d+$/i.test(p));
  const area_slug = idx >= 0 ? parts[idx] : "";
  const gym_slug = idx >= 0 && parts[idx + 1] ? parts[idx + 1] : (parts[parts.length - 1] ?? "");
  return { pref, area_slug, gym_slug };
}

async function scrapeGym(page: Page, entry: StateEntry): Promise<GymData> {
  await page.goto(entry.url, { waitUntil: "networkidle2", timeout: 45000 });
  await sleep(DELAY.page);

  const data = await page.evaluate(() => {
    const txt = (sel: string) => document.querySelector(sel)?.textContent?.trim() ?? null;
    const atr = (sel: string, a: string) => document.querySelector(sel)?.getAttribute(a) ?? null;

    const name =
      txt("h1.entry-title") ?? txt("h1") ?? atr("meta[property='og:title']", "content");

    const logo =
      atr("meta[property='og:image']", "content") ?? atr(".gym-logo img", "src") ?? null;

    const catch_copy = atr("meta[property='og:description']", "content") ?? txt(".catch-copy");

    const descPs: string[] = [];
    document.querySelectorAll(".entry-content p, article p").forEach((p) => {
      const t = p.textContent?.trim();
      if (t && t.length > 20) descPs.push(t);
    });
    const description = descPs[0] ?? null;

    const genres: string[] = [];
    document.querySelectorAll("a[href*='/tag/']").forEach((a) => {
      const t = a.textContent?.trim();
      if (t && t.length < 40 && !genres.includes(t)) genres.push(t);
    });

    const table: Record<string, string> = {};
    let address: string | null = null;
    let access: string | null = null;
    let tel: string | null = null;
    let hours: string | null = null;
    let founded: string | null = null;
    let capacity: string | null = null;
    let enrollment_fee_raw: string | null = null;
    let monthly_fee_raw: string | null = null;
    let annual_fee_raw: string | null = null;
    let website: string | null = null;
    const features: string[] = [];

    document.querySelectorAll("table.cft tr").forEach((row) => {
      const cells = row.querySelectorAll("td");
      if (cells.length < 2) return;
      const label = (cells[0].textContent ?? "").replace(/\s/g, "").trim();
      const valueCell = cells[1];
      const rawLabel = (cells[0].textContent ?? "").trim();

      if (label.includes("URL") || rawLabel.trim() === "URL") {
        const a = valueCell.querySelector("a[href]");
        if (a) {
          website = (a as HTMLAnchorElement).href;
          table[rawLabel || "URL"] = website;
        } else {
          const t = valueCell.textContent?.trim() ?? "";
          if (t.startsWith("http")) {
            website = t;
            table[rawLabel || "URL"] = t;
          }
        }
        return;
      }

      const textVal = valueCell.textContent?.trim() ?? "";
      table[rawLabel] = textVal;

      if (label.includes("ジャンル")) {
        textVal
          .split(/[、,・\s]+/)
          .map((s) => s.trim())
          .filter(Boolean)
          .forEach((g) => {
            if (!genres.includes(g)) genres.push(g);
          });
      } else if (label.includes("住所")) address = textVal || null;
      else if (label.includes("最寄") || label.includes("アクセス")) {
        access = access ? `${access} / ${textVal}` : textVal;
      } else if (label.includes("電話") || label === "TEL") {
        const telLink = valueCell.querySelector("a[href^='tel:']");
        tel =
          telLink?.getAttribute("href")?.replace(/^tel:\s*/i, "").trim() ||
          textVal ||
          null;
      } else if (label.includes("営業") || label.includes("時間")) hours = textVal || null;
      else if (label.includes("定休")) {
        hours = hours ? `${hours}（定休: ${textVal}）` : `定休: ${textVal}`;
      } else if (label.includes("創") || label.includes("設立")) founded = textVal || null;
      else if (label.includes("定員") || label.includes("収容")) capacity = textVal || null;
      else if (label.includes("入会")) enrollment_fee_raw = textVal || null;
      else if (label.includes("月会") || label.includes("月額")) monthly_fee_raw = textVal || null;
      else if (label.includes("年会")) annual_fee_raw = textVal || null;
      else if (label.includes("設備")) {
        textVal
          .split(/[、,・\s]+/)
          .map((s: string) => s.trim())
          .filter(Boolean)
          .forEach((f: string) => {
            if (!features.includes(f)) features.push(f);
          });
      }
    });

    return {
      name,
      logo,
      website,
      catch_copy,
      description,
      genres,
      address,
      access,
      tel,
      hours,
      founded,
      capacity,
      features,
      enrollment_fee_raw,
      monthly_fee_raw,
      annual_fee_raw,
      thegyms_table: table,
    };
  });

  const { area_slug, gym_slug } = pathSegments(entry.url);

  return {
    name: data.name,
    thegyms_url: entry.url,
    website: data.website,
    logo_image_url: data.logo,
    address: data.address,
    access: data.access,
    tel: data.tel,
    hours: data.hours,
    founded: data.founded,
    capacity: data.capacity,
    genres: data.genres,
    catch_copy: data.catch_copy,
    description: data.description,
    features: data.features,
    enrollment_fee_raw: data.enrollment_fee_raw,
    monthly_fee_raw: data.monthly_fee_raw,
    annual_fee_raw: data.annual_fee_raw,
    thegyms_table: data.thegyms_table,
    prefecture: entry.prefecture,
    area_slug,
    gym_slug,
    scraped_at: now(),
  };
}

// ================================================================
// メイン
// ================================================================
async function main() {
  const { limit, prefs, forceRescrape } = parseArgs(process.argv.slice(2));

  log.section("SpotFit scraper.ts 開始");
  log.info(`対象都道府県: ${prefs.join(", ")}`);
  log.info(`1回の詳細取得上限: ${limit}`);

  const state = loadState();
  const results = loadResults();

  log.info(`前回実行: ${state.last_run ?? "初回"}`);
  log.info(`累計完了カウント: ${state.total_done}`);

  const browser: Browser = await puppeteer.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });

  try {
    const page: Page = await browser.newPage();
    await page.setUserAgent(USER_AGENT);
    await page.setViewport({ width: 1280, height: 800 });

    // ── Phase 1: URL 収集 ─────────────────────────────────────
    log.section("Phase 1: ジムURL収集（都道府県一覧ページ + エリア）");
    let newCount = 0;

    for (const pref of prefs) {
      const urls = await discoverGymUrlsForPrefecture(page, pref);
      for (const gymUrl of urls) {
        if (state.gyms[gymUrl]) continue;
        const { area_slug, gym_slug } = pathSegments(gymUrl);
        state.gyms[gymUrl] = {
          url: gymUrl,
          prefecture: pref,
          area_slug,
          gym_slug,
          status: "pending",
          done_at: null,
          error: null,
          scraped_at: null,
          content_hash: null,
        };
        newCount++;
      }
      saveState(state);
    }
    log.ok(`URL登録: ${newCount} 件追加（重複キーはスキップ済み）`);

    if (forceRescrape) {
      log.info("--force-rescrape: pending に戻します");
      Object.values(state.gyms).forEach((e) => {
        if (e.status === "done") {
          e.status = "pending";
          e.error = null;
        }
      });
      saveState(state);
    }

    // ── Phase 2: 詳細 ─────────────────────────────────────────
    log.section(`Phase 2: ジム詳細取得（上限 ${limit} 件）`);

    const targets = Object.values(state.gyms)
      .filter((g) => g.status === "pending")
      .slice(0, limit);

    log.info(`対象: ${targets.length} 件`);
    let doneToday = 0;
    let unchanged = 0;

    for (let i = 0; i < targets.length; i++) {
      const entry = targets[i];
      log.info(`[${i + 1}/${targets.length}] ${entry.url}`);

      try {
        const gymData = await scrapeGym(page, entry);
        const hash = fingerprintGym(gymData);
        const prev = results.find((r) => r.thegyms_url === entry.url);
        const prevHash = prev ? fingerprintGym(prev) : null;

        if (prevHash !== null && prevHash === hash) {
          log.info("前回から変更なし（ハッシュ一致）→ gyms-data は更新せず state のみ更新");
          entry.status = "done";
          entry.done_at = now();
          entry.error = null;
          entry.scraped_at = gymData.scraped_at;
          entry.content_hash = hash;
          unchanged++;
          saveState(state);
          await sleep(DELAY.between);
          continue;
        }

        const idx = results.findIndex((r) => r.thegyms_url === entry.url);
        if (idx >= 0) results[idx] = gymData;
        else results.push(gymData);

        entry.status = "done";
        entry.done_at = now();
        entry.error = null;
        entry.scraped_at = gymData.scraped_at;
        entry.content_hash = hash;
        state.total_done++;
        doneToday++;

        log.ok(`取得: ${gymData.name}（hash=${hash.slice(0, 8)}…）`);
      } catch (e) {
        entry.status = "error";
        entry.error = (e as Error).message;
        log.err(`失敗: ${entry.url} → ${(e as Error).message}`);
      }

      saveState(state);
      saveResults(results);
      await sleep(DELAY.between);
    }

    state.last_run = now();
    saveState(state);

    log.section("完了");
    log.info(`本日新規詳細取得: ${doneToday} 件`);
    log.info(`変更なしスキップ: ${unchanged} 件`);
    log.info(`累計 done 相当処理: ${state.total_done} 件`);
    const remaining = Object.values(state.gyms).filter((g) => g.status === "pending").length;
    log.info(`残り pending: ${remaining} 件`);
    log.info(`出力: ${PATHS.results}`);
  } finally {
    await browser.close();
  }
}

main().catch((e) => {
  log.err(`致命的エラー: ${e}`);
  process.exit(1);
});
