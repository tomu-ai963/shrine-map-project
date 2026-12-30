"""サイトの座標が、住所から機械で変換したものの県（静岡県）と、座標がない県（千葉県）の神社に、位置と出どころを割り当てる。

番地が見つからない神社には市町村や大字の代表点が入っていて、まったく別の場所を指すことがある。
地理院の住所検索も全社にかけ、神社記号（地理院地図）が60m以内にあるほうだけを確かな位置とする。

  osm            同じ名前の OSM の神社が近くにある。OSM の座標
  site_symbol    ほかの神社と重ならないサイトの座標で、60m以内に神社記号がある
  address_banchi 住所検索が番地まで一致し、60m以内に神社記号がある
                 （記号がないと、番地まで一致しても100m以内は約半分だった。広い番地や山の中のため）
  gsi_symbol     推定。300m以内の神社記号に寄せた
  site           推定。サイトの座標のまま
  address_oaza   推定。住所検索の位置のまま（番地まで一致したものも含む）

使い方: py scripts/jinjacho/geocode.py --all <njc.csv> <geocode_cache.json> <都道府県名>
        py scripts/jinjacho/fetch_symbols.py --mixed <njc.csv> <symbols.json> <geocode_cache.json>
        py scripts/jinjacho/assign_mixed.py <njc.csv> <osm.json> <symbols.json> <geocode_cache.json> <都道府県名> <out.csv>
        サイトに座標がない県は、最後に match_osm.py の matched.csv を足すと、社名と大字が合う OSM の神社も対応に加える
        out.csv の代わりに --eval を渡すと、OSM を正解として誤差を測る
"""
import collections
import csv
import json
import re
import statistics
import sys

from assign_positions import is_confirmed, snap, spread
from assign_site_coords import CONFIRM_RADIUS_M, DOUBTFUL, match_osm, site_pos
from common import SymbolIndex, haversine, norm_address
from eval_site_coords import load_osm, truth_pairs
from fetch_symbols import SITE_RADIUS_M

def address_match(address, result, pref):
    """住所検索の先頭結果を (位置, 番地まで一致したか) で返す。一覧の住所は「708-1」「3-2-5」か「3丁目2番5号」の書き方。

    住所検索は「708番地」「3丁目2番5号」で返すので、どちらも丁目・番・号をハイフンに直して比べる。
    """
    if not result:
        return None, False
    lon, lat = result[0]["geometry"]["coordinates"]
    title = norm_address(result[0]["properties"]["title"], pref)
    m = re.fullmatch(r"(.*?)(?:(\d+)丁目)?(\d+)番(?:地|(\d+)号)?", title)
    if not m:
        return (lat, lon), False
    number = "-".join(n for n in m.groups()[1:] if n)
    town, address = m.group(1).replace("字", ""), norm_address(address, pref).replace("字", "").replace("丁目", "-")
    address = re.sub(r"(?<=\d-)(\d+)番(?=\d)", r"\1-", address)
    return (lat, lon), bool(re.match(re.escape(town + number) + r"(?!\d)", address))


def prepare(rows, geocodes, symbols, pref):
    """各行の site_lat/site_lon をいちばん確かな位置に置き換え、{njc_id: 出どころの候補} を返す。"""
    same = collections.Counter(site_pos(r) for r in rows if r["site_lat"])
    kinds = {}
    for r in rows:
        pos, banchi = address_match(r.get("query") or r["address"], geocodes.get(r["njc_id"]), pref)
        own = bool(r["site_lat"]) and same[site_pos(r)] == 1
        if own and symbols.near(site_pos(r), CONFIRM_RADIUS_M):
            kinds[r["njc_id"]] = "site_symbol"
        elif banchi and symbols.near(pos, CONFIRM_RADIUS_M):
            kinds[r["njc_id"]] = "address_banchi"
        elif banchi or not own and pos:
            kinds[r["njc_id"]] = "address_oaza"
        else:
            kinds[r["njc_id"]] = "site"
        if kinds[r["njc_id"]].startswith("address"):
            r["site_lat"], r["site_lon"] = pos
    return kinds


