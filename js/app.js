import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, MAP_TILE_URL, MAP_ATTRIBUTION, GEOAPIFY_KEY } from './config.js';
import { createClient, isConfigured, q } from './sb.js';
import { FieldMap } from './map.js';
import { createGeocoder, buildQueries, validLatLng, GeoError } from './geocode.js';

// Online-only (offline queueing is a later phase). Status changes are optimistic.
//
// Data reloads ONLY when there's a reason to (no background polling):
// app opens, project selected, app returns to foreground, signal returns,
// sync button tapped, or a save is rejected because another device changed it.
//
// Map: every shot with coordinates gets a numbered pin. Shots without
// coordinates are looked up once from their WE address (Geoapify), and the
// result is saved to Supabase so no device repeats the lookup. Anything that
// can't be found confidently stays "Location not placed" and can be pinned by hand.

const $ = id => document.getElementById(id);
const LAST_PROJECT_KEY = 'nfc.lastProject';
const MAP_HIDDEN_KEY = 'nfc.mapHidden';
const MIN_FOCUS_REFRESH_MS = 15000;
const STATUS_LABEL = { outstanding: 'To do', completed: 'Done', skipped: 'Skipped' };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const browserStore = {
  get: async k => { try { return JSON.parse(localStorage.getItem(k)); } catch (_) { return null; } },
  set: async (k, v) => localStorage.setItem(k, JSON.stringify(v)),
  remove: async k => localStorage.removeItem(k),
};

const state = {
  projects: [],
  currentId: null,
  shots: [],                // server-confirmed rows
  optimistic: new Map(),    // shotId -> status shown while a save is in flight
  queues: new Map(),        // shotId -> promise chain (serialises saves per shot)
  filter: 'all',
  inFlight: 0,
  lastSync: null,
  lastRefreshAt: 0,
  syncError: false,
  selectedId: null,
  popupId: null,
  placing: null,            // { shotId, latlng, source }
  centres: new Map(),       // projectId -> suburb centre {lat,lng} | null
  geo: { running: false, projectId: null, ctrl: null, done: 0, total: 0, found: 0 },
};

let sb = null;
let fieldMap = null;
let mapUnavailable = false;
const geocoder = GEOAPIFY_KEY ? createGeocoder({ key: GEOAPIFY_KEY }) : null;

// ---------- Utilities ----------
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else if (k === 'text') node.textContent = v; // scraped text is never parsed as HTML
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) node.append(c);
  return node;
}

function button(text, onClick, props = {}) {
  const b = el('button', { type: 'button', text, ...props });
  b.addEventListener('click', onClick);
  return b;
}

let toastTimer = null;
function toast(message) {
  const t = $('toast');
  t.textContent = message;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 4500);
}

const shotStatus = shot => state.optimistic.get(shot.id) ?? shot.status;
const isPlaced = shot => typeof shot.latitude === 'number' && typeof shot.longitude === 'number';
const currentProject = () => state.projects.find(p => p.id === state.currentId) || null;
const findShot = id => state.shots.find(s => s.id === id) || null;

function navUrls(shot) {
  if (isPlaced(shot)) {
    const ll = `${shot.latitude},${shot.longitude}`;
    return {
      google: `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(ll)}`,
      apple: `https://maps.apple.com/?daddr=${encodeURIComponent(ll)}`,
    };
  }
  if (shot.address) {
    // WE's own link carries a Google place id, which is more precise than the address text.
    return {
      google: /^https:\/\/www\.google\.com\/maps\//.test(shot.source_map_url || '')
        ? shot.source_map_url
        : `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(shot.address)}`,
      apple: `https://maps.apple.com/?daddr=${encodeURIComponent(shot.address)}`,
    };
  }
  return null;
}

const extLink = (href, text, cls) => el('a', { href, target: '_blank', rel: 'noopener noreferrer', text, class: cls });

