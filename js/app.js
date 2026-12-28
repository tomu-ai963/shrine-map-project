/* ============================================================
   app.js — 地図メイン (MapLibre + 近傍検索API)
   ============================================================ */

/* ---------- 設定 ---------- */
// 近傍検索 Worker の URL。
//  - ローカル確認時 : `wrangler dev` の http://127.0.0.1:8787
//  - 本番(GitHub Pages)時 : デプロイした Worker の URL に書き換える
const API_BASE =
  location.hostname === "localhost" || location.hostname === "127.0.0.1" || location.protocol === "file:"
    ? "http://127.0.0.1:8787"
    : "https://shrine-api.inverted-triangle-leef.workers.dev"; // 本番 Worker

const SEARCH_RADIUS = 5000; // 周辺検索の半径[m]
const SEARCH_LIMIT = 200; // 取得上限 (APIの最大値)
const CHECKIN_RADIUS = 100; // チェックイン可能距離[m]
const FALLBACK = { lat: 35.681, lon: 139.767 }; // GPS不可時のフォールバック(東京駅)

const ACCURACY_WARN_M = 50; // GPS精度がこれより悪ければ警告を表示
const POS_MAX_AGE_MS = 2 * 60 * 1000; // 位置情報の鮮度: 2分超は再取得してからチェックイン
const REPORT_MAX_ACCURACY_M = 100; // 位置の報告: GPS精度がこれより悪ければ受け付けない
const REPORT_MAX_DISTANCE_M = 5000; // 位置の報告: 推定位置からこれより遠ければ現地にいないとみなす
const FIND_MAX_DISTANCE_M = 30000; // 名前で探して報告する場合の上限 (API の検索範囲と同じ)
const RESEARCH_MIN_MOVE_M = 2000; // 地図移動でこの距離以上ズレたら周辺を再検索

/* ---------- 御朱印ストレージ (goshuin-store.js に委譲) ---------- */
function hasGoshuin(id) {
  return GoshuinStore.has(id);
}

// 最後に取得した現在地 (POST /checkin のサーバー側距離検証に送る)
// { lat, lon, accuracy, ts } — ts は取得時刻で、鮮度判定に使う
let mePos = null;

/* ---------- GPS取得 ---------- */
function getPosition(maximumAge = 0) {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error("geolocation unsupported"));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) =>
        resolve({
          lat: pos.coords.latitude,
          lon: pos.coords.longitude,
          accuracy: pos.coords.accuracy != null ? pos.coords.accuracy : null,
          ts: Date.now(),
        }),
      reject,
      { enableHighAccuracy: true, timeout: 8000, maximumAge }
    );
  });
}

// 取得した位置を反映し、精度が悪ければ警告する
function applyPosition(pos, fly) {
  mePos = pos;
  setMe(pos.lat, pos.lon);
  if (fly) map.flyTo({ center: [pos.lon, pos.lat], zoom: 15 });
  if (pos.accuracy != null && pos.accuracy > ACCURACY_WARN_M) {
    toast(`⚠️ 位置精度が低い可能性があります（±${Math.round(pos.accuracy)}m）`);
  }
}

// チェックイン用: 位置が未取得または古い (2分超) 場合は再取得してから返す
async function getFreshPosition() {
  if (mePos && Date.now() - mePos.ts <= POS_MAX_AGE_MS) return mePos;
  try {
    const pos = await getPosition();
    applyPosition(pos, false);
    return pos;
  } catch {
    return mePos; // 再取得失敗時は古い位置のまま (サーバー側判定に委ねる)
  }
}

// 起動時にサーバーと同期 (localStorage 消去後の復元・未送信分の再送)。
// 同期完了で「取得済み」判定が変わりうるが、ポップアップは開くたびに
// 再生成されるため表示は自然に追従する。
GoshuinStore.sync();

/* ---------- トースト ---------- */
/* ---------- 御朱印取得スタンプ演出 ----------
   チェックイン成功時のみ呼ぶ (失敗時は既存のエラートーストに任せる)。
   押印0.32s → ホールド → フェード0.2s の計約0.7秒で resolve する。 */
function playStampSeal() {
  const overlay = document.getElementById("stamp-overlay");
  if (!overlay) return Promise.resolve();
  return new Promise((resolve) => {
    overlay.classList.remove("fade");
    overlay.classList.add("show");
    setTimeout(() => overlay.classList.add("fade"), 500);
    setTimeout(() => {
      overlay.classList.remove("show", "fade");
      resolve();
    }, 720);
  });
}

let toastTimer;
function toast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 3000);
}

