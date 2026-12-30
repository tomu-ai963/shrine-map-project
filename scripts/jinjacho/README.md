# 神社庁の一覧の取り込み

都道府県神社庁の一覧に位置を割り当て、`shrines` に登録する SQL を作る。
対象は新潟県・群馬県・長野県・宮城県・石川県・静岡県・埼玉県・岡山県・千葉県。無断の転載・利用を禁じている府県は使わない（`about.html` に明記）。
一覧の取得と解析だけが県ごとに違い、あとは県名と県コードを渡して使う。
`match_osm.py` の区の扱いは新潟市のもの。ほかの政令市がある県を足すときは、区の照合を加える。

番地まで位置が決まらない神社は、どの県でも推定位置で載せる。チェックインはできず、
現地の利用者の報告（地図の報告ボタンか、「ここにある神社が出てこない」からの名前検索 → feedback の `location_report`）を運用者が確認して位置を確定する。

## 位置の決め方

| location_source | 決め方 | チェックイン |
|---|---|---|
| `osm` | OSM の神社と名前・大字が一致 | できる |
| `address_banchi` | 地理院の住所検索が番地まで一致 | できる |
| `site_symbol` | サイトの座標から60m以内に神社記号がある | できる |
| `user_report` | 現地の利用者の報告を運用者が確認 | できる |
| `gsi_symbol` | 推定。近くの神社記号（地理院地図）に寄せた | できない |
| `address_oaza` | 推定。大字の代表点 | できない |
| `site` | 推定。サイトの座標のまま（近くに神社記号がない） | できない |

住所検索は、番地が見つからないと同じ大字の別の番地を返すことがある。
返ってきた住所が元の住所と番地まで一致するときだけ `address_banchi` にする。

## 手順

作業ファイルは `.cache/`（コミットしない）に置く。取得系はどれも途中から再開できる。

```sh
# 新潟県
PREF=新潟県 CODE=15 NAME=niigata; C=.cache/jinjacho/$NAME; mkdir -p $C/pages
py scripts/jinjacho/fetch_list.py $C/pages
py scripts/jinjacho/parse_list.py $C/pages $C/njc.csv

# 群馬県
PREF=群馬県 CODE=10 NAME=gunma; C=.cache/jinjacho/$NAME; mkdir -p $C
py scripts/jinjacho/list_gunma.py $C/page.html $C/njc.csv

# 長野県（住所検索に渡す書き方を query 列に別に持つ。登録する住所は address のまま）
PREF=長野県 CODE=20 NAME=nagano; C=.cache/jinjacho/$NAME; mkdir -p $C/pages
py scripts/jinjacho/list_nagano.py $C/pages $C/njc.csv

# ここから共通
py scripts/jinjacho/fetch_osm.py $CODE $C/osm.json
py scripts/jinjacho/revgeo.py $C/osm.json $C/revgeo_cache.json
py scripts/jinjacho/geocode.py $C/njc.csv $C/geocode_cache.json $PREF
py scripts/jinjacho/match_osm.py $C/njc.csv $C/osm.json $C/revgeo_cache.json $PREF $C/matched.csv
py scripts/jinjacho/fetch_symbols.py $C/matched.csv $C/geocode_cache.json $C/symbols_z15.json $PREF
py scripts/jinjacho/assign_positions.py $C/matched.csv $C/geocode_cache.json $C/symbols_z15.json $PREF --eval
py scripts/jinjacho/assign_positions.py $C/matched.csv $C/geocode_cache.json $C/symbols_z15.json $PREF $C/positions.csv
py scripts/jinjacho/build_sql.py $C/positions.csv $PREF $CODE shrines_jinjacho_$NAME.sql
```

サイトに座標がある県（宮城県・石川県・埼玉県・岡山県）は、住所検索と逆引きを使わない。

