const $ = id => document.getElementById(id);
const map = L.map('map', { zoomControl: false }).setView([10.7769, 106.7009], 14);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19, attribution: '© OpenStreetMap, Overture Maps', referrerPolicy: 'strict-origin-when-cross-origin'
}).addTo(map);

// Leaflet chỉ tự đo lại khi đổi cỡ cửa sổ; khung bản đồ còn đổi khi danh sách gợi ý hiện/ẩn
new ResizeObserver(() => map.invalidateSize()).observe($('map'));

const routeLayer = L.layerGroup().addTo(map);
const reportLayer = L.layerGroup().addTo(map);
const icon = e => L.divIcon({ className: '', html: `<div class="ic">${e}</div>`, iconSize: [30, 30], iconAnchor: [15, 15] });
const REPORTS = { police: ['👮', 'CSGT'], jam: ['🚗', 'kẹt xe'], flood: ['🌊', 'đường ngập'], crash: ['⚠️', 'tai nạn'] };
const REPORT_TTL = 2 * 3600 * 1000;

let from = null, to = null, wakeLock = null;
let route = null;          // {pts, dist, total, turns, events, limits}
let carMarker = null, timer = null, watchId = null, travelled = 0, spoken = new Set();
let asked = new Set(), askTimer = null, lastHead = null;
let voiceOn = true, lastSpeedWarn = 0, position = null, reportUntil = 0;

const status = t => $('status').textContent = t;

function speak(text) {
  if (!voiceOn || !window.speechSynthesis) return;
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'vi-VN';
  const v = speechSynthesis.getVoices().find(x => x.lang.startsWith('vi'));
  if (v) u.voice = v;
  speechSynthesis.speak(u);
}

// ---------- địa điểm ----------
// Photon cho phép gợi ý trong lúc gõ; Nominatim chỉ dùng khi bấm tìm
async function searchPhoton(q) {
  const c = map.getCenter();
  const url = `https://photon.komoot.io/api/?limit=5&lat=${c.lat.toFixed(4)}&lon=${c.lng.toFixed(4)}&bbox=102,8,110,24&q=${encodeURIComponent(q)}`;
  const r = await fetch(url).catch(() => fetch(url));  // thử lại một lần khi bị ngắt kết nối
  if (!r.ok) throw new Error('photon ' + r.status);
  return (await r.json()).features.map(f => {
    const t = f.properties;
    const parts = [t.name, [t.housenumber, t.street].filter(Boolean).join(' '), t.district, t.city || t.state];
    return { lat: f.geometry.coordinates[1], lng: f.geometry.coordinates[0], name: [...new Set(parts.filter(Boolean))].join(', ') };
  });
}

async function searchNominatim(q) {
  const url = 'https://nominatim.openstreetmap.org/search?format=json&limit=5&countrycodes=vn&accept-language=vi&q=' + encodeURIComponent(q);
  const r = await fetch(url);
  if (!r.ok) throw new Error('nominatim ' + r.status);
  return (await r.json()).map(x => ({ lat: +x.lat, lng: +x.lon, name: x.display_name }));
}

async function search(q) {
  try {
    const list = await searchPhoton(q);
    if (list.length) return list;
  } catch (e) { console.warn(e); }
  return searchNominatim(q);
}

let pins = {};
function setPoint(which, p, label) {
  if (which === 'from') from = p; else to = p;
  $(which).value = label;
  $(which).dataset.picked = label;
  if (pins[which]) pins[which].remove();
  pins[which] = L.marker([p.lat, p.lng], { icon: icon(which === 'from' ? '🟢' : '🏁') }).addTo(map);
}

function showResults(which, list, done) {
  const box = $('results');
  box.innerHTML = '';
  for (const p of list) {
    const b = document.createElement('button');
    b.textContent = p.name;
    b.onclick = () => { box.innerHTML = ''; setPoint(which, p, p.name.split(',')[0]); done(); };
    box.appendChild(b);
  }
}
const choose = (which, list) => new Promise(res => showResults(which, list, res));

let typing = null, query = 0;
function cancelSuggest() { clearTimeout(typing); query++; }
function suggest(which) {
  cancelSuggest();
  $('results').innerHTML = '';
  const q = $(which).value.trim(), mine = query;
  if (q.length < 3) return;
  typing = setTimeout(async () => {
    try {
      const list = await searchPhoton(q);
      if (mine !== query) return;
      showResults(which, list, () => {
        if (from && to) go();
        else status(which === 'from' ? 'Nhập tiếp điểm đến.' : 'Nhập tiếp điểm đi, hoặc bấm 📍.');
      });
    } catch (e) {
      console.warn(e);
      if (mine === query) status('Gợi ý đang lỗi. Gõ xong rồi bấm "Tìm đường".');
    }
  }, 400);
}

