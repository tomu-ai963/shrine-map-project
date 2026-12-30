"""サイトに座標がある県の神社に、位置とその出どころ（location_source）を割り当てる。

  osm          同じ名前の OSM の神社が近くにある。OSM の座標
  site_symbol  サイトの座標から60m以内に神社記号（地理院地図）がある。サイトの座標
  gsi_symbol   推定。300m以内の神社記号に寄せた
  site         推定。近くに記号がなく、サイトの座標のまま
  address_oaza 推定。サイトに座標がなく、住所検索の位置のまま

複数の神社に同じ座標が付いているときは、どれかが誤りなので site_symbol にしない。

チェックインできるのは osm と site_symbol（src/common.js の CHECKIN_LOCATION_SOURCES）。

使い方: py scripts/jinjacho/assign_site_coords.py <njc.csv> <osm.json> <symbols.json> <out.csv> [<geocode_cache.json> <都道府県名>]
        out.csv の代わりに --eval を渡すと、OSM を正解として誤差を測る
        （正解の選び方は eval_site_coords.py。OSM との照合は使わずに割り当て直す）
"""
import collections
import csv
import json
import statistics
import sys

from assign_positions import snap, spread
from common import SymbolIndex, fill_site_coords, haversine
from eval_site_coords import load_osm, norm_name, short_muni, truth_pairs
from fetch_symbols import SITE_RADIUS_M

CONFIRM_RADIUS_M = 60  # 記号がこの距離にあれば、サイトの座標を確かな位置とみなす
SAME_NAME_M = 300      # 同じ名前ならこの距離までは同じ神社
UNIQUE_NAME_M = 1000   # 市町村の中で互いに1社だけの名前なら、この距離まで
SIMILAR_NAME_M = 100   # 「八幡神社」と「八幡宮」のように社号だけ違うもの