```sh
PREF=宮城県 CODE=04 NAME=miyagi; C=.cache/jinjacho/$NAME; mkdir -p $C
py scripts/jinjacho/list_miyagi.py $C/site_cache.json $C/njc.csv
py scripts/jinjacho/fetch_osm.py $CODE $C/osm.json
py scripts/jinjacho/eval_site_coords.py $C/njc.csv $C/osm.json   # 座標が使える精度かを先に見る
py scripts/jinjacho/fetch_symbols.py --site $C/njc.csv $C/symbols_z15.json
py scripts/jinjacho/assign_site_coords.py $C/njc.csv $C/osm.json $C/symbols_z15.json --eval
py scripts/jinjacho/assign_site_coords.py $C/njc.csv $C/osm.json $C/symbols_z15.json $C/positions.csv
py scripts/jinjacho/build_sql.py $C/positions.csv $PREF $CODE shrines_jinjacho_$NAME.sql

# 石川県（座標がない神社が一部あるので、その分だけ住所検索で補う）。埼玉県も同じ（CODE=11 NAME=saitama、list_saitama.py）、
# 岡山県も同じ（CODE=33 NAME=okayama、list_okayama.py）
PREF=石川県 CODE=17 NAME=ishikawa; C=.cache/jinjacho/$NAME; mkdir -p $C
py scripts/jinjacho/list_ishikawa.py $C/site_cache.json $C/njc.csv
py scripts/jinjacho/geocode.py $C/njc.csv $C/geocode_cache.json $PREF
# fetch_osm.py 以降は宮城県と同じ。次の2つだけ、住所検索の結果と県名を最後に足す
py scripts/jinjacho/fetch_symbols.py --site $C/njc.csv $C/symbols_z15.json $C/geocode_cache.json $PREF
py scripts/jinjacho/assign_site_coords.py $C/njc.csv $C/osm.json $C/symbols_z15.json $C/positions.csv $C/geocode_cache.json $PREF
```

サイトの座標が、住所から機械で変換したものの県（静岡県）は、全社を住所検索にもかけ、
神社記号で裏付けの取れたほうを使う（`assign_mixed.py`）。`eval_site_coords.py` で同じ座標が重なる神社が多ければ、この型。

```sh
PREF=静岡県 CODE=22 NAME=shizuoka; C=.cache/jinjacho/$NAME; mkdir -p $C
py scripts/jinjacho/list_shizuoka.py $C/site_cache.json $C/njc.csv
py scripts/jinjacho/fetch_osm.py $CODE $C/osm.json
py scripts/jinjacho/eval_site_coords.py $C/njc.csv $C/osm.json
py scripts/jinjacho/geocode.py --all $C/njc.csv $C/geocode_cache.json $PREF
py scripts/jinjacho/fetch_symbols.py --mixed $C/njc.csv $C/symbols_z15.json $C/geocode_cache.json
py scripts/jinjacho/assign_mixed.py $C/njc.csv $C/osm.json $C/symbols_z15.json $C/geocode_cache.json $PREF --eval
py scripts/jinjacho/assign_mixed.py $C/njc.csv $C/osm.json $C/symbols_z15.json $C/geocode_cache.json $PREF $C/positions.csv
py scripts/jinjacho/build_sql.py $C/positions.csv $PREF $CODE shrines_jinjacho_$NAME.sql

# 千葉県（サイトに座標がないので、位置は住所検索と神社記号だけで決める）。eval_site_coords.py は使わない。
# geocode.py 以降は静岡県と同じで、OSM との照合に大字も使う（revgeo.py と match_osm.py を加え、matched.csv を最後に渡す）
PREF=千葉県 CODE=12 NAME=chiba; C=.cache/jinjacho/$NAME; mkdir -p $C
py scripts/jinjacho/list_chiba.py $C/pages $C/njc.csv
py scripts/jinjacho/revgeo.py $C/osm.json $C/revgeo_cache.json
py scripts/jinjacho/match_osm.py $C/njc.csv $C/osm.json $C/revgeo_cache.json $PREF $C/matched.csv
py scripts/jinjacho/assign_mixed.py $C/njc.csv $C/osm.json $C/symbols_z15.json $C/geocode_cache.json $PREF $C/positions.csv $C/matched.csv
```

`--eval` は、OSM と一致した神社を正解として、位置の誤差を `location_source` ごとに出す。

`shrines.address` には、一覧の住所を都道府県名を除いて入れる（`migrate_shrines_address.sql`）。

投入の順序と、報告された位置を確定する SQL は `migrate_shrines_location_source.sql` に書いてある。
