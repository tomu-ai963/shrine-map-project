/**
 * Shrine nearby-search API (Cloudflare Worker + D1)
 *
 * エンドポイント:
 *   GET /nearby?lat=35.68&lon=139.69&radius=2000&limit=50&type=shrine
 *     - lat, lon : 現在地 (必須)
 *     - radius   : 検索半径 [m] (任意, 既定 3000, 最大 50000)
 *     - limit    : 最大件数 (任意, 既定 50, 最大 200)
 *     - type     : shrine | temple で絞り込み (任意)
 *   GET /estimated?lat=36.65&lon=138.18&q=諏訪神社+飯山
 *     - 周囲 30km の、位置が推定の社寺を名前で探す (現地からの位置の報告用)。住所付き。
 *       q は「名前」または「名前 地名」
 *   GET /health  : 稼働確認 (件数を返す)
 *   POST /feedback : データ修正フィードバック・未登録社寺の新規追加申請の登録
 *   POST /checkin  : チェックイン (サーバー側で現在地と社寺の距離を検証して保存)
 *                    オフライン保留記録の復帰確定用に checked_in_at (任意) を受け付ける
 *   GET /goshuin?device_id=xxx : device_id に紐づく御朱印コレクションの取得
 *
 *   ※ POST /goshuin (localStorage 一括移行) は距離検証を迂回できるため廃止した。
 *     オフライン記録はクライアントが保留状態で保持し、復帰後に POST /checkin で
 *     位置検証してから確定する (Issue #1)。
 *
 * D1(SQLite)には空間インデックスが無いため、
 *   1) 緯度経度のバウンディングボックスで SQL 側を粗く絞り込み
 *   2) JS 側で正確な大円距離(Haversine)を計算して半径内のみ採用・距離昇順ソート
 * の2段構えで近傍検索する。
 */

const EARTH_RADIUS_M = 6371000;
const DEG_LAT_M = 111320; // 緯度1度あたりの距離[m](ほぼ一定)

/* ---------- CORS ----------
 * Allow-Origin はフロントエンド(GitHub Pages)に限定する。
 * ローカル開発時のみ localhost / 127.0.0.1 の HTTP オリジンを許可する。
 * (file:// 直開きは Origin が "null" になるため対象外。ローカル確認は
 *  `python -m http.server` 等の簡易サーバー経由で行うこと)
 */
const FRONTEND_ORIGIN = "https://tomu-ai963.github.io";
const LOCAL_DEV_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

function isAllowedOrigin(origin) {
  return !!origin && (origin === FRONTEND_ORIGIN || LOCAL_DEV_ORIGIN_RE.test(origin));
}

function corsHeaders(request) {
  const origin = request.headers.get("Origin");
  const allow = isAllowedOrigin(origin) ? origin : FRONTEND_ORIGIN;
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    Vary: "Origin",
  };
}

/* ---------- /feedback のバリデーション設定 ---------- */
// フロントエンド(app.js)が送る issue_type の許可リスト。カンマ区切りで複数指定可。
const ALLOWED_ISSUE_TYPES = new Set([
  "name_mismatch",
  "location_minor",
  "location_major",
  "not_exist",
  "comment_only",
]);
// 未登録の神社・寺院の新規追加申請。既存ピンに紐づかないため
// shrine_id は持たず (null)、shrine_name と lat/lon を必須とする。
// 他の issue_type とのカンマ混在は不可 (単独指定のみ)。
const NEW_PLACE_ISSUE_TYPES = new Set(["new_shrine", "new_temple"]);
// 位置が推定の社寺について、現地の利用者が自分の現在地を正しい位置として報告する。
// shrine_id と lat/lon (報告者の現在地) が必須。単独指定のみ。
const LOCATION_REPORT_ISSUE_TYPE = "location_report";
const MAX_SHRINE_ID_LEN = 64;
const MAX_SHRINE_NAME_LEN = 200;
const MAX_ISSUE_TYPE_LEN = 100;
const MAX_COMMENT_LEN = 1000;

