/* Trip Planner — multi-stop vacation planning.
 * Vanilla JS, no build step. State lives in localStorage.
 */
'use strict';

/* ------------------------------------------------------------------ *
 * Constants & state
 * ------------------------------------------------------------------ */

const STORAGE_KEY = 'trip-planner.state.v1';
const GEO_KEY = 'trip-planner.geocache.v1';
const ROUTE_KEY = 'trip-planner.routecache.v1';

const HUES = [210, 348, 28, 158, 268, 190, 44, 8, 120, 306, 172, 238];

/* The timeline is a single stacked bar: every night is worth exactly the same
 * number of pixels, and blocks touch, so two 2-night stops fill the same space
 * as one 4-night stop. The scale adapts so the whole trip fits on one screen. */
const SCALE_MIN = 16;
const SCALE_MAX = 44;

function pxPerNight() {
  const nights = Math.max(1, totalNights(), tripNights());
  const target = clamp(window.innerHeight - 330, 300, 640);
  return clamp(Math.round(target / nights), SCALE_MIN, SCALE_MAX);
}

/** @type {{start:string|null, end:string|null, stops:Array}} */
let state = { start: null, end: null, stops: [] };

let geoCache = readJSON(GEO_KEY, {});
let routeCache = readJSON(ROUTE_KEY, {});

const $ = (id) => document.getElementById(id);

const el = {
  setup: $('setup'), setupForm: $('setupForm'), setupHint: $('setupHint'),
  startDate: $('startDate'), endDate: $('endDate'),
  planner: $('planner'), summary: $('summary'),
  timeline: $('timeline'), capStart: $('capStart'), capEnd: $('capEnd'),
  emptyState: $('emptyState'), addBtn: $('addBtn'),
  mapSection: $('mapSection'), mapStatus: $('mapStatus'),
  map: $('map'), mapFallback: $('mapFallback'),
  backdrop: $('backdrop'), sheet: $('sheet'), sheetTitle: $('sheetTitle'),
  sheetClose: $('sheetClose'), sheetNote: $('sheetNote'), stopForm: $('stopForm'),
  cityInput: $('cityInput'), suggestions: $('suggestions'),
  nightsValue: $('nightsValue'), minusBtn: $('minusBtn'), plusBtn: $('plusBtn'),
  swatches: $('swatches'), saveBtn: $('saveBtn'), deleteBtn: $('deleteBtn'),
  settingsBtn: $('settingsBtn'), settingsSheet: $('settingsSheet'),
  settingsForm: $('settingsForm'), settingsStart: $('settingsStart'),
  settingsEnd: $('settingsEnd'), settingsNote: $('settingsNote'),
  settingsClose: $('settingsClose'), resetBtn: $('resetBtn'),
  toast: $('toast'),
};

/* ------------------------------------------------------------------ *
 * Storage helpers
 * ------------------------------------------------------------------ */

function readJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* private mode / quota — the app still works for this session */
  }
}

const save = () => writeJSON(STORAGE_KEY, state);

function load() {
  const saved = readJSON(STORAGE_KEY, null);
  if (saved && typeof saved === 'object' && Array.isArray(saved.stops)) {
    state = {
      start: saved.start || null,
      end: saved.end || null,
      stops: saved.stops.map((s) => ({
        id: s.id || uid(),
        city: String(s.city || 'Somewhere'),
        nights: clamp(Math.round(Number(s.nights) || 1), 1, 365),
        hue: Number.isFinite(s.hue) ? s.hue : HUES[0],
        geo: s.geo || null,
        geoFailed: !!s.geoFailed,
      })),
    };
  }
}

const uid = () => Math.random().toString(36).slice(2, 10);
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

/* ------------------------------------------------------------------ *
 * Dates (kept as YYYY-MM-DD, computed in UTC to dodge DST surprises)
 * ------------------------------------------------------------------ */

function parseDate(iso) {
  const [y, m, d] = String(iso).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}
const toISO = (dt) => dt.toISOString().slice(0, 10);

function addDays(iso, n) {
  const d = parseDate(iso);
  d.setUTCDate(d.getUTCDate() + n);
  return toISO(d);
}
const daysBetween = (a, b) => Math.round((parseDate(b) - parseDate(a)) / 86400000);

