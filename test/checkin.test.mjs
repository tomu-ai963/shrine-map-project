import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { BASE, call, createEnv, north, post } from "./helpers.mjs";

const DEVICE = "3f2b8c1e-5d4a-4b6f-8a7c-9e0d1c2b3a4f";
// 日本時間では 2026-12-30 0:30。UTC の日付と1日ずれる時刻にして、日本時間で数えることも確かめる
const NOW = new Date("2026-12-29T15:30:00Z");

let db;
let warn;
beforeEach(() => {
  mock.timers.enable({ apis: ["Date"], now: NOW });
  warn = mock.method(console, "warn", () => {});
  db = createEnv();
  db.addShrine();
});
afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

const checkin = (body, options) =>
  post(db.env, "/checkin", { device_id: DEVICE, shrine_id: "s1", ...BASE, ...body }, options);
const saved = () => db.rows("SELECT device_id, shrine_id, checked_in_at FROM goshuin_collection ORDER BY id");

test("境内からのチェックインを、日本時間の今日の日付で保存する", async () => {
  const res = await checkin({ accuracy: 10 });
  assert.equal(res.status, 201);
  assert.deepEqual(res.body, { ok: true, inserted: 1, distance_m: 0 });
  assert.deepEqual(saved(), [{ device_id: DEVICE, shrine_id: "s1", checked_in_at: "2026-12-30" }]);
});

test("同じ社寺の2回目は inserted: 0 を返し、最初の日付を残す", async () => {
  await checkin({ checked_in_at: "2026-12-20" });
  const res = await checkin();
  assert.equal(res.status, 201);
  assert.equal(res.body.inserted, 0);
  assert.deepEqual(saved().map((r) => r.checked_in_at), ["2026-12-20"]);
});

// 距離の上限は 100m + 精度の半分で、加算は 100m まで
for (const [accuracy, threshold] of [
  [undefined, 100],
  [0, 100],
  [100, 150],
  [200, 200],
  [1000, 200], // 精度を大きく申告しても 200m より広がらない
]) {
  test(`距離: accuracy=${accuracy} の上限は ${threshold}m`, async () => {
    const outside = await checkin({ ...north(threshold + 1), accuracy });
    assert.equal(outside.status, 403);
    assert.equal(outside.body.distance_m, threshold + 1);
    assert.equal(outside.body.threshold_m, threshold);
    assert.match(outside.body.error, /社寺から離れすぎています/);
    assert.equal(saved().length, 0);

    const inside = await checkin({ ...north(threshold), accuracy });
    assert.equal(inside.status, 201);
    assert.equal(inside.body.distance_m, threshold);
  });
}

test("東西と斜めの距離も正しく測る", async () => {
  // 北緯36.65度では、経度0.001度は約89.2m、緯度0.001度は約111.2m
  assert.equal((await checkin({ lon: BASE.lon + 0.001 })).body.distance_m, 89);
  assert.equal((await checkin({ lon: BASE.lon - 0.002 })).body.distance_m, 178);
  assert.equal((await checkin({ lat: BASE.lat + 0.001, lon: BASE.lon + 0.001 })).body.distance_m, 143);
});

test("精度は 500m を超えると警告を付け、1000m を超えると拒否する", async () => {
  assert.equal((await checkin({ accuracy: 500 })).body.warning, undefined);
  assert.match((await checkin({ accuracy: 501 })).body.warning, /±501m/);
  assert.equal((await checkin({ accuracy: 1000 })).status, 201);
  const res = await checkin({ accuracy: 1001 });
  assert.equal(res.status, 403);
  assert.match(res.body.error, /GPS精度が悪すぎます/);
});

// 位置が確かな社寺だけチェックインできる
for (const [source, status] of Object.entries({
  osm: 201, address_banchi: 201, site_symbol: 201, user_report: 201,
  gsi_symbol: 403, address_oaza: 403, site: 403,
})) {
  test(`位置の出どころ: ${source} は ${status}`, async () => {
    db.addShrine({ id: "target", location_source: source });
    const res = await checkin({ shrine_id: "target" });
    assert.equal(res.status, status);
    if (status === 403) assert.match(res.body.error, /位置が推定/);
    assert.equal(saved().length, status === 201 ? 1 : 0);
  });
}

test("存在しない社寺と、論理削除された社寺は拒否する", async () => {
  db.addShrine({ id: "gone", is_active: 0 });
  for (const shrine_id of ["none", "gone"]) {
    const res = await checkin({ shrine_id });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, "存在しない shrine_id です");
  }
  assert.equal(saved().length, 0);
});

