# 神社庁の一覧の取り込み

都道府県神社庁の一覧（名前・住所のみで座標なし）に位置を割り当て、`shrines` に登録する SQL を作る。
今の対象は新潟県だけ。`fetch_list.py` / `parse_list.py` / `niigata.overpassql` と、`match_osm.py` の区の扱いは新潟県専用。

## 位置の決め方

| location_source | 決め方 | チェックイン |
|---|---|---|
| `osm` | OSM の神社と名前・大字が一致 | できる |
| `address_banchi` | 地理院の住所検索が番地まで一致 | できる |
| `user_report` | 現地の利用者の報告を運用者が確認 | できる |
| `gsi_symbol` | 推定。近くの神社記号（地理院地図）に寄せた | できない |
| `address_oaza` | 推定。大字の代表点 | できない |

住所検索は、番地が見つからないと同じ大字の別の番地を返すことがある。
返ってきた住所が元の住所と番地まで一致するときだけ `address_banchi` にする。

## 手順

作業ファイルは `.cache/`（コミットしない）に置く。取得系はどれも途中から再開できる。

```sh
C=.cache/jinjacho/niigata
mkdir -p $C/pages
py scripts/jinjacho/fetch_list.py $C/pages
py scripts/jinjacho/parse_list.py $C/pages $C/njc.csv
# niigata.overpassql を Overpass API で実行し、結果を $C/osm_niigata2.json に保存する
py scripts/jinjacho/revgeo.py $C/osm_niigata2.json $C/revgeo_cache.json
py scripts/jinjacho/match_osm.py $C/njc.csv $C/osm_niigata2.json $C/revgeo_cache.json $C/niigata_matched.csv
py scripts/jinjacho/geocode.py $C/njc.csv $C/geocode_cache.json 新潟県
py scripts/jinjacho/fetch_symbols.py $C/niigata_matched.csv $C/geocode_cache.json $C/symbols_z15.json 新潟県
py scripts/jinjacho/assign_positions.py $C/niigata_matched.csv $C/geocode_cache.json $C/symbols_z15.json 新潟県 --eval
py scripts/jinjacho/assign_positions.py $C/niigata_matched.csv $C/geocode_cache.json $C/symbols_z15.json 新潟県 $C/positions.csv
py scripts/jinjacho/build_sql.py $C/positions.csv 新潟県 15 shrines_jinjacho_niigata.sql
```

`--eval` は、OSM と一致した神社を正解として、位置の誤差を `location_source` ごとに出す。

投入の順序と、報告された位置を確定する SQL は `migrate_shrines_location_source.sql` に書いてある。
