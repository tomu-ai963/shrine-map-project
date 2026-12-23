-- 手動で追加した社寺 (source='manual')。
-- shrines.sql は fetch_shrines.py が作り直すため、手動の追加分はこのファイルに書く。
-- shrines.sql を投入したあとに実行する (何度実行してもよい)。
--   ローカル: npx wrangler d1 execute shrines-db --local  --file shrines_manual.sql
--   本番    : npx wrangler d1 execute shrines-db --remote --file shrines_manual.sql
--
-- id は 'manual-連番'。御朱印とフィードバックが参照するため、一度付けたら変えない。

INSERT INTO shrines (id,name,lat,lon,prefecture,type,is_active,source,location_source) VALUES
('manual-1','天鏡神社',35.429089,133.071961,'島根県','shrine',1,'manual','osm')
ON CONFLICT(id) DO UPDATE SET
  name = excluded.name,
  lat = CASE WHEN location_source = 'user_report' THEN lat ELSE excluded.lat END,
  lon = CASE WHEN location_source = 'user_report' THEN lon ELSE excluded.lon END,
  prefecture = excluded.prefecture,
  type = excluded.type,
  source = excluded.source,
  is_active = 1;
