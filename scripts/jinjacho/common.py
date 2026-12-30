"""神社庁データ取り込みの共通処理（住所の正規化・距離・住所検索結果の判定・記号の検索）。"""
import collections
import math
import re
import unicodedata

OLD = str.maketrans("縣國澤濱邊齋齊龍嶋寶實櫻藏嶽髙冨﨑桒廣圓榮彌壽驛澁瀧淺黑德惠條",
                    "県国沢浜辺斎斉竜島宝実桜蔵岳高富崎桑広円栄弥寿駅渋滝浅黒徳恵条")
KANJI = {c: i for i, c in enumerate("〇一二三四五六七八九")}


def _kan2num(m):
    n = cur = 0
    for ch in m.group(0):
        if ch == "十":
            n += (cur or 1) * 10
            cur = 0
        else:
            cur = KANJI[ch]
    return str(n + cur)


def norm_address(s, pref):
    """都道府県・郡・大字を落とし、丁目などの漢数字を算用数字にそろえる。"""
    s = unicodedata.normalize("NFKC", s or "")
    s = re.sub(r"\s", "", s).translate(OLD).replace("ヶ", "ケ").replace("ッ", "ツ")
    s = s.removeprefix(pref)
    s = re.sub(r"^[^市区町村]{1,6}郡", "", s)
    s = s.replace("大字", "")
    return re.sub(r"[〇一二三四五六七八九十]+(?=(丁目|番町|番|号))", _kan2num, s)


def haversine(a, b):
    r = math.radians
    x = (math.sin(r(b[0] - a[0]) / 2) ** 2
         + math.cos(r(a[0])) * math.cos(r(b[0])) * math.sin(r(b[1] - a[1]) / 2) ** 2)
    return 2 * 6371000 * math.asin(math.sqrt(x))


def geocode_position(address, result, pref):
    """住所検索の先頭結果を (位置, 番地まで一致したか) で返す。結果が無ければ (None, False)。

    API は、番地が見つからないと同じ大字の別の番地を返すことがある
    （例: 甲664番地 → 甲111番地）。返ってきた住所が元の住所の先頭と
    番地まで一致するときだけ、番地一致とみなす。
    """
    if not result:
        return None, False
    lon, lat = result[0]["geometry"]["coordinates"]
    title = norm_address(result[0]["properties"]["title"], pref)
    banchi = bool(re.search(r"\d+番(?!町)", title)) and norm_address(address, pref).startswith(title)
    return (lat, lon), banchi


def fill_site_coords(rows, geocodes, pref):
    """サイトに座標がない神社に、住所検索の位置を入れる。入れた njc_id の集合を返す。"""
    filled = set()
    for r in rows:
        if not r["site_lat"]:
            pos, _ = geocode_position(r["address"], geocodes.get(r["njc_id"]), pref)
            if pos is not None:
                r["site_lat"], r["site_lon"] = pos
                filled.add(r["njc_id"])
    return filled


class SymbolIndex:
    """神社記号の近傍検索（0.01度の格子）。"""

    def __init__(self, tiles):
        self.points = sorted({(round(p[0], 6), round(p[1], 6)) for v in tiles.values() for p in v})
        self.grid = collections.defaultdict(list)
        for p in self.points:
            self.grid[(int(p[0] * 100), int(p[1] * 100))].append(p)

    def near(self, pos, radius):
        ni = int(radius / 1100) + 1
        nj = int(radius / 850) + 1
        ci, cj = int(pos[0] * 100), int(pos[1] * 100)
        found = []
        for i in range(ci - ni, ci + ni + 1):
            for j in range(cj - nj, cj + nj + 1):
                for p in self.grid.get((i, j), ()):
                    d = haversine(pos, p)
                    if d <= radius:
                        found.append((d, p))
        return sorted(found)