// ---------- Sync indicator ----------
function renderSync() {
  const btn = $('syncBtn');
  let s = 'ok';
  let text = state.lastSync ? `Synced ${state.lastSync.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : 'Not synced';
  if (!navigator.onLine) { s = 'offline'; text = 'Offline'; }
  else if (state.inFlight > 0) { s = 'saving'; text = 'Syncing…'; }
  else if (state.syncError) { s = 'error'; text = 'Sync issue · Retry'; }
  btn.dataset.state = s;
  $('syncText').textContent = text;
  btn.setAttribute('aria-label', `${text}. Tap to refresh.`);
}

// ---------- Views ----------
function show(view) {
  $('setupView').hidden = view !== 'setup';
  $('signInView').hidden = view !== 'signin';
  $('mainView').hidden = view !== 'main';
}

async function handleAuthError(err) {
  if (err && (err.code === 'no_session' || err.status === 401)) {
    show('signin');
    return true;
  }
  return false;
}

// ---------- Drawer ----------
const desktop = () => window.matchMedia('(min-width: 900px)').matches;
function openDrawer(open) {
  if (desktop()) return;
  $('drawer').classList.toggle('open', open);
  $('backdrop').hidden = !open;
  $('menuBtn').setAttribute('aria-expanded', String(open));
  if (open) $('drawer').querySelector('button')?.focus();
}

function projectProgress(p) {
  const shots = p.id === state.currentId ? state.shots.map(s => ({ status: shotStatus(s) })) : (p.video_shots || []);
  const total = shots.length;
  const done = shots.filter(s => s.status === 'completed').length;
  return { total, done, pct: total ? Math.round(done / total * 100) : 0 };
}

function renderDrawer() {
  for (const [listId, status] of [['activeList', 'active'], ['completedList', 'completed']]) {
    const list = $(listId);
    list.replaceChildren();
    const items = state.projects.filter(p => p.status === status);
    if (!items.length) { list.append(el('li', { class: 'empty-item', text: status === 'active' ? 'No active projects' : 'None' })); continue; }
    for (const p of items) {
      const { total, done, pct } = projectProgress(p);
      const bar = el('div', { class: 'bar' }, el('span'));
      bar.firstChild.style.width = pct + '%';
      const btn = el('button', { type: 'button', class: 'proj-btn', 'aria-current': p.id === state.currentId ? 'true' : 'false' },
        el('strong', { text: p.suburb }),
        p.project_name && p.project_name !== p.suburb ? el('div', { class: 'meta', text: p.project_name }) : null,
        el('div', { class: 'meta', text: `Video ${done}/${total} · ${new Date(p.created_at).toLocaleDateString()}` }),
        bar);
      btn.addEventListener('click', () => { location.hash = `#/project/${p.id}`; openDrawer(false); });
      list.append(el('li', {}, btn));
    }
  }
}

// ---------- Project view ----------
function visibleShots() {
  return state.shots.filter(s => {
    if (state.filter === 'all') return true;
    if (state.filter === 'unplaced') return !isPlaced(s);
    return shotStatus(s) === state.filter;
  });
}

