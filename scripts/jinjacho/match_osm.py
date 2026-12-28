import sys, json, csv, re, unicodedata, collections, random
njc_csv, osm_json, rev_json, pref, out_csv = sys.argv[1:6]
OLD = str.maketrans("縣國澤濱邊邉齋齊龍嶋寶實櫻藏嶽髙冨﨑桒廣圓榮彌壽驛澁瀧淺黑德惠條",
                    "県国沢浜辺辺斎斉竜島宝実桜蔵岳高富崎桑広円栄弥寿駅渋滝浅黒徳恵条")
KD = {c: i for i, c in enumerate("〇一二三四五六七八九")}
def kan2num(m):
    t = m.group(0); n = 0; cur = 0
    for ch in t:
        if ch == "十": n += (cur or 1) * 10; cur = 0
        else: cur = KD[ch]
    return str(n + cur)
def norm(s):
    s = unicodedata.normalize("NFKC", s or "")
    s = re.sub(r"[\s・･\(\)（）「」]", "", s).translate(OLD)
    return s.replace("ヶ", "ケ").replace("ッ", "ツ")
def addrnorm(s):
    s = norm(s)
    return re.sub(r"[〇一二三四五六七八九十]+(?=(丁目|番町|条|区|線|番))", kan2num, s)
SUF = re.compile(r"(大神宮|神社|大社|神宮|社|宮)$")
def core(s):
    s = norm(s); return SUF.sub("", s) or s
def mk(m): return re.sub(r"^.+?郡", "", m)
def addr_rest(r):  # 市町村より後ろ。「大字」「字」は落とす
    a = norm(r["address"]); a = re.sub(r"^(" + pref + r")?(.+?郡)?" + re.escape(norm(r["muni"].split("郡")[-1])), "", a)
    a = addrnorm(a)
    return a.replace("大字", "")
def oaza(lv):
    lv = addrnorm(lv or "").replace("大字", "")
    return lv

njc = list(csv.DictReader(open(njc_csv, encoding="utf-8")))
for r in njc: r["mk"] = mk(r["muni"]); r["rest"] = addr_rest(r)
rev = json.load(open(rev_json, encoding="utf-8"))
osm, seen, cur = [], set(), None
for e in json.load(open(osm_json, encoding="utf-8"))["elements"]:
    if e["type"] == "area": cur = e["tags"].get("name"); continue
    k = e["type"][0] + str(e["id"])
    if k in seen: continue
    seen.add(k); t = e.get("tags", {})
    names = {v.strip() for tag in ("name","name:ja","alt_name","old_name","official_name","alt_name:ja") for v in (t.get(tag) or "").split(";") if v.strip()}
    if not names: continue
    rv = rev.get(k) or {}
    osm.append(dict(id=k, name=t.get("name") or sorted(names)[0], names=names, mk=cur or "",
                    lat=e.get("lat", e.get("center", {}).get("lat")), lon=e.get("lon", e.get("center", {}).get("lon")),
                    oaza=oaza(rv.get("lv01Nm")), muniCd=rv.get("muniCd", "")))
import math
def dist(a, b):
    return math.hypot((a["lat"]-b["lat"])*111000, (a["lon"]-b["lon"])*111000*math.cos(math.radians(a["lat"])))
osm.sort(key=lambda o: {"r": 0, "w": 1, "n": 2}[o["id"][0]])
kept = []
dups = 0
for o in osm:
    if any(norm(o["name"]) == norm(k["name"]) and dist(o, k) < 200 for k in kept if k["mk"] == o["mk"]):
        dups += 1; continue
    kept.append(o)
osm = kept
print("OSM重複としてまとめた件数", dups)
print("OSM名前あり", len(osm), "大字取得", sum(1 for o in osm if o["oaza"]))

def oaza_ok(r, o):
    if not o["oaza"]: return False
    # 上越市・新潟市の「〇〇区」は、どちらか片方にしか無いことがあるので外して比べる
    # 新潟市: 神社庁は「中央区〇〇」、地理院は区を市町村コード(15101〜15108)で返す → 区を照合してから外す
    # 上越市: 「頸城区島田」のように区は大字名の一部。外さずに比べる
    WARD = {"15101": "北区", "15102": "東区", "15103": "中央区", "15104": "江南区",
            "15105": "秋葉区", "15106": "南区", "15107": "西区", "15108": "西蒲区"}
    rest, oz = r["rest"], o["oaza"]
    if r["mk"] == "新潟市":
        w = WARD.get(o.get("muniCd", ""))
        if not w or not rest.startswith(w): return False
        rest = rest[len(w):]
    # 大字の直後は地番・枝番・小字などに限る（「鷲ノ木」が「鷲ノ木新田」に当たらないように）
    def pref(a, b):
        return bool(b) and a.startswith(b) and (len(a) == len(b) or re.match(r"[0-9甲乙丙丁戊己庚字番の\-ノ]", a[len(b)]))
    if pref(rest, oz): return True
    # 「春日山町1丁目」(地理院) と「春日山1丁目」(神社庁) の揺れ
    oz2 = re.sub(r"町(?=\d+丁目)", "", oz)
    return oz2 != oz and pref(rest, oz2)