/* ---------- 地図初期化 ---------- */
const map = new maplibregl.Map({
  container: "map",
  style: {
    version: 8,
    sources: {
      osm: {
        type: "raster",
        tiles: [
          "https://a.tile.openstreetmap.org/{z}/{x}/{y}.png",
          "https://b.tile.openstreetmap.org/{z}/{x}/{y}.png",
          "https://c.tile.openstreetmap.org/{z}/{x}/{y}.png",
        ],
        tileSize: 256,
        attribution:
          '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' +
          ' | 位置の一部: <a href="https://maps.gsi.go.jp/development/ichiran.html">国土地理院</a>の情報を加工',
      },
    },
    layers: [{ id: "osm", type: "raster", source: "osm" }],
  },
  center: [FALLBACK.lon, FALLBACK.lat],
  zoom: 14,
  // モバイルのピンチズームは地図領域内で有効 (MapLibre 既定値だが明示)。
  // ページ全体のブラウザズームも許可している (アクセシビリティ対応で
  // map.html の viewport から user-scalable=no を撤去済み)。地図キャンバス上の
  // ジェスチャーは MapLibre が touch-action で奪うため両者は競合しない。
  touchZoomRotate: true,
  doubleClickZoom: true,
});
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");

let shrineMarkers = [];

function clearMarkers() {
  shrineMarkers.forEach((m) => m.remove());
  shrineMarkers = [];
}

/* ---------- ポップアップ内容 (DOMで生成しボタンに直接ハンドラを付ける) ---------- */
function buildPopupContent(shrine) {
  const wrap = document.createElement("div");
  wrap.className = "popup";

  const typeLabel = shrine.type === "shrine" ? "神社" : "寺院";
  const estimated = isEstimated(shrine);
  const near = !estimated && shrine.distance_m <= CHECKIN_RADIUS;

  // OSM由来の name / prefecture は信頼できないため textContent で埋め込む(XSS対策)
  const ptype = document.createElement("div");
  ptype.className = "ptype";
  ptype.textContent = `${shrine.prefecture} ・ ${typeLabel}`;
  wrap.appendChild(ptype);

  const pname = document.createElement("div");
  pname.className = "pname";
  pname.textContent = shrine.name;
  wrap.appendChild(pname);

  const pdist = document.createElement("div");
  pdist.className = "pdist" + (near ? " near" : "");
  pdist.textContent = `📍 約 ${shrine.distance_m} m ${near ? "（境内エリア！）" : ""}${estimated ? "（位置は推定）" : ""}`;
  wrap.appendChild(pdist);

  if (estimated) {
    const note = document.createElement("p");
    note.className = "pnote";
    note.textContent =
      "住所から推定した位置です。位置が確認できるまで御朱印は授かれません。";
    wrap.appendChild(note);
    wrap.appendChild(buildLocationReportButton(shrine));
    wrap.appendChild(buildFeedbackLink(shrine));
    return wrap;
  }

  const btn = document.createElement("button");
  btn.className = "btn";

  function render() {
    if (hasGoshuin(shrine.id)) {
      btn.className = "btn btn-done";
      btn.textContent = "✅ 取得済み";
      btn.disabled = true;
    } else if (near) {
      btn.className = "btn btn-checkin";
      btn.textContent = "御朱印を授かる";
      btn.disabled = false;
    } else {
      btn.className = "btn btn-checkin";
      btn.textContent = `100m以内で解放（あと約${shrine.distance_m - CHECKIN_RADIUS}m）`;
      btn.disabled = true;
    }
  }
  render();

  // 正式なチェックイン判定はサーバー (POST /checkin) が距離検証込みで行う。
  // ボタンの活性化 (near 判定) はあくまでUI用の即時フィードバック。
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    btn.textContent = "確認中…";
    // 位置情報が古ければ再取得してから送る (鮮度対策)
    const pos = await getFreshPosition();
    const result = await GoshuinStore.checkin(shrine, pos);
    if (result.ok) {
      // 保存確定後に押印演出 → 完了後に「取得済み」表示へ。
      // オフライン保留 (ok:true, offline:true) も授与成功として演出する
      await playStampSeal();
      toast(
        result.offline
          ? `🎉 ${shrine.name} の御朱印を授かりました（オフラインのため端末に保留保存。オンライン復帰後に位置を確認して確定されます）`
          : `🎉 ${shrine.name} の御朱印を授かりました！`
      );
    } else {
      toast(`⚠️ ${result.error}`);
    }
    render();
  });

  wrap.appendChild(btn);

  wrap.appendChild(buildFeedbackLink(shrine));
  return wrap;
}

