-- shrines に、データの出どころ (source) と位置の出どころ (location_source) を追加する。
-- 都道府県神社庁の一覧を取り込む (scripts/jinjacho/) 前に1回だけ実行する。
--
-- source          : 'osm' | 'jinjacho' | 'manual' (手動で追加。shrines_manual.sql)
--   OSM の再インポートによる論理削除は source='osm' だけを対象にする。
-- location_source : 位置をどうやって決めたか
--   'osm'            OSM の座標
--   'address_banchi' 住所検索が番地まで一致した座標
--   'user_report'    現地の利用者の報告を運用者が確認した座標 (再インポートで上書きしない)
--   'gsi_symbol'     推定: 地理院地図の神社記号に寄せた座標
--   'address_oaza'   推定: 大字の代表点
--   推定の2つではチェックインできない (src/index.js の CHECKIN_LOCATION_SOURCES)。
--
-- 適用順序 (本番):
--   1) このマイグレーション (新しい Worker はこの列を読むため、必ず先)
--   2) フロント → Worker の順に反映
--   3) 神社庁データの SQL を投入 (旧 Worker のまま投入すると推定位置でチェックインできてしまう)
--
--   ローカル: npx wrangler d1 execute shrines-db --local  --file migrate_shrines_location_source.sql
--   本番    : npx wrangler d1 execute shrines-db --remote --file migrate_shrines_location_source.sql
--   ※ 2回実行すると "duplicate column name" エラーになる (データは壊れない)
--
-- 報告された位置を確定する手順 (feedback の issue_type='location_report' を確認してから):
--   UPDATE shrines SET lat = <報告のlat>, lon = <報告のlon>, location_source = 'user_report'
--     WHERE id = '<shrine_id>';
--   UPDATE feedback SET status = 'resolved', resolved_at = datetime('now') WHERE id = <feedbackのid>;

ALTER TABLE shrines ADD COLUMN source TEXT NOT NULL DEFAULT 'osm';
ALTER TABLE shrines ADD COLUMN location_source TEXT NOT NULL DEFAULT 'osm';
