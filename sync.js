// Shared state for the Santo Domingo FIR EuroScope plugin, so every
// controller running it works from the same picture:
//
//   * presence   - which controllers have the plugin connected right now
//   * handlers   - per airport, the one controller who does automatic SID
//                  amendments: the first position in the airport's ESE
//                  responsibility chain (DEL, GND, TWR owners: TWR, APP,
//                  CTR...) that has a plugin-connected controller
//   * runways    - per airport, the runways in use, published by that
//                  airport's handler from their EuroScope runway dialog
//   * holds      - holding list entries (callsign -> fix)
//   * promotions - arrival-sequence "Promote" counts (airport|callsign -> n)
//
// Everything is in memory: it is session state that only matters while
// people are connected, and a redeploy simply rebuilds it from the next
// heartbeats (holds and promotions are lost, as they would be locally).
//
// Plugins call POST /sync/heartbeat every few seconds; the reply is the
// whole snapshot. Writes (holds, promotions) are separate small requests.
// If SYNC_KEY is set, every request must carry it in X-Sync-Key.

const PRESENCE_TTL_MS = 20 * 1000;         // no heartbeat for this long = offline
const ITEM_TTL_MS = 3 * 60 * 60 * 1000;    // holds / promotions untouched this long expire
const CALLSIGN_RE = /^[A-Z0-9_-]{2,20}$/;
const ICAO_RE = /^[A-Z]{4}$/;
const RWY_RE = /^\d{2}[LRC]?$/;
const FIX_RE = /^[A-Z0-9]{2,12}$/;

// ---------------------------------------------------------------- squawks
// SSR code blocks for MDCS departures (octal codes; the "xx00" codes are
// not handed out: 1200 is the VFR conspicuity code). Same blocks as the
// plugin's SquawkAllocator.h, which also decides the category.
const SQUAWK_BLOCKS = {
  IFR: [[4000, 4077], [4100, 4177], [1100, 1177]],
  VFR: [[1200, 1277]],
  LOCAL: [[1517, 1577]],
  MILITARY: [[1501, 1516]],
};
const SQUAWK_CODES = Object.fromEntries(Object.entries(SQUAWK_BLOCKS).map(([cat, ranges]) => {
  const codes = [];
  for (const [from, to] of ranges) {
    for (let v = from; v <= to; v++) {
      const s = String(v).padStart(4, '0');
      if (/^[0-7]{4}$/.test(s) && !s.endsWith('00')) codes.push(s);
    }
  }
  return [cat, codes];
}));
const SQUAWK_RE = /^[0-7]{4}$/;
// Reservation kept while the pilot is on the network; dropped this long
// after they're gone (prefiled flights aren't on the network yet).
const SQUAWK_OFFLINE_GRACE_MS = 30 * 60 * 1000;

// Codes in use on the VATSIM network (from the gate module's refresh):
// code -> Set(callsign).
let networkSquawks = new Map();

const state = {
  version: 0,
  controllers: new Map(),   // callsign -> { callsign, positionId, plugin, lastSeen }
  chains: {},               // icao -> [positionId, ...] most local first
  runways: {},              // icao -> { dep, arr, by, at }
  holds: {},                // callsign -> { fix, by, at }
  promotions: {},           // "ICAO|CALLSIGN" -> { n, by, at }
  squawks: {},              // callsign -> { code, category, by, at }
  markers: {},              // id -> { id, lat, lon, lines, by, pos, at }  (Distributed Text Markers)
  nextMarker: 1,
  suggestions: {},          // callsign -> { adep, rwy, sid, route, by, at }  (SID / route suggestions)
};

// SID / route suggestions: the airport's handler plugin works out the SID
// for the runway in use and posts it here instead of amending the flight
// plan; the flight strips show it. Prefiled flights aren't in the pilot
// list, so these only expire by age (or when the plugin clears them).
const SUGGESTION_TTL_MS = 2 * 60 * 60 * 1000;
const ROUTE_RE = /^[A-Z0-9/ .+-]{0,400}$/;

// Distributed Text Markers (handbook 5.3.3): up to 100, each up to 3 lines
// of 12 characters. They live as long as at least one controller is
// connected and are dropped when the last one goes away.
const MAX_MARKERS = 100;
const MARKER_LINES = 3;
const MARKER_LINE_LEN = 12;
const MARKER_TEXT_RE = /^[\x20-\x7E]*$/;

const bump = () => { state.version += 1; };