// 情報修正フィードバックを開くリンク
function buildFeedbackLink(shrine) {
  const fb = document.createElement("button");
  fb.className = "popup-fb-link";
  fb.textContent = "✏️ 情報を修正する";
  fb.addEventListener("click", () => openFeedbackForm(shrine));
  return fb;
}

/* ---------- 位置が推定の社寺 ----------
 * 住所から位置を推定した社寺はチェックインできない (サーバー側でも拒否する)。
 * 代わりに、現地にいる利用者が自分の現在地を正しい位置として報告できる。
 * 報告は feedback に溜まり、運用者が確認して位置を確定する。 */
function isEstimated(shrine) {
  return shrine.location_confirmed === false; // 旧 Worker の応答には無い項目
}

function buildLocationReportButton(shrine) {
  const LABEL = "現地から位置を報告";
  const btn = document.createElement("button");
  btn.className = "btn btn-checkin";
  btn.textContent = LABEL;
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    btn.textContent = "位置を確認中…";
    const error = await reportLocation(shrine);
    if (error) {
      toast(`⚠️ ${error}`);
      btn.disabled = false;
      btn.textContent = LABEL;
    } else {
      toast("ありがとうございます！確認のうえ位置を修正します");
      btn.textContent = "報告しました";
    }
  });
  return btn;
}

// 現在地を社寺の正しい位置として送る。成功なら null、失敗なら表示用の文言を返す
async function reportLocation(shrine, { maxDistance = REPORT_MAX_DISTANCE_M, note = "" } = {}) {
  if (navigator.onLine === false) return "オフラインです。接続を確認してから再度お試しください";
  let pos;
  try {
    pos = await getPosition(); // 古い位置を送らないよう、必ず取り直す
  } catch {
    return "現在地を取得できませんでした";
  }
  if (pos.accuracy == null || pos.accuracy > REPORT_MAX_ACCURACY_M) {
    return "GPSの精度が低いため報告できません。空の開けた場所で再度お試しください";
  }
  const moved = distanceM(pos.lat, pos.lon, shrine.lat, shrine.lon);
  if (moved > maxDistance) {
    return "推定位置から離れすぎています。現地で報告してください";
  }
  try {
    const res = await fetch(`${API_BASE}/feedback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shrine_id: shrine.id,
        shrine_name: shrine.name,
        issue_type: "location_report",
        comment: `GPS精度 ±${Math.round(pos.accuracy)}m / 推定位置から約${(moved / 1000).toFixed(1)}km${note}`,
        lat: pos.lat,
        lon: pos.lon,
      }),
    });
    if (!res.ok) throw new Error(`API ${res.status}`);
    return null;
  } catch (e) {
    console.error(e);
    return "送信に失敗しました。時間をおいて再度お試しください";
  }
}

/* ---------- ピン描画 ---------- */
function renderShrines(shrines) {
  clearMarkers();
  shrines.forEach((s) => {
    const el = document.createElement("div");
    el.className = "shrine-marker" + (s.type === "temple" ? " temple" : "") + (isEstimated(s) ? " estimated" : "");
    el.textContent = s.type === "shrine" ? "⛩️" : "🏯";

    const popup = new maplibregl.Popup({ offset: 20, closeButton: true }).setDOMContent(
      buildPopupContent(s)
    );

    const marker = new maplibregl.Marker({ element: el })
      .setLngLat([s.lon, s.lat])
      .setPopup(popup)
      .addTo(map);

    shrineMarkers.push(marker);
  });
}

/* ---------- 近傍検索API呼び出し ---------- */
async function fetchNearby(lat, lon) {
  const url = `${API_BASE}/nearby?lat=${lat}&lon=${lon}&radius=${SEARCH_RADIUS}&limit=${SEARCH_LIMIT}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`API ${res.status}`);
  const data = await res.json();
  return data.results || [];
}

let lastSearch = null; // 最後に周辺検索した中心 (moveend 再検索の判定用)

async function loadAround(lat, lon) {
  lastSearch = { lat, lon };
  try {
    const shrines = await fetchNearby(lat, lon);
    renderShrines(shrines);
    if (shrines.length === 0) {
      toast("周辺に登録された社寺が見つかりませんでした");
    } else {
      toast(`周辺の社寺 ${shrines.length} 件を表示中`);
    }
  } catch (e) {
    toast("⚠️ 近傍APIに接続できません（wrangler dev / デプロイ先を確認）");
    console.error(e);
  }
}

// クライアント側の距離計算 (moveend 再検索の判定用。チェックイン判定はサーバー側)
function distanceM(lat1, lon1, lat2, lon2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const a =
    Math.sin(toRad(lat2 - lat1) / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(toRad(lon2 - lon1) / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(a));
}

/* ---------- モーダル共通のフォーカス管理 ----------
 * role="dialog" の div モーダル2種 (フィードバック / 新規追加申請) で共用する。
 *   - 開いたらモーダル本体 (tabindex=-1) へフォーカスを移し、SRに名前を読ませる
 *   - Tab / Shift+Tab はモーダル内の操作可能要素だけを巡回 (フォーカストラップ)
 *   - Escape で閉じる
 *   - 閉じたら開いた元の要素へフォーカスを戻す
 * モーダルは同時に1つしか開かないため、起動元の記憶は1変数でよい。 */
const MODAL_FOCUSABLE_SEL =
  'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

let modalOpener = null; // モーダルを開いた要素 (閉じたときのフォーカス復帰先)

function setupModalA11y(overlay, onClose) {
  const modal = overlay.querySelector(".fb-modal");
  modal.tabIndex = -1; // openModal() のフォーカス移動先にする
  overlay.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key !== "Tab") return;
    const focusables = [...modal.querySelectorAll(MODAL_FOCUSABLE_SEL)];
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    // モーダル本体にフォーカスがある状態 (開いた直後) の Shift+Tab も末尾へ回す
    if (e.shiftKey && (document.activeElement === first || document.activeElement === modal)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  });
}

