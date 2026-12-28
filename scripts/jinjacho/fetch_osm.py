"""osm.overpassql を県コードで絞って Overpass API で実行し、結果を保存する。

使い方: py scripts/jinjacho/fetch_osm.py <県コード(2桁)> <osm.json>
"""
import json
import pathlib
import sys
import urllib.parse
import urllib.request

API = "https://overpass-api.de/api/interpreter"
UA = "shrine-map-import/0.1"

code, out = sys.argv[1], pathlib.Path(sys.argv[2])
query = pathlib.Path(__file__).with_name("osm.overpassql").read_text(encoding="utf-8").replace("{code}", code)
req = urllib.request.Request(API, data=urllib.parse.urlencode({"data": query}).encode(), headers={"User-Agent": UA})
with urllib.request.urlopen(req, timeout=320) as res:
    data = json.load(res)
if data.get("remark"):  # 時間切れなどは 200 のまま remark に入る
    sys.exit(f"Overpass: {data['remark']}")
areas = [e for e in data["elements"] if e["type"] == "area"]
if not areas:
    sys.exit("市町村が0件")
out.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
print("市町村", len(areas), "神社", len(data["elements"]) - len(areas))