/* ---------- レート制限設定 ----------
 * キーは偽装できない CF-Connecting-IP (旧 /checkin の device_id キーは
 * クライアントが自由に生成できたため廃止)。カウンタは rate_limit_counter
 * テーブルへの UPSERT 1文で原子的に加算する (isRateLimited 参照)。 */
const FEEDBACK_RATE_MAX = 5; // /feedback: ウィンドウ内の最大リクエスト数
const FEEDBACK_RATE_WINDOW_S = 60; // ウィンドウ幅[秒]
const CHECKIN_RATE_MAX = 10; // /checkin: ウィンドウ内の最大リクエスト数
const CHECKIN_RATE_WINDOW_S = 60;
// scheduled (Cron Trigger) が期限切れウィンドウを削除するときの保持秒数。
// 最長ウィンドウ幅(60秒)より十分長ければ判定には影響しない。
const RATE_RETENTION_S = 3600;

/* ---------- 御朱印系エンドポイント共通のバリデーション設定 ---------- */
// device_id は UUID v4 形式のみ許可 (crypto.randomUUID() で発行される)
const DEVICE_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// checked_in_at は YYYY-MM-DD のみ許可 (それ以外はサーバー日付で補完)
const CHECKED_IN_AT_RE = /^\d{4}-\d{2}-\d{2}$/;
// checked_in_at で遡れる最大日数 (オフライン保留記録の復帰確定を想定)
const CHECKIN_BACKDATE_MAX_DAYS = 30;

/* ---------- /checkin のバリデーション設定 ---------- */
const CHECKIN_RADIUS_M = 100; // チェックイン可能距離 (クライアントUIの閾値と同値)
// 位置が確かで、チェックインできる location_source (migrate_shrines_location_source.sql 参照)。
// これ以外 (gsi_symbol / address_oaza / site) は推定位置で、距離判定の基準に使えない。
const CHECKIN_LOCATION_SOURCES = new Set(["osm", "address_banchi", "site_symbol", "user_report"]);

/* ---------- /estimated (推定位置の社寺を名前で探す) の設定 ---------- */
const ESTIMATED_RADIUS_M = 30000; // 推定位置のずれは、測定した範囲で最大 12.4km
const ESTIMATED_LIMIT = 30;
const MAX_QUERY_LEN = 50;
// 旧字体・異体字の対応 (scripts/jinjacho/common.py の OLD と同じ考え方)
const OLD_KANJI = "縣國澤濱邊齋齊龍嶋寶實櫻藏嶽髙冨﨑桒廣圓榮彌壽驛澁瀧淺黑德惠條";
const NEW_KANJI = "県国沢浜辺斎斉竜島宝実桜蔵岳高富崎桑広円栄弥寿駅渋滝浅黒徳恵条";
const KANJI_MAP = new Map([...OLD_KANJI].map((c, i) => [c, [...NEW_KANJI][i]]));

// 日本国内のおおよその範囲。これを外れる座標は偽装か取得失敗として拒否する。
const JAPAN_BBOX = { minLat: 20, maxLat: 46, minLon: 122, maxLon: 154 };
const MAX_ACCURACY_M = 1000; // これより精度が悪い測位ではチェックインを拒否
const ACCURACY_WARN_M = 500; // これより悪い精度は警告付きで受理
// GPS精度が悪い分だけ距離判定を緩和する (accuracy の半分、ただし上限あり)。
// 上限を設けるのは「accuracy を大きく申告するほど遠くからチェックインできる」
// という不正の余地を広げないため。最大でも 100 + 100 = 200m まで。
const ACCURACY_ALLOWANCE_RATIO = 0.5;
const ACCURACY_ALLOWANCE_MAX_M = 100;

function haversine(lat1, lon1, lat2, lon2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(a));
}

function json(data, status, cors) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...cors,
    },
  });
}