async function resolve(which) {
  const el = $(which), q = el.value.trim();
  if (q && q === el.dataset.picked) return true;
  if (!q) return false;
  status('Đang tìm "' + q + '"…');
  const list = await search(q);
  if (!list.length) { status('Không tìm thấy "' + q + '". Thử ghi thêm quận, thành phố.'); return false; }
  status('Chọn đúng ' + (which === 'from' ? 'điểm đi' : 'điểm đến') + ':');
  await choose(which, list);
  return true;
}

// ---------- chỉ đường ----------
function decode(str) {
  let i = 0, lat = 0, lng = 0; const out = [];
  const next = () => {
    let shift = 0, res = 0, b;
    do { b = str.charCodeAt(i++) - 63; res |= (b & 31) << shift; shift += 5; } while (b >= 32);
    return res & 1 ? ~(res >> 1) : res >> 1;
  };
  while (i < str.length) { lat += next(); lng += next(); out.push([lat / 1e6, lng / 1e6]); }
  return out;
}

function turnText(m) {
  const names = { 4: 'Đến nơi', 5: 'Đến nơi, bên phải', 6: 'Đến nơi, bên trái', 8: 'Đi thẳng',
    9: 'Chếch phải', 10: 'Rẽ phải', 11: 'Rẽ gắt phải', 12: 'Quay đầu', 13: 'Quay đầu', 14: 'Rẽ gắt trái',
    15: 'Rẽ trái', 16: 'Chếch trái', 18: 'Vào đường dẫn bên phải', 19: 'Vào đường dẫn bên trái',
    20: 'Ra ở lối bên phải', 21: 'Ra ở lối bên trái', 23: 'Giữ bên phải', 24: 'Giữ bên trái',
    26: 'Vào vòng xuyến', 27: 'Ra khỏi vòng xuyến' };
  const base = m.type <= 3 ? 'Bắt đầu đi' : names[m.type] || 'Đi tiếp';
  const street = m.street_names?.[0];
  return street && !(m.type >= 4 && m.type <= 6) ? `${base} vào ${street}` : base;
}

async function fetchRoute(head = null) {
  const start = { lat: from.lat, lon: from.lng };
  if (head != null) Object.assign(start, { heading: Math.round(head) % 360, heading_tolerance: 60 });
  const body = { locations: [start, { lat: to.lat, lon: to.lng }], costing: 'motor_scooter' };
  const r = await fetch('https://valhalla1.openstreetmap.de/route?json=' + encodeURIComponent(JSON.stringify(body)),
    { signal: AbortSignal.timeout?.(15000) });
  if (!r.ok) throw new Error('route ' + r.status);
  const leg = (await r.json()).trip.legs[0];
  return { pts: decode(leg.shape), mans: leg.maneuvers };
}

// ---------- hướng đi ----------
function bearing(a, b) {
  const k = Math.cos(a[0] * Math.PI / 180);
  return (Math.atan2((b[1] - a[1]) * k, b[0] - a[0]) * 180 / Math.PI + 360) % 360;
}
const angleDiff = (a, b) => Math.abs(((a - b + 540) % 360) - 180);
function headingAt(d, r = route) {
  const { dist, pts } = r;
  let i = 1;
  while (i < pts.length - 1 && dist[i] <= d) i++;
  return bearing(pts[i - 1], pts[i]);
}

function buildRoute(pts, mans) {
  const dist = [0];
  for (let i = 1; i < pts.length; i++) dist.push(dist[i - 1] + map.distance(pts[i - 1], pts[i]));
  const total = dist[dist.length - 1];
  const turns = mans.map(m => ({ at: dist[Math.min(m.begin_shape_index, pts.length - 1)], text: turnText(m) }));
  return { pts, dist, total, turns, events: [], limits: [] };
}

// Dữ liệu MẪU: chỉ dùng khi chạy thử, không bao giờ dùng với GPS thật
function sampleData(total) {
  return {
    limits: [{ at: 0, v: 50 }, { at: total * .7, v: 40 }],
    events: [
      { at: total * .18, e: '🏘️', say: 'vào khu đông dân cư (mẫu)' },
      { at: total * .35, e: '🚦', say: 'có camera phạt nguội đèn đỏ (mẫu)' },
      { at: total * .55, e: '📸', say: `có camera bắn tốc độ, giới hạn 50 (mẫu)` },
      { at: total * .7, e: '🏫', say: 'trường học (mẫu)' },
      { at: total * .85, e: '⛔', say: 'đoạn đường cấm vượt (mẫu)' }
    ]
  };
}

