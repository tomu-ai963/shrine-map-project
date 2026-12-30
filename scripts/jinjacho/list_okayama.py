"""岡山県神社庁の全件一覧と詳細ページから、名前・住所・座標を取得して njc.csv にする。

使い方: py scripts/jinjacho/list_okayama.py <cache.json> <njc.csv>
        詳細は1社1ページ。cache.json に残し、途中から再開できる。連絡先・由緒・写真は保存しない
"""
import collections
import csv
import html
import json
import pathlib
import re
import sys
import time
import unicodedata
import urllib.request
from concurrent.futures import ThreadPoolExecutor

BASE = "https://www.okayama-jinjacho.or.jp/search/"
UA = "shrine-map-import/0.1"
CELL = r'<div class="shrineList__cell">([^<]*)</div>\s*'
ITEM = re.compile(r'<a\s+class="shrineList__row" href="[^"]*/search/(\d+)/?">\s*' + CELL * 4
                  + r'<div class="shrineList__cell">\s*<span class="item-zip">[^<]*</span>\s*<span class="item-address">([^<]*)</span>')
COORD = re.compile(r"google\.maps\.LatLng\(\s*(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)")

# 座標が住所の大字から5km以上離れている神社（緯度・経度の打ち間違いと見られる）。座標なしとして扱う
WRONG_COORDS = {"17128", "17505", "18350", "18542", "18866", "19032", "19084"}


def get(path):
    for attempt in range(3):
        try:
            time.sleep(0.3)
            req = urllib.request.Request(BASE + path, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=30) as res:
                return res.read().decode("utf-8")
        except OSError as ex:
            print("err", path, ex, flush=True)
            time.sleep(5 * (attempt + 1))
    sys.exit(f"取得できない: {path}")


def text(s):
    return re.sub(r"\s+", " ", html.unescape(s)).strip()


def clean_address(s):
    s = re.sub(r"\s", "", unicodedata.normalize("NFKC", s)).removeprefix("岡山県")
    return re.sub(r"(?<=\d)[ー−‐―](?=\d)", "-", s)


def muni(address):
    m = re.match(r"([^市町村]+?郡.+?[町村]|.+?市)", address)
    return m.group(1) if m else ""


def main():
    cache_p, dst = pathlib.Path(sys.argv[1]), sys.argv[2]
    cache = json.loads(cache_p.read_text(encoding="utf-8")) if cache_p.exists() else {"list": {}, "coord": {}}

    def save():
        cache_p.write_text(json.dumps(cache, ensure_ascii=False), encoding="utf-8")

    if not cache["list"]:
        first = get("list/")
        total = int(re.search(r"(\d+)件の神社が該当", first).group(1))
        pages = max(map(int, re.findall(r"/search/list/page/(\d+)/", first)))
        with ThreadPoolExecutor(3) as pool:
            bodies = [first, *pool.map(lambda p: get(f"list/page/{p}/"), range(2, pages + 1))]
        for body in bodies:
            for sid, *cells in ITEM.findall(body):
                cache["list"][sid] = [text(c) for c in cells]  # 神社コード・名前・カナ・通称・住所
        print("表示", total, "取得", len(cache["list"]), flush=True)
        if len(cache["list"]) != total:
            sys.exit("件数が合わない")
        save()

    def coord(sid):
        m = COORD.search(get(sid))
        cache["coord"][sid] = list(m.groups()) if m else None

    todo = [i for i in cache["list"] if i not in cache["coord"]]
    with ThreadPoolExecutor(3) as pool:
        for i in range(0, len(todo), 60):
            list(pool.map(coord, todo[i:i + 60]))
            save()
            print(len(cache["coord"]), "/", len(cache["list"]), flush=True)

    rows, problems = [], []
    for sid, (code, name, kana, alias, address) in cache["list"].items():
        address = clean_address(address)
        lat, lon = (sid not in WRONG_COORDS and cache["coord"][sid]) or ("", "")
        if not name or not muni(address) or not lat:
            problems.append((sid, code, name, address, lat, lon))
        rows.append([sid, name, kana, address, muni(address), lat, lon, alias])
    with open(dst, "w", encoding="utf-8", newline="") as f:
        w = csv.writer(f)
        w.writerow(["njc_id", "name", "kana", "address", "muni", "site_lat", "site_lon", "alias"])
        w.writerows(rows)
    print("rows", len(rows), "座標なし", sum(r[5] == "" for r in rows), "要確認", len(problems))
    for p in problems:
        print(" ", *p)
    print(collections.Counter(r[4] for r in rows).most_common())


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