// lat / lon を読む。不正なら { error } を返す
function parseLatLon(url) {
  const lat = parseFloat(url.searchParams.get("lat"));
  const lon = parseFloat(url.searchParams.get("lon"));
  if (Number.isNaN(lat) || Number.isNaN(lon)) {
    return { error: "lat と lon は必須の数値です" };
  }
  // 緯度経度の妥当な範囲外はバウンディングボックス計算に使わせない。
  // (日本国内チェックは行わない — 世界中どこからでも読める公開APIとして維持)
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    return { error: "lat / lon が範囲外です (lat:-90〜90, lon:-180〜180)" };
  }
  return { lat, lon };
}

function boundingBox(lat, lon, radius) {
  const dLat = radius / DEG_LAT_M;
  const cosLat = Math.cos((lat * Math.PI) / 180);
  // 高緯度で cos が 0 に近づくと範囲が発散するため下限を設ける
  const dLon = radius / (DEG_LAT_M * Math.max(cosLat, 0.01));
  return { minLat: lat - dLat, maxLat: lat + dLat, minLon: lon - dLon, maxLon: lon + dLon, cosLat };
}

async function handleNearby(url, env, cors) {
  const { lat, lon, error } = parseLatLon(url);
  if (error) return json({ error }, 400, cors);

  let radius = parseFloat(url.searchParams.get("radius")) || 3000;
  radius = Math.min(Math.max(radius, 1), 50000);

  let limit = parseInt(url.searchParams.get("limit"), 10) || 50;
  limit = Math.min(Math.max(limit, 1), 200);

  const type = url.searchParams.get("type"); // shrine | temple | null

  // バウンディングボックス算出
  const { minLat, maxLat, minLon, maxLon, cosLat } = boundingBox(lat, lon, radius);

  // is_active=0 は再インポートで OSM 側から消えた社寺 (論理削除)。地図には出さない。
  let sql =
    "SELECT id, name, lat, lon, prefecture, type, location_source FROM shrines " +
    "WHERE is_active = 1 AND lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?";
  const bind = [minLat, maxLat, minLon, maxLon];
  if (type === "shrine" || type === "temple") {
    sql += " AND type = ?";
    bind.push(type);
  }
  // ボックス内候補に上限を設けて読み込み過多を防ぐ。
  // LIMIT で切られる前に中心からの近似距離 (等距円筒近似の2乗距離) で
  // 並べておき、上限超過時に近い社寺が漏れないようにする。
  // 真の距離順ソートは JS 側の Haversine が引き続き担当する。
  sql += " ORDER BY (lat - ?) * (lat - ?) + (lon - ?) * (lon - ?) * ? LIMIT 1000";
  bind.push(lat, lat, lon, lon, cosLat * cosLat);

  const { results } = await env.DB.prepare(sql).bind(...bind).all();

  const withDist = [];
  for (const r of results) {
    const dist = haversine(lat, lon, r.lat, r.lon);
    if (dist <= radius) {
      const { location_source, ...shrine } = r;
      withDist.push({
        ...shrine,
        location_confirmed: CHECKIN_LOCATION_SOURCES.has(location_source),
        distance_m: Math.round(dist),
      });
    }
  }
  withDist.sort((a, b) => a.distance_m - b.distance_m);

  return json(
    {
      count: Math.min(withDist.length, limit),
      radius_m: radius,
      origin: { lat, lon },
      results: withDist.slice(0, limit),
    },
    200,
    cors
  );
}

// 名前の比較用: 全角半角・空白・旧字体をそろえる
function foldName(s) {
  return [...s.normalize("NFKC").replace(/\s/g, "").replace(/ヶ/g, "ケ").toLowerCase()]
    .map((c) => KANJI_MAP.get(c) || c)
    .join("");
}

// 「八幡神社」で「八幡宮」も見つかるよう、社号を落とす。1文字以下になるなら落とさない
function searchKey(q) {
  const folded = foldName(q);
  const core = folded.replace(/(大神宮|神社|大社|神宮|社|宮)$/, "");
  return [...core].length >= 2 ? core : folded;
}