// ---------- giới hạn tốc độ (file có sẵn trong data/limits) ----------
const getJson = async url => {
  const r = await fetch(url);
  if (!r.ok) throw new Error(url + ' ' + r.status);
  return r.json();
};
let limitIndex = null;
const tileCache = new Map();

async function loadTile(id) {
  if (!tileCache.has(id)) {
    const job = getJson(`data/limits/${id}.json`);
    job.catch(() => tileCache.delete(id));   // lỗi mạng thì lần sau tải lại
    tileCache.set(id, job);
  }
  return tileCache.get(id);
}

const GRID = 0.002;  // ô lưới khoảng 200 m để tra nhanh đoạn đường gần nhất
async function loadLimits(r) {
  limitIndex ??= await getJson('data/limits/index.json');
  const have = new Set(limitIndex.tiles), ids = new Set();
  for (let d = 0; d <= r.total; d += 500) {
    const p = pointAt(d, r), id = Math.floor(p[0] / limitIndex.cell) + '_' + Math.floor(p[1] / limitIndex.cell);
    if (have.has(id)) ids.add(id);
  }
  const grid = new Map();
  for (const tile of await Promise.all([...ids].map(loadTile))) {
    for (const [f, b, g] of tile) {
      let lat = g[0], lng = g[1];
      for (let i = 2; i < g.length; i += 2) {
        const A = [lat / 1e5, lng / 1e5];
        lat += g[i]; lng += g[i + 1];
        const seg = { a: A, b: [lat / 1e5, lng / 1e5], fwd: f, back: b };
        const y0 = Math.floor((Math.min(A[0], seg.b[0]) - 1e-4) / GRID), y1 = Math.floor((Math.max(A[0], seg.b[0]) + 1e-4) / GRID);
        const x0 = Math.floor((Math.min(A[1], seg.b[1]) - 1e-4) / GRID), x1 = Math.floor((Math.max(A[1], seg.b[1]) + 1e-4) / GRID);
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
          const k = y + '_' + x;
          if (!grid.has(k)) grid.set(k, []);
          grid.get(k).push(seg);
        }
      }
    }
  }
  const limits = [];
  let known = 0, steps = 0;
  for (let d = 10; d < r.total; d += 25) {
    const v = limitAt(pointAt(d, r), headingAt(d, r), grid);
    steps++; if (v) known++;
    if (!limits.length || limits[limits.length - 1].v !== v) limits.push({ at: limits.length ? d : 0, v });
  }
  r.limits = limits;
  r.known = steps ? known / steps : 0;
}

// Tuyến và dữ liệu cùng gốc OSM nên phải gần trùng nhau; xa hơn 6 m là đường khác
function limitAt(p, head, grid) {
  let best = { off: 6, v: null };
  const k = Math.cos(p[0] * Math.PI / 180);
  for (const { a, b, fwd, back } of grid.get(Math.floor(p[0] / GRID) + '_' + Math.floor(p[1] / GRID)) || []) {
    const diff = angleDiff(bearing(a, b), head);
    if (diff > 30 && diff < 150) continue;
    const dx = (b[1] - a[1]) * k, dy = b[0] - a[0];
    const f = Math.min(1, Math.max(0, ((p[1] - a[1]) * k * dx + (p[0] - a[0]) * dy) / (dx * dx + dy * dy || 1)));
    const off = map.distance(p, [a[0] + dy * f, a[1] + (b[1] - a[1]) * f]);
    if (off < best.off) best = { off, v: (diff <= 30 ? fwd : back) || null };
  }
  return best.v;
}

// ---------- camera: file trong repo + OpenStreetMap ----------
async function fetchOsmCameras(r) {
  const step = Math.max(150, r.total / 150), line = [];
  for (let d = 0; d < r.total; d += step) line.push(pointAt(d, r));
  line.push(r.pts[r.pts.length - 1]);
  const q = `[out:json][timeout:20];node["highway"="speed_camera"](around:40,${line.map(p => p[0].toFixed(5) + ',' + p[1].toFixed(5)).join(',')});out;`;
  const res = await fetch('https://overpass-api.de/api/interpreter', { method: 'POST', body: new URLSearchParams({ data: q }), signal: AbortSignal.timeout?.(20000) });
  if (!res.ok) throw new Error('osm ' + res.status);
  return (await res.json()).elements.map(n => ({ lat: n.lat, lng: n.lon, limit: parseInt(n.tags?.maxspeed, 10) || null }));
}

