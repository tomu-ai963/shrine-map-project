import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { BASE, call, createEnv, post } from "./helpers.mjs";

let db;
let ipCount;
beforeEach(() => {
  mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-29T03:00:00Z") });
  db = createEnv();
  db.addShrine();
  ipCount = 0;
});
afterEach(() => mock.timers.reset());

// 回数制限に当たらないよう、指定がなければ毎回違うIPから送る
const feedback = (body, options) => post(db.env, "/feedback", body, { ip: `ip-${ipCount++}`, ...options });
const saved = () =>
  db.rows("SELECT shrine_id, shrine_name, issue_type, comment, lat, lon, status FROM feedback ORDER BY id");

test("既存の社寺への修正報告を保存する", async () => {
  const res = await feedback({
    shrine_id: "s1",
    shrine_name: "諏訪神社",
    issue_type: "name_mismatch,location_minor",
    comment: "看板の名前が違う",
    ...BASE,
  });
  assert.equal(res.status, 201);
  assert.deepEqual(res.body, { ok: true, id: 1 });
  assert.deepEqual(saved(), [
    {
      shrine_id: "s1",
      shrine_name: "諏訪神社",
      issue_type: "name_mismatch,location_minor",
      comment: "看板の名前が違う",
      ...BASE,
      status: "open",
    },
  ]);
  assert.match(db.rows("SELECT created_at FROM feedback")[0].created_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
});

test("修正報告は、名前・コメント・座標がなくてもよい", async () => {
  for (const issue_type of ["name_mismatch", "location_minor", "location_major", "not_exist", "comment_only"]) {
    assert.equal((await feedback({ shrine_id: "s1", issue_type })).status, 201, issue_type);
  }
  assert.deepEqual(saved()[0], {
    shrine_id: "s1", shrine_name: null, issue_type: "name_mismatch", comment: null, lat: null, lon: null, status: "open",
  });
});

test("新規追加の申請は、送られた shrine_id を捨てて保存する", async () => {
  for (const issue_type of ["new_shrine", "new_temple"]) {
    const res = await feedback({ issue_type, shrine_id: "s1", shrine_name: "新しい社", ...BASE });
    assert.equal(res.status, 201);
  }
  assert.deepEqual(saved().map((r) => [r.issue_type, r.shrine_id]), [["new_shrine", null], ["new_temple", null]]);
});

test("位置の報告は shrine_id と現在地をそのまま保存する", async () => {
  const res = await feedback({ issue_type: "location_report", shrine_id: "s1", ...BASE });
  assert.equal(res.status, 201);
  assert.deepEqual([saved()[0].shrine_id, saved()[0].lat, saved()[0].lon], ["s1", BASE.lat, BASE.lon]);
});

test("論理削除された社寺にも報告できる", async () => {
  db.addShrine({ id: "gone", is_active: 0 });
  assert.equal((await feedback({ shrine_id: "gone", issue_type: "comment_only" })).status, 201);
});

// 種類ごとの必須項目が欠けると 400 で拒否する
for (const [name, [body, error]] of Object.entries({
  "種類なし": [{ shrine_id: "s1" }, "issue_type が不正です"],
  "種類が長すぎる": [{ shrine_id: "s1", issue_type: "a".repeat(101) }, "issue_type が不正です"],
  "修正報告: shrine_id なし": [{ issue_type: "comment_only" }, "shrine_id が不正です"],
  "修正報告: shrine_id が長すぎる": [{ issue_type: "comment_only", shrine_id: "a".repeat(65) }, "shrine_id が不正です"],
  "修正報告: 存在しない社寺": [{ issue_type: "comment_only", shrine_id: "none" }, "存在しない shrine_id です"],
  "新規申請: 名前なし": [{ issue_type: "new_shrine", ...BASE }, "新規追加申請では shrine_name が必須です"],
  "新規申請: 名前が空白だけ": [{ issue_type: "new_shrine", shrine_name: "  ", ...BASE }, "新規追加申請では shrine_name が必須です"],
  "新規申請: 座標なし": [{ issue_type: "new_temple", shrine_name: "寺" }, "新規追加申請では lat / lon が必須です"],
  "新規申請: lon だけなし": [{ issue_type: "new_temple", shrine_name: "寺", lat: 36 }, "新規追加申請では lat / lon が必須です"],
  "位置の報告: shrine_id なし": [{ issue_type: "location_report", ...BASE }, "shrine_id が不正です"],
  "位置の報告: 座標なし": [{ issue_type: "location_report", shrine_id: "s1" }, "位置の報告では lat / lon が必須です"],
  "位置の報告: lon だけなし": [{ issue_type: "location_report", shrine_id: "s1", lat: 36 }, "位置の報告では lat / lon が必須です"],
  "位置の報告: 存在しない社寺": [{ issue_type: "location_report", shrine_id: "none", ...BASE }, "存在しない shrine_id です"],
})) {
  test(`必須項目: ${name}`, async () => {
    const res = await feedback(body);
    assert.equal(res.status, 400);
    assert.deepEqual(res.body, { error });
    assert.equal(saved().length, 0);
  });
}

test("許可されていない種類と、単独専用の種類の混在を拒否する", async () => {
  for (const issue_type of ["spam", "comment_only,spam", "comment_only,new_shrine", "location_report,comment_only", "comment_only,"]) {
    const res = await feedback({ shrine_id: "s1", issue_type, shrine_name: "社", ...BASE });
    assert.equal(res.status, 400, issue_type);
    assert.deepEqual(res.body.allowed, [
      "name_mismatch", "location_minor", "location_major", "not_exist", "comment_only",
      "new_shrine", "new_temple", "location_report",
    ]);
  }
  assert.equal(saved().length, 0);
});

test("名前は200文字、コメントは1000文字まで", async () => {
  const base = { shrine_id: "s1", issue_type: "comment_only" };
  assert.equal((await feedback({ ...base, shrine_name: "あ".repeat(200), comment: "い".repeat(1000) })).status, 201);
  assert.match((await feedback({ ...base, shrine_name: "あ".repeat(201) })).body.error, /shrine_name は200文字以内/);
  assert.match((await feedback({ ...base, comment: "い".repeat(1001) })).body.error, /comment は1000文字以内/);
  assert.equal(saved().length, 1);
});

test("座標は世界中を受け付け、範囲外と数値以外を拒否する", async () => {
  const base = { shrine_id: "s1", issue_type: "location_minor" };
  assert.equal((await feedback({ ...base, lat: -90, lon: 180 })).status, 201);
  for (const [input, error] of [
    [{ lat: 90.1 }, /lat が範囲外/],
    [{ lat: "36" }, /lat が範囲外/],
    [{ lon: -180.1 }, /lon が範囲外/],
    [{ lon: "138" }, /lon が範囲外/],
  ]) {
    const res = await feedback({ ...base, ...input });
    assert.equal(res.status, 400);
    assert.match(res.body.error, error);
  }
});

test("本文が JSON のオブジェクトでなければ 400 で拒否する", async () => {
  for (const [i, rawBody] of ["{", "null", "5", "[]"].entries()) {
    const res = await call(db.env, "POST", "/feedback", { rawBody, ip: `broken-${i}` });
    assert.equal(res.status, 400, rawBody);
    assert.equal(res.body.error, "invalid JSON body");
  }
  assert.equal(saved().length, 0);
});

test("同じIPからは1分に5回まで。壊れたリクエストも数え、次の1分で戻る", async () => {
  const ip = "192.0.2.9";
  const body = { shrine_id: "s1", issue_type: "comment_only" };
  const broken = await call(db.env, "POST", "/feedback", { rawBody: "{", ip });
  assert.equal(broken.status, 400);
  assert.equal(broken.body.error, "invalid JSON body");
  for (let i = 0; i < 4; i++) assert.equal((await feedback(body, { ip })).status, 201);
  assert.equal((await feedback(body, { ip })).status, 429);
  assert.equal(saved().length, 4);
  assert.equal((await feedback(body)).status, 201, "別のIPは影響を受けない");

  mock.timers.tick(60_000);
  assert.equal((await feedback(body, { ip })).status, 201);
});
