"""千葉県神社庁の神社検索（神社のひろば）の一覧を取得して njc.csv にする。

使い方: py scripts/jinjacho/list_chiba.py <pagesフォルダ> <njc.csv>
        取得済みのページは取り直さない。電話番号・例祭日・写真は出力しない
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

URL = "https://hiroba.jinja.ne.jp/ycDB/Board.cgi/001/db/ycDB-pc-jinja_list.html"
UA = "shrine-map-import/0.1"
PER_PAGE = 100
ITEM = re.compile(r'(?s)rowspan="3" nowrap>\s*(.*?)<br>\s*<a href="[^"]*search:word=(\d+)\'[^"]*"><b>(.*?)</b></a>'
                  r'\s*</td>.*?colspan="2" nowrap>\s*(.*?)</td>')
OFFICE = "1"  # 千葉県神社庁そのもの
NAMES = {  # 文字が欠けているか、字の説明や別名が付いている社名
    "10101": "夷灊神社",  # 夷F神社。読みは「いしみ」
    "1012": "蘇我比咩神社",  # 蘇我比メ(口編に羊)神社
    "11158": "庤神社",  # (广寺)神社。読みは「もうけ」
    "3061": "意富比神社",  # （船橋大神宮）
}
ADDRESSES = {"11044": "館山市竜岡611番地"}  # 「竜」が欠けている
# 住所が市町村（11160 は合併前の町）までしかなく、OSM にも決め手がないので位置を決められない
NO_PLACE = {"3013", "3025", "3038", "3047", "3194", "3370", "3371", "11160"}
RENAMED = {  # 合併などの前の町村名
    "山武郡大網白里町": "大網白里市", "印旛郡印旛村": "印西市", "印旛郡本埜村": "印西市", "香取郡干潟町": "旭市",
}

QUERIES = {  # 住所検索にだけ使う読み替え。一覧の誤字か、住所検索と書き方が違う大字
    "千倉町平館": "千倉町平舘", "八千代市南村上": "八千代市村上南", "澗井戸": "潤井戸", "櫃挾": "櫃狭",
    "市原市薮": "市原市藪", "市原市田渕": "市原市田淵", "船橋市印西": "船橋市印内", "船橋市車方": "船橋市車方町",
    "八木ケ谷": "八木が谷", "船橋市小野田": "船橋市小野田町", "篠篭田": "篠籠田", "親の井": "親野井",
    "鷺野谷": "鷲野谷", "山ノ作": "山之作", "弥勤町": "弥勒町", "上岩崎": "上岩橋", "栄町長門屋": "栄町長門谷",
    "二ノ袋": "二之袋", "一ノ袋": "一之袋", "山武市芝原": "山武市柴原", "山武市北横田": "山武市横田",
    "香取市中州": "香取市中洲", "神崎町神宿": "神崎町神崎神宿", "掘篭": "堀籠", "掘籠": "堀籠",
    "一之分目": "一ノ分目", "三之分目": "三ノ分目", "多古町檜木": "多古町桧木", "銚子市諸持": "銚子市諸持町",
    "銚子市高田": "銚子市高田町", "銚子市三門": "銚子市三門町", "旭市2ノ": "旭市ニ", "旭市イの": "旭市イ",
    "望蛇": "望陀", "賀恵淵": "賀恵渕", "袖ケ浦市三作": "袖ケ浦市三ツ作", "滝ノ口": "滝の口",
    "長生村戌": "長生村戊", "長生村字若宮": "長生村",
}


def fetch(page, path):
    if not path.exists():
        data = urllib.parse.urlencode({
            "mode:search": 1, "search:method": "group", "s:j_ADDR_PREF:fb:1:ADDR:and": "千葉県",
            "s:j_ADDR_1:like:1:ADDR:and": "", "view:sort": "jinja_id", "view:term": PER_PAGE, "view:page": page,
        }, encoding="euc_jp").encode()
        with urllib.request.urlopen(urllib.request.Request(URL, data=data, headers={"User-Agent": UA}), timeout=60) as res:
            path.write_bytes(res.read())
        time.sleep(0.5)
    return path.read_bytes().decode("euc_jp")


def text(s):
    return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]*>", "", s))).strip()


def clean_address(sid, s):
    s = re.sub(r"\s", "", unicodedata.normalize("NFKC", text(s))).removeprefix("千葉県")
    for old, new in RENAMED.items():
        s = s.replace(old, new)
    s = re.sub(r"^(.+市).+郡\1", r"\1", s)  # 「木更津市君津郡木更津市牛袋」
    return ADDRESSES.get(sid, s)


def query(address):
    for old, new in QUERIES.items():
        address = address.replace(old, new)
    return re.sub(r"長生村([甲乙丙丁戊])", r"長生村一松\1", address)


def muni(address):
    m = re.match(r"([^市町村]+?郡.+?[町村]|四街道市|.+?市)", address)
    return m.group(1) if m else ""


def main():
    pages, dst = pathlib.Path(sys.argv[1]), sys.argv[2]
    pages.mkdir(parents=True, exist_ok=True)
    found, page, total = {}, 1, None
    while total is None or len(found) < total:
        body = fetch(page, pages / f"{page:03}.html")
        total = int(re.search(r"<b>(\d+)</b></font>\s*<font[^>]*>社の神社が", body).group(1))
        before = len(found)
        found.update({sid: (kana, name, address) for kana, sid, name, address in ITEM.findall(body)})
        if len(found) == before:
            sys.exit(f"件数が合わない: 表示 {total} / 取得 {len(found)}")
        page += 1
    rows = []
    for sid, (kana, name, address) in found.items():
        if sid != OFFICE and sid not in NO_PLACE:
            address = clean_address(sid, address)
            rows.append([sid, NAMES.get(sid) or text(name), text(kana), address, muni(address), "", "", query(address)])
    with open(dst, "w", encoding="utf-8", newline="") as f:
        w = csv.writer(f)
        w.writerow(["njc_id", "name", "kana", "address", "muni", "site_lat", "site_lon", "query"])
        w.writerows(rows)
    print("表示", total, "取得", len(found), "rows", len(rows))
    print("市町村が読めない", [r[:4] for r in rows if not r[4]], "住所が市町村だけ", sum(r[3] == r[4] for r in rows))
    print(collections.Counter(r[4] for r in rows).most_common())


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