matched = {}  # njc_id -> (osm, method)
used = set()
# 大字の表記が食い違って照合できないが、同じ神社と確かめたもの（名前と、番地または50m以内の位置が一致）
MANUAL = {
    ("長良神社", "館林市代官町11番38号"): "w663198626",
    ("四柱神社", "松本市大手3-3-20"): "w553159088",
    ("浪合神社", "下伊那郡阿智村浪合宮ｹ原581"): "w916073565",
    ("白山社", "飯田市上飯田6684"): "w906561487",
    ("郊戸八幡宮", "飯田市上飯田今宮6207"): "w1024104547",
}
for r in njc:
    for o in osm:
        if MANUAL.get((r["name"], r["address"])) == o["id"]:
            matched[r["njc_id"]] = (o, "手動"); used.add(o["id"])
def stage(keyf, use_oaza, label):
    ni = collections.defaultdict(list); oi = collections.defaultdict(list)
    for r in njc:
        if r["njc_id"] not in matched: ni[(r["mk"], keyf(r["name"]))].append(r)
    for o in osm:
        if o["id"] not in used:
            for kk in {(o["mk"], keyf(n)) for n in o["names"]}: oi[kk].append(o)
    cand_n = collections.defaultdict(set); cand_o = collections.defaultdict(set); byid = {}
    if use_oaza == "partial":
        ni = collections.defaultdict(list); oi = collections.defaultdict(list)
        for r in njc:
            if r["njc_id"] not in matched: ni[(r["mk"], "")].append(r)
        for o in osm:
            if o["id"] not in used: oi[(o["mk"], "")].append(o)
    def namehit(r, o):
        if use_oaza != "partial": return True
        a = core(r["name"])
        return len(a) >= 2 and any(a in core(n) or core(n) in a for n in o["names"] if len(core(n)) >= 2)
    for kk, rs in ni.items():
        for r in rs:
            for o in oi.get(kk, []):
                if not namehit(r, o): continue
                if (not use_oaza and len(rs) == 1 and len(oi[kk]) == 1) or (use_oaza and use_oaza is not False and oaza_ok(r, o)):
                    cand_n[r["njc_id"]].add(o["id"]); cand_o[o["id"]].add(r["njc_id"]); byid[o["id"]] = o
    n = 0
    for nid, oids in cand_n.items():
        if len(oids) == 1:
            oid = next(iter(oids))
            if len(cand_o[oid]) == 1:
                matched[nid] = (byid[oid], label); used.add(oid); n += 1
    print(f"  {label}: +{n}")
stage(norm, True,  "名前一致+大字一致")
stage(core, True,  "社号違い+大字一致")
stage(lambda x: x, "partial", "名前の部分一致+大字一致")
stage(norm, False, "要確認:名前一致(市町村内で唯一)")
stage(core, False, "要確認:社号違い(市町村内で唯一)")

cn = collections.defaultdict(set); co = collections.defaultdict(set)
for o in osm:
    if o["id"] in used or not o["oaza"]: continue
    for r in njc:
        if r["njc_id"] not in matched and r["mk"] == o["mk"] and oaza_ok(r, o):
            cn[r["njc_id"]].add(o["id"]); co[o["id"]].add(r["njc_id"])
ob = {o["id"]: o for o in osm}; n = 0
for oid, nids in co.items():
    if len(nids) == 1:
        nid = next(iter(nids))
        if len(cn[nid]) == 1:
            matched[nid] = (ob[oid], "要確認:大字内で1社同士(名前違い)"); used.add(oid); n += 1
print("  要確認:大字内で1社同士(名前違い): +", n)
by = collections.Counter(m[1] for m in matched.values())
print("確定", len(matched), f"/ {len(njc)} = {len(matched)/len(njc):.1%}", dict(by))
# 「市町村内で唯一」で決めたものの大字検証
nj = {r["njc_id"]: r for r in njc}
chk = [(nj[i], o) for i, (o, m) in matched.items() if "要確認" in m and o["oaza"]]
conf = sum(1 for o, m in matched.values() if "要確認" not in m)
print("うち大字まで一致して確定", conf, f"= {conf/len(njc):.1%}")
ok = sum(1 for r, o in chk if oaza_ok(r, o))
print(f"名前だけで決めた分の大字チェック: {ok}/{len(chk)} 一致")
for r, o in [x for x in chk if not oaza_ok(*x)][:6]: print("   大字不一致:", r["name"], r["address"], "| OSM:", o["name"], o["oaza"])
# OSM側の残り
rest_o = [o for o in osm if o["id"] not in used]
print("OSM名前ありで未対応", len(rest_o))
random.seed(3)
print("  例:", [(o["name"], o["mk"], o["oaza"]) for o in random.sample(rest_o, 15)])
with open(out_csv, "w", encoding="utf-8", newline="") as fp:
    w = csv.writer(fp); w.writerow(["njc_id","name","kana","address","muni","osm_id","osm_name","lat","lon","method","query"])
    for r in njc:
        o, m = matched.get(r["njc_id"], (None, ""))
        w.writerow([r["njc_id"], r["name"], r["kana"], r["address"], r["muni"], o and o["id"], o and o["name"], o and o["lat"], o and o["lon"], m, r.get("query", "")])
