"""宮城県神社庁の神社検索から、一覧と詳細ページの座標を取得して njc.csv にする。

使い方: py scripts/jinjacho/list_miyagi.py <cache.json> <njc.csv>
        詳細は1社1ページ。cache.json に残し、途中から再開できる。連絡先は出力しない
"""
import collections
import csv
import html
import json
import pathlib
import re
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor

BASE = "https://miyagi-jinjacho.or.jp/jinja-search/"
UA = "shrine-map-import/0.1"
PER_PAGE = 50
ITEM = re.compile(r'(?s)href="detail\.php\?code=(\w+)[^"]*">\s*(.*?)\s*</a>.*?\[鎮座地\]\s*(.*?)</div>')
COORD = re.compile(r"maps\.google\.co\.jp/maps\?[^\"]*?q=(-?[\d.]+),(-?[\d.]+)")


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


def muni(address):
    m = re.match(r"(仙台市.+?区|[^市]+?郡.+?[町村]|.+?市)", address)
    return m.group(1) if m else ""


def main():
    cache_p, dst = pathlib.Path(sys.argv[1]), sys.argv[2]
    cache = json.loads(cache_p.read_text(encoding="utf-8")) if cache_p.exists() else {"list": {}, "coord": {}}
    if not cache["list"]:
        total, page = None, 0
        while total is None or page * PER_PAGE < total:
            body = get(f"list.php?chinzachi=&jinja_name=&jinja_kana=&page={page}&per_page={PER_PAGE}")
            total = int(re.search(r"(\d+)件\s*見つかり", body).group(1))
            for code, name, address in ITEM.findall(body):
                cache["list"][code] = [html.unescape(name), html.unescape(address)]
            page += 1
        if len(cache["list"]) != total:
            sys.exit(f"件数が合わない: 表示 {total} / 取得 {len(cache['list'])}")

    def coord(code):
        m = COORD.search(get(f"detail.php?code={code}"))
        cache["coord"][code] = [float(m.group(1)), float(m.group(2))] if m else None

    todo = [c for c in cache["list"] if c not in cache["coord"]]
    with ThreadPoolExecutor(3) as pool:
        for i in range(0, len(todo), 60):
            list(pool.map(coord, todo[i:i + 60]))
            cache_p.write_text(json.dumps(cache, ensure_ascii=False), encoding="utf-8")
            print(len(cache["coord"]), "/", len(cache["list"]), flush=True)

    rows, skipped = [], []
    for code, (label, address) in cache["list"].items():
        m = re.match(r"(.+?)（([^（）]*)）$", re.sub(r"\s+", " ", label))
        name, kana = m.groups() if m else (label, "")
        address = re.sub(r"\s", "", address).removeprefix("（里宮）").removeprefix("宮城県")
        lat, lon = cache["coord"][code] or ("", "")
        (rows if muni(address) else skipped).append([code, name, kana, address, muni(address), lat, lon])
    with open(dst, "w", encoding="utf-8", newline="") as f:
        w = csv.writer(f)
        w.writerow(["njc_id", "name", "kana", "address", "muni", "site_lat", "site_lon"])
        w.writerows(rows)
    print("rows", len(rows), "座標なし", sum(r[5] == "" for r in rows), "市町村が読めず除外", skipped)
    print(collections.Counter(r[4] for r in rows).most_common())


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