function fmtDate(iso, opts) {
  return parseDate(iso).toLocaleDateString(undefined,
    Object.assign({ day: 'numeric', month: 'short', timeZone: 'UTC' }, opts));
}
const fmtDay = (iso) => fmtDate(iso, { weekday: 'short' });
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Check-in date of stop `i` (stops run back to back from the trip start). */
function arrivalOf(index) {
  let nights = 0;
  for (let i = 0; i < index; i++) nights += state.stops[i].nights;
  return addDays(state.start, nights);
}
const totalNights = () => state.stops.reduce((sum, s) => sum + s.nights, 0);
const tripNights = () => (state.start && state.end ? Math.max(0, daysBetween(state.start, state.end)) : 0);

/* ------------------------------------------------------------------ *
 * Network: geocoding + driving times (sequential queue, both free APIs)
 * ------------------------------------------------------------------ */

let chain = Promise.resolve();
/** Runs network work one call at a time, with a small gap, to stay a polite API citizen. */
function enqueue(task, gapMs = 220) {
  const run = chain.then(task, task);
  chain = run.catch(() => {}).then(() => new Promise((r) => setTimeout(r, gapMs)));
  return run;
}

async function fetchJSON(url, timeoutMs = 9000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function placeLabel(r) {
  return [r.name, r.admin1, r.country].filter(Boolean).join(', ');
}

/** Open-Meteo geocoding (CORS-friendly, no key); Nominatim as a backstop. */
async function searchPlaces(query, count = 5) {
  const q = query.trim();
  if (!q) return [];
  try {
    const data = await fetchJSON(
      `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=${count}&language=en&format=json`);
    const results = (data && data.results) || [];
    if (results.length) {
      return results.map((r) => ({
        name: r.name,
        label: placeLabel(r),
        lat: r.latitude,
        lon: r.longitude,
      }));
    }
  } catch { /* fall through */ }

  try {
    const data = await fetchJSON(
      `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=${count}&q=${encodeURIComponent(q)}`);
    return (data || []).map((r) => ({
      name: (r.name || r.display_name || q).split(',')[0],
      label: r.display_name || q,
      lat: Number(r.lat),
      lon: Number(r.lon),
    }));
  } catch {
    return [];
  }
}

async function geocode(city) {
  const key = city.trim().toLowerCase();
  if (!key) return null;
  if (geoCache[key] !== undefined) return geoCache[key];

  const hits = await enqueue(() => searchPlaces(key, 1), 260);
  const hit = hits[0] || null;
  if (hit) { // misses aren't cached to disk — they're often just a flaky connection
    geoCache[key] = hit;
    writeJSON(GEO_KEY, geoCache);
  }
  return hit;
}

function haversineKm(a, b) {
  const R = 6371;
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const s = Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

const routeKey = (a, b) => [a.lat, a.lon, b.lat, b.lon].map((n) => n.toFixed(3)).join(',');

/** Driving time/distance via the public OSRM demo server, with a crow-flies estimate as fallback. */
async function drivingLeg(a, b) {
  const key = routeKey(a, b);
  if (routeCache[key]) return routeCache[key];

  let leg;
  try {
    const url = `https://router.project-osrm.org/route/v1/driving/${a.lon},${a.lat};${b.lon},${b.lat}?overview=false&alternatives=false`;
    const data = await enqueue(() => fetchJSON(url), 220);
    const route = data && data.routes && data.routes[0];
    if (!route || data.code !== 'Ok') throw new Error('no route');
    leg = { hours: route.duration / 3600, km: route.distance / 1000, estimated: false };
  } catch {
    const km = haversineKm(a, b) * 1.25; // roads are never straight
    leg = { hours: km / 75, km, estimated: true };
  }

  routeCache[key] = leg;
  writeJSON(ROUTE_KEY, routeCache);
  return leg;
}

function fmtDuration(hours) {
  const total = Math.round(hours * 60);
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h === 0) return `${m} min`;
  if (m === 0) return `${h} h`;
  return `${h}h${String(m).padStart(2, '0')}`;
}

/* ------------------------------------------------------------------ *
 * Rendering
 * ------------------------------------------------------------------ */

const CAR_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18.9 6.5A1.5 1.5 0 0 0 17.5 5.5h-11A1.5 1.5 0 0 0 5.1 6.5L3 12.5V20a1 1 0 0 0 1 1h1.5a1 1 0 0 0 1-1v-1h11v1a1 1 0 0 0 1 1H20a1 1 0 0 0 1-1v-7.5l-2.1-6ZM6.8 7.5h10.4l1.4 4H5.4l1.4-4ZM6.5 16.5a1.25 1.25 0 1 1 0-2.5 1.25 1.25 0 0 1 0 2.5Zm11 0a1.25 1.25 0 1 1 0-2.5 1.25 1.25 0 0 1 0 2.5Z"/></svg>';

function renderAll() {
  const ready = !!(state.start && state.end);
  el.setup.hidden = ready;
  el.planner.hidden = !ready;
  el.settingsBtn.hidden = !ready;
  if (!ready) return;

  renderSummary();
  renderTimeline();
  renderMap();
  refreshLegs();
}

function renderSummary() {
  const planned = totalNights();
  const total = tripNights();
  const diff = total - planned;

  let stat, cls = '';
  if (state.stops.length === 0) stat = `${plural(total, 'night')} to fill`;
  else if (diff === 0) { stat = 'Perfectly filled'; cls = 'exact'; }
  else if (diff > 0) stat = `${plural(diff, 'night')} free`;
  else { stat = `${plural(-diff, 'night')} over`; cls = 'over'; }

  const pct = total ? clamp((planned / total) * 100, 0, 100) : 0;

  el.summary.innerHTML = `
    <div class="summary-top">
      <span class="summary-range">${fmtDate(state.start)} – ${fmtDate(state.end, { year: 'numeric' })}</span>
      <span class="summary-stat ${cls}">${stat}</span>
    </div>
    <div class="meter" role="img" aria-label="${planned} of ${total} nights planned">
      <div class="meter-fill ${diff < 0 ? 'over' : ''}" style="width:${pct}%"></div>
    </div>
    <div class="summary-stat" style="margin-top:8px">
      ${plural(state.stops.length, 'stop')} · ${planned} of ${total} nights planned
    </div>`;
}

let scale = SCALE_MAX;

function renderTimeline() {
  const stops = state.stops;
  scale = pxPerNight();
  el.emptyState.hidden = stops.length > 0;
  el.capStart.textContent = `Start · ${fmtDay(state.start)}`;
  el.capEnd.textContent = `End · ${fmtDay(state.end)}`;

  el.timeline.innerHTML = '';
  stops.forEach((stop, i) => {
    if (i > 0) el.timeline.appendChild(buildLeg(i));
    el.timeline.appendChild(buildBlock(stop, i));
  });

  const spare = tripNights() - totalNights();
  if (stops.length && spare > 0) el.timeline.appendChild(buildFiller(spare));
  if (stops.length && spare < 0) el.timeline.appendChild(buildOverrun(-spare));
}

function buildBlock(stop, index) {
  const arrival = arrivalOf(index);
  const departure = addDays(arrival, stop.nights);
  const height = stop.nights * scale;

  const node = document.createElement('div');
  node.className = 'block' + (stop.geo || stop.geoFailed ? '' : ' pending');
  node.style.setProperty('--h', stop.hue);
  node.style.height = `${height}px`;
  node.dataset.id = stop.id;
  node.dataset.index = String(index);
  node.dataset.size = height >= 40 ? 'lg' : height >= 26 ? 'md' : 'sm';
  node.tabIndex = 0;
  node.setAttribute('role', 'button');
  node.title = `${stop.city} · ${plural(stop.nights, 'night')} · ${fmtDay(arrival)} → ${fmtDay(departure)}`;
  node.setAttribute('aria-label',
    `Stop ${index + 1}: ${stop.city}, ${plural(stop.nights, 'night')}, ` +
    `${fmtDay(arrival)} to ${fmtDay(departure)}. Edit stop.`);

  node.innerHTML = `
    <button class="rail" type="button" tabindex="-1"
            aria-label="Reorder ${stop.city}. Use the arrow keys to move it."
            title="Drag to reorder">${index + 1}</button>
    <span class="block-city"></span>`;
  node.querySelector('.block-city').textContent = stop.city;

  node.addEventListener('click', (e) => {
    if (e.target.closest('.rail')) return;
    openStopSheet(index);
  });
  node.addEventListener('keydown', (e) => {
    if (e.target !== node) return;
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openStopSheet(index); }
    const dir = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0;
    if (dir && (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey)) {
      e.preventDefault();
      moveStop(index, index + dir);
    }
  });

  // The numbered rail is the drag handle: it owns the touch gesture, so a
  // swipe anywhere else on a block still scrolls the page.
  node.querySelector('.rail').addEventListener('pointerdown', (e) => beginDrag(e, index, node));

  // With a mouse there's no scroll conflict, so the whole block can be dragged.
  node.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    if (e.target.closest('.rail')) return;
    beginDrag(e, index, node);
  });

  return node;
}