function openModal(overlay) {
  modalOpener =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  overlay.classList.add("show");
  overlay.querySelector(".fb-modal").focus();
}

function closeModal(overlay) {
  overlay.classList.remove("show");
  // 起動元がDOMから消えている場合 (地図ポップアップが閉じた等) は何もしない
  if (modalOpener && document.contains(modalOpener)) modalOpener.focus();
  modalOpener = null;
}

/* ---------- フィードバックフォーム ---------- */
let fbEls = null; // モーダルのDOM参照(初回生成後キャッシュ)
let fbShrine = null; // 対象の社寺
let fbLocSeverity = ""; // 位置ズレの選択 "minor" | "major" | ""

function buildFeedbackModal() {
  const overlay = document.createElement("div");
  overlay.className = "fb-overlay";
  overlay.innerHTML = `
    <div class="fb-modal" role="dialog" aria-modal="true" aria-labelledby="fb-modal-title">
      <div class="fb-head">
        <span class="fb-title" id="fb-modal-title">情報を修正する</span>
        <button class="fb-close" aria-label="閉じる">×</button>
      </div>
      <div class="fb-target"></div>

      <label class="fb-label" for="fb-name">神社・寺院名のズレ</label>
      <input type="text" class="fb-name" id="fb-name" placeholder="正しい名前があれば入力" />

      <label class="fb-label" id="fb-loc-label">位置のズレ</label>
      <div class="fb-loc" role="group" aria-labelledby="fb-loc-label">
        <button type="button" class="fb-loc-btn" data-sev="minor" aria-pressed="false">少しズレてる</button>
        <button type="button" class="fb-loc-btn" data-sev="major" aria-pressed="false">大きくズレてる</button>
      </div>

      <label class="fb-check">
        <input type="checkbox" class="fb-notexist" />
        <span>この場所には存在しない</span>
      </label>

      <label class="fb-label" for="fb-comment">自由コメント</label>
      <textarea class="fb-comment" id="fb-comment" rows="3" placeholder="お気づきの点をご自由に"></textarea>

      <button class="btn btn-checkin fb-submit">送信する</button>
    </div>
  `;
  document.body.appendChild(overlay);

  const els = {
    overlay,
    target: overlay.querySelector(".fb-target"),
    name: overlay.querySelector(".fb-name"),
    locBtns: overlay.querySelectorAll(".fb-loc-btn"),
    notexist: overlay.querySelector(".fb-notexist"),
    comment: overlay.querySelector(".fb-comment"),
    submit: overlay.querySelector(".fb-submit"),
    close: overlay.querySelector(".fb-close"),
  };

  els.close.addEventListener("click", closeFeedbackForm);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) closeFeedbackForm();
  });
  els.locBtns.forEach((b) => {
    b.addEventListener("click", () => {
      const sev = b.dataset.sev;
      fbLocSeverity = fbLocSeverity === sev ? "" : sev; // トグル
      els.locBtns.forEach((x) => {
        const on = x.dataset.sev === fbLocSeverity;
        x.classList.toggle("active", on);
        x.setAttribute("aria-pressed", String(on)); // 選択状態を支援技術にも公開
      });
    });
  });
  els.submit.addEventListener("click", submitFeedback);
  setupModalA11y(overlay, closeFeedbackForm);

  return els;
}

