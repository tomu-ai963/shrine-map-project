"""群馬県神社庁の「県内神社紹介」（1ページに全件）を取得して njc.csv にする。

使い方: py scripts/jinjacho/list_gunma.py <page.html> <njc.csv>
        page.html が無ければ取得して保存する。連絡先（電話番号）は出力しない
"""
import collections
import csv
import html
import pathlib
import re
import sys
import unicodedata
import urllib.request

URL = "https://www.gunma-jinjacho.jp/jinja/"
UA = "shrine-map-import/0.1"
MERGED = {"吾妻郡六合村": "吾妻郡中之条町"}  # 一覧に残っている合併前の町村名


def cells(tr):
    found = re.findall(r"(?is)<t[dh][^>]*>(.*?)</t[dh]>", tr)
    return [re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", c))).strip() for c in found]


def muni(address):
    # 「玉村町」は町名に「村」を含むので先に見る
    m = re.match(r"(?:群馬県)?([^市]+?郡(?:玉村町|.+?[町村])|.+?市)", address)
    return m.group(1) if m else ""


def main():
    page, dst = pathlib.Path(sys.argv[1]), sys.argv[2]
    if not page.exists():
        req = urllib.request.Request(URL, headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=30) as res:
            page.write_bytes(res.read())
    rows, skipped = [], []
    for tr in re.findall(r"(?is)<tr[^>]*>(.*?)</tr>", page.read_text(encoding="utf-8")):
        c = cells(tr)
        if len(c) < 3 or c[0] == "神社名":
            continue
        name, kana, address = c[0], unicodedata.normalize("NFKC", c[1]), c[2].replace(" ", "")
        for old, new in MERGED.items():
            address = address.replace(old, new)
        (rows if name and muni(address) else skipped).append((name, kana, address))
    unique = list(dict.fromkeys(rows))
    with open(dst, "w", encoding="utf-8", newline="") as f:
        w = csv.writer(f)
        w.writerow(["njc_id", "name", "kana", "address", "muni"])
        for i, (n, k, a) in enumerate(unique, 1):
            w.writerow([i, n, k, a, muni(a)])
    print("rows", len(rows), "unique", len(unique), "市町村が読めず除外", skipped)
    print(collections.Counter(muni(a) for _, _, a in unique).most_common())


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