/**
 * GET /estimated — 周囲の、位置が推定の社寺を名前で探す。
 * 推定位置が大きくずれた社寺は現地の地図に出ないため、名前と住所で選んで
 * 現在地を報告してもらう (POST /feedback の location_report)。
 */
async function handleEstimated(url, env, cors) {
  const { lat, lon, error } = parseLatLon(url);
  if (error) return json({ error }, 400, cors);
  const q = (url.searchParams.get("q") || "").trim();
  if (!q || q.length > MAX_QUERY_LEN) {
    return json({ error: `q は1〜${MAX_QUERY_LEN}文字で指定してください` }, 400, cors);
  }
  // 「諏訪神社 飯山」のように、2語目からは住所でも絞り込める
  const [first, ...rest] = q.split(/\s+/);
  const key = searchKey(first);
  const words = rest.map(foldName);

  const box = boundingBox(lat, lon, ESTIMATED_RADIUS_M);
  const confirmed = [...CHECKIN_LOCATION_SOURCES];
  const { results } = await env.DB.prepare(
    "SELECT id, name, lat, lon, prefecture, type, address FROM shrines " +
      "WHERE is_active = 1 AND lat BETWEEN ? AND ? AND lon BETWEEN ? AND ? " +
      `AND location_source NOT IN (${confirmed.map(() => "?").join(",")})`
  )
    .bind(box.minLat, box.maxLat, box.minLon, box.maxLon, ...confirmed)
    .all();

  const found = results
    .filter((r) => {
      const name = foldName(r.name);
      const target = name + " " + foldName(r.address || "");
      return name.includes(key) && words.every((w) => target.includes(w));
    })
    .map((r) => ({
      ...r,
      location_confirmed: false,
      distance_m: Math.round(haversine(lat, lon, r.lat, r.lon)),
    }))
    .filter((r) => r.distance_m <= ESTIMATED_RADIUS_M)
    .sort((a, b) => a.distance_m - b.distance_m);

  return json(
    { count: found.length, radius_m: ESTIMATED_RADIUS_M, results: found.slice(0, ESTIMATED_LIMIT) },
    200,
    cors
  );
}

async function handleHealth(env, cors) {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS total, SUM(is_active) AS active FROM shrines"
  ).first();
  return json(
    {
      status: "ok",
      shrines: row ? row.active || 0 : 0, // 地図に表示される有効件数
      total: row ? row.total : 0, // 論理削除を含む全件数
    },
    200,
    cors
  );
}

/**
 * IPベースの原子的レート制限 (/feedback, /checkin 共通)。
 * rate_limit_counter に (scope, ip, 固定ウィンドウ開始秒) をキーとした
 * カウンタを UPSERT + RETURNING の1文で加算・取得する。
 * 旧方式は SELECT→INSERT の2段階で、並列リクエストが同時に SELECT を
 * 通過すると上限を突破できた。1文の原子的な加算ならその余地がない。
 * 期限切れウィンドウの削除はリクエスト経路では行わず、Cron Trigger の
 * scheduled ハンドラが定期的に一括削除する (テーブル肥大時の応答遅延防止)。
 */
async function isRateLimited(env, scope, ip, max, windowS) {
  const now = Math.floor(Date.now() / 1000);
  const windowStart = now - (now % windowS); // 固定ウィンドウ方式
  const row = await env.DB.prepare(
    "INSERT INTO rate_limit_counter (scope, ip, window_start, n) VALUES (?, ?, ?, 1) " +
      "ON CONFLICT (scope, ip, window_start) DO UPDATE SET n = n + 1 " +
      "RETURNING n"
  )
    .bind(scope, ip, windowStart)
    .first();
  return !!row && row.n > max;
}

