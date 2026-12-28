"""長野県神社庁の「神社紹介」（17支部のページ）を取得して njc.csv にする。

使い方: py scripts/jinjacho/list_nagano.py <pagesフォルダ> <njc.csv>
        取得済みのページは取り直さない。支部ごとに、サイトに載っている神社数と突き合わせて表示する
"""
import collections
import csv
import html
import pathlib
import re
import sys
import time
import unicodedata
import urllib.parse
import urllib.request

INDEX = "https://www.nagano-jinjacho.jp/j-syoukai.html"
UA = "shrine-map-import/0.1"
RENAMED = {  # 合併前の町村名と、表記の揺れ
    "東筑摩郡波田町": "松本市波田", "下伊那郡清内路村": "下伊那郡阿智村清内路", "下伊那郡浪合村": "下伊那郡阿智村浪合",
    "天竜村": "天龍村", "下条村": "下條村", "駒ケ根市": "駒ヶ根市",
}
OTHER_PREF = "岐阜県"  # 越県合併した旧山口村の神社。長野県としては登録しない
ZIP = re.compile(r"〒?\s*\d{3}-\d{4}")


def fetch(url, path):
    if not path.exists():
        req = urllib.request.Request(url, headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=30) as res:
            path.write_bytes(res.read())
        time.sleep(1)
    data = path.read_bytes()
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:  # 支部によって文字コードが違う
        return data.decode("cp932")


def text(s):
    return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", s))).strip()


def parse(page):
    """表の行から (神社名, 住所) を取り出す。神社名と郵便番号の間に空のセルが入る行がある。"""
    for tr in re.split(r"(?i)<tr\b[^>]*>", page)[1:]:
        c = [text(x) for x in re.findall(r"(?is)<t[dh][^>]*>(.*?)(?=<t[dh]\b|</t[dh]>|</tr|$)", tr)]
        c = [x for x in c if x]
        if len(c) == 3 and ZIP.fullmatch(unicodedata.normalize("NFKC", c[1])):
            yield c[0], c[2]
        elif len(c) == 2 and (m := re.fullmatch(r"〒\s*\d{3}-\d{4} (.+?)\s*（\d+）", c[1])):
            yield c[0], m.group(1)
        elif len(c) == 2 and re.match(r".{1,5}?[市郡]", c[1]):  # 郵便番号が空の行
            yield c[0], c[1]
        elif len(c) >= 2 and c[0] != "神社名" and "トピックス" not in c:
            print("  読めない行:", c)


def muni(address):
    m = re.match(r"(?:長野県)?([^市]+?郡.+?[町村]|.+?市)", address)
    return m.group(1) if m else ""


def query(address):
    """住所検索に渡す書き方にする。「字〇〇」があったり「番地」が無かったりすると、番地まで当たらない。"""
    a = unicodedata.normalize("NFKC", address).replace("大字", "")
    head = muni(a)
    rest = a[len(head):]
    rest = re.sub(r"^字", "", rest)                    # 大字にあたる部分に「字」が付いている
    rest = re.sub(r"(?<=.)字\D+?(?=\d)", "", rest)     # 大字の後ろの小字
    if re.search(r"丁目|番", rest):
        return head + rest
    if m := re.fullmatch(r"(\D+)(\d+)-(\d+)-(\d+)", rest):
        return f"{head}{m[1]}{m[2]}丁目{m[3]}番{m[4]}号"
    if m := re.fullmatch(r"(\D+)\d{1,2}-\d{3,}", rest):  # 「2-786」は番地と枝番の順が分からないので大字まで
        return head + m[1]
    if m := re.match(r"\D+\d+", rest):                 # 枝番は落とす
        return head + m[0] + "番地"
    return head + rest


def main():
    pages, dst = pathlib.Path(sys.argv[1]), sys.argv[2]
    index = fetch(INDEX, pages / "index.html")
    branches = re.findall(r'(?is)<a[^>]*href="([^"]*/(?:shibu|10daihoku|09minamiazumi)/[^"]+)"[^>]*>(.*?)</a>', index)
    counts = dict(re.findall(r"(\S+?支部)\s*[（(]\s*(\d+)\s*社?\s*[）)]", text(index)))
    rows, seen = [], set()
    for url, label in branches:
        url = urllib.parse.urljoin(INDEX, url)
        if url in seen:
            continue
        seen.add(url)
        got = [(n, a.replace(" ", "")) for n, a in parse(fetch(url, pages / url.rsplit("/", 1)[1]))]
        name = re.search(r"\S+?支部", text(label))
        name = name.group(0) if name else text(label)
        print(name, "取得", len(got), "公称", counts.get(name))
        rows += got
    print("他県のため除外", [r for r in rows if r[1].startswith(OTHER_PREF)])
    rows = [r for r in rows if not r[1].startswith(OTHER_PREF)]
    for old, new in RENAMED.items():
        rows = [(n, a.replace(old, new)) for n, a in rows]
    unique = list(dict.fromkeys(rows))
    with open(dst, "w", encoding="utf-8", newline="") as f:
        w = csv.writer(f)
        w.writerow(["njc_id", "name", "kana", "address", "muni", "query"])
        for i, (n, a) in enumerate(unique, 1):
            w.writerow([i, n, "", a, muni(a), query(a)])
    print("支部", len(seen), "rows", len(rows), "unique", len(unique))
    print("重複", [r for r, k in collections.Counter(rows).items() if k > 1])
    print("市町村が読めない", [r for r in unique if not muni(r[1])])


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