def assign(rows, kinds, matched, symbols, others=()):
    """others: 一覧と対応しなかった OSM の神社の位置。その神社の記号には寄せない。"""
    result = {nid: (o["pos"], "osm") for nid, o in matched.items()}
    pos = {r["njc_id"]: site_pos(r) for r in rows if r["njc_id"] not in result}
    for kind in ("site_symbol", "address_banchi"):  # 1つの記号を2社の裏付けに使わない
        found = snap({n: p for n, p in pos.items() if kinds[n] == kind},
                     [p for p, _ in result.values()], symbols, CONFIRM_RADIUS_M)
        result.update({nid: (pos[nid], kind) for nid in found})
    rest = {nid: p for nid, p in pos.items() if nid not in result}
    far = snap(rest, [p for p, _ in result.values()] + list(others), symbols, SITE_RADIUS_M)
    result.update({nid: (p, "gsi_symbol") for nid, p in far.items()})
    left = spread({nid: p for nid, p in rest.items() if nid not in far})
    result.update({nid: (p, "address_oaza" if kinds[nid].startswith("address") else "site") for nid, p in left.items()})
    return result


def add_oaza_matches(matched, osm, path):
    """大字の代表点から遠くて距離では対応しなかった神社に、社名と大字の合う OSM の神社を加える。加えた数を返す。"""
    by_id, used, before = {o["id"]: o for o in osm}, {o["id"] for o in matched.values()}, len(matched)
    with open(path, encoding="utf-8") as f:
        for r in csv.DictReader(f):
            oid = r["osm_id"]
            if is_confirmed(r) and r["njc_id"] not in matched and oid in by_id and oid not in used | DOUBTFUL:
                matched[r["njc_id"]] = by_id[oid]
                used.add(oid)
    return len(matched) - before


def evaluate(rows, kinds, osm, symbols):
    result = assign(rows, kinds, {}, symbols)
    errors = collections.defaultdict(list)
    for _, r, o in truth_pairs(rows, osm):
        pos, source = result[r["njc_id"]]
        errors[source].append(haversine(pos, o["pos"]))
    for source, ds in sorted(errors.items()):
        within = "  ".join(f"<={m}m {sum(d <= m for d in ds) / len(ds):.0%}" for m in (100, 200, 500, 5000))
        print(f"{source:<15}{len(ds):>4}件  中央値 {statistics.median(ds):>4.0f}m  {within}")


def main():
    njc_p, osm_p, sym_p, gc_p, pref, out_p = sys.argv[1:7]
    with open(njc_p, encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    osm = load_osm(osm_p)
    with open(sym_p, encoding="utf-8") as f:
        symbols = SymbolIndex(json.load(f))
    with open(gc_p, encoding="utf-8") as f:
        kinds = prepare(rows, json.load(f), symbols, pref)
    missing = [r["name"] for r in rows if not r["site_lat"]]
    if missing:
        print("位置なしで除外", missing)
        rows = [r for r in rows if r["site_lat"]]
    if out_p == "--eval":
        evaluate(rows, kinds, osm, symbols)
        return
    matched = match_osm(rows, osm)
    if len(sys.argv) > 7:
        print("社名と大字で加えた対応", add_oaza_matches(matched, osm, sys.argv[7]))
    used = {o["id"] for o in matched.values()}
    result = assign(rows, kinds, matched, symbols, [o["pos"] for o in osm if o["id"] not in used])
    with open(out_p, "w", encoding="utf-8", newline="") as f:
        w = csv.writer(f)
        w.writerow(["name", "address", "osm_id", "osm_name", "lat", "lon", "location_source"])
        for r in rows:
            (lat, lon), source = result[r["njc_id"]]
            o = matched.get(r["njc_id"])
            osm_name = "" if not o else r["name"] if o["name"].isascii() else o["name"]  # 英語名しかないものがある
            w.writerow([r["name"], r["address"], o["id"] if o else "", osm_name,
                        round(lat, 7), round(lon, 7), source])
    print(len(rows), dict(collections.Counter(s for _, s in result.values())))


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