function openFeedbackForm(shrine) {
  if (!fbEls) fbEls = buildFeedbackModal();
  fbShrine = shrine;
  fbLocSeverity = "";

  // リセット
  fbEls.name.value = "";
  fbEls.comment.value = "";
  fbEls.notexist.checked = false;
  fbEls.locBtns.forEach((x) => {
    x.classList.remove("active");
    x.setAttribute("aria-pressed", "false");
  });
  fbEls.submit.disabled = false;
  fbEls.submit.textContent = "送信する";

  const typeLabel = shrine.type === "shrine" ? "神社" : "寺院";
  fbEls.target.textContent = `対象: ${shrine.name}（${shrine.prefecture}・${typeLabel}）`;
  openModal(fbEls.overlay);
}

function closeFeedbackForm() {
  if (fbEls) closeModal(fbEls.overlay);
  fbShrine = null;
}

async function submitFeedback() {
  if (!fbShrine) return;

  // フィードバックにはローカル保存の救済がないため、オフラインでは送信しない
  if (navigator.onLine === false) {
    toast("📡 オフラインです。接続を確認してから再度お試しください");
    return;
  }

  const nameFix = fbEls.name.value.trim();
  const freeComment = fbEls.comment.value.trim();
  const notExist = fbEls.notexist.checked;

  // issue_type を組み立て
  const issues = [];
  if (nameFix) issues.push("name_mismatch");
  if (fbLocSeverity === "minor") issues.push("location_minor");
  if (fbLocSeverity === "major") issues.push("location_major");
  if (notExist) issues.push("not_exist");

  if (issues.length === 0 && !freeComment) {
    toast("修正したい内容を入力してください");
    return;
  }

  // comment に名前修正候補も含めて保存(スキーマを変えない)
  const commentParts = [];
  if (nameFix) commentParts.push(`正しい名前候補: ${nameFix}`);
  if (freeComment) commentParts.push(freeComment);

  const payload = {
    shrine_id: fbShrine.id,
    shrine_name: fbShrine.name,
    issue_type: issues.join(",") || "comment_only",
    comment: commentParts.join(" / ") || null,
    lat: fbShrine.lat,
    lon: fbShrine.lon,
  };

  fbEls.submit.disabled = true;
  fbEls.submit.textContent = "送信中…";
  try {
    const res = await fetch(`${API_BASE}/feedback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error(`API ${res.status}`);
    closeFeedbackForm();
    toast("ありがとうございます！データ改善に役立てます");
  } catch (e) {
    console.error(e);
    fbEls.submit.disabled = false;
    fbEls.submit.textContent = "送信する";
    toast("⚠️ 送信に失敗しました。時間をおいて再度お試しください");
  }
}

/* ---------- 新規追加申請フォーム ----------
 * 地図に未登録の神社・寺院を申請する。既存の feedback と同じ
 * POST /feedback を issue_type: new_shrine / new_temple で使う。
 * 位置は自動取得 (現在地優先、取得不可なら地図中心) で手入力させない。 */
let nsEls = null; // モーダルのDOM参照(初回生成後キャッシュ)
let nsType = "shrine"; // 種別の選択 "shrine" | "temple"
let nsPos = null; // 申請位置 { lat, lon } (現在地 or 地図中心)
let nsOpenSeq = 0; // 開閉のたびに増やし、古い位置取得の結果を捨てる

function buildNewShrineModal() {
  const overlay = document.createElement("div");
  overlay.className = "fb-overlay";
  overlay.innerHTML = `
    <div class="fb-modal" role="dialog" aria-modal="true" aria-labelledby="ns-modal-title">
      <div class="fb-head">
        <span class="fb-title" id="ns-modal-title">神社・寺院の追加申請</span>
        <button class="fb-close" aria-label="閉じる">×</button>
      </div>
      <div class="ns-pos"></div>

      <label class="fb-label" id="ns-type-label">種別</label>
      <div class="ns-type" role="group" aria-labelledby="ns-type-label">
        <button type="button" class="ns-type-btn" data-type="shrine" aria-pressed="false">⛩️ 神社</button>
        <button type="button" class="ns-type-btn" data-type="temple" aria-pressed="false">🏯 寺院</button>
      </div>

      <label class="fb-label" for="ns-name">名前（必須）</label>
      <input type="text" class="ns-name" id="ns-name" placeholder="例: ○○神社" />

      <label class="fb-label" for="ns-comment">自由コメント</label>
      <textarea class="ns-comment" id="ns-comment" rows="3" placeholder="場所の目印などあればご自由に"></textarea>

      <button class="btn btn-checkin ns-submit">この場所で申請する</button>
    </div>
  `;
  document.body.appendChild(overlay);

  const els = {
    overlay,
    pos: overlay.querySelector(".ns-pos"),
    typeBtns: overlay.querySelectorAll(".ns-type-btn"),
    name: overlay.querySelector(".ns-name"),
    comment: overlay.querySelector(".ns-comment"),
    submit: overlay.querySelector(".ns-submit"),
    close: overlay.querySelector(".fb-close"),
  };

  els.close.addEventListener("click", closeNewShrineForm);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) closeNewShrineForm();
  });
  els.typeBtns.forEach((b) => {
    b.addEventListener("click", () => {
      nsType = b.dataset.type;
      els.typeBtns.forEach((x) => {
        const on = x.dataset.type === nsType;
        x.classList.toggle("active", on);
        x.setAttribute("aria-pressed", String(on)); // 選択状態を支援技術にも公開
      });
    });
  });
  els.submit.addEventListener("click", submitNewShrine);
  setupModalA11y(overlay, closeNewShrineForm);

  return els;
}

async function openNewShrineForm() {
  if (!nsEls) nsEls = buildNewShrineModal();
  const seq = ++nsOpenSeq;

  // リセット (種別は神社を既定に)
  nsType = "shrine";
  nsEls.typeBtns.forEach((x) => {
    const on = x.dataset.type === "shrine";
    x.classList.toggle("active", on);
    x.setAttribute("aria-pressed", String(on));
  });
  nsEls.name.value = "";
  nsEls.comment.value = "";
  nsEls.submit.textContent = "この場所で申請する";

  // 位置は自動取得。取得完了まで送信は不可にする。
  nsPos = null;
  nsEls.submit.disabled = true;
  nsEls.pos.textContent = "📡 現在地を取得中…";
  openModal(nsEls.overlay);

  const pos = await getFreshPosition();
  // 取得待ちの間に閉じて開き直した場合は古い結果を捨てる
  if (seq !== nsOpenSeq) return;
  if (pos) {
    nsPos = { lat: pos.lat, lon: pos.lon };
    nsEls.pos.textContent = "📍 現在地の位置で申請します（位置の入力は不要です）";
  } else {
    const c = map.getCenter();
    nsPos = { lat: c.lat, lon: c.lng };
    nsEls.pos.textContent =
      "📍 現在地を取得できないため、地図の中心位置で申請します";
  }
  nsEls.submit.disabled = false;
}

function closeNewShrineForm() {
  nsOpenSeq++;
  if (nsEls) closeModal(nsEls.overlay);
}

async function submitNewShrine() {
  // フィードバックと同様にローカル保存の救済がないため、オフラインでは送信しない
  if (navigator.onLine === false) {
    toast("📡 オフラインです。接続を確認してから再度お試しください");
    return;
  }
  if (!nsPos) return; // 位置取得前 (ボタンは disabled のはずだが念のため)

  const name = nsEls.name.value.trim();
  if (!name) {
    toast("神社・寺院の名前を入力してください");
    return;
  }
  const comment = nsEls.comment.value.trim();

  const payload = {
    shrine_id: null,
    shrine_name: name,
    issue_type: nsType === "temple" ? "new_temple" : "new_shrine",
    comment: comment || null,
    lat: nsPos.lat,
    lon: nsPos.lon,
  };

  nsEls.submit.disabled = true;
  nsEls.submit.textContent = "送信中…";
  try {
    const res = await fetch(`${API_BASE}/feedback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error(`API ${res.status}`);
    closeNewShrineForm();
    toast("ありがとうございます！確認のうえ地図への追加を検討します");
  } catch (e) {
    console.error(e);
    nsEls.submit.disabled = false;
    nsEls.submit.textContent = "この場所で申請する";
    toast("⚠️ 送信に失敗しました。時間をおいて再度お試しください");
  }
}

/* ---------- 名前で探して位置を報告するフォーム ----------
 * 推定位置が大きくずれた神社は、現地にいても地図に出ない。
 * 周囲30kmの推定位置の神社を名前で探し、住所を見て選んで現在地を報告する。 */
let fsEls = null; // モーダルのDOM参照(初回生成後キャッシュ)
let fsSelected = null; // 選んだ神社
let fsSeq = 0; // 開閉・検索のたびに増やし、古い結果を捨てる

function buildFindModal() {
  const overlay = document.createElement("div");
  overlay.className = "fb-overlay";
  overlay.innerHTML = `
    <div class="fb-modal" role="dialog" aria-modal="true" aria-labelledby="fs-modal-title">
      <div class="fb-head">
        <span class="fb-title" id="fs-modal-title">地図に出てこない神社を報告</span>
        <button class="fb-close" aria-label="閉じる">×</button>
      </div>
      <div class="ns-pos">住所から位置を推定した神社は、離れた場所に表示されていることがあります。神社の前で名前を探して、現在地を報告してください</div>

      <label class="fb-label" for="fs-name">神社の名前</label>
      <form class="fs-form">
        <input type="search" class="ns-name" id="fs-name" maxlength="50" placeholder="例: 諏訪神社" enterkeyhint="search" />
        <button class="btn btn-checkin fs-search">探す</button>
      </form>
      <p class="fs-status" role="status" aria-live="polite"></p>
      <div class="fs-results" role="group" aria-label="見つかった神社"></div>

      <button type="button" class="btn btn-checkin ns-submit" disabled>現在地をこの神社の位置として報告</button>
      <button type="button" class="popup-fb-link fs-add">見つからない場合は、新しく追加申請する</button>
    </div>
  `;
  document.body.appendChild(overlay);

  const els = {
    overlay,
    form: overlay.querySelector(".fs-form"),
    name: overlay.querySelector(".ns-name"),
    search: overlay.querySelector(".fs-search"),
    status: overlay.querySelector(".fs-status"),
    results: overlay.querySelector(".fs-results"),
    submit: overlay.querySelector(".ns-submit"),
  };
  overlay.querySelector(".fb-close").addEventListener("click", closeFindForm);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) closeFindForm();
  });
  els.form.addEventListener("submit", (e) => {
    e.preventDefault();
    searchEstimated();
  });
  els.submit.addEventListener("click", submitFoundShrine);
  overlay.querySelector(".fs-add").addEventListener("click", () => {
    closeFindForm();
    openNewShrineForm();
  });
  setupModalA11y(overlay, closeFindForm);
  return els;
}