/** Zero-height row so blocks stay flush; the chip straddles the seam. */
function buildLeg(index) {
  const travelDate = arrivalOf(index);
  const node = document.createElement('div');
  node.className = 'leg';
  node.dataset.legIndex = String(index);
  node.innerHTML = `
    <span class="leg-chip">
      ${CAR_ICON}
      <span class="leg-drive">…</span>
      <span class="leg-sep">·</span>
      <span class="leg-date">${fmtDate(travelDate)}</span>
    </span>`;
  return node;
}

function buildFiller(nights) {
  const node = document.createElement('button');
  node.type = 'button';
  node.className = 'filler';
  node.style.height = `${nights * scale}px`;
  node.dataset.size = nights * scale >= 40 ? 'lg' : 'sm';
  node.textContent = `${plural(nights, 'night')} unplanned`;
  node.addEventListener('click', () => openStopSheet(null, nights));
  return node;
}

function buildOverrun(nights) {
  const node = document.createElement('div');
  node.className = 'overrun';
  node.style.height = `${Math.min(nights * scale, 90)}px`;
  node.textContent = `${plural(nights, 'night')} past your end date`;
  return node;
}

let legToken = 0;

/** Locates every stop, then fills in driving times between neighbours. */
async function refreshLegs() {
  const token = ++legToken;

  for (const stop of state.stops.slice()) {
    if (stop.geo || stop.geoFailed) continue;
    await resolveGeo(stop);
    if (token !== legToken) return;
  }

  for (let i = 1; i < state.stops.length; i++) {
    const from = state.stops[i - 1];
    const to = state.stops[i];
    const node = el.timeline.querySelector(`[data-leg-index="${i}"] .leg-drive`);
    if (!node) continue;

    const a = from.geo;
    const b = to.geo;

    if (!a || !b) {
      node.textContent = 'no route';
      node.closest('.leg-chip').classList.add('is-error');
      continue;
    }

    const leg = await drivingLeg(a, b);
    if (token !== legToken) return;
    const live = el.timeline.querySelector(`[data-leg-index="${i}"] .leg-drive`);
    if (!live) continue;
    const km = `${Math.round(leg.km)} km`;
    live.textContent = `${leg.estimated ? '≈' : ''}${fmtDuration(leg.hours)}`;
    live.closest('.leg-chip').title =
      `${from.city} → ${to.city}: ${fmtDuration(leg.hours)} drive, ${km}` +
      (leg.estimated ? ' (estimated — routing service unreachable)' : '');
  }
}