function addCameras(r, cams) {
  for (const c of cams) {
    const pr = project([c.lat, c.lng], r);
    if (pr.off > 30) continue;
    if (c.head != null && angleDiff(c.head, headingAt(pr.d, r)) > 60) continue;  // camera của chiều ngược lại
    if (r.events.some(e => Math.abs(e.at - pr.d) < 40)) continue;                // trùng điểm đã có
    r.events.push({ at: pr.d, e: '📸', say: 'có camera tốc độ' + (c.limit ? `, giới hạn ${c.limit}` : '') });
  }
}

function drawRoute() {
  routeLayer.clearLayers();
  L.polyline(route.pts, { color: '#1565d8', weight: 7, opacity: .85 }).addTo(routeLayer);
  drawHazards();
}

function drawHazards() {
  for (const ev of route.events) L.marker(pointAt(ev.at), { icon: icon(ev.e) }).addTo(routeLayer);
}

function pointAt(d, r = route) {
  const { pts, dist } = r;
  let i = 1;
  while (i < pts.length - 1 && dist[i] < d) i++;
  const f = Math.min(1, Math.max(0, (d - dist[i - 1]) / (dist[i] - dist[i - 1] || 1)));
  return [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * f, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * f];
}

// Vị trí GPS -> số mét đã đi dọc tuyến, và độ lệch khỏi tuyến
function project(p, r = route) {
  const { pts, dist } = r;
  const k = Math.cos(p[0] * Math.PI / 180);
  let best = { off: Infinity, d: 0 };
  for (let i = 1; i < pts.length; i++) {
    const ax = pts[i - 1][1] * k, ay = pts[i - 1][0], bx = pts[i][1] * k, by = pts[i][0];
    const dx = bx - ax, dy = by - ay;
    const f = Math.min(1, Math.max(0, ((p[1] * k - ax) * dx + (p[0] - ay) * dy) / (dx * dx + dy * dy || 1)));
    const off = map.distance(p, [ay + dy * f, (ax + dx * f) / k]);
    if (off < best.off) best = { off, d: dist[i - 1] + (dist[i] - dist[i - 1]) * f };
  }
  return best;
}

// Tải dữ liệu cho tuyến trong lúc đã cho chạy; r là tuyến lúc bắt đầu tải
async function loadHazards(r, km) {
  const say = t => { if (route === r && watchId === null && !timer) status(km + t); };
  let limits, cams;
  try {
    await loadLimits(r);
    limits = r.known ? ` Có giới hạn tốc độ cho ${Math.max(1, Math.round(r.known * 100))}% tuyến.` : ' Tuyến này chưa có dữ liệu giới hạn tốc độ.';
  } catch (e) { console.warn(e); limits = ' Chưa tải được giới hạn tốc độ.'; }
  say(limits + ' Đang tìm camera…');
  const [own, osm] = await Promise.allSettled([getJson('data/cameras.json'), fetchOsmCameras(r)]);
  for (const x of [own, osm]) if (x.status === 'fulfilled') addCameras(r, x.value); else console.warn(x.reason);
  if (route === r) drawHazards();
  cams = r.events.length ? ` ${r.events.length} camera đã biết.`
    : osm.status === 'rejected' || own.status === 'rejected' ? ' Chưa tải được dữ liệu camera.'
    : ' Chưa biết camera nào trên tuyến, không có nghĩa là không có.';
  say(limits + cams);
}

async function go() {
  cancelSuggest();
  try {
    if (!from && !$('from').value.trim()) return status('Chưa có điểm đi.');
    if (!await resolve('from') || !await resolve('to')) return status($('to').value.trim() ? $('status').textContent : 'Chưa có điểm đến.');
    stop();
    status('Đang tính đường…');
    let data, fallback = false;
    try { data = await fetchRoute(); }
    catch (e) {
      console.warn(e);
      fallback = true;
      data = { pts: [[from.lat, from.lng], [to.lat, to.lng]], mans: [{ type: 1, begin_shape_index: 0 }, { type: 4, begin_shape_index: 1 }] };
    }
    route = buildRoute(data.pts, data.mans);
    drawRoute();
    map.fitBounds(L.latLngBounds(route.pts), { padding: [40, 40] });
    $('play').disabled = $('live').disabled = false;
    if (fallback) return status('Máy chủ chỉ đường không phản hồi: đang vẽ ĐƯỜNG THẲNG để chạy thử.');
    const km = `${(route.total / 1000).toFixed(1)} km.`;
    status(km + ' Đang lấy giới hạn tốc độ…');
    loadHazards(route, km);  // chạy nền, không bắt người dùng đợi
  } catch (e) {
    console.warn(e);
    status('Lỗi mạng khi tìm địa điểm. Có thể chạm thẳng lên bản đồ để chọn.');
  }
}

