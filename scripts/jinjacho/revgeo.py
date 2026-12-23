import sys, json, time, urllib.request, pathlib
src, cache_p = sys.argv[1], pathlib.Path(sys.argv[2])
cache = json.loads(cache_p.read_text(encoding="utf-8")) if cache_p.exists() else {}
seen = set(); todo = []
for e in json.load(open(src, encoding="utf-8"))["elements"]:
    if e["type"] == "area": continue
    k = e["type"][0] + str(e["id"])
    if k in seen or k in cache or not e.get("tags", {}).get("name"): continue
    seen.add(k)
    todo.append((k, e.get("lat", e.get("center", {}).get("lat")), e.get("lon", e.get("center", {}).get("lon"))))
print("todo", len(todo), flush=True)
for i, (k, lat, lon) in enumerate(todo, 1):
    url = f"https://mreversegeocoder.gsi.go.jp/reverse-geocoder/LonLatToAddress?lat={lat}&lon={lon}"
    for attempt in range(3):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "shrine-map-research/0.1"}), timeout=20) as r:
                cache[k] = json.loads(r.read().decode("utf-8")).get("results"); break
        except Exception as ex:
            print("err", k, ex, flush=True); time.sleep(5 * (attempt + 1))
    if i % 50 == 0:
        cache_p.write_text(json.dumps(cache, ensure_ascii=False), encoding="utf-8"); print(i, flush=True)
    time.sleep(1)
cache_p.write_text(json.dumps(cache, ensure_ascii=False), encoding="utf-8")
print("done", len(cache))