/** Looks up coordinates for a stop once, remembers the answer (and failures). */
async function resolveGeo(stop) {
  if (stop.geo) return stop.geo;
  if (stop.geoFailed) return null;

  const hit = await geocode(stop.city);
  const current = state.stops.find((s) => s.id === stop.id);
  if (!current || current.city !== stop.city) return hit; // edited while in flight

  if (hit) current.geo = { lat: hit.lat, lon: hit.lon, label: hit.label };
  else current.geoFailed = true;
  save();

  const node = el.timeline.querySelector(`.block[data-id="${stop.id}"]`);
  if (node) node.classList.remove('pending');
  renderMap();

  if (!hit) toast(`Couldn't find “${stop.city}” on the map`);
  return current.geo || null;
}

/* ------------------------------------------------------------------ *
 * Map — Leaflet when it loads, a plain SVG schematic when it doesn't
 * ------------------------------------------------------------------ */

let map = null;
let mapLayer = null;
let lastMapSignature = null;

// `.hidden` is an HTMLElement property — SVG elements need the attribute.
const setHidden = (node, hidden) =>
  hidden ? node.setAttribute('hidden', '') : node.removeAttribute('hidden');

function mapPoints() {
  return state.stops
    .map((s, i) => ({ stop: s, index: i }))
    .filter((p) => p.stop.geo);
}

function renderMap() {
  const points = mapPoints();
  el.mapSection.hidden = state.stops.length === 0;
  if (state.stops.length === 0) return;

  const signature = points.map((p) => `${p.index}:${p.stop.geo.lat},${p.stop.geo.lon},${p.stop.hue}`).join('|');
  if (signature === lastMapSignature) return;
  lastMapSignature = signature;

  el.mapStatus.textContent = points.length === 0
    ? 'Locating stops…'
    : points.length < state.stops.length
      ? `${points.length} of ${state.stops.length} stops located`
      : plural(points.length, 'stop');

  if (window.L && !window.__leafletFailed) renderLeaflet(points);
  else renderSvgMap(points);
}

