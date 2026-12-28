-- shrines に緯度・経度の索引を追加する。
--
-- 索引がないと /nearby が毎回 shrines の全行を読むため、
-- 登録件数が増えるほど D1 の読み取り行数が増える。
-- /nearby は is_active = 1 だけを読むので、部分索引にする
-- (クエリ側の条件も is_active = 1 と直書きのままにすること。? で渡すと索引が使われない)。
--
-- Worker の変更は不要。何度実行してもよい。
--   ローカル: npx wrangler d1 execute shrines-db --local  --file migrate_shrines_lat_lon_index.sql
--   本番    : npx wrangler d1 execute shrines-db --remote --file migrate_shrines_lat_lon_index.sql

CREATE INDEX IF NOT EXISTS idx_shrines_active_lat_lon
  ON shrines (lat, lon) WHERE is_active = 1;