// ---------- đang chạy ----------
// Giữ màn hình sáng khi điện thoại gắn trên xe (trình duyệt không hỗ trợ thì bỏ qua)
async function keepAwake() {
  try {
    const lock = await navigator.wakeLock?.request('screen');
    if (timer || watchId !== null) wakeLock = lock; else lock?.release();
  } catch (e) { console.warn(e); }
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && (timer || watchId !== null)) keepAwake();
});

function banner(text, bad) {
  const a = $('alert');
  a.textContent = text || '';
  a.className = bad ? 'bad' : '';
  a.style.display = text ? 'block' : 'none';
}

function update(p, kmh, d, off = false) {
  position = p;
  carMarker ??= L.marker(p, { icon: icon('🔵'), zIndexOffset: 500 }).addTo(map);
  carMarker.setLatLng(p);
  map.setView(p, Math.max(map.getZoom(), 16), { animate: false });
  $('kmh').textContent = Math.round(kmh);

  if (off) {  // ngoài tuyến thì chỉ dẫn và cảnh báo dọc tuyến đều sai, nên ẩn đi
    $('turn').style.display = $('limit').style.display = 'none';
    $('speed').className = '';
    lastHead = null;
    if (Date.now() > reportUntil) banner('');
    return;
  }

  const sample = timer && $('sample').checked ? sampleData(route.total) : null;
  const limits = sample && !route.known ? sample.limits : route.limits;
  const limit = [...limits].reverse().find(l => l.at <= d)?.v ?? null;
  $('limit').style.display = limit ? 'flex' : 'none';
  $('limit').textContent = limit ?? '';
  const over = limit !== null && kmh > limit + 2;
  $('speed').className = over ? 'bad' : '';
  if (over && Date.now() - lastSpeedWarn > 8000) { lastSpeedWarn = Date.now(); speak(`Bạn đang chạy quá tốc độ, giới hạn ${limit}`); }

  const turn = route.turns.find(t => t.at > d + 5);
  if (turn) {
    const left = Math.round((turn.at - d) / 10) * 10;
    $('turn').style.display = 'block';
    $('turn').textContent = `${left} m · ${turn.text}`;
    const key = 't' + turn.at;
    if (turn.at - d < 120 && !spoken.has(key)) { spoken.add(key); speak(`${left} mét nữa, ${turn.text}`); }
  }

  const events = sample ? route.events.concat(sample.events) : route.events;
  const hazards = events.map(ev => ({ key: ev.say + Math.round(ev.at), left: ev.at - d, say: ev.say }));
  const head = headingAt(d);
  for (const c of loadPins()) {
    if (c.test && !timer) continue;               // điểm ghim lúc chạy thử không dùng khi đi thật
    if (Date.now() - c.t < 60000) continue;       // vừa ghim xong, khỏi báo lại
    const pr = project([c.lat, c.lng]);
    if (pr.off > 40 || (c.head != null && angleDiff(c.head, headingAt(pr.d)) > 60)) continue;
    if (route.events.some(e => e.e === '📸' && Math.abs(e.at - pr.d) < 40)) continue;
    hazards.push({ key: 'c' + c.t, left: pr.d - d, say: 'có camera' + (c.limit ? `, giới hạn ${c.limit}` : '') });
  }
  for (const r of loadReports()) {
    const pr = project([r.lat, r.lng]);
    if (pr.off > 40) continue;
    if (r.head != null && angleDiff(r.head, headingAt(pr.d)) > 60) continue;  // báo cho chiều ngược lại
    hazards.push({ key: 'r' + r.t, left: pr.d - d, say: 'có báo cáo ' + REPORTS[r.type][1], report: r });
  }
  lastHead = head;
  for (const h of hazards) if (h.report && h.left < -20 && h.left > -150 && !asked.has(h.report.t)) askStill(h.report);

  const near = hazards.filter(h => h.left > -10 && h.left <= 500).sort((a, b) => a.left - b.left)[0];
  if (near) {
    const left = Math.max(0, Math.round(near.left / 10) * 10);
    banner(`${left} m · ${near.say}`, over);
    const key = near.key + (near.left <= 200 ? ':200' : ':500');
    if (!spoken.has(key)) { spoken.add(key); speak(`${left} mét nữa ${near.say}`); }
  } else if (Date.now() > reportUntil) banner(over ? `Quá tốc độ! Giới hạn ${limit}` : '', over);
}

