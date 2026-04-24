/**
 * thegyms.jp の都道府県パス（サイトトップのエリアリンクに基づく全47件）
 * URL 例: https://thegyms.jp/{slug}/ および https://thegyms.jp/{slug}/page/2/
 */
export const PREFECTURES_47 = [
  "aichi",
  "akita",
  "aomori",
  "chiba",
  "ehime",
  "fukui",
  "fukuoka",
  "fukushima",
  "gifu",
  "gunma",
  "hiroshima",
  "hokkaido",
  "hyogo",
  "ibaraki",
  "ishikawa",
  "iwate",
  "kagawa",
  "kagoshima",
  "kanagawa",
  "kochi",
  "kumamoto",
  "kyoto",
  "mie",
  "miyagi",
  "miyazaki",
  "nagano",
  "nagasaki",
  "nara",
  "niigata",
  "oita",
  "okayama",
  "okinawa",
  "osaka",
  "saga",
  "saitama",
  "shiga",
  "shimane",
  "shizuoka",
  "tochigi",
  "tokushima",
  "tokyo",
  "tottori",
  "toyama",
  "wakayama",
  "yamagata",
  "yamaguchi",
  "yamanashi",
] as const;

export type PrefectureSlug = (typeof PREFECTURES_47)[number];

/** thegyms.jp の都道府県スラッグ → 正式表記（例: 高知県、東京都） */
const SLUG_TO_JAPANESE: Record<PrefectureSlug, string> = {
  hokkaido: "北海道",
  aomori: "青森県",
  iwate: "岩手県",
  miyagi: "宮城県",
  akita: "秋田県",
  yamagata: "山形県",
  fukushima: "福島県",
  ibaraki: "茨城県",
  tochigi: "栃木県",
  gunma: "群馬県",
  saitama: "埼玉県",
  chiba: "千葉県",
  tokyo: "東京都",
  kanagawa: "神奈川県",
  niigata: "新潟県",
  toyama: "富山県",
  ishikawa: "石川県",
  fukui: "福井県",
  yamanashi: "山梨県",
  nagano: "長野県",
  gifu: "岐阜県",
  shizuoka: "静岡県",
  aichi: "愛知県",
  mie: "三重県",
  shiga: "滋賀県",
  kyoto: "京都府",
  osaka: "大阪府",
  hyogo: "兵庫県",
  nara: "奈良県",
  wakayama: "和歌山県",
  tottori: "鳥取県",
  shimane: "島根県",
  okayama: "岡山県",
  hiroshima: "広島県",
  yamaguchi: "山口県",
  tokushima: "徳島県",
  kagawa: "香川県",
  ehime: "愛媛県",
  kochi: "高知県",
  fukuoka: "福岡県",
  saga: "佐賀県",
  nagasaki: "長崎県",
  kumamoto: "熊本県",
  oita: "大分県",
  miyazaki: "宮崎県",
  kagoshima: "鹿児島県",
  okinawa: "沖縄県",
};

/**
 * 正式な都道府県表記（例: kochi → 高知県）。
 * 未知スラッグのときはそのまま返す。
 */
export function prefectureJapaneseFromSlug(slug: string): string {
  const s = slug.trim().toLowerCase();
  if ((PREFECTURES_47 as readonly string[]).includes(s)) {
    return SLUG_TO_JAPANESE[s as PrefectureSlug];
  }
  return slug;
}

/**
 * 末尾の「県」「都」「府」を除いた DB `area` 用ラベル。
 * 例: 高知県→高知、愛知県→愛知、東京都→東京、京都府→京都。
 * 「北海道」はそのまま（末尾が県/都/府ではないため）。
 */
export function stripPrefectureAdministrativeSuffix(name: string): string {
  const s = name.trim();
  if (s === "北海道") return s;
  if (s.endsWith("県")) return s.slice(0, -1);
  if (s.endsWith("都")) return s.slice(0, -1);
  if (s.endsWith("府")) return s.slice(0, -1);
  return s;
}

/** DB `area` 用: スラッグ → 県・都・府なし（例: kochi → 高知） */
export function prefectureAreaLabelFromSlug(slug: string): string {
  return stripPrefectureAdministrativeSuffix(prefectureJapaneseFromSlug(slug));
}
