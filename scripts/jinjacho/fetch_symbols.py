"""大字までしか決まらない神社の周りの、地理院ベクトルタイル（z15）から神社記号を集める。

使い方: py scripts/jinjacho/fetch_symbols.py <matched.csv> <geocode_cache.json> <symbols.json> <都道府県名>
        サイトに座標がある県: py scripts/jinjacho/fetch_symbols.py --site <njc.csv> <symbols.json> [<geocode_cache.json> <都道府県名>]
        サイトの座標と住所検索の両方の周り: py scripts/jinjacho/fetch_symbols.py --mixed <njc.csv> <symbols.json> <geocode_cache.json>
"""
import csv
import json
from concurrent.futures import ThreadPoolExecutor
import math
import pathlib
import sys
import time
import urllib.error
import urllib.request

import mvt
from assign_positions import SNAP_RADIUS_M, is_confirmed
from common import fill_site_coords, geocode_position

Z = 15  # z14 は記号が間引かれている
SHRINE_SYMBOL = 3231
SITE_RADIUS_M = 300  # サイトの座標の裏付けに使う範囲（assign_site_coords.py）
URL = "https://cyberjapandata.gsi.go.jp/xyz/experimental_bvmap/{z}/{x}/{y}.pbf"


def oaza_positions(rows_p, gc_p, pref):
    gc = json.loads(pathlib.Path(gc_p).read_text(encoding="utf-8"))
    with open(rows_p, encoding="utf-8") as f:
        for r in csv.DictReader(f):
            pos, banchi = geocode_position(r.get("query") or r["address"], gc.get(r["njc_id"]), pref)
            if pos is not None and not banchi and not is_confirmed(r):
                yield pos


def site_positions(rows_p, gc_p=None, pref=None):
    with open(rows_p, encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    if gc_p:
        fill_site_coords(rows, json.loads(pathlib.Path(gc_p).read_text(encoding="utf-8")), pref)
    for r in rows:
        if r["site_lat"]:
            yield float(r["site_lat"]), float(r["site_lon"])


def mixed_positions(rows_p, gc_p):
    yield from site_positions(rows_p)
    for found in json.loads(pathlib.Path(gc_p).read_text(encoding="utf-8")).values():
        if found:
            lon, lat = found[0]["geometry"]["coordinates"]
            yield lat, lon


def main():
    if sys.argv[1] == "--site":
        out_p, radius, positions = pathlib.Path(sys.argv[3]), SITE_RADIUS_M, site_positions(sys.argv[2], *sys.argv[4:6])
    elif sys.argv[1] == "--mixed":
        out_p, radius, positions = pathlib.Path(sys.argv[3]), SITE_RADIUS_M, mixed_positions(sys.argv[2], sys.argv[4])
    else:
        out_p, radius, positions = pathlib.Path(sys.argv[3]), SNAP_RADIUS_M, oaza_positions(*sys.argv[1:3], sys.argv[4])
    cache = json.loads(out_p.read_text(encoding="utf-8")) if out_p.exists() else {}
    tiles = set()
    for pos in positions:
        dlat = radius / 111000
        dlon = dlat / math.cos(math.radians(pos[0]))
        x0, y0 = mvt.tile_of(pos[0] + dlat, pos[1] - dlon, Z)
        x1, y1 = mvt.tile_of(pos[0] - dlat, pos[1] + dlon, Z)
        tiles |= {(x, y) for x in range(x0, x1 + 1) for y in range(y0, y1 + 1)}
    todo = sorted(t for t in tiles if f"{t[0]}/{t[1]}" not in cache)
    print("tiles", len(tiles), "todo", len(todo), flush=True)

    def save():
        tmp = out_p.with_suffix(".tmp")
        tmp.write_text(json.dumps(cache), encoding="utf-8")
        tmp.replace(out_p)

    def fetch(tile):
        x, y = tile
        req = urllib.request.Request(URL.format(z=Z, x=x, y=y), headers={"User-Agent": "shrine-map-import/0.1"})
        for attempt in range(3):
            try:
                with urllib.request.urlopen(req, timeout=30) as res:
                    data = res.read()
                return tile, [[lat, lon] for layer, props, lat, lon in mvt.decode_points(data, Z, x, y)
                          if layer == "symbol" and props.get("ftCode") == SHRINE_SYMBOL]
            except urllib.error.HTTPError as e:
                if e.code == 404:  # 海上など、タイルが無い場所
                    return tile, []
                print("err", x, y, e, flush=True)
            except Exception as e:
                print("err", x, y, e, flush=True)
            time.sleep(5 * (attempt + 1))
        return tile, None

    failed = 0
    with ThreadPoolExecutor(4) as pool:
        for i, ((x, y), points) in enumerate(pool.map(fetch, todo), 1):
            if points is None:
                failed += 1
            else:
                cache[f"{x}/{y}"] = points
            if i % 500 == 0:
                save()
                print(i, flush=True)
    save()
    print("done", len(cache), "failed", failed, "symbols", sum(len(v) for v in cache.values()))


if __name__ == "__main__":
    main()
