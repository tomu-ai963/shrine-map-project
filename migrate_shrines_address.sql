-- shrines に住所 (address) を追加する。
--
-- 同じ名前の神社を見分けるために使う。都道府県名は含まない (prefecture 列にある)。
-- 神社庁の一覧から取り込んだ神社だけに入る。OSM 由来と手動追加は NULL。
--
-- 適用順序: このマイグレーション → 神社庁データの SQL (shrines_jinjacho_*.sql) を再投入して住所を入れる。
-- Worker とフロントの変更は不要 (今はこの列を読まない)。
--
--   ローカル: npx wrangler d1 execute shrines-db --local  --file migrate_shrines_address.sql
--   本番    : npx wrangler d1 execute shrines-db --remote --file migrate_shrines_address.sql
--   ※ 2回実行すると "duplicate column name" エラーになる (データは壊れない)

ALTER TABLE shrines ADD COLUMN address TEXT;