function askBox(text, yes, no) {
  $('askText').textContent = text;
  const close = () => { $('ask').style.display = 'none'; clearTimeout(askTimer); };
  for (const [id, choice] of [['yes', yes], ['no', no]]) {
    $(id).style.display = choice ? '' : 'none';
    if (choice) { $(id).textContent = choice[0]; $(id).onclick = () => { close(); choice[1](); }; }
  }
  $('ask').style.display = 'flex';
  clearTimeout(askTimer);
  askTimer = setTimeout(close, 10000);
}

function askStill(r) {
  asked.add(r.t);
  const vote = still => {
    const list = loadReports(), item = list.find(x => x.t === r.t);
    if (!item) return;
    if (still) { item.gone = 0; item.seen = Date.now(); }
    else item.gone = (item.gone || 0) + 1;
    saveReports(list.filter(x => (x.gone || 0) < 2));
    drawReports();
  };
  askBox(`${REPORTS[r.type][0]} ${REPORTS[r.type][1]} còn không?`, ['Còn', () => vote(true)], ['Hết', () => vote(false)]);
}

function stop() {
  clearInterval(timer); timer = null;
  if (watchId !== null) navigator.geolocation.clearWatch(watchId);
  watchId = null;
  wakeLock?.release(); wakeLock = null;
  $('play').textContent = '▶ Chạy thử';
  $('live').className = '';
  $('turn').style.display = 'none';
  $('limit').style.display = 'none';
  $('speed').className = '';
  $('kmh').textContent = 0;
  banner('');
  $('ask').style.display = 'none';
  asked = new Set(); lastHead = null; position = null;
  window.speechSynthesis?.cancel();
}

$('play').onclick = () => {
  if (timer) return stop();
  stop();
  spoken = new Set(); travelled = 0;
  $('play').textContent = '⏹ Dừng';
  speak('Bắt đầu chỉ đường');
  timer = setInterval(() => {
    const kmh = +$('sim').value;
    travelled += kmh / 3.6 * 0.5;
    if (travelled >= route.total) { stop(); speak('Bạn đã đến nơi'); status('Đã đến nơi 🏁'); return; }
    update(pointAt(travelled), kmh, travelled);
  }, 500);
  keepAwake();
};

$('live').onclick = () => {
  if (watchId !== null) return stop();
  if (!navigator.geolocation) return status('Máy không hỗ trợ GPS.');
  stop();
  spoken = new Set();
  $('live').className = 'on';
  speak('Bắt đầu chỉ đường');
  let prev = null, offSince = null, busy = false, retryAt = 0;

  // Tính lại từ vị trí hiện tại, giữ nguyên chế độ đang dẫn đường
  async function reroute(p, head) {
    const mine = watchId;
    busy = true;
    status('Bạn đi lệch tuyến, đang tính lại đường…');
    speak('Đang tính lại đường');
    try {
      from = { lat: p[0], lng: p[1] };
      const data = await fetchRoute(head);
      if (watchId !== mine) return;
      route = buildRoute(data.pts, data.mans);
      spoken = new Set(); offSince = null;
      setPoint('from', from, 'Vị trí của tôi');
      drawRoute();
      status('Đã tính lại đường.');
      loadHazards(route, '');
    } catch (e) {
      console.warn(e);
      if (watchId === mine) status('Chưa tính lại được đường, sẽ thử lại sau ít giây.');
    } finally { busy = false; retryAt = Date.now() + 10000; }
  }

  watchId = navigator.geolocation.watchPosition(pos => {
    const p = [pos.coords.latitude, pos.coords.longitude], acc = pos.coords.accuracy;
    let kmh = (pos.coords.speed ?? NaN) * 3.6;
    if (Number.isNaN(kmh)) kmh = prev ? map.distance(prev.p, p) / ((pos.timestamp - prev.t) / 1000 || 1) * 3.6 : 0;
    const head = kmh > 8 ? pos.coords.heading ?? (prev && map.distance(prev.p, p) > 5 ? bearing(prev.p, p) : null) : null;
    prev = { p, t: pos.timestamp };
    const pr = project(p);
    if (pr.off < 40 && route.total - pr.d < 30) { stop(); speak('Bạn đã đến nơi'); status('Đã đến nơi 🏁'); return; }

    // Lệch quá 50 m (hoặc quá sai số GPS) liên tục 5 giây mới tính là đi sai đường
    const off = pr.off > Math.max(50, acc * 1.5);
    if (!off) { offSince = null; if (!busy) status('Đang dẫn đường bằng GPS.'); }
    else {
      offSince ??= Date.now();
      if (!busy && Date.now() - offSince >= 5000 && Date.now() >= retryAt) reroute(p, Number.isNaN(head) ? null : head);
    }
    update(p, kmh, pr.d, off);
    if (off) lastHead = Number.isNaN(head) ? null : head;
  }, err => {
    if (err.code !== 1) return status('Mất tín hiệu GPS, đang chờ…');  // hầm, nhà cao tầng: chờ chứ không dừng
    stop(); status(geoError(err));
  },
  { enableHighAccuracy: true });
  keepAwake();
};