function onlineControllers(now = Date.now()) {
  const out = [];
  for (const c of state.controllers.values()) {
    if (now - c.lastSeen <= PRESENCE_TTL_MS) out.push(c);
  }
  return out;
}

// icao -> callsign (or null) of the controller handling that airport.
function computeHandlers(now = Date.now()) {
  const byPosition = new Map();
  for (const c of onlineControllers(now)) {
    if (!c.positionId) continue;
    if (!byPosition.has(c.positionId)) byPosition.set(c.positionId, []);
    byPosition.get(c.positionId).push(c.callsign);
  }
  const handlers = {};
  for (const [icao, chain] of Object.entries(state.chains)) {
    handlers[icao] = null;
    for (const id of chain) {
      const cs = byPosition.get(id);
      if (cs && cs.length) { handlers[icao] = [...cs].sort()[0]; break; }
    }
  }
  return handlers;
}

function snapshot(now = Date.now()) {
  const handlers = computeHandlers(now);
  const runways = {};
  for (const [icao, r] of Object.entries(state.runways)) {
    // "live" = published by whoever is the handler right now. Plugins only
    // follow live runways, so a stale value from someone who logged off
    // never overrides anyone.
    runways[icao] = { ...r, live: !!handlers[icao] && handlers[icao] === r.by };
  }
  return {
    version: state.version,
    serverTime: now,
    controllers: onlineControllers(now).map((c) => ({
      callsign: c.callsign, positionId: c.positionId, plugin: c.plugin,
    })),
    handlers,
    runways,
    holds: state.holds,
    promotions: state.promotions,
    squawks: Object.fromEntries(Object.entries(state.squawks).map(([cs, s]) => [cs, s.code])),
    markers: Object.values(state.markers).map((m) => ({
      id: m.id, lat: m.lat, lon: m.lon, lines: m.lines, by: m.by, pos: m.pos,
    })),
  };
}

// Richer read-only view for the website: same as the snapshot plus the
// responsibility chains, timestamps and who set what. Plugins keep using
// snapshot(), whose shape they depend on.
function overview(now = Date.now()) {
  const snap = snapshot(now);
  return {
    ...snap,
    controllers: onlineControllers(now).map((c) => ({
      callsign: c.callsign, positionId: c.positionId, plugin: c.plugin, lastSeen: c.lastSeen,
    })),
    chains: state.chains,
    squawks: Object.entries(state.squawks).map(([callsign, s]) => ({ callsign, ...s })),
    markers: Object.values(state.markers),
    suggestions: state.suggestions,
    limits: { markers: MAX_MARKERS },
  };
}

function httpError(status, message) {
  return Object.assign(new Error(message), { statusCode: status });
}

function cleanCallsign(v) {
  const cs = String(v || '').trim().toUpperCase();
  if (!CALLSIGN_RE.test(cs)) throw httpError(400, 'Invalid callsign.');
  return cs;
}

// Writers must be a controller whose plugin is connected (heartbeat).
function requireOnline(by) {
  const cs = cleanCallsign(by);
  const c = state.controllers.get(cs);
  if (!c || Date.now() - c.lastSeen > PRESENCE_TTL_MS) {
    throw httpError(403, `${cs} is not connected to sync (no recent heartbeat).`);
  }
  return cs;
}

// body: { callsign, positionId, plugin, chains: {ICAO: [ids]}, runways: {ICAO: {dep, arr}} }
function heartbeat(body) {
  const now = Date.now();
  const callsign = cleanCallsign(body.callsign);
  const positionId = String(body.positionId || '').trim().toUpperCase().slice(0, 8);
  const plugin = String(body.plugin || '').slice(0, 32);

  // Nobody was connected: the markers went with the last controller.
  dropMarkersIfAlone(now);

  const prev = state.controllers.get(callsign);
  if (!prev || prev.positionId !== positionId || now - prev.lastSeen > PRESENCE_TTL_MS) bump();
  state.controllers.set(callsign, { callsign, positionId, plugin, lastSeen: now });

  // Responsibility chains come from the ESE; every plugin sends the same,
  // the latest one wins (so an ESE update propagates as people reconnect).
  if (body.chains && typeof body.chains === 'object') {
    for (const [icao, ids] of Object.entries(body.chains)) {
      if (!ICAO_RE.test(icao) || !Array.isArray(ids)) continue;
      const clean = ids.map((x) => String(x).toUpperCase().slice(0, 8)).filter(Boolean).slice(0, 32);
      if (JSON.stringify(state.chains[icao]) !== JSON.stringify(clean)) {
        state.chains[icao] = clean;
        bump();
      }
    }
  }

  // Runways: only accepted from the airport's handler.
  if (body.runways && typeof body.runways === 'object') {
    const handlers = computeHandlers(now);
    for (const [icao, r] of Object.entries(body.runways)) {
      if (!ICAO_RE.test(icao) || handlers[icao] !== callsign || !r) continue;
      const dep = RWY_RE.test(String(r.dep || '')) ? String(r.dep) : '';
      const arr = RWY_RE.test(String(r.arr || '')) ? String(r.arr) : '';
      if (!dep && !arr) continue;
      const cur = state.runways[icao];
      if (!cur || cur.dep !== dep || cur.arr !== arr || cur.by !== callsign) {
        state.runways[icao] = { dep, arr, by: callsign, at: now };
        bump();
      }
    }
  }

  return snapshot(now);
}