function selectFound(shrine) {
  fsSelected = shrine;
  fsEls.submit.disabled = !shrine;
  [...fsEls.results.children].forEach((b) =>
    b.setAttribute("aria-pressed", String(!!shrine && b.dataset.id === shrine.id))
  );
}

function openFindForm() {
  if (!fsEls) fsEls = buildFindModal();
  fsSeq++;
  fsEls.name.value = "";
  fsEls.status.textContent = "";
  fsEls.results.replaceChildren();
  fsEls.search.disabled = false;
  setFindBusy(false);
  fsEls.submit.textContent = "現在地をこの神社の位置として報告";
  selectFound(null);
  openModal(fsEls.overlay);
}

function closeFindForm() {
  fsSeq++;
  if (fsEls) closeModal(fsEls.overlay);
}

async function searchEstimated() {
  const q = fsEls.name.value.trim();
  if (!q) {
    fsEls.status.textContent = "神社の名前を入力してください";
    return;
  }
  const seq = ++fsSeq;
  fsEls.search.disabled = true;
  fsEls.results.replaceChildren();
  selectFound(null);
  fsEls.status.textContent = "📡 現在地の周りを探しています…";

  let message;
  let found = [];
  const pos = await getFreshPosition();
  if (!pos || pos.fallback) {
    message = "⚠️ 現在地を取得できないため探せません。位置情報の許可を確認してください";
  } else {
    try {
      const params = new URLSearchParams({ lat: pos.lat, lon: pos.lon, q });
      const res = await fetch(`${API_BASE}/estimated?${params}`);
      if (!res.ok) throw new Error(`API ${res.status}`);
      const data = await res.json();
      found = data.results;
      if (data.count === 0) {
        message = "周囲30kmに、位置が推定の神社は見つかりませんでした。名前の一部だけでも探せます";
      } else if (data.count > found.length) {
        message = `${data.count}件のうち近い${found.length}件です。「諏訪神社 ○○町」のように地名を足すと絞り込めます`;
      } else {
        message = `${data.count}件見つかりました。住所を見て選んでください`;
      }
    } catch (e) {
      console.error(e);
      message = "⚠️ 検索に失敗しました。接続を確認してから再度お試しください";
    }
  }
  if (seq !== fsSeq) return; // 待っている間に閉じた・探し直した
  fsEls.search.disabled = false;
  fsEls.status.textContent = message;
  fsEls.results.append(...found.map(buildFoundItem));
}