// checked_in_at は過去30日以内だけを使い、それ以外は今日の日付にしてログに残す
for (const [given, expected, logged] of [
  ["2026-12-30", "2026-12-30", false],
  ["2026-12-25", "2026-12-25", false],
  ["2026-11-30", "2026-11-30", false], // ちょうど30日前
  ["2026-11-29", "2026-12-30", true],
  ["2026-12-31", "2026-12-30", true], // 未来
  ["2026/12/25", "2026-12-30", true],
  ["2026-12-00", "2026-12-30", true], // 実在しない日付
  ["2026-11-31", "2026-12-30", true],
  [20261225, "2026-12-30", true],
  [null, "2026-12-30", false],
]) {
  test(`日付: ${given} → ${expected}`, async () => {
    const res = await checkin({ checked_in_at: given });
    assert.equal(res.status, 201);
    assert.deepEqual(saved().map((r) => r.checked_in_at), [expected]);
    assert.equal(warn.mock.callCount(), logged ? 1 : 0);
  });
}

// 形の不正な入力は 400 で拒否し、保存しない
for (const [name, [input, error]] of Object.entries({
  "device_id なし": [{ device_id: undefined }, /device_id/],
  "device_id が UUID v4 でない": [{ device_id: "3f2b8c1e-5d4a-1b6f-8a7c-9e0d1c2b3a4f" }, /device_id/],
  "shrine_id なし": [{ shrine_id: undefined }, /shrine_id が不正/],
  "shrine_id が長すぎる": [{ shrine_id: "a".repeat(65) }, /shrine_id が不正/],
  "lat なし": [{ lat: undefined }, /lat \/ lon/],
  "lat が文字列": [{ lat: "36.65" }, /lat \/ lon/],
  "日本より南": [{ lat: 19.9 }, /日本国内/],
  "日本より北": [{ lat: 46.1 }, /日本国内/],
  "日本より西": [{ lon: 121.9 }, /日本国内/],
  "日本より東": [{ lon: 154.1 }, /日本国内/],
  "accuracy が負": [{ accuracy: -1 }, /accuracy/],
  "accuracy が文字列": [{ accuracy: "10" }, /accuracy/],
})) {
  test(`不正な入力: ${name}`, async () => {
    const res = await checkin(input);
    assert.equal(res.status, 400);
    assert.match(res.body.error, error);
    assert.equal(saved().length, 0);
  });
}

test("本文が JSON のオブジェクトでなければ 400 で拒否する", async () => {
  for (const rawBody of ["{", "null", "5", "[]"]) {
    const res = await call(db.env, "POST", "/checkin", { rawBody });
    assert.equal(res.status, 400, rawBody);
    assert.equal(res.body.error, "invalid JSON body");
  }
  assert.equal(saved().length, 0);
});

test("数値の shrine_id と前後の空白を受け付ける", async () => {
  db.addShrine({ id: "123" });
  assert.equal((await checkin({ shrine_id: 123 })).status, 201);
  assert.equal((await checkin({ device_id: ` ${DEVICE} `, shrine_id: " s1 " })).status, 201);
  assert.deepEqual(saved().map((r) => [r.device_id, r.shrine_id]), [[DEVICE, "123"], [DEVICE, "s1"]]);
});

test("同じIPからは1分に10回まで。端末IDを変えても増えず、次の1分で戻る", async () => {
  for (let i = 0; i < 10; i++) {
    const device_id = DEVICE.replace(/^./, String(i));
    assert.equal((await checkin({ device_id })).status, 201);
  }
  const limited = await checkin({ device_id: DEVICE.replace(/^./, "a") });
  assert.equal(limited.status, 429);
  assert.equal(saved().length, 10);
  assert.equal((await checkin({}, { ip: "192.0.2.2" })).status, 201);

  mock.timers.tick(60_000);
  assert.equal((await checkin()).status, 201);
});

test("device_id が不正なリクエストは回数に数えず、それ以降の失敗は数える", async () => {
  await checkin({ device_id: "x" });
  await call(db.env, "POST", "/checkin", { rawBody: "{" });
  assert.deepEqual(db.rows("SELECT n FROM rate_limit_counter"), []);
  await checkin({ shrine_id: "none" });
  assert.deepEqual(db.rows("SELECT scope, ip, n FROM rate_limit_counter"), [{ scope: "checkin", ip: "192.0.2.1", n: 1 }]);
});
