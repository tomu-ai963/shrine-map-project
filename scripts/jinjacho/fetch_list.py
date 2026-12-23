import sys, time, urllib.request, pathlib
out = pathlib.Path(sys.argv[1])
UA = "Mozilla/5.0 (shrine-map research; low-rate)"
for page in range(1, 48):
    p = out / f"p{page:02d}.html"
    if p.exists() and p.stat().st_size > 5000:
        continue
    url = f"https://niigata-jinjacho.jp/shrine_niigata/search.php?area=&keyword=&page={page}&num=100"
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=30) as r:
        p.write_bytes(r.read())
    print(page, p.stat().st_size, flush=True)
    time.sleep(3)
