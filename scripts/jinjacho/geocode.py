"""神社庁の住所を地理院の住所検索 API で座標にする（途中から再開できる）。

サイトの座標 (site_lat) がある神社は調べない（--all を付けると全社を調べる）。

使い方: py scripts/jinjacho/geocode.py [--all] <njc.csv> <geocode_cache.json> <都道府県名>
"""
import csv
import json
import threading
from concurrent.futures import ThreadPoolExecutor
import pathlib
import sys
import time
import urllib.parse
import urllib.request

from common import norm_address

API = "https://msearch.gsi.go.jp/address-search/AddressSearch?q="
UA = "shrine-map-import/0.1"

args = [a for a in sys.argv[1:] if a != "--all"]
src, cache_p, pref = args[0], pathlib.Path(args[1]), args[2]
cache = json.loads(cache_p.read_text(encoding="utf-8")) if cache_p.exists() else {}


def save():
    tmp = cache_p.with_suffix(".tmp")
    tmp.write_text(json.dumps(cache, ensure_ascii=False), encoding="utf-8")
    tmp.replace(cache_p)


with open(src, encoding="utf-8") as f:
    todo = [r for r in csv.DictReader(f) if r["njc_id"] not in cache and ("--all" in sys.argv or not r.get("site_lat"))]
print("todo", len(todo), flush=True)
lock = threading.Lock()
done = failed = 0


def matches(address, found):
    """先頭結果が、元の住所の先頭と（大字までは）一致しているか。"""
    title = norm_address(found[0]["properties"]["title"], pref) if found else ""
    return bool(title) and norm_address(address, pref).startswith(title)


def lookup(r):
    global done, failed
    address = r.get("query") or r["address"]
    q = address if address.startswith(pref) else pref + address
    found = search(r, q)
    # 「高崎市吉井町大字矢田」が「吉井町大沢」になるなど、「大字」があると別の大字を返すことがある
    if found is not None and "大字" in q and not matches(address, found):
        time.sleep(0.7)
        retry = search(r, q.replace("大字", ""))
        if retry and matches(address, retry):
            found = retry
    with lock:
        done += 1
        if found is None:
            failed += 1
        else:
            cache[r["njc_id"]] = found
        if done % 100 == 0:
            save()
        if done % 500 == 0:
            print(done, flush=True)
    time.sleep(0.7)


def search(r, q):
    req = urllib.request.Request(API + urllib.parse.quote(q), headers={"User-Agent": UA})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=20) as res:
                return json.loads(res.read().decode("utf-8"))
        except Exception as ex:
            print("err", r["njc_id"], ex, flush=True)
            time.sleep(5 * (attempt + 1))
    return None


with ThreadPoolExecutor(2) as pool:  # 相手は公共の API なので、これ以上増やさない
    list(pool.map(lookup, todo))
save()
print("done", len(cache), "failed", failed)
