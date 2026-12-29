import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import worker from "../src/index.js";
import { BASE, call, createEnv, FRONTEND, get, north, post } from "./helpers.mjs";

const DEVICE = "3f2b8c1e-5d4a-4b6f-8a7c-9e0d1c2b3a4f";
const AT = `lat=${BASE.lat}&lon=${BASE.lon}`;

let db;
beforeEach(() => {
  db = createEnv();
});
afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

// ---- 呼び出し元の制限 ----

test("書き込みは、許可していないサイトからだと 403 で拒否し、何も保存しない", async () => {
  db.addShrine();
  const checkin = { device_id: DEVICE, shrine_id: "s1", ...BASE };
  const report = { shrine_id: "s1", issue_type: "comment_only" };
  for (const origin of ["https://evil.example", "null", "https://localhost:3000", `${FRONTEND}.evil.example`]) {
    for (const [path, body] of [["/checkin", checkin], ["/feedback", report]]) {
      const res = await post(db.env, path, body, { origin });
      assert.equal(res.status, 403, `${origin} ${path}`);
      assert.deepEqual(res.body, { error: "origin not allowed" });
    }
  }
  for (const table of ["goshuin_collection", "feedback", "rate_limit_counter"]) {
    assert.deepEqual(db.rows(`SELECT COUNT(*) AS n FROM ${table}`), [{ n: 0 }], table);
  }
});

test("書き込みは、公開サイト・ローカル開発・Origin なしから受け付ける", async () => {
  db.addShrine();
  for (const origin of [FRONTEND, "http://localhost:3000", "http://127.0.0.1", null]) {
    const res = await post(db.env, "/feedback", { shrine_id: "s1", issue_type: "comment_only" }, { origin });
    assert.equal(res.status, 201, String(origin));
  }
});

test("CORS ヘッダーは許可したサイトだけを返し、読み取りはどこからでも処理する", async () => {
  const allow = async (origin) => {
    const res = await get(db.env, "/health", { origin });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Vary"), "Origin");
    return res.headers.get("Access-Control-Allow-Origin");
  };
  assert.equal(await allow("http://localhost:3000"), "http://localhost:3000");
  assert.equal(await allow("https://evil.example"), FRONTEND);

  const preflight = await call(db.env, "OPTIONS", "/checkin");
  assert.equal(preflight.status, 204);
  assert.equal(preflight.body, null);
  assert.equal(preflight.headers.get("Access-Control-Allow-Methods"), "GET, POST, OPTIONS");
});

test("ない道筋とメソッド違いは 404、DB の失敗は中身を出さずに 500", async () => {
  for (const [method, path] of [["GET", "/none"], ["GET", "/checkin"], ["POST", "/goshuin"]]) {
    const res = await call(db.env, method, path);
    assert.equal(res.status, 404);
    assert.deepEqual(res.body.endpoints, [
      "GET /nearby", "GET /estimated", "GET /health", "GET /goshuin", "POST /feedback", "POST /checkin",
    ]);
  }

  const error = mock.method(console, "error", () => {});
  db.exec("DROP TABLE shrines");
  const res = await get(db.env, "/health");
  assert.equal(res.status, 500);
  assert.deepEqual(res.body, { error: "internal error" });
  assert.equal(error.mock.callCount(), 1);
});

// ---- 読み取り ----

test("/nearby は半径内の有効な社寺を近い順に返す", async () => {
  db.addShrine({ id: "far", ...north(900) });
  db.addShrine({ id: "near", ...north(100), location_source: "gsi_symbol" });
  db.addShrine({ id: "temple", ...north(500), type: "temple" });
  db.addShrine({ id: "outside", ...north(1100) });
  db.addShrine({ id: "gone", ...north(50), is_active: 0 });

  const res = await get(db.env, `/nearby?${AT}&radius=1000`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.results.map((r) => [r.id, r.distance_m, r.location_confirmed]), [
    ["near", 100, false],
    ["temple", 500, true],
    ["far", 900, true],
  ]);
  assert.ok(!("location_source" in res.body.results[0]));
  assert.deepEqual([res.body.count, res.body.radius_m, res.body.origin], [3, 1000, BASE]);

  const ids = async (query) => (await get(db.env, `/nearby?${AT}&${query}`)).body.results.map((r) => r.id);
  assert.deepEqual(await ids("radius=1000&type=temple"), ["temple"]);
  assert.deepEqual(await ids("radius=1000&limit=1"), ["near"]);
  assert.equal((await get(db.env, `/nearby?${AT}`)).body.radius_m, 3000);
  assert.equal((await get(db.env, `/nearby?${AT}&radius=999999`)).body.radius_m, 50000);
});