function buildFoundItem(shrine) {
  const item = document.createElement("button");
  item.type = "button";
  item.className = "fs-item";
  item.dataset.id = shrine.id;
  item.setAttribute("aria-pressed", "false");
  const name = document.createElement("span");
  name.className = "fs-item-name";
  name.textContent = shrine.name;
  const addr = document.createElement("span");
  addr.className = "fs-item-addr";
  const km = (shrine.distance_m / 1000).toFixed(1);
  addr.textContent = `${shrine.prefecture || ""}${shrine.address || "（住所は未登録）"} ・ 推定位置まで約${km}km`;
  item.append(name, addr);
  item.addEventListener("click", () => selectFound(shrine));
  return item;
}

// 送信中は、選び直しと検索をさせない
function setFindBusy(busy) {
  fsEls.form.inert = busy;
  fsEls.results.inert = busy;
}

async function submitFoundShrine() {
  if (!fsSelected) return;
  const seq = fsSeq;
  setFindBusy(true);
  fsEls.submit.disabled = true;
  fsEls.submit.textContent = "位置を確認中…";
  const error = await reportLocation(fsSelected, {
    maxDistance: FIND_MAX_DISTANCE_M,
    note: " / 名前で探して報告",
  });
  setFindBusy(false);
  if (!error) {
    if (seq === fsSeq) closeFindForm();
    toast("ありがとうございます！確認のうえ位置を修正します");
    return;
  }
  if (seq !== fsSeq) {
    toast(`⚠️ ${error}`); // 送信中に閉じた
    return;
  }
  fsEls.status.textContent = `⚠️ ${error}`; // トーストはモーダルの下に隠れるため、フォーム内に出す
  fsEls.submit.disabled = false;
  fsEls.submit.textContent = "現在地をこの神社の位置として報告";
}

