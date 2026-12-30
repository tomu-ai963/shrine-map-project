"""埼玉県神社庁の神社の詳細ページから、名前・住所・座標を取得して njc.csv にする。

使い方: py scripts/jinjacho/list_saitama.py <cache.json> <njc.csv>
        1社1ページ。cache.json に残し、途中から再開できる。連絡先・由緒・写真は保存しない
        市町村ごとの件数を、検索ページに出ている件数と突き合わせて表示する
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

BASE = "https://www.saitama-jinjacho.or.jp/"
UA = "shrine-map-import/0.1"
FIELDS = {
    "code": re.compile(r'<div class="shrine_code">(.*?)</div>'),
    "name": re.compile(r'(?s)<caption id="shrine_name">(.*?)</caption>'),
    "kana": re.compile(r'(?s)<span class="name_kana">(.*?)</span>'),
    "city": re.compile(r'(?s)<span class="address_map">(.*?)</span>'),
    "address": re.compile(r'(?s)<span id="shrine_address">(.*?)</span>'),
    "coord": re.compile(r'<div id="shrine_map" rel="([^"]*)"'),
}


# 社名に、合祀した神社や昔の名前が並んでいるもの
NAMES = {
    "8910": "北野天神社",  # （北野天神社） 物部天神社 国渭地祇神社 天満天神社
    "8949": "八劔神社",  # （旧、高麗川神社）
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


def clean_address(s):
    s = re.sub(r"\s", "", unicodedata.normalize("NFKC", s)).removeprefix("埼玉県")
    return re.sub(r"(?<=\d)[ー−‐―](?=\d)", "-", s)


def muni(address):
    m = re.match(r"((?:[^市町村]+?郡)?[^市]+?[町村]|.+?市)", address)
    return m.group(1) if m else ""


def main():
    cache_p, dst = pathlib.Path(sys.argv[1]), sys.argv[2]
    cache = json.loads(cache_p.read_text(encoding="utf-8")) if cache_p.exists() else {}
    if "cities" not in cache:
        options = re.findall(r"<option[^>]*>\s*([^<(]+?)\s*\((\d+)\)", get("search/"))
        cache = {"cities": {k: int(v) for k, v in options}, "pages": {},
                 "ids": sorted(set(re.findall(r"/shrine/(\d+)/</loc>", get("wp-sitemap-posts-shrine-1.xml"))))}
    ids, pages = cache["ids"], cache["pages"]

    def fetch(sid):
        body = get(f"shrine/{sid}/")
        found = {k: p.search(body) for k, p in FIELDS.items()}
        pages[sid] = {k: m.group(1).strip() if m else "" for k, m in found.items()}

    todo = [i for i in ids if i not in pages]
    with ThreadPoolExecutor(3) as pool:
        for i in range(0, len(todo), 60):
            list(pool.map(fetch, todo[i:i + 60]))
            cache_p.write_text(json.dumps(cache, ensure_ascii=False), encoding="utf-8")
            print(len(pages), "/", len(ids), flush=True)

    rows, problems, seen = [], [], set()
    for sid in ids:
        c = pages[sid]
        name, address = NAMES.get(sid) or text(c["name"]), clean_address(text(c["address"]))
        if not address or (name, address) in seen:  # 中身のないページと、2つのページに載っている同じ神社
            print("除外", sid, name, address)
            continue
        seen.add((name, address))
        m = re.fullmatch(r"\s*(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)\s*", c["coord"])
        lat, lon = m.groups() if m else ("", "")
        if not name or not muni(address) or not m or text(c["city"]) not in address:
            problems.append((sid, c))
        rows.append([sid, name, text(c["kana"]), address, muni(address), lat, lon])
    with open(dst, "w", encoding="utf-8", newline="") as f:
        w = csv.writer(f)
        w.writerow(["njc_id", "name", "kana", "address", "muni", "site_lat", "site_lon"])
        w.writerows(rows)
    print("rows", len(rows), "座標なし", sum(r[5] == "" for r in rows), "要確認", len(problems))
    for p in problems:
        print(" ", *p)
    counts = collections.Counter(text(pages[i]["city"]) for i in ids)
    print("件数の違い（市町村, 検索ページ, 取得）",
          [(k, v, counts[k]) for k, v in cache["cities"].items() if re.search("[市町村]$", k) and v != counts[k]])


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