async function handleFeedback(request, env, cors) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (await isRateLimited(env, "feedback", ip, FEEDBACK_RATE_MAX, FEEDBACK_RATE_WINDOW_S)) {
    return json(
      { error: "リクエストが多すぎます。しばらく待ってから再度お試しください" },
      429,
      cors
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid JSON body" }, 400, cors);
  }

  // issue_type: 必須。新規追加申請 (new_shrine / new_temple) と位置の報告は単独指定のみ、
  // それ以外はカンマ区切りの各値が許可リストに含まれること。
  const issueType = typeof body.issue_type === "string" ? body.issue_type : "";
  if (!issueType || issueType.length > MAX_ISSUE_TYPE_LEN) {
    return json({ error: "issue_type が不正です" }, 400, cors);
  }
  const isNewPlace = NEW_PLACE_ISSUE_TYPES.has(issueType);
  const isLocationReport = issueType === LOCATION_REPORT_ISSUE_TYPE;
  if (!isNewPlace && !isLocationReport) {
    const issueTokens = issueType.split(",");
    if (issueTokens.some((t) => !ALLOWED_ISSUE_TYPES.has(t))) {
      return json(
        {
          error: "issue_type に許可されていない値が含まれています",
          allowed: [...ALLOWED_ISSUE_TYPES, ...NEW_PLACE_ISSUE_TYPES, LOCATION_REPORT_ISSUE_TYPE],
        },
        400,
        cors
      );
    }
  }

  // shrine_id: 既存ピンへの修正では必須。新規追加申請は null 固定。
  let shrineId = null;
  if (!isNewPlace) {
    shrineId =
      typeof body.shrine_id === "string" || typeof body.shrine_id === "number"
        ? String(body.shrine_id).trim()
        : "";
    if (!shrineId || shrineId.length > MAX_SHRINE_ID_LEN) {
      return json({ error: "shrine_id が不正です" }, 400, cors);
    }
  }

  // 任意フィールド: 長さ上限を超えるものは拒否。
  const shrineName = body.shrine_name != null ? String(body.shrine_name) : null;
  if (shrineName && shrineName.length > MAX_SHRINE_NAME_LEN) {
    return json({ error: `shrine_name は${MAX_SHRINE_NAME_LEN}文字以内にしてください` }, 400, cors);
  }
  const comment = body.comment != null ? String(body.comment) : null;
  if (comment && comment.length > MAX_COMMENT_LEN) {
    return json({ error: `comment は${MAX_COMMENT_LEN}文字以内にしてください` }, 400, cors);
  }

  // 座標は任意項目。未送信 (null/undefined) は null のまま保存するが、
  // 送信された場合は数値かつ妥当な範囲を要求し、範囲外は 400 で拒否する
  // (以前は範囲外を黙って null 保存していた)。
  // 日本国内チェックは行わない — 世界中どこからでも投稿できる前提を維持。
  let lat = null;
  if (body.lat != null) {
    if (typeof body.lat !== "number" || body.lat < -90 || body.lat > 90) {
      return json({ error: "lat が範囲外です (-90〜90)" }, 400, cors);
    }
    lat = body.lat;
  }
  let lon = null;
  if (body.lon != null) {
    if (typeof body.lon !== "number" || body.lon < -180 || body.lon > 180) {
      return json({ error: "lon が範囲外です (-180〜180)" }, 400, cors);
    }
    lon = body.lon;
  }

  // 新規追加申請: 名前と位置が無ければ運用者が確認できないため必須にする
  if (isNewPlace) {
    if (!shrineName || !shrineName.trim()) {
      return json({ error: "新規追加申請では shrine_name が必須です" }, 400, cors);
    }
    if (lat == null || lon == null) {
      return json({ error: "新規追加申請では lat / lon が必須です" }, 400, cors);
    }
  } else {
    if (isLocationReport && (lat == null || lon == null)) {
      return json({ error: "位置の報告では lat / lon が必須です" }, 400, cors);
    }
    // 既存ピンへの修正: shrine_id が shrines テーブルに実在するか確認してから書き込む
    const shrine = await env.DB.prepare("SELECT id FROM shrines WHERE id = ?")
      .bind(shrineId)
      .first();
    if (!shrine) {
      return json({ error: "存在しない shrine_id です" }, 400, cors);
    }
  }

  const result = await env.DB.prepare(
    "INSERT INTO feedback (shrine_id, shrine_name, issue_type, comment, lat, lon, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, datetime('now'))"
  )
    .bind(shrineId, shrineName, issueType, comment, lat, lon)
    .run();

  return json(
    { ok: true, id: result.meta ? result.meta.last_row_id : null },
    201,
    cors
  );
}