function setHold(callsign, fix, by) {
  const cs = cleanCallsign(callsign);
  const who = requireOnline(by);
  const f = String(fix || '').trim().toUpperCase();
  if (!FIX_RE.test(f)) throw httpError(400, 'Invalid fix.');
  state.holds[cs] = { fix: f, by: who, at: Date.now() };
  bump();
  return { ok: true, version: state.version };
}

function clearHold(callsign, by) {
  const cs = cleanCallsign(callsign);
  requireOnline(by);
  if (state.holds[cs]) { delete state.holds[cs]; bump(); }
  return { ok: true, version: state.version };
}

function setPromotion(icao, callsign, n, by) {
  const apt = String(icao || '').toUpperCase();
  if (!ICAO_RE.test(apt)) throw httpError(400, 'Invalid airport.');
  const cs = cleanCallsign(callsign);
  const who = requireOnline(by);
  const count = Math.trunc(Number(n));
  if (!Number.isFinite(count) || count < 0 || count > 50) throw httpError(400, 'Invalid promotion count.');
  const key = `${apt}|${cs}`;
  if (count === 0) delete state.promotions[key];
  else state.promotions[key] = { n: count, by: who, at: Date.now() };
  bump();
  return { ok: true, version: state.version };
}

// Assign a code to `callsign` from `category`'s block, or confirm the one it
// has. One allocator for everybody, so two plugins can never hand out the
// same code. A code is free when no other flight has it reserved here, no
// other pilot on the network squawks or has it assigned, and the caller
// didn't list it in `exclude` (codes their EuroScope sees in use).
// body: { callsign, category, current?, exclude?: [codes], by }
function assignSquawk(body) {
  const cs = cleanCallsign(body.callsign);
  const who = requireOnline(body.by);
  const category = String(body.category || '').toUpperCase();
  const codes = SQUAWK_CODES[category];
  if (!codes) throw httpError(400, 'Invalid category (IFR, VFR, LOCAL, MILITARY).');
  const current = String(body.current || '');

  const taken = new Set();
  for (const [other, r] of Object.entries(state.squawks)) if (other !== cs) taken.add(r.code);
  for (const [code, users] of networkSquawks) {
    for (const u of users) if (u !== cs) { taken.add(code); break; }
  }
  if (Array.isArray(body.exclude)) {
    for (const c of body.exclude.slice(0, 2000)) if (SQUAWK_RE.test(String(c))) taken.add(String(c));
  }

  const usable = (c) => c && codes.includes(c) && !taken.has(c);
  const reserved = state.squawks[cs] && state.squawks[cs].code;
  let code = null;
  if (usable(current)) code = current;          // what it has is fine: keep it
  else if (usable(reserved)) code = reserved;   // earlier reservation still free
  else {
    const free = codes.filter((c) => !taken.has(c));
    if (!free.length) throw httpError(409, `No free ${category} squawk codes.`);
    code = free[Math.floor(Math.random() * free.length)];
  }
  const prev = state.squawks[cs];
  state.squawks[cs] = { code, category, by: who, at: Date.now() };
  if (!prev || prev.code !== code) bump();
  return { callsign: cs, code, category, kept: code === current };
}

function dropMarkersIfAlone(now = Date.now()) {
  if (Object.keys(state.markers).length && onlineControllers(now).length === 0) {
    state.markers = {};
    bump();
  }
}

