"""神社庁の住所を地理院の住所検索 API で座標にする（全件。途中から再開できる）。

使い方: py scripts/jinjacho/geocode.py <njc.csv> <geocode_cache.json> <都道府県名>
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

API = "https://msearch.gsi.go.jp/address-search/AddressSearch?q="
UA = "shrine-map-import/0.1"

src, cache_p, pref = sys.argv[1], pathlib.Path(sys.argv[2]), sys.argv[3]
cache = json.loads(cache_p.read_text(encoding="utf-8")) if cache_p.exists() else {}


def save():
    tmp = cache_p.with_suffix(".tmp")
    tmp.write_text(json.dumps(cache, ensure_ascii=False), encoding="utf-8")
    tmp.replace(cache_p)


with open(src, encoding="utf-8") as f:
    todo = [r for r in csv.DictReader(f) if r["njc_id"] not in cache]
print("todo", len(todo), flush=True)
lock = threading.Lock()
done = failed = 0


def lookup(r):
    global done, failed
    q = r["address"] if r["address"].startswith(pref) else pref + r["address"]
    req = urllib.request.Request(API + urllib.parse.quote(q), headers={"User-Agent": UA})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=20) as res:
                found = json.loads(res.read().decode("utf-8"))
            break
        except Exception as ex:
            print("err", r["njc_id"], ex, flush=True)
            time.sleep(5 * (attempt + 1))
    else:
        found = None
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


with ThreadPoolExecutor(2) as pool:  # 相手は公共の API なので、これ以上増やさない
    list(pool.map(lookup, todo))
save()
print("done", len(cache), "failed", failed)