// ---------- báo cáo (lưu trên máy) ----------
function loadReports() {
  try {
    return JSON.parse(localStorage.getItem('reports') || '[]')
      .filter(r => REPORTS[r.type] && Date.now() - (r.seen ?? r.t) < REPORT_TTL);
  } catch { return []; }
}
function saveReports(list) {
  try { localStorage.setItem('reports', JSON.stringify(list)); return true; }
  catch { status('Trình duyệt không cho lưu báo cáo.'); return false; }
}
function drawReports() {
  reportLayer.clearLayers();
  for (const r of loadReports()) L.marker([r.lat, r.lng], { icon: icon(REPORTS[r.type][0]) }).addTo(reportLayer);
}
document.querySelectorAll('[data-r]').forEach(b => b.onclick = () => {
  const c = map.getCenter();
  const p = position ?? [c.lat, c.lng];
  const list = loadReports();
  const t = Date.now();
  list.push({ type: b.dataset.r, lat: p[0], lng: p[1], head: lastHead, t });
  asked.add(t);
  if (!saveReports(list)) return;
  drawReports();
  reportUntil = Date.now() + 2500;
  banner('Đã ghi nhận: ' + REPORTS[b.dataset.r][1]);
  setTimeout(() => { if (!timer && watchId === null) banner(''); }, 2500);
});

// ---------- camera tự ghim (lưu trên máy, không hết hạn) ----------
function loadPins() {
  try { return JSON.parse(localStorage.getItem('pins') || '[]'); } catch { return []; }
}
function savePins(list) {
  try { localStorage.setItem('pins', JSON.stringify(list)); }
  catch { status('Trình duyệt không cho lưu điểm ghim.'); return false; }
  drawPins();
  return true;
}
const editPin = (t, change) => savePins(loadPins().map(c => c.t === t ? { ...c, ...change } : c));
const removePin = t => savePins(loadPins().filter(c => c.t !== t));

const COMPASS = ['bắc', 'đông bắc', 'đông', 'đông nam', 'nam', 'tây nam', 'tây', 'tây bắc'];
const headName = h => h == null ? 'cả hai chiều' : 'chiều đi về hướng ' + COMPASS[Math.round(h / 45) % 8];

function pinPopup(c) {
  const box = document.createElement('div');
  box.className = 'pin';
  const add = (tag, text, props) => box.appendChild(Object.assign(document.createElement(tag), { textContent: text }, props));
  add('b', '📸 Camera' + (c.test ? ' (ghim lúc chạy thử)' : ''));
  add('div', 'Báo cho ' + headName(c.head));
  const sel = add('select', '', { onchange: () => editPin(c.t, { limit: +sel.value || null }) });
  sel.setAttribute('aria-label', 'Giới hạn tốc độ');
  for (const v of [0, 30, 40, 50, 60, 70]) sel.add(new Option(v ? `Giới hạn ${v}` : 'Chưa rõ giới hạn', v, false, v === (c.limit || 0)));
  if (c.head != null) {
    add('button', 'Đổi chiều', { onclick: () => editPin(c.t, { head: (c.head + 180) % 360 }) });
    add('button', 'Báo cả hai chiều', { onclick: () => editPin(c.t, { head: null }) });
  }
  add('button', 'Xoá', { onclick: () => removePin(c.t) });
  add('small', 'Kéo biểu tượng để chỉnh vị trí.');
  return box;
}

const pinLayer = L.layerGroup().addTo(map);
function drawPins() {
  const pins = loadPins();
  pinLayer.clearLayers();
  for (const c of pins) {
    const m = L.marker([c.lat, c.lng], { icon: icon('📸'), draggable: true, title: 'Camera đã ghim' }).addTo(pinLayer);
    m.bindPopup(() => pinPopup(c), { minWidth: 190 });
    m.on('dragend', () => { const q = m.getLatLng(); editPin(c.t, { lat: q.lat, lng: q.lng }); });
  }
  const real = pins.filter(c => !c.test).length;
  $('export').style.display = real ? '' : 'none';
  $('export').textContent = `📋 Chép ${real} camera đã ghim`;
}