// body: { lat, lon, lines: [up to 3 strings of up to 12 chars], by }
function addMarker(body) {
  const who = requireOnline(body.by);
  const lat = Number(body.lat);
  const lon = Number(body.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    throw httpError(400, 'Invalid position.');
  }
  const raw = Array.isArray(body.lines) ? body.lines : [];
  const lines = raw.slice(0, MARKER_LINES).map((l) => String(l == null ? '' : l).toUpperCase().slice(0, MARKER_LINE_LEN));
  if (lines.some((l) => !MARKER_TEXT_RE.test(l))) throw httpError(400, 'Invalid text.');
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  if (!lines.length) throw httpError(400, 'Empty text.');
  if (Object.keys(state.markers).length >= MAX_MARKERS) {
    throw httpError(409, `Maximum of ${MAX_MARKERS} text markers reached.`);
  }
  const id = String(state.nextMarker++);
  const c = state.controllers.get(who);
  state.markers[id] = {
    id, lat: Math.round(lat * 1e6) / 1e6, lon: Math.round(lon * 1e6) / 1e6, lines, by: who,
    pos: (c && c.positionId) || '', at: Date.now(),
  };
  bump();
  return { ok: true, id, version: state.version };
}

function deleteMarker(id, by) {
  requireOnline(by);
  const key = String(id || '');
  if (state.markers[key]) { delete state.markers[key]; bump(); }
  return { ok: true, version: state.version };
}

// body: { adep, rwy, sid, route, by }
function setSuggestion(callsign, body) {
  const cs = cleanCallsign(callsign);
  const who = requireOnline(body.by);
  const adep = String(body.adep || '').toUpperCase();
  if (!ICAO_RE.test(adep)) throw httpError(400, 'Invalid airport.');
  const rwy = String(body.rwy || '').toUpperCase();
  if (rwy && !RWY_RE.test(rwy)) throw httpError(400, 'Invalid runway.');
  const sid = String(body.sid || '').toUpperCase().slice(0, 12);
  if (sid && !/^[A-Z0-9]{2,12}$/.test(sid)) throw httpError(400, 'Invalid SID.');
  const route = String(body.route || '').toUpperCase().replace(/\s+/g, ' ').trim();
  if (!ROUTE_RE.test(route)) throw httpError(400, 'Invalid route.');
  const prev = state.suggestions[cs];
  if (!prev || prev.adep !== adep || prev.rwy !== rwy || prev.sid !== sid || prev.route !== route) bump();
  state.suggestions[cs] = { adep, rwy, sid, route, by: who, at: Date.now() };
  return { ok: true, version: state.version };
}

function clearSuggestion(callsign, by) {
  const cs = cleanCallsign(callsign);
  requireOnline(by);
  if (state.suggestions[cs]) { delete state.suggestions[cs]; bump(); }
  return { ok: true, version: state.version };
}

function suggestions() {
  return { version: state.version, suggestions: state.suggestions };
}

function setNetworkSquawks(map) {
  if (map instanceof Map) networkSquawks = map;
}

// Drop holds / promotions for pilots no longer on the network (called with
// the callsigns from the VATSIM data refresh) and anything untouched for
// ITEM_TTL_MS.
function prune(pilotCallsigns) {
  const now = Date.now();
  const gone = (cs, at) =>
    now - at > ITEM_TTL_MS || (pilotCallsigns && pilotCallsigns.size > 0 && !pilotCallsigns.has(cs));
  let changed = false;
  for (const [cs, h] of Object.entries(state.holds)) {
    if (gone(cs, h.at)) { delete state.holds[cs]; changed = true; }
  }
  for (const [key, p] of Object.entries(state.promotions)) {
    if (gone(key.split('|')[1], p.at)) { delete state.promotions[key]; changed = true; }
  }
  for (const [cs, s] of Object.entries(state.squawks)) {
    const offline = pilotCallsigns && pilotCallsigns.size > 0 && !pilotCallsigns.has(cs);
    if (now - s.at > ITEM_TTL_MS || (offline && now - s.at > SQUAWK_OFFLINE_GRACE_MS)) {
      delete state.squawks[cs];
      changed = true;
    }
  }
  for (const [cs, s] of Object.entries(state.suggestions)) {
    if (now - s.at > SUGGESTION_TTL_MS) { delete state.suggestions[cs]; changed = true; }
  }
  for (const [cs, c] of state.controllers) {
    if (now - c.lastSeen > 10 * PRESENCE_TTL_MS) state.controllers.delete(cs);
  }
  if (changed) bump();
  dropMarkersIfAlone(now);
}

module.exports = {
  heartbeat,
  snapshot,
  overview,
  setHold,
  clearHold,
  setPromotion,
  assignSquawk,
  addMarker,
  deleteMarker,
  setSuggestion,
  clearSuggestion,
  suggestions,
  setNetworkSquawks,
  prune,
  httpError,
  cleanCallsign,
};
