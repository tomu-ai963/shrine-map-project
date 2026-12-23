import sys, re, csv, html, pathlib, collections
src = pathlib.Path(sys.argv[1]); dst = sys.argv[2]
rx = re.compile(r'<dd class="name">(.*?)</dd>.*?<dd class="furigana">(.*?)</dd>.*?<dd class="place">(.*?)<span', re.S)
rows = []
for f in sorted(src.glob("p*.html")):
    for n, k, a in rx.findall(f.read_text(encoding="utf-8")):
        rows.append([html.unescape(re.sub(r"<[^>]+>", "", x)).strip() for x in (n, k, a)])  # 名前がリンクの行がある
def muni(a):
    m = re.match(r'^(?:新潟県)?(新潟市|.+?郡.+?[町村]|.+?市)', a)
    return m.group(1) if m else ""
with open(dst, "w", encoding="utf-8", newline="") as fp:
    w = csv.writer(fp); w.writerow(["njc_id","name","kana","address","muni"])
    for i, (n, k, a) in enumerate(rows, 1):
        w.writerow([i, n, k, a, muni(a)])
print("rows", len(rows), "unique(name,address)", len({(r[0], r[2]) for r in rows}))
c = collections.Counter(muni(r[2]) for r in rows)
print("munis", len(c)); print(c.most_common(50))
print("no-muni sample", [r[2] for r in rows if not muni(r[2])][:5])
