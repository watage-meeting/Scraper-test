#!/usr/bin/env bash
# 現在の state から続きを処理し、全国（prefs=all）のスクレイプ→エンリッチ→リトライを完了まで繰り返す。
# 使い方: ./scripts/nationwide-round.sh
# 環境変数: SCRAPE_BATCH（既定2000） ENRICH_BATCH（既定200） RETRY_BATCH（既定100）

set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

SCRAPE_BATCH="${SCRAPE_BATCH:-2000}"
ENRICH_BATCH="${ENRICH_BATCH:-200}"
RETRY_BATCH="${RETRY_BATCH:-100}"

count_scraper_pending() {
  node -e "const s=require('./scraper-state.json'); console.log(Object.values(s.gyms).filter(g=>g.status==='pending').length);"
}

count_enrich_pending() {
  node -e "const e=require('./enrich-state.json'); console.log(Object.values(e.gyms).filter(g=>g.status==='pending').length);"
}

count_enrich_error() {
  node -e "const e=require('./enrich-state.json'); console.log(Object.values(e.gyms).filter(g=>g.status==='error').length);"
}

echo "=== nationwide-round: root=$ROOT ==="
echo "SCRAPE_BATCH=$SCRAPE_BATCH ENRICH_BATCH=$ENRICH_BATCH RETRY_BATCH=$RETRY_BATCH"

echo ""
echo "--- Phase A: scrape (prefs=all) until pending = 0 after a run ---"
while true; do
  npm run scrape -- --prefs=all --limit="$SCRAPE_BATCH"
  p="$(count_scraper_pending)"
  echo "[scrape] pending after run: $p"
  if [ "$p" -eq 0 ]; then
    echo "[scrape] 完了"
    break
  fi
done

echo ""
echo "--- Phase B: enrich until pending = 0 after a run ---"
while true; do
  npm run enrich -- --limit="$ENRICH_BATCH"
  p="$(count_enrich_pending)"
  echo "[enrich] pending after run: $p"
  if [ "$p" -eq 0 ]; then
    echo "[enrich] 完了"
    break
  fi
done

echo ""
echo "--- Phase C: enrich --retry until error = 0 ---"
while [ "$(count_enrich_error)" -gt 0 ]; do
  echo "[retry] error count: $(count_enrich_error)"
  npm run enrich -- --retry --limit="$RETRY_BATCH"
done
echo "[retry] 完了（error なし）"

echo ""
echo "=== nationwide-round 完了 ==="