# 名前や OSM の分類が違うため自動では対応しないが、同じ神社と確かめて、登録済みの id を引き継ぐもの
MANUAL = {
    ("東照宮", "仙台市青葉区東照宮1-6-1"): ("w227338420", "仙台東照宮", (38.2802178, 140.8851128)),
    ("山神社", "栗原市栗駒桜田山神下106"): ("n9772115364", "櫻田山神社", (38.7958176, 140.9848698)),
    # OSM では寺院に分類されている
    ("上山八幡宮", "本吉郡南三陸町志津川字上の山27-2"): ("w481540289", "上山八幡宮", (38.6797672, 141.4494705)),
    # 石川県。OSM では「菅生磯部神社」「美麻奈比古・白山神社」「広江八幡神社」
    ("菅生石部神社", "加賀市大聖寺敷地町ル乙81"): ("w589713857", "菅生石部神社", (36.3129864, 136.320836)),
    ("美麻奈比古神社", "鳳珠郡穴水町川島ホ-23-1、2"): ("n12548039373", "美麻奈比古神社", (37.2371014, 136.9030147)),
    ("八幡神社", "輪島市町野町広江30－17"): ("n11486054246", "八幡神社", (37.4278058, 137.08991)),
    # 静岡県。社名の表記が違うか、一覧から求めた位置が離れている
    ("劒刀石床別命神社", "三島市谷田293"): ("n11014938543", "劔刀石床別命神社", (35.1130085, 138.9337133)),
    ("秋葉山本宮秋葉神社", "浜松市天竜区春野町領家841"): ("n12580529291", "秋葉山本宮秋葉神社上社", (34.9811091, 137.8656319)),
    ("冨士浅間神社", "駿東郡小山町須走126"): ("n4452437491", "東口本宮冨士浅間神社", (35.362946, 138.8638294)),
    ("浅間神社", "裾野市須山722"): ("n5278804931", "須山浅間神社", (35.2545395, 138.8489577)),
    ("八幡神社", "賀茂郡東伊豆町稲取1183-1"): ("n6191500997", "八幡神社", (34.7695993, 139.045277)),
    ("伊古奈比咩命神社", "下田市白浜2740"): ("w1516191786", "伊古奈比咩命神社", (34.6936336, 138.9730764)),
    ("来宮神社", "熱海市西山町43-1"): ("w377806606", "來宮神社", (35.1002237, 139.067798)),
    ("石室神社", "賀茂郡南伊豆町石廊崎125"): ("w566151762", "石室神社", (34.6022957, 138.8457077)),
    # 埼玉県。OSM では社名の前に地名が付くなど、表記が違う
    ("氷川神社", "川口市朝日1-3-15"): ("n1986134237", "朝日 氷川神社", (35.8101493, 139.7315799)),
    ("寳登山神社", "長瀞町長瀞1828"): ("n2507884961", "寶登山神社", (36.0932559, 139.1030646)),
    ("香取神社", "三郷市三郷3-14-4"): ("n5886799295", "大広戸香取神社", (35.8459715, 139.8816438)),
    ("神明社", "所沢市宮本町1-2-4"): ("w319062334", "所澤神明社", (35.7941698, 139.4633727)),
    # 千葉県。一覧の住所が市までしかない。市の中で、一覧にも OSM にもこの名前は1社だけ
    ("葛飾八幡宮", "市川市"): ("n1537815664", "葛飾八幡宮", (35.7241603, 139.9310898)),
    ("葛飾神社", "船橋市"): ("w398939674", "葛飾神社", (35.7107574, 139.956845)),
    ("浅間神社", "船橋市"): ("w403302517", "浅間神社", (35.7079151, 139.9674518)),
    ("妙見神社", "船橋市"): ("n4524951032", "妙見神社", (35.7163784, 139.9578701)),
    ("御産宮", "銚子市"): ("n7370234758", "御産宮", (35.8028638, 140.716222)),
    ("浅間神社", "千葉市稲毛区稲毛一丁目15番10号"): ("n1554934358", "稲毛浅間神社", (35.6365088, 140.0822689)),
    ("八坂神社", "松戸市金ケ作32番地"): ("w132693765", "八坂神社", (35.7931944, 139.9370452)),
    ("稲荷神社", "船橋市三咲9-2-23"): ("w428908110", "三咲稲荷神社", (35.7552438, 140.0415524)),
    ("八坂神社", "習志野市津田沼一丁目4番13号"): ("w516660007", "八坂神社", (35.6890371, 140.0241998)),
    ("八街神社", "八街市八街へ217番地"): ("w1165942265", "八街神社", (35.6369735, 140.3191689)),
    ("夷灊神社", "夷隅郡大多喜町新丁63番地1・2"): ("w734114707", "夷隅神社", (35.2826778, 140.2460309)),
    # 岡山県
    ("和氣神社", "和気郡和気町藤野1385"): ("w429989853", "和気神社", (34.8203707, 134.1756265)),
    ("熊野神社", "倉敷市林684"): ("w601750863", "日本第一熊野神社", (34.5400293, 133.8197295)),
}

# 名前は合うが、逆引きした大字が違い、同じ神社と確かめられない OSM の神社
DOUBTFUL = {
    "n2399124004", "n9603377928", "w439371236", "n2106721499",  # 静岡県
    "n13120542501",  # 岡山県
    "w1190027105", "w1273335707", "w1153122701", "n4391780878",  # 千葉県
}


def core(s):
    for suffix in ("大神宮", "神社", "大社", "神宮", "社", "宮"):
        if s.endswith(suffix) and len(s) > len(suffix):
            return s.removesuffix(suffix)
    return s


def site_pos(r):
    return float(r["site_lat"]), float(r["site_lon"])


