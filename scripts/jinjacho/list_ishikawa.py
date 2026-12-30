"""石川県神社庁の神社の詳細ページから、名前・住所・座標を取得して njc.csv にする。

使い方: py scripts/jinjacho/list_ishikawa.py <cache.json> <njc.csv>
        1社1ページ。cache.json に残し、途中から再開できる。連絡先・由緒・写真は保存しない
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

BASE = "https://www.ishikawa-jinjacho.or.jp/"
UA = "shrine-map-import/0.1"
FIELDS = {
    "title": re.compile(r"(?s)<title>(.*?)</title>"),
    "name": re.compile(r'(?s)<h1 class="title[^"]*"><ruby>(.*?)<rp>'),
    "kana": re.compile(r'(?s)<h1 class="title.*?<rt>(.*?)</rt>'),
    "address": re.compile(r"(?s)<dt>鎮座地</dt>\s*<dd>(.*?)</dd>"),
    "city": re.compile(r'\?taxonomy=\w+"><span>【(.*?)】'),
    "coord": re.compile(r"maps\.google\.co\.jp/maps\?[^\"]*?q=([^&\"]*)"),
}

# サイトで文字が欠けている社名
NAMES = {
    "j0431": "宮村岩部神社",  # 2文字目の後が「?」に化けている。式内社としての表記に合わせる
    "j0856": "兔橋神社",  # 「兔」が独自フォントの外字
}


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
    return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]*>", "", s or ""))).strip()


def muni(address):
    m = re.match(r"([^市]+?郡.+?町|野々市市|.+?市)", address)
    return m.group(1) if m else ""


def main():
    cache_p, dst = pathlib.Path(sys.argv[1]), sys.argv[2]
    cache = json.loads(cache_p.read_text(encoding="utf-8")) if cache_p.exists() else {}
    ids = sorted(set(re.findall(r"/shrine/([^/<]+)/</loc>", get("wp-sitemap-posts-shrine-1.xml"))))

    def fetch(sid):
        body = get(f"shrine/{sid}/")
        found = {k: p.search(body) for k, p in FIELDS.items()}
        cache[sid] = {k: m.group(1).strip() if m else "" for k, m in found.items()}

    todo = [i for i in ids if i not in cache]
    with ThreadPoolExecutor(3) as pool:
        for i in range(0, len(todo), 60):
            list(pool.map(fetch, todo[i:i + 60]))
            cache_p.write_text(json.dumps(cache, ensure_ascii=False), encoding="utf-8")
            print(len(cache), "/", len(ids), flush=True)

    rows, problems = [], []
    for sid in ids:
        c = cache[sid]
        name, address = NAMES.get(sid) or text(c["name"]).removesuffix("（神社本庁包括外）"), re.sub(r"\s", "", text(c["address"])).removeprefix("石川県")
        m = re.fullmatch(r"\s*(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)\s*", c["coord"])
        lat, lon = m.groups() if m else ("", "")
        if not name or not muni(address) or not m or "<" in c["name"] or c["city"] not in address:
            problems.append((sid, c))
        rows.append([sid, name, text(c["kana"]), address, muni(address), lat, lon])
    with open(dst, "w", encoding="utf-8", newline="") as f:
        w = csv.writer(f)
        w.writerow(["njc_id", "name", "kana", "address", "muni", "site_lat", "site_lon"])
        w.writerows(rows)
    print("rows", len(rows), "座標なし", sum(r[5] == "" for r in rows), "要確認", len(problems))
    for p in problems:
        print(" ", *p)
    print(collections.Counter(r[4] for r in rows).most_common())


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