function renderProject() {
  const project = currentProject();
  $('emptyState').hidden = !!project || state.projects.length > 0;
  $('projectView').hidden = !project;
  if (!project) { $('topTitle').textContent = 'Field Capture'; renderDrawer(); return; }

  ensureMap();
  $('topTitle').textContent = project.suburb;
  $('projSuburb').textContent = project.suburb;
  $('projName').textContent = project.project_name && project.project_name !== project.suburb ? project.project_name : '';

  const total = state.shots.length;
  const done = state.shots.filter(s => shotStatus(s) === 'completed').length;
  const unplaced = state.shots.filter(s => !isPlaced(s)).length;
  $('videoCount').textContent = `Video capture: ${done} of ${total} completed`;
  const bar = $('videoBar');
  bar.setAttribute('aria-valuemax', String(total));
  bar.setAttribute('aria-valuenow', String(done));
  bar.firstElementChild.style.width = (total ? Math.round(done / total * 100) : 0) + '%';
  $('unplacedChip').hidden = unplaced === 0;
  $('unplacedChip').textContent = `⚑ ${unplaced} location${unplaced === 1 ? '' : 's'} not placed`;
  renderGeo();

  const counts = { all: total, outstanding: 0, completed: 0, skipped: 0, unplaced };
  for (const s of state.shots) counts[shotStatus(s)]++;
  const labels = { all: 'All', outstanding: 'To do', completed: 'Done', skipped: 'Skipped', unplaced: 'Not placed' };
  for (const b of $('filters').querySelectorAll('button')) {
    const f = b.dataset.filter;
    b.setAttribute('aria-pressed', String(f === state.filter));
    b.textContent = `${labels[f]} (${counts[f]})`;
  }

  const visible = visibleShots();
  $('shotList').replaceChildren(...visible.map(renderShot));
  $('filterEmpty').hidden = visible.length > 0;
  renderDrawer();
  renderMap();
}

function renderShot(shot) {
  const status = shotStatus(shot);
  const actions = el('div', { class: 'actions', role: 'group', 'aria-label': `Status for ${shot.location_name}` },
    ...['completed', 'skipped', 'outstanding'].map(value => button(
      value === 'completed' ? '✓ Done' : value === 'skipped' ? 'Skip' : 'To do',
      () => setStatus(shot.id, value),
      { dataset: { set: value }, 'aria-pressed': String(status === value) })));

  const links = [];
  if (fieldMap) {
    if (isPlaced(shot)) links.push(button('Show on map', () => showOnMap(shot.id), { class: 'map-link' }));
    links.push(button(isPlaced(shot) ? 'Move pin' : 'Place on map', () => startPlacing(shot.id), { class: 'map-link' }));
  }
  const urls = navUrls(shot);
  if (urls) links.push(extLink(urls.google, 'Google Maps'), extLink(urls.apple, 'Apple Maps'));

  const badges = [];
  if (!isPlaced(shot)) badges.push(el('span', { class: 'chip warn', text: '⚑ Location not placed' }));
  else if (shot.location_source === 'geocoded') badges.push(el('span', { class: 'chip approx', text: '≈ Pin from address — check it' }));

  return el('li', { class: `shot${shot.id === state.selectedId ? ' selected' : ''}`, dataset: { status }, id: `shot-${shot.id}` },
    el('div', { class: 'shot-top' },
      el('span', { class: 'num', 'aria-hidden': 'true', text: String(shot.display_order) }),
      el('div', {},
        el('div', { class: 'shot-title', text: shot.location_name }),
        el('div', { class: 'shot-sub', text: [shot.category, shot.address].filter(Boolean).join(' · ') }),
        el('div', { class: `status-label ${status}`, text: STATUS_LABEL[status] }),
        badges.length ? el('div', { class: 'badges' }, ...badges) : null)),
    shot.shot_description ? el('p', { class: 'shot-desc', text: shot.shot_description }) : null,
    shot.capture_instructions ? el('p', { class: 'shot-note', text: shot.capture_instructions }) : null,
    actions,
    links.length ? el('div', { class: 'nav-links' }, ...links) : null);
}

// ---------- Map ----------
function ensureMap() {
  if (fieldMap || mapUnavailable) return fieldMap;
  if (!window.L) {
    mapUnavailable = true;
    $('mapSection').hidden = true;
    toast('The map couldn’t load. The shot list still works.');
    return null;
  }
  fieldMap = new FieldMap($('map'), {
    L: window.L, tileUrl: MAP_TILE_URL, attribution: MAP_ATTRIBUTION,
    onMarkerTap: id => selectShot(id, { popup: true }),
  });
  if (geocoder) fieldMap.addAttribution('Locations by <a href="https://www.geoapify.com/" target="_blank" rel="noopener">Geoapify</a>');
  applyMapHidden(localStorage.getItem(MAP_HIDDEN_KEY) === '1');
  return fieldMap;
}

