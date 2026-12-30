"""静岡県神社庁の市町別の一覧と詳細ページから、名前・住所・座標を取得して njc.csv にする。

使い方: py scripts/jinjacho/list_shizuoka.py <cache.json> <njc.csv>
        詳細は1社1ページ。cache.json に残し、途中から再開できる。由緒・写真は保存しない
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

BASE = "http://www.shizuoka-jinjacho.or.jp/shokai/"  # https は証明書が正しくなく、サイト内のリンクも http
UA = "shrine-map-import/0.1"
PER_PAGE = 50
ITEM = re.compile(r'(?s)<td><a href="\./jinja\.php\?id=(\d+)">(.*?)</a></td>\s*<td>(.*?)</td>\s*<td>(.*?)</td>')
COORD = re.compile(r"google\.maps\.LatLng\(\s*(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)")

# サイトで文字が欠けているか、字の説明や別名が付いている社名
NAMES = {
    "4401051": "波布比咩命神社",  # 「咩」が「?」に化けている。読みは「はぶひめのみこと」
    "4401179": "哆胡神社",  # (口へんに多〉胡神社
    "4405008": "薩埵神社",  # 薩☆土垂☆神社
    "4408148": "谺石神社",  # 「谺」の次に谷へんに令 (U+2C932) の字が入る。表示できない端末が多いので省く
    "4411001": "矢奈比賣神社",  # （見付天神）
    "4412040": "八楃神社",  # 八(木へんに屋〉神社
}
ADDRESSES = {"静岡市駿河区字津ノ谷651": "静岡市駿河区宇津ノ谷651"}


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
    """半角カナ（ﾉ・ﾂ・ｴ）を全角に、番地の間の長音記号などをハイフンにそろえる。"""
    s = re.sub(r"\s", "", unicodedata.normalize("NFKC", s)).removeprefix("静岡県")
    s = re.sub(r"(?<=\d)[ー−](?=\d)", "-", s)
    return ADDRESSES.get(s, s)


def muni(address):
    m = re.match(r"([^市]+?郡.+?町|.+?市)", address)
    return m.group(1) if m else ""


def main():
    cache_p, dst = pathlib.Path(sys.argv[1]), sys.argv[2]
    cache = json.loads(cache_p.read_text(encoding="utf-8")) if cache_p.exists() else {"list": {}, "coord": {}}

    def save():
        cache_p.write_text(json.dumps(cache, ensure_ascii=False), encoding="utf-8")

    if not cache["list"]:
        cities = set()
        for area in range(1, 7):
            cities |= set(map(int, re.findall(r"search\.php\?mode=city&(?:amp;)?city=(\d+)", get(f"area.php?area={area}"))))
        for city in sorted(cities):
            page, before = 1, len(cache["list"])
            while True:
                items = ITEM.findall(get(f"search.php?mode=city&city={city}&p={page}"))
                for sid, *rest in items:
                    cache["list"][sid] = [text(v) for v in rest] + [city]
                if len(items) < PER_PAGE:
                    break
                page += 1
            print("city", city, len(cache["list"]) - before, flush=True)
        save()

    def coord(sid):
        m = COORD.search(get(f"jinja.php?id={sid}"))
        cache["coord"][sid] = list(m.groups()) if m else None

    todo = [i for i in cache["list"] if i not in cache["coord"]]
    with ThreadPoolExecutor(3) as pool:
        for i in range(0, len(todo), 60):
            list(pool.map(coord, todo[i:i + 60]))
            save()
            print(len(cache["coord"]), "/", len(cache["list"]), flush=True)

    rows, problems, seen = [], [], set()
    for sid, (name, kana, address, city) in cache["list"].items():
        name, address = NAMES.get(sid, name), clean_address(address)
        if (name, address) in seen:  # 同じ神社が2つの番号で載っている
            print("重複を除外", sid, name, address)
            continue
        seen.add((name, address))
        lat, lon = cache["coord"][sid] or ("", "")
        if not name or not muni(address) or not lat:
            problems.append((sid, name, address, city, lat, lon))
        rows.append([sid, name, kana, address, muni(address), lat, lon])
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
