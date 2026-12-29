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

import { handleCheckin } from "./checkin.js";
import { CHECKIN_LOCATION_SOURCES, DEVICE_ID_RE, haversine, json } from "./common.js";
import { handleFeedback } from "./feedback.js";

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

// scheduled (Cron Trigger) が期限切れウィンドウを削除するときの保持秒数。
// 最長ウィンドウ幅(60秒)より十分長ければ判定には影響しない。
const RATE_RETENTION_S = 3600;

/* ---------- /estimated (推定位置の社寺を名前で探す) の設定 ---------- */
const ESTIMATED_RADIUS_M = 30000; // 推定位置のずれは、測定した範囲で最大 12.4km
const ESTIMATED_LIMIT = 30;
const MAX_QUERY_LEN = 50;
// 旧字体・異体字の対応 (scripts/jinjacho/common.py の OLD と同じ考え方)
const OLD_KANJI = "縣國澤濱邊齋齊龍嶋寶實櫻藏嶽髙冨﨑桒廣圓榮彌壽驛澁瀧淺黑德惠條";
const NEW_KANJI = "県国沢浜辺斎斉竜島宝実桜蔵岳高富崎桑広円栄弥寿駅渋滝浅黒徳恵条";
const KANJI_MAP = new Map([...OLD_KANJI].map((c, i) => [c, [...NEW_KANJI][i]]));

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
