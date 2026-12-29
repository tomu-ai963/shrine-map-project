/**
 * POST /checkin — サーバー側で距離を検証するチェックイン。
 * body: { device_id, shrine_id, lat, lon, accuracy?, checked_in_at? }
 * shrines テーブルの正式な座標との Haversine 距離が CHECKIN_RADIUS_M 以内の
 * 場合のみ goshuin_collection へ保存する。座標偽装でUI判定を回避しても、
 * 送信座標が社寺から離れていればここで拒否される。
 * checked_in_at はオフライン保留記録の復帰確定用 (チェックイン当日の日付を保持する)。
 */
import {
  CHECKIN_LOCATION_SOURCES,
  DEVICE_ID_RE,
  haversine,
  json,
  parseShrineId,
  rateLimitResponse,
  readJson,
} from "./common.js";

const RATE_LIMIT = { scope: "checkin", max: 10, windowS: 60 };

const CHECKIN_RADIUS_M = 100; // チェックイン可能距離 (クライアントUIの閾値と同値)

// 日本国内のおおよその範囲。これを外れる座標は偽装か取得失敗として拒否する。
const JAPAN_BBOX = { minLat: 20, maxLat: 46, minLon: 122, maxLon: 154 };
const MAX_ACCURACY_M = 1000; // これより精度が悪い測位ではチェックインを拒否
const ACCURACY_WARN_M = 500; // これより悪い精度は警告付きで受理
// GPS精度が悪い分だけ距離判定を緩和する (accuracy の半分、ただし上限あり)。
// 上限を設けるのは「accuracy を大きく申告するほど遠くからチェックインできる」
// という不正の余地を広げないため。最大でも 100 + 100 = 200m まで。
const ACCURACY_ALLOWANCE_RATIO = 0.5;
const ACCURACY_ALLOWANCE_MAX_M = 100;

// checked_in_at は YYYY-MM-DD のみ許可 (それ以外はサーバー日付で補完)
const CHECKED_IN_AT_RE = /^\d{4}-\d{2}-\d{2}$/;
// checked_in_at で遡れる最大日数 (オフライン保留記録の復帰確定を想定)
const CHECKIN_BACKDATE_MAX_DAYS = 30;

// 座標: 数値かつ日本国内のおおよその範囲のみ受け付ける
function isInJapan(lat, lon) {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= JAPAN_BBOX.minLat &&
    lat <= JAPAN_BBOX.maxLat &&
    lon >= JAPAN_BBOX.minLon &&
    lon <= JAPAN_BBOX.maxLon
  );
}

// 社寺と現在地を検証する。不正なら { error, status } を返す
function parseCheckin(body) {
  const shrineId = parseShrineId(body.shrine_id);
  if (!shrineId) return { error: "shrine_id が不正です", status: 400 };

  const { lat, lon } = body;
  if (!isInJapan(lat, lon)) {
    return { error: "lat / lon が不正です (日本国内の座標のみ)", status: 400 };
  }

  // accuracy: 任意。数値でない・負の値は拒否。
  const accuracy = body.accuracy ?? null;
  if (accuracy != null && (!Number.isFinite(accuracy) || accuracy < 0)) {
    return { error: "accuracy が不正です", status: 400 };
  }
  // 極端に精度が悪い測位は位置の信頼性がないため拒否 (再取得を促す)
  if (accuracy != null && accuracy > MAX_ACCURACY_M) {
    return {
      error: `GPS精度が悪すぎます (±${Math.round(accuracy)}m)。位置情報を再取得してからお試しください`,
      status: 403,
    };
  }
  return { shrineId, lat, lon, accuracy };
}

// チェックインできる距離の上限。GPS精度が悪い分は緩和するが、上限付き (最大 200m) にして
// accuracy の過大申告による遠隔チェックインを防ぐ。
function checkinThreshold(accuracy) {
  const allowance =
    accuracy != null
      ? Math.min(accuracy * ACCURACY_ALLOWANCE_RATIO, ACCURACY_ALLOWANCE_MAX_M)
      : 0;
  return Math.round(CHECKIN_RADIUS_M + allowance);
}

// 今日から daysAgo 日前の日付 (日本時間・YYYY-MM-DD)
function jstDate(daysAgo = 0) {
  return new Date(Date.now() + 9 * 3600 * 1000 - daysAgo * 86400 * 1000)
    .toISOString()
    .slice(0, 10);
}

// 2026-12-00 や 2026-11-31 のような、形だけ正しい日付を除く
function isRealDate(ymd) {
  const date = new Date(`${ymd}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === ymd;
}

/**
 * 保存する日付を決める。checked_in_at は任意で、オフライン保留記録の復帰確定で
 * チェックイン当日の日付を保持するために受け付ける。形式不正・実在しない日付・未来日・遡り上限超過は
 * 本日(JST)へフォールバックする (距離検証こそが本体であり、
 * 日付は本人のコレクション表示にしか使われないため拒否より寛容さを優先)。
 */
function resolveCheckinDate(requested) {
  const today = jstDate();
  const accepted =
    typeof requested === "string" &&
    CHECKED_IN_AT_RE.test(requested) &&
    isRealDate(requested) &&
    requested <= today &&
    requested >= jstDate(CHECKIN_BACKDATE_MAX_DAYS);
  return accepted ? requested : today;
}

export async function handleCheckin(request, env, cors) {
  const { body, error } = await readJson(request);
  if (error) return json({ error }, 400, cors);

  const deviceId = typeof body.device_id === "string" ? body.device_id.trim() : "";
  if (!DEVICE_ID_RE.test(deviceId)) {
    return json({ error: "device_id が不正です (UUID形式のみ)" }, 400, cors);
  }

  const limited = await rateLimitResponse(request, env, cors, RATE_LIMIT);
  if (limited) return limited;

  const checkin = parseCheckin(body);
  if (checkin.error) return json({ error: checkin.error }, checkin.status, cors);
  const { shrineId, lat, lon, accuracy } = checkin;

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

  // サーバー側の距離判定 (ここが本体)
  const threshold = checkinThreshold(accuracy);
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

  const checkedInAt = resolveCheckinDate(body.checked_in_at);
  if (body.checked_in_at != null && body.checked_in_at !== checkedInAt) {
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
      // 精度が極端に悪い場合は警告のみ
      warning:
        accuracy != null && accuracy > ACCURACY_WARN_M
          ? `GPS精度が低いため位置が不正確な可能性があります (±${Math.round(accuracy)}m)`
          : undefined,
    },
    201,
    cors
  );
}
