# 神社庁の一覧の取り込み

都道府県神社庁の一覧（名前・住所のみで座標なし）に位置を割り当て、`shrines` に登録する SQL を作る。
対象は新潟県・群馬県・長野県。一覧の取得と解析だけが県ごとに違い、あとは県名と県コードを渡して使う。
`match_osm.py` の区の扱いは新潟市のもの。ほかの政令市がある県を足すときは、区の照合を加える。

番地まで位置が決まらない神社は、どの県でも推定位置で載せる。チェックインはできず、
現地の利用者の報告（地図の報告ボタンか、「ここにある神社が出てこない」からの名前検索 → feedback の `location_report`）を運用者が確認して位置を確定する。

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

`--eval` は、OSM と一致した神社を正解として、位置の誤差を `location_source` ごとに出す。

`shrines.address` には、一覧の住所を都道府県名を除いて入れる（`migrate_shrines_address.sql`）。

投入の順序と、報告された位置を確定する SQL は `migrate_shrines_location_source.sql` に書いてある。