function renderMap() {
  if (!ensureMap()) return;
  fieldMap.render(visibleShots(), shotStatus, state.selectedId);
  $('mapEmpty').hidden = fieldMap.hasPins() || !!state.placing;
  if (!fieldMap.fitted && fieldMap.hasPins()) fieldMap.fitAll(state.centres.get(state.currentId));
}

function popupFor(shot) {
  const status = shotStatus(shot);
  const urls = navUrls(shot);
  const desc = shot.shot_description && shot.shot_description.length > 160 ? shot.shot_description.slice(0, 157) + '…' : shot.shot_description;
  const toggle = status === 'completed'
    ? button('Mark to do', () => { setStatus(shot.id, 'outstanding'); refreshPopup(shot.id); })
    : button('✓ Done', () => { setStatus(shot.id, 'completed'); refreshPopup(shot.id); }, { class: 'primary' });
  return el('div', {},
    el('div', { class: 'pop-title', text: `${shot.display_order}. ${shot.location_name}` }),
    el('div', { class: 'pop-sub', text: [shot.category, STATUS_LABEL[status]].filter(Boolean).join(' · ') }),
    desc ? el('p', { class: 'pop-desc', text: desc }) : null,
    shot.location_source === 'geocoded' ? el('p', { class: 'pop-sub', text: 'Pin found from the address — check it’s the right spot.' }) : null,
    el('div', { class: 'pop-actions' },
      toggle,
      urls ? extLink(urls.google, 'Navigate') : null,
      button('Move pin', () => startPlacing(shot.id)),
      button('Show in list', () => showInList(shot.id))));
}

function refreshPopup(id) {
  const shot = findShot(id);
  if (shot && fieldMap && fieldMap.isPopupOpen(id)) fieldMap.openPopup(id, popupFor(shot));
}

function selectShot(id, { popup = false } = {}) {
  if (state.placing) return; // taps during placement position the pin instead
  state.selectedId = id;
  renderProject();
  const shot = findShot(id);
  if (popup && shot && fieldMap) { state.popupId = id; fieldMap.openPopup(id, popupFor(shot)); }
}