function renderLeaflet(points) {
  setHidden(el.mapFallback, true);
  setHidden(el.map, false);

  if (!map) {
    map = L.map(el.map, { scrollWheelZoom: false, zoomControl: true, attributionControl: true });
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 18,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    }).addTo(map);
    map.setView([48.5, 9], 4);
  }

  if (mapLayer) mapLayer.remove();
  mapLayer = L.layerGroup().addTo(map);
  if (!points.length) return;

  const latlngs = points.map((p) => [p.stop.geo.lat, p.stop.geo.lon]);
  if (latlngs.length > 1) {
    L.polyline(latlngs, { color: '#6b7280', weight: 3, opacity: .85, dashArray: '7 7' }).addTo(mapLayer);
  }

  points.forEach((p) => {
    const icon = L.divIcon({
      className: '',
      html: `<div class="pin" style="--h:${p.stop.hue}">${p.index + 1}</div>`,
      iconSize: [30, 30],
      iconAnchor: [15, 15],
    });
    L.marker([p.stop.geo.lat, p.stop.geo.lon], { icon, title: p.stop.city })
      .addTo(mapLayer)
      .bindTooltip(`${p.index + 1}. ${p.stop.city} · ${plural(p.stop.nights, 'night')}`)
      .on('click', () => openStopSheet(p.index));
  });

  const bounds = L.latLngBounds(latlngs).pad(0.15);
  map.fitBounds(bounds, { maxZoom: 10 });
  setTimeout(() => map.invalidateSize(), 60);
}