def match_osm(rows, osm):
    """{njc_id: OSM の神社}。近い組から1対1で決める。"""
    unique = {(r["njc_id"], o["id"]) for _, r, o in truth_pairs(rows, osm)}
    out, manual_ids = {}, set()
    for r in rows:
        if (r["name"], r["address"]) in MANUAL:
            oid, name, pos = MANUAL[(r["name"], r["address"])]
            out[r["njc_id"]] = {"id": oid, "name": name, "pos": pos}
            manual_ids.add(oid)
    osm = [o for o in osm if o["id"] not in manual_ids | DOUBTFUL]
    pairs = []
    for i, r in enumerate(rows):
        name, pos = norm_name(r["name"]), site_pos(r)
        for j, o in enumerate(osm):
            if abs(o["pos"][0] - pos[0]) > 0.01:
                continue
            d = haversine(pos, o["pos"])
            same = name in o["names"]
            if (same and d <= SAME_NAME_M
                    or (r["njc_id"], o["id"]) in unique and d <= UNIQUE_NAME_M
                    or core(name) in {core(n) for n in o["names"]} and d <= SIMILAR_NAME_M):
                pairs.append((not same, d, i, j))
    used = set()
    for _, _, i, j in sorted(pairs):
        if rows[i]["njc_id"] not in out and j not in used:
            out[rows[i]["njc_id"]] = osm[j]
            used.add(j)
    return out


def assign(rows, matched, symbols, others=(), geocoded=frozenset()):
    """others: 一覧と対応しなかった OSM の神社の位置。その神社の記号には寄せない。
    geocoded: サイトに座標がなく、住所検索の位置を入れた njc_id。"""
    same = collections.Counter(site_pos(r) for r in rows)
    result = {nid: (o["pos"], "osm") for nid, o in matched.items()}
    rest = {r["njc_id"]: site_pos(r) for r in rows if r["njc_id"] not in result}
    sure = {nid: p for nid, p in rest.items() if same[p] == 1 and nid not in geocoded}
    near = snap(sure, [p for p, _ in result.values()], symbols, CONFIRM_RADIUS_M)
    result.update({nid: (rest[nid], "site_symbol") for nid in near})
    rest = {nid: p for nid, p in rest.items() if nid not in near}
    far = snap(rest, [p for p, _ in result.values()] + list(others), symbols, SITE_RADIUS_M)
    result.update({nid: (p, "gsi_symbol") for nid, p in far.items()})
    left = spread({nid: p for nid, p in rest.items() if nid not in far})
    result.update({nid: (p, "address_oaza" if nid in geocoded else "site") for nid, p in left.items()})
    return result


def evaluate(rows, osm, symbols):
    result = assign(rows, {}, symbols)
    errors = collections.defaultdict(list)
    for _, r, o in truth_pairs(rows, osm):
        pos, source = result[r["njc_id"]]
        errors[source].append(haversine(pos, o["pos"]))
    for source, ds in sorted(errors.items()):
        within = "  ".join(f"<={m}m {sum(d <= m for d in ds) / len(ds):.0%}" for m in (100, 200, 500))
        print(f"{source:<12}{len(ds):>4}件  中央値 {statistics.median(ds):>4.0f}m  {within}")


def main():
    with open(sys.argv[1], encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    osm = load_osm(sys.argv[2])
    with open(sys.argv[3], encoding="utf-8") as f:
        symbols = SymbolIndex(json.load(f))
    if sys.argv[4] == "--eval":
        evaluate([r for r in rows if r["site_lat"]], osm, symbols)
        return
    geocoded = set()
    if len(sys.argv) > 5:
        with open(sys.argv[5], encoding="utf-8") as f:
            geocoded = fill_site_coords(rows, json.load(f), sys.argv[6])
    missing = [r["name"] for r in rows if not r["site_lat"]]
    if missing:
        print("位置なしで除外", missing)
        rows = [r for r in rows if r["site_lat"]]
    matched = match_osm(rows, osm)
    used = {o["id"] for o in matched.values()}
    result = assign(rows, matched, symbols, [o["pos"] for o in osm if o["id"] not in used], geocoded)
    with open(sys.argv[4], "w", encoding="utf-8", newline="") as f:
        w = csv.writer(f)
        w.writerow(["name", "address", "osm_id", "osm_name", "lat", "lon", "location_source"])
        for r in rows:
            (lat, lon), source = result[r["njc_id"]]
            o = matched.get(r["njc_id"])
            w.writerow([r["name"], r["address"], o["id"] if o else "", o["name"] if o else "",
                        round(lat, 7), round(lon, 7), source])
    print(len(rows), dict(collections.Counter(s for _, s in result.values())))


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