function revealMap() {
  if ($('mapBody').hidden) applyMapHidden(false);
  if (!$('mapSection').classList.contains('full')) $('mapSection').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function showOnMap(id) {
  const shot = findShot(id);
  if (!shot || !fieldMap) return;
  revealMap();
  if (state.filter !== 'all' && !visibleShots().some(s => s.id === id)) state.filter = 'all';
  state.selectedId = id;
  state.popupId = id;
  renderProject();
  fieldMap.invalidate();
  setTimeout(() => fieldMap.focus(id, popupFor(shot)), 120);
}

function showInList(id) {
  fieldMap?.closePopup();
  if (fieldMap && $('mapSection').classList.contains('full')) setFull(false);
  if (!visibleShots().some(s => s.id === id)) state.filter = 'all';
  state.selectedId = id;
  renderProject();
  document.getElementById(`shot-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function applyMapHidden(hidden) {
  $('mapBody').hidden = hidden;
  $('mapToggle').textContent = hidden ? 'Show map' : 'Hide map';
  $('mapToggle').setAttribute('aria-expanded', String(!hidden));
  localStorage.setItem(MAP_HIDDEN_KEY, hidden ? '1' : '0');
  if (!hidden) fieldMap?.invalidate();
}

function setFull(on) {
  $('mapSection').classList.toggle('full', on);
  document.body.classList.toggle('map-is-full', on);
  $('mapFull').setAttribute('aria-pressed', String(on));
  $('mapFull').setAttribute('aria-label', on ? 'Exit full screen map' : 'Full screen map');
  if (on && $('mapBody').hidden) applyMapHidden(false);
  fieldMap?.invalidate();
}

// ---------- Manual pin placement ----------
function startPlacing(id) {
  const shot = findShot(id);
  if (!shot || !fieldMap) return;
  if (!navigator.onLine) { toast('You’re offline. Pins can’t be saved until the signal returns.'); return; }
  revealMap();
  state.selectedId = id;
  state.popupId = null;
  state.placing = { shotId: id, latlng: isPlaced(shot) ? { lat: shot.latitude, lng: shot.longitude } : null, source: 'manual', moved: false };
  fieldMap.startPlacement(id, state.placing.latlng, ll => {
    if (!state.placing) return;
    state.placing.latlng = { lat: ll.lat, lng: ll.lng };
    state.placing.source = 'manual';
    state.placing.moved = true;
    renderPlaceBar();
  });
  if (state.placing.latlng) fieldMap.focus(id) || fieldMap.map.setView([shot.latitude, shot.longitude], 17);
  renderProject();
  renderPlaceBar();
  fieldMap.invalidate();
}

function renderPlaceBar() {
  const p = state.placing;
  $('placeBar').hidden = !p;
  if (!p) return;
  const shot = findShot(p.shotId);
  const label = shot ? `${shot.display_order}. ${shot.location_name}` : 'this shot';
  $('placeText').textContent = p.latlng
    ? `Drag the orange pin or tap the map to adjust “${label}”, then save.`
    : `Tap the map where “${label}” is.`;
  $('placeSave').disabled = !p.latlng || !p.moved;
}

function endPlacing() {
  state.placing = null;
  fieldMap?.cancelPlacement();
  renderPlaceBar();
  renderProject();
}

async function savePlacement() {
  const p = state.placing;
  const shot = p && findShot(p.shotId);
  if (!p || !p.latlng || !shot) return;
  const lat = Math.round(p.latlng.lat * 1e6) / 1e6;
  const lng = Math.round(p.latlng.lng * 1e6) / 1e6;
  if (!validLatLng(lat, lng)) { toast('That position isn’t valid. Try again.'); return; }
  // Only save if nobody else moved this pin since we loaded it.
  const guard = isPlaced(shot) ? `latitude=eq.${q(shot.latitude)}&longitude=eq.${q(shot.longitude)}` : 'latitude=is.null';
  $('placeSave').disabled = true;
  state.inFlight++; renderSync();
  try {
    const rows = await sb.update('video_shots', `id=eq.${q(shot.id)}&${guard}`, { latitude: lat, longitude: lng, location_source: p.source });
    if (rows.length) {
      replaceShot(rows[0]);
      toast('Pin saved.');
    } else {
      const [fresh] = await sb.select('video_shots', `select=*&id=eq.${q(shot.id)}`);
      if (fresh) replaceShot(fresh);
      toast('This pin was moved on another device. Showing the latest — move it again if needed.');
    }
    state.syncError = false;
    state.lastSync = new Date();
    const id = shot.id;
    endPlacing();
    state.selectedId = id;
    renderProject();
  } catch (err) {
    if (!(await handleAuthError(err))) toast(`Pin not saved: ${err.message}`);
    state.syncError = true;
    renderPlaceBar();
  } finally {
    state.inFlight--;
    renderSync();
  }
}

async function placeAtMyLocation() {
  if (!state.placing || !fieldMap) return;
  $('placeHere').disabled = true;
  try {
    const ll = await fieldMap.locate();
    $('mapLocate').setAttribute('aria-pressed', 'true');
    if (!state.placing) return;
    fieldMap.setPlacement(ll, true);
    state.placing.latlng = { lat: ll.lat, lng: ll.lng };
    state.placing.source = 'device_gps';
    state.placing.moved = true;
    renderPlaceBar();
  } catch (err) {
    toast(err.message);
  } finally {
    $('placeHere').disabled = false;
  }
}

// ---------- Address lookup ----------
function lookupTargets(project, includeAttempted) {
  return state.shots.filter(s => !isPlaced(s) && (includeAttempted || !s.geocode_attempted_at) && buildQueries(s, project.suburb).length > 0);
}

function renderGeo() {
  const g = state.geo;
  const running = g.running && g.projectId === state.currentId;
  $('geoStatus').hidden = !running;
  if (running) $('geoStatus').textContent = `Finding locations ${g.done}/${g.total}…`;
  const project = currentProject();
  $('findBtn').hidden = !geocoder || running || !project || lookupTargets(project, true).length === 0;
}

function stopLookup() {
  if (state.geo.ctrl) state.geo.ctrl.abort();
}

async function runLookup({ manual = false } = {}) {
  const project = currentProject();
  if (!geocoder || !project || !navigator.onLine) return;
  if (state.geo.running) {
    if (state.geo.projectId === project.id) return;
    stopLookup();
    await state.geo.promise;
    if (state.currentId !== project.id || state.geo.running) return;
  }
  const targets = lookupTargets(project, manual);
  if (!targets.length) { if (manual) toast('Nothing left to look up — place the remaining pins by hand.'); return; }

  const ctrl = new AbortController();
  let finished;
  state.geo = { running: true, projectId: project.id, ctrl, done: 0, total: targets.length, found: 0, promise: new Promise(r => { finished = r; }) };
  renderGeo();
  try {
    let centre = state.centres.get(project.id);
    if (centre === undefined) {
      centre = await geocoder.locateSuburb(project.suburb, ctrl.signal);
      state.centres.set(project.id, centre);
      if (centre && fieldMap && !fieldMap.hasPins()) fieldMap.fitAll(centre);
    }
    for (const shot of targets) {
      if (ctrl.signal.aborted) break;
      const hit = await geocoder.locateShot(shot, project.suburb, centre, ctrl.signal);
      if (ctrl.signal.aborted) break;
      const now = new Date().toISOString();
      // Never overwrite a pin placed meanwhile (by hand or on another device).
      const rows = hit
        ? await sb.update('video_shots', `id=eq.${q(shot.id)}&latitude=is.null`,
            { latitude: Math.round(hit.lat * 1e6) / 1e6, longitude: Math.round(hit.lng * 1e6) / 1e6, location_source: 'geocoded', geocode_attempted_at: now })
        : await sb.update('video_shots', `id=eq.${q(shot.id)}`, { geocode_attempted_at: now });
      if (rows[0]) replaceShot(rows[0]);
      if (hit && rows[0]) state.geo.found++;
      state.geo.done++;
      if (state.currentId === project.id) renderProject();
    }
    const g = state.geo;
    if (!ctrl.signal.aborted && state.currentId === project.id) {
      const missed = g.done - g.found;
      toast(missed
        ? `Found ${g.found} of ${g.done} locations. ${missed} need placing by hand.`
        : `Found all ${g.found} locations. Check the pins before you head out.`);
    }
  } catch (err) {
    if (err instanceof GeoError) { if (err.kind !== 'aborted') toast(err.message + '.'); }
    else if (!(await handleAuthError(err))) toast(`Location lookup stopped: ${err.message}`);
  } finally {
    if (state.geo.ctrl === ctrl) state.geo.running = false;
    finished();
    if (state.currentId === project.id) {
      if (fieldMap && !fieldMap.fitted && fieldMap.hasPins()) fieldMap.fitAll(state.centres.get(project.id));
      renderProject();
    }
  }
}

// ---------- Saving status (optimistic, per-shot serialised, conflict-checked) ----------
function setStatus(shotId, status) {
  const shot = findShot(shotId);
  if (!shot || shotStatus(shot) === status) return;
  if (!navigator.onLine) { toast('You’re offline. Changes can’t be saved until the signal returns.'); return; }
  state.optimistic.set(shotId, status);
  renderProject();

  const prior = state.queues.get(shotId) || Promise.resolve();
  const job = prior.then(() => saveStatus(shotId, status));
  state.queues.set(shotId, job);
  job.finally(() => { if (state.queues.get(shotId) === job) state.queues.delete(shotId); });
}

async function saveStatus(shotId, status) {
  if (state.optimistic.get(shotId) !== status) return; // superseded by a later tap
  const shot = findShot(shotId);
  if (!shot) return;
  state.inFlight++; renderSync();
  try {
    // Only applies if the status is still what this device last saw (pin moves don't conflict).
    const rows = await sb.update('video_shots', `id=eq.${q(shotId)}&status=eq.${q(shot.status)}`, { status });
    if (rows.length) {
      replaceShot(rows[0]);
    } else {
      const [fresh] = await sb.select('video_shots', `select=*&id=eq.${q(shotId)}`);
      if (fresh) replaceShot(fresh);
      toast('This shot was changed on another device. Showing the latest — tap again if needed.');
    }
    state.syncError = false;
    state.lastSync = new Date();
  } catch (err) {
    if (!(await handleAuthError(err))) toast(`Not saved: ${err.message}`);
    state.syncError = true;
  } finally {
    if (state.optimistic.get(shotId) === status) state.optimistic.delete(shotId);
    state.inFlight--;
    renderProject();
    renderSync();
    refreshPopup(shotId);
  }
}

function replaceShot(row) {
  const i = state.shots.findIndex(s => s.id === row.id);
  if (i >= 0) state.shots[i] = row;
}

// ---------- Loading ----------
async function loadProjects() {
  state.projects = await sb.select('projects',
    'select=id,suburb,project_name,status,created_at,video_shots(status)&status=in.(active,completed)&order=created_at.desc');
}

async function loadShots(projectId) {
  return sb.select('video_shots', `select=*&project_id=eq.${q(projectId)}&order=display_order.asc`);
}

function pickProject() {
  const fromHash = (location.hash.match(/^#\/project\/([^/?#]+)/) || [])[1];
  const candidates = [fromHash && decodeURIComponent(fromHash), localStorage.getItem(LAST_PROJECT_KEY)];
  for (const id of candidates) if (id && UUID_RE.test(id) && state.projects.some(p => p.id === id)) return id;
  return state.projects.find(p => p.status === 'active')?.id || state.projects[0]?.id || null;
}

function switchedProject() {
  stopLookup();
  if (state.placing) endPlacing();
  state.filter = 'all';
  state.selectedId = null;
  state.popupId = null;
  if (fieldMap) { fieldMap.closePopup(); fieldMap.render([], shotStatus, null); fieldMap.fitted = false; }
}

async function refresh({ quiet = false } = {}) {
  if (!navigator.onLine) { renderSync(); return; }
  state.lastRefreshAt = Date.now();
  state.inFlight++; renderSync();
  let loadedId = null;
  try {
    await loadProjects();
    const id = pickProject();
    if (id !== state.currentId) { switchedProject(); state.currentId = id; state.shots = []; }
    if (id) {
      localStorage.setItem(LAST_PROJECT_KEY, id);
      if (location.hash !== `#/project/${id}`) history.replaceState(null, '', `#/project/${id}`);
      const rows = await loadShots(id);
      if (state.currentId === id && !state.placing) state.shots = rows;
      loadedId = id;
    } else {
      state.shots = [];
    }
    state.syncError = false;
    state.lastSync = new Date();
  } catch (err) {
    if (await handleAuthError(err)) return;
    state.syncError = true;
    if (!quiet) toast(err.message);
  } finally {
    state.inFlight = Math.max(0, state.inFlight - 1);
    renderProject();
    renderSync();
    if (fieldMap && !fieldMap.fitted) fieldMap.fitAll(state.centres.get(state.currentId));
  }
  if (loadedId && loadedId === state.currentId) runLookup();
}