/** Web-Mercator scatter of the route — used only if Leaflet/tiles are blocked. */
function renderSvgMap(points) {
  setHidden(el.map, true);
  const svg = el.mapFallback;
  setHidden(svg, false);

  const box = svg.getBoundingClientRect();
  const W = Math.round(box.width) || 640;
  const H = Math.round(box.height) || 250;
  const PAD = 40;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);

  if (points.length === 0) {
    svg.innerHTML = `<text x="${W / 2}" y="${H / 2}" class="fb-label" text-anchor="middle">Locating stops…</text>`;
    return;
  }

  const merc = (p) => {
    const lat = clamp(p.stop.geo.lat, -85, 85) * Math.PI / 180;
    return { x: p.stop.geo.lon, y: Math.log(Math.tan(Math.PI / 4 + lat / 2)) * 180 / Math.PI };
  };
  const pts = points.map(merc);
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
  const spanX = Math.max(...xs) - Math.min(...xs) || 1;
  const spanY = Math.max(...ys) - Math.min(...ys) || 1;
  const scale = Math.min((W - PAD * 2) / spanX, (H - PAD * 2) / spanY);
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
  const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
  const place = (p) => ({ x: W / 2 + (p.x - cx) * scale, y: H / 2 - (p.y - cy) * scale });
  const screen = pts.map(place);

  const path = screen.map((p, i) => `${i ? 'L' : 'M'}${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
  const circles = screen.map((p, i) => {
    const stop = points[i].stop;
    return `<g>
      <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="14"
              fill="hsl(${stop.hue} 60% 45%)" stroke="var(--bg-elev)" stroke-width="2.5"/>
      <text x="${p.x.toFixed(1)}" y="${(p.y + 4.5).toFixed(1)}" text-anchor="middle"
            fill="#fff" font-size="12" font-weight="700">${points[i].index + 1}</text>
      <text x="${p.x.toFixed(1)}" y="${(p.y + 30).toFixed(1)}" text-anchor="middle"
            class="fb-label">${escapeXml(stop.city)}</text>
    </g>`;
  }).join('');

  svg.innerHTML = `${screen.length > 1 ? `<path class="fb-edge" d="${path}"/>` : ''}${circles}`;
}

const escapeXml = (s) => String(s).replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));

/* ------------------------------------------------------------------ *
 * Drag to reorder (pointer events → works with mouse, touch and pen)
 * ------------------------------------------------------------------ */

let drag = null;
let autoScrollFrame = 0;

function beginDrag(event, index, node) {
  if (drag || state.stops.length < 2) return;
  event.preventDefault();

  const blocks = Array.from(el.timeline.querySelectorAll('.block'));
  const rects = blocks.map((b) => b.getBoundingClientRect());
  const tops = rects.map((r) => r.top + window.scrollY); // page coords survive scrolling
  const heights = rects.map((r) => r.height);
  const gap = rects.length > 1 ? rects[1].top - (rects[0].top + rects[0].height) : 0;

  drag = {
    index, target: index, node, blocks, tops, heights, gap,
    startPageY: event.clientY + window.scrollY,
    clientY: event.clientY,
    pointerId: event.pointerId,
    moved: false,
  };

  try { event.target.setPointerCapture(event.pointerId); } catch { /* not fatal */ }
  document.body.classList.add('dragging');
  node.classList.add('is-dragging');
  el.timeline.querySelectorAll('.leg').forEach((l) => l.classList.add('dim'));

  window.addEventListener('pointermove', onDragMove, { passive: false });
  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointercancel', endDrag);
  autoScrollFrame = requestAnimationFrame(autoScrollStep);
}

function onDragMove(event) {
  if (!drag || event.pointerId !== drag.pointerId) return;
  event.preventDefault();
  drag.clientY = event.clientY;
  layoutDrag();
}

function layoutDrag() {
  const { index, tops, heights, gap, blocks } = drag;
  const dy = drag.clientY + window.scrollY - drag.startPageY;
  if (Math.abs(dy) > 3) drag.moved = true;

  const draggedTop = tops[index] + dy;
  const others = [];
  for (let i = 0; i < blocks.length; i++) if (i !== index) others.push(i);

  // Which slot is the dragged block's top edge closest to?
  const base = tops[0];
  let cursor = base, best = 0, bestDist = Infinity;
  for (let k = 0; k <= others.length; k++) {
    const dist = Math.abs(cursor - draggedTop);
    if (dist < bestDist) { bestDist = dist; best = k; }
    if (k < others.length) cursor += heights[others[k]] + gap;
  }
  drag.target = best;

  // Lay the other blocks out around the hole we're leaving for the dragged one.
  cursor = base;
  for (let k = 0; k <= others.length; k++) {
    if (k === best) cursor += heights[index] + gap;
    if (k < others.length) {
      const oi = others[k];
      blocks[oi].style.transform = `translateY(${cursor - tops[oi]}px)`;
      cursor += heights[oi] + gap;
    }
  }
  blocks[index].style.transform = `translateY(${dy}px) scale(1.015)`;
}

function autoScrollStep() {
  if (!drag) return;
  const margin = 90;
  const y = drag.clientY;
  let delta = 0;
  if (y < margin) delta = -Math.ceil((margin - y) / 6);
  else if (y > window.innerHeight - margin) delta = Math.ceil((y - (window.innerHeight - margin)) / 6);

  if (delta) {
    const before = window.scrollY;
    window.scrollBy(0, delta);
    if (window.scrollY !== before) layoutDrag();
  }
  autoScrollFrame = requestAnimationFrame(autoScrollStep);
}

function endDrag(event) {
  if (!drag || (event && event.pointerId !== drag.pointerId)) return;
  cancelAnimationFrame(autoScrollFrame);
  window.removeEventListener('pointermove', onDragMove);
  window.removeEventListener('pointerup', endDrag);
  window.removeEventListener('pointercancel', endDrag);

  const { index, target, blocks, moved } = drag;
  blocks.forEach((b) => { b.style.transform = ''; b.classList.remove('is-dragging'); });
  document.body.classList.remove('dragging');
  el.timeline.querySelectorAll('.leg').forEach((l) => l.classList.remove('dim'));
  drag = null;

  if (!moved) {
    openStopSheet(index); // a tap that never moved is just a tap
    return;
  }
  if (target !== index) {
    const [item] = state.stops.splice(index, 1);
    state.stops.splice(target, 0, item);
    save();
  }
  renderAll();
}

function moveStop(from, to) {
  if (to < 0 || to >= state.stops.length) return;
  const [item] = state.stops.splice(from, 1);
  state.stops.splice(to, 0, item);
  save();
  renderAll();
  const moved = el.timeline.querySelector(`.block[data-index="${to}"]`);
  if (moved) moved.focus();
}

/* ------------------------------------------------------------------ *
 * Sheets
 * ------------------------------------------------------------------ */

let sheetState = null; // { mode:'add'|'edit', index, nights, hue, geo, city }
let suggestTimer = 0;
let suggestToken = 0;

function openSheet(node) {
  el.backdrop.hidden = false;
  node.hidden = false;
  document.body.classList.add('locked');
}

function closeSheets() {
  el.backdrop.hidden = true;
  el.sheet.hidden = true;
  el.settingsSheet.hidden = true;
  document.body.classList.remove('locked');
  hideSuggestions();
  sheetState = null;
}

function pickHue() {
  const used = new Map();
  state.stops.forEach((s) => used.set(s.hue, (used.get(s.hue) || 0) + 1));
  const last = state.stops.length ? state.stops[state.stops.length - 1].hue : null;
  let best = HUES[0], bestScore = Infinity;
  HUES.forEach((h) => {
    const score = (used.get(h) || 0) * 10 + (h === last ? 5 : 0);
    if (score < bestScore) { bestScore = score; best = h; }
  });
  return best;
}

function openStopSheet(index, presetNights) {
  const editing = index != null && state.stops[index];
  const spare = tripNights() - totalNights();
  const nights = clamp(presetNights || Math.min(2, Math.max(1, spare)) || 2, 1, 365);
  sheetState = editing
    ? { mode: 'edit', index, nights: editing.nights, hue: editing.hue, geo: editing.geo, city: editing.city }
    : { mode: 'add', index: null, nights, hue: pickHue(), geo: null, city: '' };

  el.sheetTitle.textContent = editing ? 'Edit stop' : 'Add stop';
  el.saveBtn.textContent = editing ? 'Save changes' : 'Add stop';
  el.deleteBtn.hidden = !editing;
  el.cityInput.value = sheetState.city;
  el.sheetNote.hidden = true;
  el.sheetNote.className = 'sheet-note';
  syncNights();
  renderSwatches();
  hideSuggestions();

  openSheet(el.sheet);
  if (!editing) setTimeout(() => el.cityInput.focus(), 120);
}

function syncNights() {
  el.nightsValue.textContent = sheetState.nights;
  el.minusBtn.disabled = sheetState.nights <= 1;
}

function renderSwatches() {
  el.swatches.innerHTML = '';
  HUES.forEach((h) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'swatch';
    b.style.setProperty('--h', h);
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(h === sheetState.hue));
    b.setAttribute('aria-label', `Colour ${HUES.indexOf(h) + 1}`);
    b.addEventListener('click', () => {
      sheetState.hue = h;
      renderSwatches();
    });
    el.swatches.appendChild(b);
  });
}

function hideSuggestions() {
  el.suggestions.hidden = true;
  el.suggestions.innerHTML = '';
}

function showSuggestions(places) {
  if (!places.length) return hideSuggestions();
  el.suggestions.innerHTML = '';
  places.forEach((p) => {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.type = 'button';
    b.innerHTML = `<strong></strong><span class="sug-sub"></span>`;
    b.querySelector('strong').textContent = p.name;
    b.querySelector('.sug-sub').textContent = p.label;
    b.addEventListener('click', () => {
      el.cityInput.value = p.name;
      sheetState.geo = { lat: p.lat, lon: p.lon, label: p.label };
      hideSuggestions();
    });
    li.appendChild(b);
    el.suggestions.appendChild(li);
  });
  el.suggestions.hidden = false;
}

function onCityInput() {
  sheetState.geo = null; // typing invalidates a previously picked place
  clearTimeout(suggestTimer);
  const q = el.cityInput.value.trim();
  if (q.length < 2) return hideSuggestions();

  suggestTimer = setTimeout(async () => {
    const token = ++suggestToken;
    const places = await enqueue(() => searchPlaces(q, 5), 260);
    if (token !== suggestToken || !sheetState) return;
    showSuggestions(places);
  }, 320);
}

function submitStop(event) {
  event.preventDefault();
  const city = el.cityInput.value.trim();
  if (!city) {
    el.sheetNote.textContent = 'Give the stop a city name.';
    el.sheetNote.className = 'sheet-note error';
    el.sheetNote.hidden = false;
    el.cityInput.focus();
    return;
  }

  if (sheetState.mode === 'add') {
    state.stops.push({
      id: uid(),
      city,
      nights: sheetState.nights,
      hue: sheetState.hue,
      geo: sheetState.geo,
      geoFailed: false,
    });
  } else {
    const stop = state.stops[sheetState.index];
    if (stop.city !== city) {
      stop.city = city;
      stop.geo = sheetState.geo || null;   // re-locate unless a suggestion was picked
      stop.geoFailed = false;
    } else if (sheetState.geo) {
      stop.geo = sheetState.geo;
    }
    stop.nights = sheetState.nights;
    stop.hue = sheetState.hue;
  }

  save();
  closeSheets();
  lastMapSignature = null; // force a map refresh
  renderAll();
}

function deleteStop() {
  if (!sheetState || sheetState.mode !== 'edit') return;
  const stop = state.stops[sheetState.index];
  state.stops.splice(sheetState.index, 1);
  save();
  closeSheets();
  lastMapSignature = '';
  renderAll();
  toast(`Removed ${stop.city}`);
}

/* ---- settings ---- */

function openSettings() {
  el.settingsStart.value = state.start;
  el.settingsEnd.value = state.end;
  el.settingsNote.hidden = true;
  openSheet(el.settingsSheet);
}

function submitSettings(event) {
  event.preventDefault();
  const start = el.settingsStart.value;
  const end = el.settingsEnd.value;
  const problem = validateRange(start, end);
  if (problem) {
    el.settingsNote.textContent = problem;
    el.settingsNote.className = 'sheet-note error';
    el.settingsNote.hidden = false;
    return;
  }
  state.start = start;
  state.end = end;
  save();
  closeSheets();
  renderAll();
}

function validateRange(start, end) {
  if (!start || !end) return 'Pick both a start and an end date.';
  const nights = daysBetween(start, end);
  if (nights < 1) return 'The end date has to be after the start date.';
  if (nights > 365) return 'Trips are capped at one year.';
  return null;
}

function resetTrip() {
  if (!confirm('Delete this trip and all its stops?')) return;
  state = { start: null, end: null, stops: [] };
  lastMapSignature = null;
  if (map) { map.remove(); map = null; mapLayer = null; }
  save();
  closeSheets();
  prefillSetup();
  renderAll();
}

/* ------------------------------------------------------------------ *
 * Misc UI
 * ------------------------------------------------------------------ */

let toastTimer = 0;
function toast(message) {
  el.toast.textContent = message;
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.toast.hidden = true; }, 3200);
}

function prefillSetup() {
  const today = toISO(new Date());
  el.startDate.value = addDays(today, 14);
  el.endDate.value = addDays(today, 24);
  el.setupHint.textContent = ' ';
  el.setupHint.className = 'setup-hint';
}

function submitSetup(event) {
  event.preventDefault();
  const start = el.startDate.value;
  const end = el.endDate.value;
  const problem = validateRange(start, end);
  if (problem) {
    el.setupHint.textContent = problem;
    el.setupHint.className = 'setup-hint error';
    return;
  }
  state.start = start;
  state.end = end;
  save();
  renderAll();
}

/* ------------------------------------------------------------------ *
 * Wiring
 * ------------------------------------------------------------------ */

el.setupForm.addEventListener('submit', submitSetup);
[el.startDate, el.endDate].forEach((input) =>
  input.addEventListener('change', () => {
    const problem = validateRange(el.startDate.value, el.endDate.value);
    el.setupHint.textContent = problem || (el.startDate.value && el.endDate.value
      ? `${plural(daysBetween(el.startDate.value, el.endDate.value), 'night')} to plan`
      : ' ');
    el.setupHint.className = 'setup-hint' + (problem ? ' error' : '');
  }));

el.addBtn.addEventListener('click', () => openStopSheet(null));
el.stopForm.addEventListener('submit', submitStop);
el.deleteBtn.addEventListener('click', deleteStop);
el.sheetClose.addEventListener('click', closeSheets);
el.backdrop.addEventListener('click', closeSheets);
el.settingsBtn.addEventListener('click', openSettings);
el.settingsClose.addEventListener('click', closeSheets);
el.settingsForm.addEventListener('submit', submitSettings);
el.resetBtn.addEventListener('click', resetTrip);

el.minusBtn.addEventListener('click', () => {
  sheetState.nights = Math.max(1, sheetState.nights - 1);
  syncNights();
});
el.plusBtn.addEventListener('click', () => {
  sheetState.nights = Math.min(365, sheetState.nights + 1);
  syncNights();
});
el.cityInput.addEventListener('input', onCityInput);
el.cityInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); el.stopForm.requestSubmit(); }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !el.backdrop.hidden) closeSheets();
});

// Re-scale the bar when the window changes size, but only when it actually
// moves the needle — mobile browsers fire resize whenever the URL bar slides.
let resizeTimer = 0;
window.addEventListener('resize', () => {
  if (map) map.invalidateSize();
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (drag || !state.start) return;
    if (!el.mapFallback.hasAttribute('hidden')) {
      lastMapSignature = null; // the SVG map is sized to its container
      renderMap();
    }
    if (pxPerNight() === scale) return;
    renderTimeline();
    refreshLegs();
  }, 160);
});

load();
prefillSetup();
renderAll();