function addPin(p, head, test) {
  const list = loadPins();
  const same = list.find(c => !!c.test === test && map.distance([c.lat, c.lng], p) < 40
    && (c.head == null || head == null || angleDiff(c.head, head) <= 60));
  if (same) return askBox('📸 Chỗ này đã ghim camera rồi', ['OK', () => {}]);
  const t = Date.now();
  list.push({ lat: +p[0].toFixed(6), lng: +p[1].toFixed(6), head: head == null ? null : Math.round(head) % 360, limit: null, t, ...(test && { test }) });
  if (!savePins(list)) return;
  speak('Đã ghim camera');
  askBox(`📸 Đã ghim camera, ${headName(head)}`, ['OK', () => {}], ['Hoàn tác', () => removePin(t)]);
}

$('pin').onclick = () => {
  if (position && (timer || watchId !== null)) return addPin(position, lastHead, !!timer);
  if (!navigator.geolocation) return status('Máy không hỗ trợ GPS.');
  status('Đang lấy vị trí để ghim camera…');
  navigator.geolocation.getCurrentPosition(pos => {
    const { latitude, longitude, heading, speed, accuracy } = pos.coords;
    if (accuracy > 100) return status(`GPS đang sai số ${Math.round(accuracy)} m, chưa ghim. Ra chỗ thoáng rồi bấm lại.`);
    const p = [latitude, longitude];
    map.setView(p, Math.max(map.getZoom(), 17));
    status('Đã ghim. Chạm biểu tượng 📸 để chỉnh.');
    addPin(p, speed > 2 && Number.isFinite(heading) ? heading : null, false);
  }, err => status(geoError(err)), { enableHighAccuracy: true, timeout: 15000 });
};

// Chép ra đúng định dạng data/cameras.json
$('export').onclick = async () => {
  const rows = loadPins().filter(c => !c.test).map(({ lat, lng, head, limit, t }) =>
    JSON.stringify({ lat, lng, head, limit, source: 'tự ghim ' + new Date(t).toISOString().slice(0, 10) }));
  const text = `[\n  ${rows.join(',\n  ')}\n]\n`;
  try { await navigator.clipboard.writeText(text); status(`Đã chép ${rows.length} camera.`); }
  catch { prompt('Chép đoạn này:', text); }
};

// ---------- điều khiển ----------
map.on('click', e => {
  const label = `${e.latlng.lat.toFixed(5)}, ${e.latlng.lng.toFixed(5)}`;
  if (!from) setPoint('from', e.latlng, label);
  else { setPoint('to', e.latlng, label); go(); }
});
// Nói rõ vì sao không lấy được vị trí, để người dùng biết chỉnh ở đâu
function geoError(err) {
  if (/FBAN|FBAV|Instagram|Zalo|Line\/|; wv\)/i.test(navigator.userAgent))
    return 'Trình duyệt trong app (Zalo, Messenger…) thường chặn vị trí. Hãy mở link bằng Chrome hoặc Safari.';
  if (err.code === 1) return 'Vị trí đang bị chặn. Bật Định vị của điện thoại, rồi cho phép trình duyệt và trang này dùng vị trí, sau đó tải lại.';
  if (err.code === 3) return 'Bắt GPS quá lâu. Ra chỗ thoáng rồi bấm lại.';
  return 'Máy chưa xác định được vị trí. Kiểm tra Định vị (GPS) đã bật chưa.';
}

function locate(precise) {
  navigator.geolocation.getCurrentPosition(pos => {
    const p = { lat: pos.coords.latitude, lng: pos.coords.longitude };
    setPoint('from', p, 'Vị trí của tôi');
    map.setView(p, 16);
    status(`Đã lấy vị trí (sai số khoảng ${Math.round(pos.coords.accuracy)} m).`);
    if (to) go();
  }, err => {
    console.warn(err.code, err.message);
    if (precise && err.code !== 1) return locate(false);  // thử định vị bằng wifi / sóng di động
    status(geoError(err));
  }, { enableHighAccuracy: precise, timeout: 10000, maximumAge: 30000 });
}

$('me').onclick = () => {
  if (!navigator.geolocation) return status('Máy không hỗ trợ GPS.');
  status('Đang lấy vị trí…');
  locate(true);
};
$('go').onclick = go;
['from', 'to'].forEach(id => $(id).onkeydown = e => { if (e.key === 'Enter') go(); });
['from', 'to'].forEach(id => $(id).oninput = () => { if (id === 'from') from = null; else to = null; suggest(id); });
$('voice').onclick = () => {
  voiceOn = !voiceOn;
  $('voice').classList.toggle('on', voiceOn);
  if (!voiceOn) window.speechSynthesis?.cancel();
};
$('sim').oninput = () => $('simv').textContent = $('sim').value;
drawReports();
drawPins();
