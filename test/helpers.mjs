/**
 * テスト用の D1 と Worker の呼び出し口。
 * D1 の代わりに Node 内蔵の SQLite (node:sqlite) を使い、テーブルは本番と同じ SQL ファイルから作る。
 */
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.js";

const readSql = (name) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");

/** shrines.sql は投入データを含むため、テーブル定義だけを取り出す */
function shrinesTableSql() {
  const found = readSql("shrines.sql").match(/CREATE TABLE IF NOT EXISTS shrines \([\s\S]*?\n\);/);
  if (!found) throw new Error("shrines.sql に shrines のテーブル定義が見つかりません");
  return found[0];
}

/** D1 のうち Worker が使う部分 (prepare / bind / first / all / run) */
function toD1(sqlite) {
  const statement = (sql, params = []) => ({
    bind: (...values) => statement(sql, values),
    first: async () => sqlite.prepare(sql).get(...params) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
    run: async () => {
      const { changes, lastInsertRowid } = sqlite.prepare(sql).run(...params);
      return { meta: { changes: Number(changes), last_row_id: Number(lastInsertRowid) } };
    },
  });
  return { prepare: (sql) => statement(sql) };
}

// 基準にする神社。各テストの現在地はここからの距離で決める
export const BASE = { lat: 36.65, lon: 138.18 };

/** lat だけを動かし、BASE から北へ m メートルの地点を返す */
export function north(m) {
  return { lat: BASE.lat + (m / 6371000) * (180 / Math.PI), lon: BASE.lon };
}

export function createEnv() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(shrinesTableSql());
  for (const file of [
    "migrate_shrines_lat_lon_index.sql",
    "feedback.sql",
    "goshuin.sql",
    "migrate_rate_limit_counter.sql",
  ]) {
    sqlite.exec(readSql(file));
  }

  return {
    env: { DB: toD1(sqlite) },
    rows: (sql, ...params) => sqlite.prepare(sql).all(...params).map((r) => ({ ...r })),
    exec: (sql) => sqlite.exec(sql),
    addShrine(shrine) {
      const s = {
        id: "s1",
        name: "諏訪神社",
        ...BASE,
        prefecture: "長野県",
        type: "shrine",
        is_active: 1,
        location_source: "osm",
        address: null,
        ...shrine,
      };
      sqlite
        .prepare(
          "INSERT INTO shrines (id, name, lat, lon, prefecture, type, is_active, location_source, address) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
        )
        .run(s.id, s.name, s.lat, s.lon, s.prefecture, s.type, s.is_active, s.location_source, s.address);
      return s;
    },
  };
}

export const FRONTEND = "https://tomu-ai963.github.io";

/** Worker を呼び、{ status, headers, body } を返す */
export async function call(env, method, path, { body, rawBody, origin = FRONTEND, ip = "192.0.2.1" } = {}) {
  const headers = { "CF-Connecting-IP": ip };
  if (origin) headers.Origin = origin;
  if (body !== undefined || rawBody !== undefined) headers["Content-Type"] = "application/json";
  const res = await worker.fetch(
    new Request(`https://shrine-api.example${path}`, {
      method,
      headers,
      body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)),
    }),
    env
  );
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
}

export const get = (env, path, options) => call(env, "GET", path, options);
export const post = (env, path, body, options) => call(env, "POST", path, { body, ...options });