/* ---------- 現在地マーカー ---------- */
let meMarker = null;
function setMe(lat, lon) {
  const el = document.createElement("div");
  el.className = "me-marker";
  if (meMarker) meMarker.remove();
  meMarker = new maplibregl.Marker({ element: el }).setLngLat([lon, lat]).addTo(map);
}

/* ---------- 現在地の再取得ボタン ---------- */
const locateBtn = document.createElement("button");
locateBtn.id = "locate-btn";
locateBtn.type = "button";
document.body.appendChild(locateBtn);

function setLocating(loading) {
  locateBtn.disabled = loading;
  locateBtn.textContent = loading ? "📡 現在地を取得中…" : "📍 現在地を再取得";
}
setLocating(false);

async function relocate() {
  setLocating(true);
  try {
    const pos = await getPosition(); // maximumAge=0: キャッシュを使わず取り直す
    applyPosition(pos, true);
    loadAround(pos.lat, pos.lon);
  } catch (e) {
    toast("⚠️ 現在地を取得できませんでした（位置情報の許可を確認してください）");
    console.error(e);
  } finally {
    setLocating(false);
  }
}
locateBtn.addEventListener("click", relocate);

/* ---------- 新規追加申請ボタン (map.html に常設) ---------- */
document
  .getElementById("add-shrine-btn")
  .addEventListener("click", openNewShrineForm);

document
  .getElementById("find-shrine-btn")
  .addEventListener("click", openFindForm);

/* ---------- オンライン/オフライン状態の案内 ----------
 * 常設バナーは offline-banner.js が担当。ここでは地図ページ固有の案内
 * (タイル読み込み・同期) をトーストで補足する。 */
window.addEventListener("offline", () => {
  toast("📡 オフラインのため新しい地図タイルや周辺検索が読み込めません（表示済みの地図は閲覧できます）");
});
window.addEventListener("online", () => {
  toast("📶 オンラインに復帰しました。未同期の御朱印を同期しています…");
  GoshuinStore.sync(); // オフライン中にローカル保存したチェックインを再送
});

/* ---------- 地図移動後の周辺再検索 ---------- */
map.on("moveend", () => {
  if (!lastSearch) return;
  const c = map.getCenter();
  if (distanceM(c.lat, c.lng, lastSearch.lat, lastSearch.lon) > RESEARCH_MIN_MOVE_M) {
    loadAround(c.lat, c.lng);
  }
});

/* ---------- 起動: GPS取得 → 地図中心 + 近傍読込 ---------- */
function start(pos, isReal) {
  applyPosition(pos, true);
  loadAround(pos.lat, pos.lon);
  if (!isReal) {
    toast("現在地を取得できないため東京駅周辺を表示しています");
  }
}

map.on("load", async () => {
  setLocating(true); // GPS取得中のローディング表示
  try {
    // 起動時は30秒以内のキャッシュ位置を許容して表示を早める
    const pos = await getPosition(30000);
    start(pos, true);
  } catch {
    // fallback:true は実測でない位置の印。チェックインの保留保存には使わせない
    // (goshuin-store.js が参照。東京駅座標のまま保留→検証で必ず破棄、を防ぐ)
    start({ lat: FALLBACK.lat, lon: FALLBACK.lon, accuracy: null, ts: Date.now(), fallback: true }, false);
  } finally {
    setLocating(false);
  }
});