/**
 * POST /checkin — サーバー側で距離を検証するチェックイン。
 * body: { device_id, shrine_id, lat, lon, accuracy?, checked_in_at? }
 * shrines テーブルの正式な座標との Haversine 距離が CHECKIN_RADIUS_M 以内の
 * 場合のみ goshuin_collection へ保存する。座標偽装でUI判定を回避しても、
 * 送信座標が社寺から離れていればここで拒否される。
 * checked_in_at はオフライン保留記録の復帰確定用 (チェックイン当日の日付を保持する)。
 */
async function handleCheckin(request, env, cors) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid JSON body" }, 400, cors);
  }

  const deviceId =
    typeof body.device_id === "string" ? body.device_id.trim() : "";
  if (!DEVICE_ID_RE.test(deviceId)) {
    return json({ error: "device_id が不正です (UUID形式のみ)" }, 400, cors);
  }

  // レート制限はクライアントが自由に生成できる device_id ではなく
  // 偽装できない接続元IPで数える
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (await isRateLimited(env, "checkin", ip, CHECKIN_RATE_MAX, CHECKIN_RATE_WINDOW_S)) {
    return json(
      { error: "リクエストが多すぎます。しばらく待ってから再度お試しください" },
      429,
      cors
    );
  }

  const shrineId =
    typeof body.shrine_id === "string" || typeof body.shrine_id === "number"
      ? String(body.shrine_id).trim()
      : "";
  if (!shrineId || shrineId.length > MAX_SHRINE_ID_LEN) {
    return json({ error: "shrine_id が不正です" }, 400, cors);
  }

  // 座標: 数値かつ日本国内のおおよその範囲のみ受け付ける
  const lat = typeof body.lat === "number" ? body.lat : NaN;
  const lon = typeof body.lon === "number" ? body.lon : NaN;
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    lat < JAPAN_BBOX.minLat ||
    lat > JAPAN_BBOX.maxLat ||
    lon < JAPAN_BBOX.minLon ||
    lon > JAPAN_BBOX.maxLon
  ) {
    return json({ error: "lat / lon が不正です (日本国内の座標のみ)" }, 400, cors);
  }

  // accuracy: 任意。数値でない・負の値は拒否。
  let accuracy = null;
  if (body.accuracy != null) {
    if (
      typeof body.accuracy !== "number" ||
      !Number.isFinite(body.accuracy) ||
      body.accuracy < 0
    ) {
      return json({ error: "accuracy が不正です" }, 400, cors);
    }
    accuracy = body.accuracy;
  }
  // 極端に精度が悪い測位は位置の信頼性がないため拒否 (再取得を促す)
  if (accuracy != null && accuracy > MAX_ACCURACY_M) {
    return json(
      {
        error: `GPS精度が悪すぎます (±${Math.round(accuracy)}m)。位置情報を再取得してからお試しください`,
      },
      403,
      cors
    );
  }

  // 論理削除済み (is_active=0) の社寺は地図に出ないため新規チェックイン不可
  const shrine = await env.DB.prepare(
    "SELECT id, name, lat, lon, location_source FROM shrines WHERE id = ? AND is_active = 1"
  )
    .bind(shrineId)
    .first();
  if (!shrine) {
    return json({ error: "存在しない shrine_id です" }, 400, cors);
  }

  if (!CHECKIN_LOCATION_SOURCES.has(shrine.location_source)) {
    return json(
      { error: "この社寺は位置が推定のため、まだ御朱印を授かれません" },
      403,
      cors
    );
  }

  // サーバー側の距離判定 (ここが本体)。
  // GPS精度が悪い分は閾値を緩和するが、上限付き (最大 200m) にして
  // accuracy の過大申告による遠隔チェックインを防ぐ。
  const allowance =
    accuracy != null
      ? Math.min(accuracy * ACCURACY_ALLOWANCE_RATIO, ACCURACY_ALLOWANCE_MAX_M)
      : 0;
  const threshold = Math.round(CHECKIN_RADIUS_M + allowance);
  const distance = Math.round(haversine(lat, lon, shrine.lat, shrine.lon));
  if (distance > threshold) {
    return json(
      {
        error: `社寺から離れすぎています (約${distance}m / ${threshold}m以内で可能)`,
        distance_m: distance,
        threshold_m: threshold,
      },
      403,
      cors
    );
  }

  // checked_in_at: 任意。オフライン保留記録の復帰確定でチェックイン当日の
  // 日付を保持するために受け付ける。形式不正・未来日・遡り上限超過は
  // 黙って本日(JST)へフォールバックする (距離検証こそが本体であり、
  // 日付は本人のコレクション表示にしか使われないため拒否より寛容さを優先)。
  const todayJst = new Date(Date.now() + 9 * 3600 * 1000)
    .toISOString()
    .slice(0, 10);
  const oldestJst = new Date(
    Date.now() + 9 * 3600 * 1000 - CHECKIN_BACKDATE_MAX_DAYS * 86400 * 1000
  )
    .toISOString()
    .slice(0, 10);
  let checkedInAt = todayJst;
  if (
    typeof body.checked_in_at === "string" &&
    CHECKED_IN_AT_RE.test(body.checked_in_at) &&
    body.checked_in_at <= todayJst &&
    body.checked_in_at >= oldestJst
  ) {
    checkedInAt = body.checked_in_at;
  } else if (body.checked_in_at != null) {
    // 補正が起きたことを後から追跡できるようサーバーログに残す
    // (wrangler tail / Workers Logs)。値は改行等を無害化しつつ長さも制限する。
    console.warn(
      `checkin: checked_in_at を補正 device=${deviceId} shrine=${shrineId} ` +
        `指定=${JSON.stringify(body.checked_in_at).slice(0, 40)} → 採用=${checkedInAt}`
    );
  }

  const result = await env.DB.prepare(
    "INSERT OR IGNORE INTO goshuin_collection " +
      "(device_id, shrine_id, checked_in_at, created_at) " +
      "VALUES (?, ?, ?, datetime('now'))"
  )
    .bind(deviceId, shrineId, checkedInAt)
    .run();
  const inserted = result.meta ? result.meta.changes : 0;

  return json(
    {
      ok: true,
      inserted, // 0 なら既に取得済み
      distance_m: distance,
      // 精度が極端に悪い場合は警告のみ (閾値への加味は次のP1で扱う)
      warning:
        accuracy != null && accuracy > ACCURACY_WARN_M
          ? `GPS精度が低いため位置が不正確な可能性があります (±${Math.round(accuracy)}m)`
          : undefined,
    },
    201,
    cors
  );
}

