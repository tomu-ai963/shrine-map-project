/**
 * POST /feedback — データ修正フィードバック・未登録社寺の新規追加申請・位置の報告の登録。
 */
import { json, parseShrineId, rateLimitResponse, readJson } from "./common.js";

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
const MAX_SHRINE_NAME_LEN = 200;
const MAX_ISSUE_TYPE_LEN = 100;
const MAX_COMMENT_LEN = 1000;

const RATE_LIMIT = { scope: "feedback", max: 5, windowS: 60 };

// issue_type: 必須。新規追加申請 (new_shrine / new_temple) と位置の報告は単独指定のみ、
// それ以外はカンマ区切りの各値が許可リストに含まれること。
function parseIssueType(value) {
  const issueType = typeof value === "string" ? value : "";
  if (!issueType || issueType.length > MAX_ISSUE_TYPE_LEN) {
    return { error: "issue_type が不正です" };
  }
  const isNewPlace = NEW_PLACE_ISSUE_TYPES.has(issueType);
  const isLocationReport = issueType === LOCATION_REPORT_ISSUE_TYPE;
  if (
    !isNewPlace &&
    !isLocationReport &&
    issueType.split(",").some((t) => !ALLOWED_ISSUE_TYPES.has(t))
  ) {
    return {
      error: "issue_type に許可されていない値が含まれています",
      allowed: [...ALLOWED_ISSUE_TYPES, ...NEW_PLACE_ISSUE_TYPES, LOCATION_REPORT_ISSUE_TYPE],
    };
  }
  return { issueType, isNewPlace, isLocationReport };
}

// 任意の文字列。長さ上限を超えるものは拒否
function parseOptionalText(value, name, maxLength) {
  const text = value != null ? String(value) : null;
  if (text && text.length > maxLength) {
    return { error: `${name} は${maxLength}文字以内にしてください` };
  }
  return { text };
}

// 座標は任意項目。未送信 (null/undefined) は null のまま保存するが、
// 送信された場合は数値かつ妥当な範囲を要求し、範囲外は拒否する
// (以前は範囲外を黙って null 保存していた)。
// 日本国内チェックは行わない — 世界中どこからでも投稿できる前提を維持。
function parseOptionalCoordinate(value, name, max) {
  if (value == null) return { coordinate: null };
  if (typeof value !== "number" || value < -max || value > max) {
    return { error: `${name} が範囲外です (-${max}〜${max})` };
  }
  return { coordinate: value };
}

// 本文を検証し、保存する値にそろえる。不正なら { error } を返す
function parseFeedback(body) {
  const issue = parseIssueType(body.issue_type);
  if (issue.error) return issue;
  const { issueType, isNewPlace, isLocationReport } = issue;

  // shrine_id: 既存ピンへの修正では必須。新規追加申請は null 固定。
  const shrineId = isNewPlace ? null : parseShrineId(body.shrine_id);
  if (!isNewPlace && !shrineId) return { error: "shrine_id が不正です" };

  const name = parseOptionalText(body.shrine_name, "shrine_name", MAX_SHRINE_NAME_LEN);
  if (name.error) return name;
  const comment = parseOptionalText(body.comment, "comment", MAX_COMMENT_LEN);
  if (comment.error) return comment;
  const lat = parseOptionalCoordinate(body.lat, "lat", 90);
  if (lat.error) return lat;
  const lon = parseOptionalCoordinate(body.lon, "lon", 180);
  if (lon.error) return lon;

  // 新規追加申請: 名前と位置が無ければ運用者が確認できないため必須にする
  const hasPosition = lat.coordinate != null && lon.coordinate != null;
  if (isNewPlace && !name.text?.trim()) {
    return { error: "新規追加申請では shrine_name が必須です" };
  }
  if (isNewPlace && !hasPosition) {
    return { error: "新規追加申請では lat / lon が必須です" };
  }
  if (isLocationReport && !hasPosition) {
    return { error: "位置の報告では lat / lon が必須です" };
  }

  return {
    shrineId,
    shrineName: name.text,
    issueType,
    comment: comment.text,
    lat: lat.coordinate,
    lon: lon.coordinate,
  };
}

export async function handleFeedback(request, env, cors) {
  const limited = await rateLimitResponse(request, env, cors, RATE_LIMIT);
  if (limited) return limited;

  const { body, error } = await readJson(request);
  if (error) return json({ error }, 400, cors);

  const feedback = parseFeedback(body);
  if (feedback.error) return json(feedback, 400, cors);

  // 既存ピンへの修正: shrine_id が shrines テーブルに実在するか確認してから書き込む
  if (feedback.shrineId != null) {
    const shrine = await env.DB.prepare("SELECT id FROM shrines WHERE id = ?")
      .bind(feedback.shrineId)
      .first();
    if (!shrine) return json({ error: "存在しない shrine_id です" }, 400, cors);
  }

  const result = await env.DB.prepare(
    "INSERT INTO feedback (shrine_id, shrine_name, issue_type, comment, lat, lon, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, datetime('now'))"
  )
    .bind(
      feedback.shrineId,
      feedback.shrineName,
      feedback.issueType,
      feedback.comment,
      feedback.lat,
      feedback.lon
    )
    .run();

  return json(
    { ok: true, id: result.meta ? result.meta.last_row_id : null },
    201,
    cors
  );
}