// ---------- Auth ----------
async function enterApp() {
  const session = await sb.getSession();
  if (!session) { show('signin'); return; }
  $('accountEmail').textContent = session.user?.email || '';
  show('main');
  await refresh();
}

function bindEvents() {
  $('signInForm').addEventListener('submit', async e => {
    e.preventDefault();
    $('signInBtn').disabled = true;
    $('signInMsg').textContent = '';
    try {
      await sb.signIn($('email').value.trim(), $('password').value);
      $('password').value = '';
      await enterApp();
    } catch (err) {
      $('signInMsg').textContent = err.message;
    } finally {
      $('signInBtn').disabled = false;
    }
  });

  $('signOutBtn').addEventListener('click', async () => {
    if (state.inFlight > 0 && !confirm('A change is still saving. Sign out anyway?')) return;
    switchedProject();
    fieldMap?.stopLocating();
    await sb.signOut();
    localStorage.removeItem(LAST_PROJECT_KEY);
    Object.assign(state, { projects: [], currentId: null, shots: [], lastSync: null });
    state.optimistic.clear();
    state.centres.clear();
    openDrawer(false);
    show('signin');
  });

  $('menuBtn').addEventListener('click', () => openDrawer(true));
  $('closeDrawer').addEventListener('click', () => openDrawer(false));
  $('backdrop').addEventListener('click', () => openDrawer(false));
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    openDrawer(false);
    if ($('mapSection').classList.contains('full')) setFull(false);
  });

  $('syncBtn').addEventListener('click', () => refresh());
  $('emptyRefresh').addEventListener('click', () => refresh());

  $('filters').addEventListener('click', e => {
    const b = e.target.closest('button[data-filter]');
    if (!b) return;
    state.filter = b.dataset.filter;
    renderProject();
  });

  // Map controls
  $('mapToggle').addEventListener('click', () => applyMapHidden(!$('mapBody').hidden));
  $('mapFull').addEventListener('click', () => setFull(!$('mapSection').classList.contains('full')));
  $('mapFit').addEventListener('click', () => fieldMap?.fitAll(state.centres.get(state.currentId)));
  $('mapLocate').addEventListener('click', async () => {
    if (!fieldMap) return;
    try {
      await fieldMap.locate();
      $('mapLocate').setAttribute('aria-pressed', 'true');
    } catch (err) {
      $('mapLocate').setAttribute('aria-pressed', 'false');
      toast(err.message);
    }
  });
  $('placeSave').addEventListener('click', savePlacement);
  $('placeHere').addEventListener('click', placeAtMyLocation);
  $('placeCancel').addEventListener('click', endPlacing);
  $('findBtn').addEventListener('click', () => runLookup({ manual: true }));

  window.addEventListener('hashchange', async () => {
    const id = (location.hash.match(/^#\/project\/([^/?#]+)/) || [])[1];
    if (!id || decodeURIComponent(id) === state.currentId) return;
    switchedProject();
    state.shots = [];
    state.currentId = null;
    await refresh();
    $('content').focus();
    window.scrollTo(0, 0);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') {
      fieldMap?.stopLocating(); // save battery while the app is in the background
      $('mapLocate').setAttribute('aria-pressed', 'false');
      return;
    }
    if ($('mainView').hidden || state.inFlight > 0 || state.placing) return;
    if (Date.now() - state.lastRefreshAt < MIN_FOCUS_REFRESH_MS) return;
    refresh({ quiet: true });
  });
  window.addEventListener('online', () => { renderSync(); if (!$('mainView').hidden) refresh({ quiet: true }); });
  window.addEventListener('offline', renderSync);
  window.addEventListener('resize', () => fieldMap?.invalidate());
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  const hadController = !!navigator.serviceWorker.controller;
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloaded || state.inFlight > 0 || state.placing) return;
    reloaded = true;
    location.reload();
  });
  navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => { /* app still works without it */ });
}

// ---------- Start ----------
if (!isConfigured(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY)) {
  show('setup');
} else {
  sb = createClient({ url: SUPABASE_URL, key: SUPABASE_PUBLISHABLE_KEY, storage: browserStore });
  bindEvents();
  registerServiceWorker();
  enterApp();
}
