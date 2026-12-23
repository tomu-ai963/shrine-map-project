"""最小の MVT デコーダ（点の地物とタグだけ読む）"""
import math
def _varint(b, i):
    r = s = 0
    while True:
        c = b[i]; i += 1; r |= (c & 0x7F) << s; s += 7
        if c < 0x80: return r, i
def _fields(b):
    i = 0
    while i < len(b):
        k, i = _varint(b, i); f, t = k >> 3, k & 7
        if t == 0: v, i = _varint(b, i)
        elif t == 2: n, i = _varint(b, i); v = b[i:i+n]; i += n
        elif t == 1: v = b[i:i+8]; i += 8
        elif t == 5: v = b[i:i+4]; i += 4
        else: raise ValueError(t)
        yield f, t, v
def _packed(b):
    i, out = 0, []
    while i < len(b): v, i = _varint(b, i); out.append(v)
    return out
def _value(b):
    import struct
    for f, t, v in _fields(b):
        if f == 1: return v.decode("utf-8")
        if f == 2: return struct.unpack("<f", v)[0]
        if f == 3: return struct.unpack("<d", v)[0]
        if f in (4, 5): return v
        if f == 6: return (v >> 1) ^ -(v & 1)
        if f == 7: return bool(v)
def decode_points(data, z, x, y):
    """[(layer, props, lat, lon)] 点の地物のみ"""
    out = []
    for f, t, lb in _fields(data):
        if f != 3: continue
        name, keys, vals, feats, extent = "", [], [], [], 4096
        for lf, lt, lv in _fields(lb):
            if lf == 1: name = lv.decode("utf-8")
            elif lf == 2: feats.append(lv)
            elif lf == 3: keys.append(lv.decode("utf-8"))
            elif lf == 4: vals.append(_value(lv))
            elif lf == 5: extent = lv
        for fb in feats:
            tags, gtype, geom = [], 0, []
            for ff, ft, fv in _fields(fb):
                if ff == 2: tags = _packed(fv)
                elif ff == 3: gtype = fv
                elif ff == 4: geom = _packed(fv)
            if gtype != 1 or len(geom) < 3: continue
            props = {keys[tags[i]]: vals[tags[i+1]] for i in range(0, len(tags), 2)}
            cmd, cx, cy, j = geom[0], 0, 0, 1
            for _ in range(cmd >> 3):
                dx, dy = geom[j], geom[j+1]; j += 2
                cx += (dx >> 1) ^ -(dx & 1); cy += (dy >> 1) ^ -(dy & 1)
                n = 2 ** z
                lon = (x + cx / extent) / n * 360 - 180
                lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * (y + cy / extent) / n))))
                out.append((name, props, lat, lon))
    return out
def tile_of(lat, lon, z):
    n = 2 ** z
    x = int((lon + 180) / 360 * n)
    y = int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n)
    return x, y
