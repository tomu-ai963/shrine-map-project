/**
 * 複数のエンドポイントで使う処理。
 */

const EARTH_RADIUS_M = 6371000;

// 位置が確かで、チェックインできる location_source (migrate_shrines_location_source.sql 参照)。
// これ以外 (gsi_symbol / address_oaza / site) は推定位置で、距離判定の基準に使えない。
export const CHECKIN_LOCATION_SOURCES = new Set(["osm", "address_banchi", "site_symbol", "user_report"]);

// device_id は UUID v4 形式のみ許可 (crypto.randomUUID() で発行される)
export const DEVICE_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const MAX_SHRINE_ID_LEN = 64;

export function haversine(lat1, lon1, lat2, lon2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(a));
}

export function json(data, status, cors) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...cors,
    },
  });
}

// リクエスト本文の JSON を読む。オブジェクトとして読めなければ { error } を返す
export async function readJson(request) {
  const body = await request.json().catch(() => null);
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { error: "invalid JSON body" };
  }
  return { body };
}

// shrine_id を文字列にそろえる。不正なら null を返す
export function parseShrineId(value) {
  const id = typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
  return id && id.length <= MAX_SHRINE_ID_LEN ? id : null;
}

/**
 * IPベースの原子的レート制限 (/feedback, /checkin 共通)。
 * 上限を超えていれば 429 のレスポンスを、超えていなければ null を返す。
 *
 * キーは偽装できない CF-Connecting-IP (旧 /checkin の device_id キーは
 * クライアントが自由に生成できたため廃止)。
 * rate_limit_counter に (scope, ip, 固定ウィンドウ開始秒) をキーとした
 * カウンタを UPSERT + RETURNING の1文で加算・取得する。
 * 旧方式は SELECT→INSERT の2段階で、並列リクエストが同時に SELECT を
 * 通過すると上限を突破できた。1文の原子的な加算ならその余地がない。
 * 期限切れウィンドウの削除はリクエスト経路では行わず、Cron Trigger の
 * scheduled ハンドラが定期的に一括削除する (テーブル肥大時の応答遅延防止)。
 */
export async function rateLimitResponse(request, env, cors, { scope, max, windowS }) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const now = Math.floor(Date.now() / 1000);
  const windowStart = now - (now % windowS); // 固定ウィンドウ方式
  const row = await env.DB.prepare(
    "INSERT INTO rate_limit_counter (scope, ip, window_start, n) VALUES (?, ?, ?, 1) " +
      "ON CONFLICT (scope, ip, window_start) DO UPDATE SET n = n + 1 " +
      "RETURNING n"
  )
    .bind(scope, ip, windowStart)
    .first();
  if (!row || row.n <= max) return null;
  return json({ error: "リクエストが多すぎます。しばらく待ってから再度お試しください" }, 429, cors);
}