test("/nearby と /estimated は、不正な座標を 400 で拒否する", async () => {
  for (const path of ["/nearby", "/estimated"]) {
    for (const query of ["", "lat=36", "lat=a&lon=138", "lat=91&lon=138", "lat=36&lon=181"]) {
      assert.equal((await get(db.env, `${path}?${query}&q=諏訪`)).status, 400, `${path}?${query}`);
    }
  }
});

test("/estimated は、位置が推定の社寺だけを名前と住所で探す", async () => {
  db.addShrine({ id: "a", name: "諏訪神社", ...north(2000), location_source: "address_oaza", address: "飯山市大字瑞穂" });
  db.addShrine({ id: "b", name: "諏訪社", ...north(1000), location_source: "site", address: "中野市" });
  db.addShrine({ id: "c", name: "嶽諏訪宮", ...north(3000), location_source: "gsi_symbol" });
  db.addShrine({ id: "sure", name: "諏訪神社", ...north(10) });
  db.addShrine({ id: "gone", name: "諏訪神社", location_source: "site", is_active: 0 });
  db.addShrine({ id: "outside", name: "諏訪神社", ...north(30100), location_source: "site" });

  const search = async (q) => (await get(db.env, `/estimated?${AT}&q=${encodeURIComponent(q)}`)).body;
  const ids = async (q) => (await search(q)).results.map((r) => r.id);
  assert.deepEqual(await ids("諏訪神社"), ["b", "a", "c"]);
  assert.deepEqual(await ids("諏訪神社 飯山"), ["a"]);
  assert.deepEqual(await ids("岳諏訪"), ["c"], "旧字体と新字体をそろえて比べる");
  const [first] = (await search("諏訪 中野")).results;
  assert.deepEqual([first.address, first.location_confirmed, first.distance_m], ["中野市", false, 1000]);

  for (const q of ["", "あ".repeat(51)]) {
    assert.equal((await get(db.env, `/estimated?${AT}&q=${encodeURIComponent(q)}`)).status, 400);
  }
});

test("/goshuin は、その端末の御朱印だけを日付順に返す", async () => {
  db.addShrine();
  db.addShrine({ id: "s2", name: "善光寺", type: "temple", is_active: 0 });
  const other = DEVICE.replace(/^./, "a");
  db.exec(`INSERT INTO goshuin_collection (device_id, shrine_id, checked_in_at, created_at) VALUES
    ('${DEVICE}', 's1', '2026-12-20', ''), ('${DEVICE}', 's2', '2026-12-10', ''), ('${other}', 's1', '2026-12-01', '')`);
  const res = await get(db.env, `/goshuin?device_id=${DEVICE}`);
  assert.deepEqual(res.body, {
    count: 2,
    results: [
      { id: "s2", date: "2026-12-10", name: "善光寺", prefecture: "長野県", type: "temple" },
      { id: "s1", date: "2026-12-20", name: "諏訪神社", prefecture: "長野県", type: "shrine" },
    ],
  });
  assert.equal((await get(db.env, "/goshuin?device_id=x")).status, 400);
});

test("/health は有効な件数と全件数を返す", async () => {
  assert.deepEqual((await get(db.env, "/health")).body, { status: "ok", shrines: 0, total: 0 });
  db.addShrine();
  db.addShrine({ id: "gone", is_active: 0 });
  assert.deepEqual((await get(db.env, "/health")).body, { status: "ok", shrines: 1, total: 2 });
});

// ---- 定期実行 ----

test("scheduled は、1時間より古い回数の記録だけを消す", async () => {
  const now = 1_800_000_000;
  mock.timers.enable({ apis: ["Date"], now: now * 1000 });
  mock.method(console, "log", () => {});
  db.exec(`INSERT INTO rate_limit_counter VALUES
    ('checkin', 'old', ${now - 3601}, 1), ('checkin', 'edge', ${now - 3600}, 1), ('checkin', 'new', ${now}, 1)`);
  await worker.scheduled({}, db.env);
  assert.deepEqual(db.rows("SELECT ip FROM rate_limit_counter ORDER BY window_start"), [{ ip: "edge" }, { ip: "new" }]);
});