/**
 * GET /goshuin?device_id=xxx — device_id に紐づくコレクションを取得。
 * 表示に必要な社寺情報 (name, prefecture, type) を shrines と JOIN して返す。
 */
async function handleGoshuinGet(url, env, cors) {
  const deviceId = (url.searchParams.get("device_id") || "").trim();
  if (!DEVICE_ID_RE.test(deviceId)) {
    return json({ error: "device_id が不正です (UUID形式のみ)" }, 400, cors);
  }

  const { results } = await env.DB.prepare(
    "SELECT g.shrine_id AS id, g.checked_in_at AS date, " +
      "s.name, s.prefecture, s.type " +
      "FROM goshuin_collection g " +
      "JOIN shrines s ON s.id = g.shrine_id " +
      "WHERE g.device_id = ? " +
      "ORDER BY g.checked_in_at, g.id"
  )
    .bind(deviceId)
    .all();

  return json({ count: results.length, results }, 200, cors);
}

/* ---------- ルーティング & CORS 一覧 ----------
 * 全エンドポイントの CORS 方針をここで一元管理する。
 * エンドポイントを追加するときは、この表に1行足すだけでよい。
 *
 * - CORS ヘッダー (corsHeaders) は全ルート共通: Allow-Origin は
 *   本番フロント (FRONTEND_ORIGIN) とローカル開発用 localhost のみ。
 * - access: "write" のルートは加えて、許可外の Origin ヘッダーを持つ
 *   リクエスト自体を 403 で拒否する (CORSヘッダーだけでは処理自体は
 *   実行されてしまうため)。Origin ヘッダーの無いリクエスト (curl 等) は
 *   ブラウザ経由でないため対象外 — それらへの防御は各ハンドラの
 *   バリデーション・距離検証・レート制限が担う。
 * - access: "read" は公開データの読み取り。CORSヘッダーの限定のみ。
 */
