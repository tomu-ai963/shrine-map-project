"""神社庁サイトの座標の正確さを、OSM の神社を正解として測る。

名前が、市町村の中で神社庁側にも OSM 側にも1社だけの神社を同じ神社とみなす。
距離を見ずに対応付けるので、サイトの座標が良く見える方向には偏らない
（別の神社どうしが当たることはあり、その分は大きな誤差として出る）。

使い方: py scripts/jinjacho/eval_site_coords.py <njc.csv> <osm.json>
"""
import collections
import csv
import json
import re
import statistics
import sys
import unicodedata

from common import OLD, haversine


def norm_name(s):
    s = re.sub(r"[\s・･()「」]", "", unicodedata.normalize("NFKC", s or "")).translate(OLD)
    return s.replace("ヶ", "ケ").replace("ッ", "ツ")


def short_muni(m):
    return "仙台市" if m.startswith("仙台市") else re.sub(r"^.+?郡", "", m)


def load_osm(path):
    """[{id, name, names, muni, pos}]。同じ名前で200m以内の重複（点と敷地など）は1つにまとめる。"""
    out, seen, muni = [], set(), ""
    with open(path, encoding="utf-8") as f:
        elements = json.load(f)["elements"]
    for e in elements:
        if e["type"] == "area":
            muni = e["tags"].get("name", "")
            continue
        key = e["type"][0] + str(e["id"])
        tags = e.get("tags", {})
        names = {norm_name(v) for t in ("name", "name:ja", "alt_name", "old_name", "official_name")
                 for v in (tags.get(t) or "").split(";") if v.strip()}
        if key in seen or not names:
            continue
        seen.add(key)
        c = e if "lat" in e else e["center"]
        out.append({"id": key, "name": tags.get("name") or tags.get("name:ja") or sorted(names)[0],
                    "names": names, "muni": muni, "pos": (c["lat"], c["lon"])})
    out.sort(key=lambda o: "rwn".index(o["id"][0]))
    kept = []
    for o in out:
        if not any(k["muni"] == o["muni"] and k["names"] & o["names"] and haversine(k["pos"], o["pos"]) < 200
                   for k in kept):
            kept.append(o)
    return kept


def truth_pairs(rows, osm):
    """名前が市町村の中で両方とも1社だけの組を [(サイトの座標との距離, 一覧の行, OSM)] で返す。"""
    a, b = collections.defaultdict(list), collections.defaultdict(list)
    for r in rows:
        a[(short_muni(r["muni"]), norm_name(r["name"]))].append(r)
    for o in osm:
        for n in o["names"]:
            b[(o["muni"], n)].append(o)
    pairs = []
    for key, rs in a.items():
        if len(rs) == 1 and len(b.get(key, [])) == 1:
            r, o = rs[0], b[key][0]
            pairs.append((haversine((float(r["site_lat"]), float(r["site_lon"])), o["pos"]), r, o))
    return pairs


def main():
    with open(sys.argv[1], encoding="utf-8") as f:
        rows = [r for r in csv.DictReader(f) if r["site_lat"]]
    osm = load_osm(sys.argv[2])
    pairs = truth_pairs(rows, osm)
    ds = sorted(p[0] for p in pairs)
    print(f"一覧 {len(rows)} 社 / OSM {len(osm)} 社 / 正解にできた {len(ds)} 社")
    print("中央値 %.0fm " % statistics.median(ds),
          "  ".join(f"<={m}m {sum(d <= m for d in ds) / len(ds):.0%}" for m in (30, 50, 100, 200, 500, 1000, 5000)))
    same = collections.Counter((r["site_lat"], r["site_lon"]) for r in rows)
    print("同じ座標が重なる組", sum(n > 1 for n in same.values()), "社数", sum(n for n in same.values() if n > 1))
    print("小数の桁数", sorted(collections.Counter(len(r["site_lat"].split(".")[-1]) for r in rows).items()))
    for d, r, o in sorted(pairs, key=lambda p: -p[0])[:12]:
        print(f"  {d:>7.0f}m {r['name']} {r['address']} | {o['id']}")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
