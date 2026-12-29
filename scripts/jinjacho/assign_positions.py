"""神社庁の神社に位置と、その出どころ（location_source）を割り当てる。

  osm            OSM の神社と名前・大字が一致。OSM の座標
  address_banchi 住所検索が番地まで一致。その座標
  gsi_symbol     大字までしか分からず、近くの神社記号（地理院地図）に寄せた推定位置
  address_oaza   近くに空いている記号もなく、大字の代表点（重なる分は少し離す）の推定位置

チェックインできるのは osm と address_banchi だけ（src/common.js の CHECKIN_LOCATION_SOURCES）。

使い方: py scripts/jinjacho/assign_positions.py <matched.csv> <geocode_cache.json> <symbols.json> <都道府県名> <out.csv>
        out.csv の代わりに --eval を渡すと、OSM と一致した神社を正解として誤差を測る
"""
import collections
import csv
import json
import math
import statistics
import sys

from common import SymbolIndex, geocode_position, haversine

SNAP_RADIUS_M = 1500   # この距離までの記号に寄せる
TAKEN_RADIUS_M = 100   # 位置の確かな神社からこの距離の記号は、その神社のものとみなす
SPREAD_RADIUS_M = 80   # 同じ代表点に重なる神社を、この半径の円周に並べる


def is_confirmed(row):
    return bool(row["method"]) and "要確認" not in row["method"]


def snap(estimated, fixed_positions, symbols, radius=SNAP_RADIUS_M):
    """estimated {id: 大字の位置} を、1つの記号に1社まで、近い組から順に割り当てる。"""
    taken = {p for pos in fixed_positions for _, p in symbols.near(pos, TAKEN_RADIUS_M)[:1]}
    pairs = sorted((d, nid, p) for nid, pos in estimated.items()
                   for d, p in symbols.near(pos, radius) if p not in taken)
    out = {}
    for _, nid, p in pairs:
        if nid not in out and p not in taken:
            out[nid] = p
            taken.add(p)
    return out


def spread(positions):
    """同じ代表点に重なるとピンを選べないので、円周に並べて離す {id: 位置}。"""
    groups = collections.defaultdict(list)
    for nid, pos in positions.items():
        groups[pos].append(nid)
    out = {}
    for (lat, lon), nids in groups.items():
        for i, nid in enumerate(nids):
            r = SPREAD_RADIUS_M / 111000 if len(nids) > 1 else 0
            a = 2 * math.pi * i / len(nids)
            out[nid] = (lat + r * math.cos(a), lon + r * math.sin(a) / math.cos(math.radians(lat)))
    return out


def assign(rows, geocodes, symbols, pref):
    result, estimated, missing = {}, {}, []
    for r in rows:
        nid = r["njc_id"]
        if is_confirmed(r):
            result[nid] = ((float(r["lat"]), float(r["lon"])), "osm")
            continue
        pos, banchi = geocode_position(r.get("query") or r["address"], geocodes.get(nid), pref)
        if pos is None:
            missing.append(r)
        elif banchi:
            result[nid] = (pos, "address_banchi")
        else:
            estimated[nid] = pos
    snapped = snap(estimated, [p for p, _ in result.values()], symbols)
    result.update({nid: (pos, "gsi_symbol") for nid, pos in snapped.items()})
    left = spread({nid: pos for nid, pos in estimated.items() if nid not in snapped})
    result.update({nid: (pos, "address_oaza") for nid, pos in left.items()})
    return result, missing


def evaluate(rows, geocodes, symbols, pref):
    """正解のある神社を5組に分け、1組ずつ「OSM と一致しなかった」ことにして割り当て直す。"""
    confirmed = [r for r in rows if is_confirmed(r)]
    errors = collections.defaultdict(list)
    for fold in range(5):
        held = {r["njc_id"]: r for r in confirmed[fold::5]}
        trial = [dict(r, method="") if r["njc_id"] in held else r for r in rows]
        result, _ = assign(trial, geocodes, symbols, pref)
        for nid, r in held.items():
            if nid in result:
                pos, source = result[nid]
                errors[source].append(haversine(pos, (float(r["lat"]), float(r["lon"]))))
    for source, ds in sorted(errors.items()):
        within = "  ".join(f"<={m}m {sum(d <= m for d in ds) / len(ds):.0%}" for m in (100, 200, 500))
        print(f"{source:<15}{len(ds):>4}件  中央値 {statistics.median(ds):>4.0f}m  {within}  最大 {max(ds):.0f}m")


def main():
    rows_p, gc_p, sym_p, pref, out_p = sys.argv[1:6]
    with open(rows_p, encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    with open(gc_p, encoding="utf-8") as f:
        geocodes = json.load(f)
    with open(sym_p, encoding="utf-8") as f:
        symbols = SymbolIndex(json.load(f))
    if out_p == "--eval":
        evaluate(rows, geocodes, symbols, pref)
        return
    result, missing = assign(rows, geocodes, symbols, pref)
    with open(out_p, "w", encoding="utf-8", newline="") as f:
        w = csv.writer(f)
        w.writerow(["name", "address", "osm_id", "osm_name", "lat", "lon", "location_source"])
        for r in rows:
            if r["njc_id"] in result:
                (lat, lon), source = result[r["njc_id"]]
                w.writerow([r["name"], r["address"], r["osm_id"] if source == "osm" else "",
                            r["osm_name"] if source == "osm" else "", round(lat, 7), round(lon, 7), source])
    print(dict(collections.Counter(s for _, s in result.values())), "位置なし", len(missing))
    for r in missing[:10]:
        print("  位置なし:", r["name"], r["address"])


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