const ROUTES = [
  { method: "GET",  path: "/nearby",   access: "read",  handler: (req, url, env, cors) => handleNearby(url, env, cors) },
  { method: "GET",  path: "/estimated", access: "read", handler: (req, url, env, cors) => handleEstimated(url, env, cors) },
  { method: "GET",  path: "/health",   access: "read",  handler: (req, url, env, cors) => handleHealth(env, cors) },
  { method: "GET",  path: "/goshuin",  access: "read",  handler: (req, url, env, cors) => handleGoshuinGet(url, env, cors) },
  { method: "POST", path: "/feedback", access: "write", handler: (req, url, env, cors) => handleFeedback(req, env, cors) },
  { method: "POST", path: "/checkin",  access: "write", handler: (req, url, env, cors) => handleCheckin(req, env, cors) },
];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request);

    // CORS プリフライト (204 はボディ不可なので空ボディで返す)
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          ...cors,
          "Access-Control-Max-Age": "86400",
        },
      });
    }

    try {
      const route = ROUTES.find(
        (r) => r.path === url.pathname && r.method === request.method
      );
      if (!route) {
        return json(
          {
            error: "Not found",
            endpoints: ROUTES.map((r) => `${r.method} ${r.path}`),
          },
          404,
          cors
        );
      }

      // 書き込み系: 許可外 Origin からのブラウザリクエストを拒否
      if (route.access === "write") {
        const origin = request.headers.get("Origin");
        if (origin && !isAllowedOrigin(origin)) {
          return json({ error: "origin not allowed" }, 403, cors);
        }
      }

      return await route.handler(request, url, env, cors);
    } catch (err) {
      // 詳細はサーバー側ログ (wrangler tail / Workers Logs) にのみ出力し、
      // クライアントへは漏らさない (D1エラーやスタックの内部情報を含むため)
      console.error(
        `internal error: ${request.method} ${url.pathname}`,
        err && err.stack ? err.stack : String(err)
      );
      return json({ error: "internal error" }, 500, cors);
    }
  },

  // Cron Trigger (wrangler.toml の [triggers].crons)。
  // レート制限カウンタの期限切れウィンドウを定期削除する。
  // 旧方式はこの掃除を書き込みリクエストのたびに実行しており、
  // テーブル肥大時にユーザー応答を遅らせる要因だった。
  async scheduled(controller, env) {
    const cutoff = Math.floor(Date.now() / 1000) - RATE_RETENTION_S;
    const result = await env.DB.prepare(
      "DELETE FROM rate_limit_counter WHERE window_start < ?"
    )
      .bind(cutoff)
      .run();
    console.log(
      `rate_limit_counter cleanup: ${result.meta ? result.meta.changes : 0} rows deleted`
    );
  },
};
