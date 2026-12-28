"""assign_positions.py の結果を、shrines への UPSERT SQL にする。

- OSM と一致した神社は OSM の id を使う。登録済みなら名前と座標は変えず、
  source='jinjacho'・type='shrine' にして OSM 再インポートの論理削除から外すだけにする
- それ以外の id は「jc + 県コード + 名前と住所のハッシュ」。一覧の並びが変わっても同じになる
- location_source='user_report' の行は位置を上書きしない
- 住所 (address) は都道府県名を除いて入れる

使い方: py scripts/jinjacho/build_sql.py <positions.csv> <都道府県名> <県コード> <out.sql>
"""
import csv
import hashlib
import sys

BATCH = 200
GAIJI = str.maketrans({"\ue058": "薭"})  # 新潟県の一覧にある外字（小千谷市薭生）


def quote(s):
    return "'" + s.replace("'", "''") + "'"


def main():
    src, pref, code, out = sys.argv[1:5]
    with open(src, encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    values, ids = {"osm": [], "other": []}, set()
    for r in rows:
        if r["osm_id"]:
            rid, name, kind = r["osm_id"], r["osm_name"], "osm"
        else:
            digest = hashlib.sha1(f"{r['name']}|{r['address']}".encode()).hexdigest()[:12]
            rid, name, kind = f"jc{code}-{digest}", r["name"], "other"
        if rid in ids:
            sys.exit(f"id が重複: {rid} {name}")
        if not name or "<" in name or ">" in name or not name.replace("　", " ").isprintable():
            sys.exit(f"名前に使えない文字: {name!r}")
        address = r["address"].removeprefix(pref).translate(GAIJI)  # id のハッシュは元の文字のまま
        if not address or "<" in address or ">" in address or not address.replace("　", " ").isprintable():
            sys.exit(f"住所に使えない文字: {address!r}")
        ids.add(rid)
        values[kind].append(f"({quote(rid)},{quote(name)},{float(r['lat'])},{float(r['lon'])},{quote(pref)},"
                            f"'shrine',1,'jinjacho',{quote(r['location_source'])},{quote(address)})")
    keep = "  {0} = CASE WHEN location_source = 'user_report' THEN {0} ELSE excluded.{0} END,\n"
    conflict = {
        "osm": "  type = 'shrine',\n  source = 'jinjacho',\n  address = excluded.address,\n  is_active = 1;\n\n",
        "other": ("  name = excluded.name,\n  address = excluded.address,\n"
                  + "".join(keep.format(c) for c in ("lat", "lon", "location_source"))
                  + "  is_active = 1;\n\n"),
    }
    with open(out, "w", encoding="utf-8", newline="\n") as f:
        f.write(f"-- record_count: {len(rows)}\n")
        f.write(f"-- {pref}神社庁の一覧から scripts/jinjacho/build_sql.py が生成した UPSERT。\n")
        f.write("-- 先に migrate_shrines_location_source.sql と対応する Worker、migrate_shrines_address.sql の反映が必要。\n\n")
        for kind, vs in values.items():
            for i in range(0, len(vs), BATCH):
                f.write("INSERT INTO shrines (id,name,lat,lon,prefecture,type,is_active,source,location_source,address) VALUES\n")
                f.write(",\n".join(vs[i:i + BATCH]))
                f.write("\nON CONFLICT(id) DO UPDATE SET\n" + conflict[kind])
    print("OSM の id", len(values["osm"]), "/ 神社庁の id", len(values["other"]), "/ 計", len(rows))


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
