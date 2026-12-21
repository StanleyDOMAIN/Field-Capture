import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, MAP_TILE_URL, MAP_ATTRIBUTION, GEOAPIFY_KEY } from './config.js';
import { createClient, isConfigured, q } from './sb.js';
import { FieldMap } from './map.js';
import { createGeocoder, buildQueries, validLatLng, distanceKm, GeoError } from './geocode.js';

// Online-only (offline queueing is a later phase). Status changes are optimistic.
//
// Data reloads ONLY when there's a reason to (no background polling):
// app opens, project selected, app returns to foreground, signal returns,
// sync button tapped, or a save is rejected because another device changed it.
//
// Map: every shot with coordinates gets a numbered pin. Shots without
// coordinates are looked up once from their WE address (Geoapify), and the
// result is saved to Supabase so no device repeats the lookup. Anything that
// can't be found confidently stays "Not placed" and can be pinned by hand.
//
// v5.2: photographers can add their own video shots (search, GPS or map pin),
// and each project has a Photos tab with the photo carousel checklist.
// v5.3: consumer-grade interface. Same data, same behaviour.

const $ = id => document.getElementById(id);
const LAST_PROJECT_KEY = 'nfc.lastProject';
const MAP_HIDDEN_KEY = 'nfc.mapHidden';
const TAB_KEY = 'nfc.tab';
const MIN_FOCUS_REFRESH_MS = 15000;
const PHOTO_SAVE_DELAY_MS = 700;   // batches quick +/+/+ taps into one save
const SEARCH_DELAY_MS = 450;       // waits for a pause in typing before searching
const POP_MS = 450;                // "just completed" animation length
const RING_C = 2 * Math.PI * 19;   // circumference of the progress ring
const MINI_C = 2 * Math.PI * 15;
const STATUS_LABEL = { outstanding: 'To do', completed: 'Done', skipped: 'Skipped' };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OFFLINE_MSG = 'You’re offline. Changes can’t be saved until the signal returns.';

// Icon set (static strings only — never mixed with user or scraped text).
const ICONS = {
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  pin: '<path d="M12 21s-6.5-5.6-6.5-11A6.5 6.5 0 0 1 18.5 10c0 5.4-6.5 11-6.5 11z"/><circle cx="12" cy="10" r="2.3"/>',
  pinPlus: '<path d="M12 21s-6.5-5.6-6.5-11A6.5 6.5 0 0 1 18.5 10c0 5.4-6.5 11-6.5 11z"/><path d="M12 7.5v5M9.5 10h5"/>',
  navigate: '<path d="M4.5 11.2L19.5 4.5l-6.7 15-1.9-6.4z"/>',
  more: '<circle class="fill" cx="5.5" cy="12" r="1.8"/><circle class="fill" cx="12" cy="12" r="1.8"/><circle class="fill" cx="18.5" cy="12" r="1.8"/>',
  expand: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  collapse: '<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/>',
  skip: '<path d="M6 6.5l7.5 5.5L6 17.5zM17.5 6.5v11"/>',
  undo: '<path d="M9 14L4.5 9.5 9 5M4.5 9.5H14a5.5 5.5 0 0 1 0 11h-3"/>',
  trash: '<path d="M4.5 7h15M10 11v6M14 11v6M6.5 7l1 13h9l1-13M9.5 7V4.5h5V7"/>',
  map: '<path d="M9 4.5L3.5 6.5v13l5.5-2 6 2 5.5-2v-13l-5.5 2-6-2zM9 4.5v13M15 6.5v13"/>',
  list: '<path d="M9 6.5h11M9 12h11M9 17.5h11"/><circle class="fill" cx="4.8" cy="6.5" r="1.3"/><circle class="fill" cx="4.8" cy="12" r="1.3"/><circle class="fill" cx="4.8" cy="17.5" r="1.3"/>',
  external: '<path d="M14 4.5h5.5V10M19.5 4.5l-8.5 8.5M17.5 13.5v6h-13v-13h6"/>',
  pencil: '<path d="M4.5 19.5h4l10-10-4-4-10 10z"/>',
  flag: '<path d="M5.5 21V4.5M5.5 4.5h11l-2.2 4 2.2 4h-11"/>',
  approx: '<path d="M5 9.5c2.3-2 4.7-2 7 0s4.7 2 7 0M5 15c2.3-2 4.7-2 7 0s4.7 2 7 0"/>',
  logout: '<path d="M14.5 4.5h4.5v15h-4.5M10 8l-4 4 4 4M6 12h10"/>',
};
function icon(name) {
  const span = document.createElement('span');
  span.className = 'icon';
  span.setAttribute('aria-hidden', 'true');
  span.innerHTML = `<svg viewBox="0 0 24 24">${ICONS[name] || ''}</svg>`;
  return span;
}

const browserStore = {
  get: async k => { try { return JSON.parse(localStorage.getItem(k)); } catch (_) { return null; } },
  set: async (k, v) => localStorage.setItem(k, JSON.stringify(v)),
  remove: async k => localStorage.removeItem(k),
};

const state = {
  loaded: false,            // first load finished (controls the skeleton)
  projects: [],
  currentId: null,
  tab: localStorage.getItem(TAB_KEY) === 'photos' ? 'photos' : 'video',
  shots: [],                // server-confirmed rows
  optimistic: new Map(),    // shotId -> status shown while a save is in flight
  queues: new Map(),        // shotId -> promise chain (serialises saves per shot)
  photos: [],               // server-confirmed photo checklist rows
  photoPending: new Map(),  // photoId -> unsaved values shown on screen
  photoTimers: new Map(),   // photoId -> save timer
  photoQueues: new Map(),   // photoId -> promise chain
  editingTarget: null,      // photoId whose target is being edited
  prevDone: { shots: null, photos: null }, // for the "just completed" animation
  popAt: new Map(),         // id -> time it was completed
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
  add: { open: false, loc: null, results: [], ctrl: null, timer: null, saving: false, centre: null, returnFocus: null },
  sheet: { open: false, returnFocus: null },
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
    else if (k === 'text') node.textContent = v; // scraped/typed text is never parsed as HTML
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

function iconButton(name, label, onClick, cls = 'tool-btn') {
  const b = button('', onClick, { class: cls, 'aria-label': label, title: label });
  b.append(icon(name));
  return b;
}

let toastTimer = null;
function toast(message) {
  const t = $('toast');
  t.textContent = message;
  t.hidden = true;           // restart the entrance animation
  void t.offsetWidth;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 4200);
}

const shotStatus = shot => state.optimistic.get(shot.id) ?? shot.status;
const isPlaced = shot => typeof shot.latitude === 'number' && typeof shot.longitude === 'number';
const currentProject = () => state.projects.find(p => p.id === state.currentId) || null;
const findShot = id => state.shots.find(s => s.id === id) || null;
const findPhoto = id => state.photos.find(p => p.id === id) || null;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const pctOf = (done, total) => (total ? Math.round(done / total * 100) : 0);

function splitSuburb(suburb) {
  const [place, ...rest] = String(suburb || '').split(',');
  return { place: place.trim(), region: rest.join(',').trim() };
}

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

/** "Just completed" pop: remembers when an item became done so re-renders continue the same animation. */
function trackCompletions(kind, doneIds) {
  const prev = state.prevDone[kind];
  if (prev) for (const id of doneIds) if (!prev.has(id)) state.popAt.set(id, Date.now());
  state.prevDone[kind] = doneIds;
}
function applyPop(node, id) {
  const t = state.popAt.get(id);
  if (!t) return node;
  const elapsed = Date.now() - t;
  if (elapsed > POP_MS) { state.popAt.delete(id); return node; }
  node.classList.add('pop-anim');
  node.style.animationDelay = `-${elapsed}ms`;
  return node;
}

function ringSvg(pct, size = 36, r = 15) {
  const c = 2 * Math.PI * r;
  const off = (c * (1 - pct / 100)).toFixed(2);
  return `<svg viewBox="0 0 ${size} ${size}"><circle class="ring-track" cx="${size / 2}" cy="${size / 2}" r="${r}"/>`
    + `<circle class="ring-fill" cx="${size / 2}" cy="${size / 2}" r="${r}" style="stroke-dasharray:${c.toFixed(2)};stroke-dashoffset:${off}"/></svg>`;
}

// ---------- Action sheet (menus and confirmations) ----------
function openActionSheet({ title = '', message = '', actions = [] }) {
  const list = $('actionList');
  list.replaceChildren(...actions.map(a => {
    const cls = ['action-item', a.style].filter(Boolean).join(' ');
    let node;
    if (a.href) {
      node = el('a', { class: cls, href: a.href, target: '_blank', rel: 'noopener noreferrer' });
      node.addEventListener('click', () => closeActionSheet(false));
    } else {
      node = button('', () => { closeActionSheet(false); a.onSelect(); }, { class: cls });
    }
    if (a.icon) node.append(icon(a.icon));
    node.append(el('span', { text: a.label }));
    return node;
  }));
  $('actionTitle').textContent = title;
  $('actionTitle').hidden = !title;
  $('actionMsg').textContent = message;
  $('actionMsg').hidden = !message;
  state.sheet.returnFocus = document.activeElement;
  state.sheet.open = true;
  $('actionBackdrop').hidden = false;
  $('actionSheet').hidden = false;
  setTimeout(() => list.querySelector('button')?.focus() || list.querySelector('a')?.focus(), 40);
}

function closeActionSheet(restoreFocus = true) {
  if (!state.sheet.open) return;
  state.sheet.open = false;
  $('actionSheet').hidden = true;
  $('actionBackdrop').hidden = true;
  const back = state.sheet.returnFocus;
  if (restoreFocus && back && document.contains(back)) back.focus();
}

function confirmSheet({ title, message, confirmLabel, destructive = false, onConfirm }) {
  openActionSheet({ title, message, actions: [{ label: confirmLabel, style: destructive ? 'destructive strong' : 'strong', onSelect: onConfirm }] });
}

function openDirections(shot) {
  const urls = navUrls(shot);
  if (!urls) { toast('This shot has no address or pin yet.'); return; }
  openActionSheet({
    title: `Directions to ${shot.location_name}`,
    actions: [
      { label: 'Google Maps', icon: 'navigate', href: urls.google },
      { label: 'Apple Maps', icon: 'navigate', href: urls.apple },
    ],
  });
}

function openShotMenu(id) {
  const shot = findShot(id);
  if (!shot) return;
  const status = shotStatus(shot);
  const placed = isPlaced(shot);
  const actions = [];
  if (status === 'skipped') actions.push({ label: 'Unskip — mark to do', icon: 'undo', onSelect: () => setStatus(id, 'outstanding') });
  else actions.push({ label: 'Skip this shot', icon: 'skip', onSelect: () => setStatus(id, 'skipped') });
  if (status === 'completed') actions.push({ label: 'Mark as to do', icon: 'undo', onSelect: () => setStatus(id, 'outstanding') });
  if (fieldMap) {
    if (placed) actions.push({ label: 'Show on map', icon: 'map', onSelect: () => showOnMap(id) });
    actions.push({ label: placed ? 'Move pin' : 'Place on map', icon: placed ? 'pin' : 'pinPlus', onSelect: () => startPlacing(id) });
  }
  const urls = navUrls(shot);
  if (urls) {
    actions.push({ label: 'Open in Google Maps', icon: 'external', href: urls.google });
    actions.push({ label: 'Open in Apple Maps', icon: 'external', href: urls.apple });
  }
  if (shot.added_in_field) {
    actions.push({
      label: 'Delete shot', icon: 'trash', style: 'destructive', onSelect: () => confirmSheet({
        title: `Delete shot ${shot.display_order}?`,
        message: `“${shot.location_name}” will be removed. This can’t be undone.`,
        confirmLabel: 'Delete shot', destructive: true, onConfirm: () => deleteShot(id),
      }),
    });
  }
  openActionSheet({ title: `${shot.display_order}. ${shot.location_name}`, actions });
}

// ---------- Sync indicator ----------
function renderSync() {
  const btn = $('syncBtn');
  let s = 'ok';
  let text = state.lastSync ? `Synced ${state.lastSync.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : 'Not synced';
  if (!navigator.onLine) { s = 'offline'; text = 'Offline'; }
  else if (state.inFlight > 0) { s = 'saving'; text = 'Saving…'; }
  else if (state.syncError) { s = 'error'; text = 'Retry sync'; }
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
  document.body.classList.toggle('sheet-open', open || state.add.open);
  if (open) $('drawer').querySelector('button')?.focus();
}

function projectProgress(p) {
  const shots = p.id === state.currentId ? state.shots.map(s => ({ status: shotStatus(s) })) : (p.video_shots || []);
  const total = shots.length;
  const done = shots.filter(s => s.status === 'completed').length;
  return { total, done, pct: pctOf(done, total) };
}

function projectPhotoProgress(p) {
  if (p.id === state.currentId) return photoProgress();
  const rows = p.photo_shots || [];
  return { total: rows.length, done: rows.filter(r => r.is_complete || r.not_applicable).length };
}

function renderDrawer() {
  for (const [listId, status] of [['activeList', 'active'], ['completedList', 'completed']]) {
    const list = $(listId);
    list.replaceChildren();
    const items = state.projects.filter(p => p.status === status);
    if (!items.length) { list.append(el('li', { class: 'empty-item', text: status === 'active' ? 'No active projects' : 'None yet' })); continue; }
    for (const p of items) {
      const v = projectProgress(p);
      const ph = projectPhotoProgress(p);
      // Ring shows both lists together, so a suburb only reads 100% when video and photos are both done.
      const overall = pctOf(v.done + ph.done, v.total + ph.total);
      const ring = el('span', { class: 'mini-ring', 'aria-hidden': 'true', dataset: { complete: String(overall === 100) } });
      ring.innerHTML = ringSvg(overall);
      ring.append(el('b', { text: String(overall) }));
      const { place, region } = splitSuburb(p.suburb);
      const btn = el('button', { type: 'button', class: 'proj-btn', 'aria-current': p.id === state.currentId ? 'true' : 'false',
        'aria-label': `${p.suburb}. Video ${v.done} of ${v.total}. Photos ${ph.done} of ${ph.total}.` },
        ring,
        el('span', { class: 'proj-info' },
          el('strong', { text: place }),
          el('span', { class: 'meta', text: [`Video ${v.done}/${v.total}`, ph.total ? `Photos ${ph.done}/${ph.total}` : null].filter(Boolean).join(' · ') }),
          el('span', { class: 'meta-sm', text: [region, new Date(p.created_at).toLocaleDateString()].filter(Boolean).join(' · ') })));
      btn.addEventListener('click', () => { location.hash = `#/project/${p.id}`; openDrawer(false); });
      list.append(el('li', {}, btn));
    }
  }
}

function renderAccount(email) {
  $('accountEmail').textContent = email || '';
  const local = String(email || '').split('@')[0];
  const parts = local.split(/[._-]+/).filter(Boolean);
  $('accountAvatar').textContent = ((parts[0]?.[0] || '') + (parts[1]?.[0] || '')).toUpperCase() || '•';
}

// ---------- Tabs ----------
function setTab(tab) {
  if (tab !== 'video' && tab !== 'photos') return;
  if (tab === state.tab) return;
  if (tab !== 'video') {
    if (state.placing) endPlacing();
    if ($('mapSection').classList.contains('full')) setFull(false);
    fieldMap?.closePopup();
  }
  state.tab = tab;
  state.editingTarget = null;
  localStorage.setItem(TAB_KEY, tab);
  renderProject();
  if (tab === 'video' && fieldMap) {
    fieldMap.invalidate(); // the map can't measure itself while its tab is hidden
    setTimeout(() => { if (fieldMap && !fieldMap.fitted && fieldMap.hasPins()) fieldMap.fitAll(state.centres.get(state.currentId)); }, 150);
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

function setSummary(done, total, title, sub, label) {
  const pct = pctOf(done, total);
  const ring = $('ring');
  ring.setAttribute('aria-label', label);
  ring.setAttribute('aria-valuemax', String(total));
  ring.setAttribute('aria-valuenow', String(done));
  ring.dataset.complete = String(total > 0 && done === total);
  $('ringFill').style.strokeDashoffset = String(RING_C * (1 - pct / 100));
  $('ringPct').textContent = `${pct}%`;
  $('videoCount').textContent = title;
  $('summarySub').textContent = sub;
}

function renderProject() {
  const project = currentProject();
  $('loadingState').hidden = state.loaded;
  $('emptyState').hidden = !state.loaded || !!project || state.projects.length > 0;
  $('projectView').hidden = !project;
  if (!project) { $('topTitle').textContent = 'Field Capture'; renderDrawer(); return; }
  ensureMap();
  const onVideo = state.tab === 'video';

  const { place, region } = splitSuburb(project.suburb);
  const subtitle = project.project_name && project.project_name !== project.suburb ? project.project_name : '';
  $('topTitle').textContent = place;
  $('projSuburb').textContent = place;
  $('projRegion').textContent = region;
  $('projRegion').hidden = !region;
  $('projName').textContent = subtitle;
  $('projName').hidden = !subtitle;

  const total = state.shots.length;
  const counts = { all: total, outstanding: 0, completed: 0, skipped: 0, unplaced: 0 };
  for (const s of state.shots) { counts[shotStatus(s)]++; if (!isPlaced(s)) counts.unplaced++; }
  const done = counts.completed;
  const ph = photoProgress();

  trackCompletions('shots', new Set(state.shots.filter(s => shotStatus(s) === 'completed').map(s => s.id)));
  trackCompletions('photos', new Set(state.photos.map(photoView).filter(photoDone).map(v => v.id)));

  // Tabs
  for (const [id, countId, tab, text] of [['tabVideo', 'tabVideoCount', 'video', `${done}/${total}`], ['tabPhotos', 'tabPhotosCount', 'photos', `${ph.done}/${ph.total}`]]) {
    const t = $(id);
    $(countId).textContent = text;
    t.setAttribute('aria-selected', String(state.tab === tab));
    t.tabIndex = state.tab === tab ? 0 : -1;
  }
  $('videoPanel').hidden = !onVideo;
  $('photoPanel').hidden = onVideo;

  // Summary card follows the tab you're on
  if (onVideo) {
    const sub = done === total && total > 0
      ? 'Every video shot is captured.'
      : [`${counts.outstanding} to do`, counts.skipped ? `${counts.skipped} skipped` : null].filter(Boolean).join(' · ');
    setSummary(done, total, `${done} of ${plural(total, 'shot')} done`, sub, 'Video capture progress');
  } else {
    setSummary(ph.done, ph.total, `${ph.done} of ${plural(ph.total, 'item')} complete`,
      `${plural(ph.images, 'image')} captured`, 'Photo checklist progress');
  }
  $('unplacedChip').hidden = !onVideo || counts.unplaced === 0;
  $('unplacedChip').replaceChildren(icon('flag'), el('span', { text: `${counts.unplaced} not placed on the map` }));
  renderGeo();

  const labels = { all: 'All', outstanding: 'To do', completed: 'Done', skipped: 'Skipped', unplaced: 'Not placed' };
  for (const b of $('filters').querySelectorAll('button')) {
    const f = b.dataset.filter;
    b.setAttribute('aria-pressed', String(f === state.filter));
    b.replaceChildren(el('span', { text: labels[f] }), el('span', { class: 'chip-count', text: String(counts[f]) }));
  }
  const visible = visibleShots();
  $('shotList').replaceChildren(...visible.map(renderShot));
  $('filterEmpty').hidden = visible.length > 0;
  $('addShotBtn').hidden = project.status === 'archived' || !!state.placing;

  renderPhotos();
  renderDrawer();
  renderMap();
}

function tag(text, cls, iconName) {
  const t = el('span', { class: `tag ${cls}` });
  if (iconName) t.append(icon(iconName));
  t.append(el('span', { text }));
  return t;
}

function renderShot(shot) {
  const status = shotStatus(shot);
  const done = status === 'completed';
  const placed = isPlaced(shot);
  const n = shot.display_order;

  const tags = [];
  if (status === 'skipped') tags.push(tag('Skipped', 'tag-skip', 'skip'));
  if (shot.added_in_field) tags.push(tag('Added in field', 'tag-field', 'plus'));
  if (!placed) tags.push(tag('Not placed', 'tag-warn', 'flag'));
  else if (shot.location_source === 'geocoded' && !shot.added_in_field) tags.push(tag('Pin from address — check it', 'tag-approx', 'approx'));

  const num = applyPop(el('span', { class: 'num', 'aria-hidden': 'true' }, done ? icon('check') : String(n)), shot.id);

  const doneBtn = button('', () => setStatus(shot.id, done ? 'outstanding' : 'completed'), {
    class: `btn-done${done ? ' is-done' : status === 'skipped' ? ' is-skipped' : ''}`,
    'aria-pressed': String(done),
    'aria-label': done ? `Shot ${n} is done. Tap to mark it to do.` : `Mark shot ${n} done`,
    dataset: { set: 'completed' },
  });
  doneBtn.append(icon('check'), el('span', { text: done ? 'Done' : 'Mark done' }));

  const tools = [doneBtn];
  if (navUrls(shot)) tools.push(iconButton('navigate', 'Directions', () => openDirections(shot)));
  if (fieldMap) {
    tools.push(placed
      ? iconButton('map', 'Show on map', () => showOnMap(shot.id))
      : iconButton('pinPlus', 'Place on map', () => startPlacing(shot.id)));
  }
  tools.push(iconButton('more', 'More actions', () => openShotMenu(shot.id)));

  return el('li', { class: `shot${shot.id === state.selectedId ? ' selected' : ''}`, dataset: { status }, id: `shot-${shot.id}` },
    el('div', { class: 'shot-top' },
      num,
      el('div', { class: 'shot-main' },
        el('div', { class: 'shot-title', text: shot.location_name }),
        (shot.category || shot.address) ? el('div', { class: 'shot-sub', text: [shot.category, shot.address].filter(Boolean).join(' · ') }) : null,
        tags.length ? el('div', { class: 'tags' }, ...tags) : null)),
    shot.shot_description ? el('p', { class: 'shot-desc', text: shot.shot_description }) : null,
    shot.capture_instructions ? el('p', { class: 'shot-note', text: shot.capture_instructions }) : null,
    shot.notes ? el('p', { class: 'shot-note', text: shot.notes }) : null,
    el('div', { class: 'shot-actions', role: 'group', 'aria-label': `Actions for shot ${n}` }, ...tools));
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
  // Double-tap shouldn't zoom: it fires by accident when tapping pins. Pinch and +/- still zoom.
  fieldMap.map.doubleClickZoom?.disable();
  if (geocoder) fieldMap.addAttribution('Locations by <a href="https://www.geoapify.com/" target="_blank" rel="noopener">Geoapify</a>');
  applyMapHidden(localStorage.getItem(MAP_HIDDEN_KEY) === '1');
  return fieldMap;
}

function renderMap() {
  if (!ensureMap()) return;
  fieldMap.render(visibleShots(), shotStatus, state.selectedId);
  $('mapEmpty').hidden = fieldMap.hasPins() || !!state.placing;
  if (state.tab === 'video' && !fieldMap.fitted && fieldMap.hasPins()) fieldMap.fitAll(state.centres.get(state.currentId));
}

function popupFor(shot) {
  const status = shotStatus(shot);
  const desc = shot.shot_description && shot.shot_description.length > 160 ? shot.shot_description.slice(0, 157) + '…' : shot.shot_description;
  const toggle = status === 'completed'
    ? button('Mark to do', () => { setStatus(shot.id, 'outstanding'); refreshPopup(shot.id); })
    : button('✓ Done', () => { setStatus(shot.id, 'completed'); refreshPopup(shot.id); }, { class: 'primary' });
  return el('div', { class: 'pop' },
    el('div', { class: 'pop-head' },
      el('span', { class: `pop-num s-${status}`, text: String(shot.display_order) }),
      el('div', {},
        el('div', { class: 'pop-title', text: shot.location_name }),
        el('div', { class: 'pop-sub', text: [shot.category, STATUS_LABEL[status], shot.added_in_field ? 'Added in field' : null].filter(Boolean).join(' · ') }))),
    desc ? el('p', { class: 'pop-desc', text: desc }) : null,
    shot.location_source === 'geocoded' && !shot.added_in_field ? el('p', { class: 'pop-note', text: 'Pin found from the address — check it’s the right spot.' }) : null,
    el('div', { class: 'pop-actions' },
      toggle,
      navUrls(shot) ? button('Directions', () => openDirections(shot)) : null,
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
  if (state.tab !== 'video') setTab('video');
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
  if (state.tab !== 'video') setTab('video');
  if (!visibleShots().some(s => s.id === id)) state.filter = 'all';
  state.selectedId = id;
  renderProject();
  document.getElementById(`shot-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function applyMapHidden(hidden) {
  $('mapBody').hidden = hidden;
  $('mapToggle').textContent = hidden ? 'Show' : 'Hide';
  $('mapToggle').setAttribute('aria-label', hidden ? 'Show map' : 'Hide map');
  $('mapToggle').setAttribute('aria-expanded', String(!hidden));
  localStorage.setItem(MAP_HIDDEN_KEY, hidden ? '1' : '0');
  if (!hidden) fieldMap?.invalidate();
}

function setFull(on) {
  $('mapSection').classList.toggle('full', on);
  document.body.classList.toggle('map-is-full', on);
  const b = $('mapFull');
  b.setAttribute('aria-pressed', String(on));
  b.setAttribute('aria-label', on ? 'Exit full screen map' : 'Full screen map');
  b.replaceChildren(icon(on ? 'collapse' : 'expand'));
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
    ? `Drag the pin or tap the map to adjust “${label}”, then save.`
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
  // Field-added shots are never auto-looked-up: the photographer chose (or skipped) their location.
  return state.shots.filter(s => !s.added_in_field && !isPlaced(s) && (includeAttempted || !s.geocode_attempted_at) && buildQueries(s, project.suburb).length > 0);
}

function renderGeo() {
  const g = state.geo;
  const running = g.running && g.projectId === state.currentId;
  $('geoStatus').hidden = !running;
  if (running) $('geoStatus').textContent = `Finding locations ${g.done}/${g.total}`;
  const project = currentProject();
  $('findBtn').hidden = !geocoder || running || !project || state.tab !== 'video' || lookupTargets(project, true).length === 0;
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
      if (centre && fieldMap && !fieldMap.hasPins() && state.tab === 'video') fieldMap.fitAll(centre);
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
      if (fieldMap && !fieldMap.fitted && fieldMap.hasPins() && state.tab === 'video') fieldMap.fitAll(state.centres.get(project.id));
      renderProject();
    }
  }
}

// ---------- Saving status (optimistic, per-shot serialised, conflict-checked) ----------
function setStatus(shotId, status) {
  const shot = findShot(shotId);
  if (!shot || shotStatus(shot) === status) return;
  if (!navigator.onLine) { toast(OFFLINE_MSG); return; }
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

// ---------- Add a shot ----------
function sectionsInProject() {
  const seen = [];
  for (const s of state.shots) if (s.category && !seen.includes(s.category)) seen.push(s.category);
  return seen;
}

async function centreFor(project) {
  const known = state.centres.get(project.id);
  if (known) return known;
  const placed = state.shots.filter(s => isPlaced(s) && !s.added_in_field);
  if (placed.length) {
    return {
      lat: placed.reduce((n, s) => n + s.latitude, 0) / placed.length,
      lng: placed.reduce((n, s) => n + s.longitude, 0) / placed.length,
    };
  }
  if (!geocoder) return null;
  const centre = await geocoder.locateSuburb(project.suburb);
  state.centres.set(project.id, centre);
  return centre;
}

function openAdd() {
  const project = currentProject();
  if (!project) return;
  if (!navigator.onLine) { toast(OFFLINE_MSG); return; }
  if (state.placing) endPlacing();
  if ($('mapSection').classList.contains('full')) setFull(false);
  fieldMap?.closePopup();
  openDrawer(false);
  const a = state.add;
  Object.assign(a, { open: true, loc: null, results: [], saving: false, centre: null, returnFocus: document.activeElement });
  $('addForm').reset();
  $('addSection').replaceChildren(
    el('option', { value: '', text: 'No section' }),
    ...sectionsInProject().map(c => el('option', { value: c, text: c })));
  $('addMsg').textContent = '';
  $('addSearchMsg').textContent = '';
  $('addResults').replaceChildren();
  $('addSearchWrap').hidden = !geocoder;
  $('addSave').disabled = false;
  $('addNoLoc').disabled = false;
  renderAddLoc();
  $('addSheet').hidden = false;
  $('sheetBackdrop').hidden = false;
  document.body.classList.add('sheet-open');
  setTimeout(() => $('addName').focus(), 80);
  centreFor(project).then(c => { if (state.add.open) state.add.centre = c; }).catch(() => {});
}

function closeAdd() {
  const a = state.add;
  if (!a.open) return;
  clearTimeout(a.timer);
  a.ctrl?.abort();
  a.open = false;
  $('addSheet').hidden = true;
  $('sheetBackdrop').hidden = true;
  document.body.classList.remove('sheet-open');
  if (a.returnFocus && document.contains(a.returnFocus)) a.returnFocus.focus();
}

function renderAddLoc() {
  const loc = state.add.loc;
  $('addLocChosen').hidden = !loc;
  $('addLocPick').hidden = !!loc;
  if (loc) {
    $('addLocText').textContent = loc.source === 'device_gps'
      ? `Your current location${loc.accuracy ? ` (±${Math.round(loc.accuracy)} m)` : ''}`
      : loc.label;
  }
  $('addSave').textContent = loc || !fieldMap ? 'Save shot' : 'Save & place on map';
  $('addNoLoc').hidden = !!loc || !fieldMap;
}

function onSearchInput() {
  const a = state.add;
  clearTimeout(a.timer);
  a.ctrl?.abort();
  const text = $('addSearch').value.trim();
  if (text.length < 3) {
    a.results = [];
    $('addResults').replaceChildren();
    $('addSearchMsg').textContent = text ? 'Keep typing…' : '';
    return;
  }
  $('addSearchMsg').textContent = 'Searching…';
  a.timer = setTimeout(() => runSearch(text), SEARCH_DELAY_MS);
}

async function runSearch(text) {
  const a = state.add;
  if (!geocoder || !a.open) return;
  const ctrl = new AbortController();
  a.ctrl = ctrl;
  try {
    const centre = a.centre;
    const results = await geocoder.suggest(text, centre, ctrl.signal);
    if (ctrl.signal.aborted || !a.open) return;
    a.results = results;
    $('addResults').replaceChildren(...results.map((r, i) => {
      const dist = centre ? distanceKm(centre, r) : null;
      const where = dist === null ? '' : dist < 1 ? 'Under 1 km away' : `${Math.round(dist)} km away`;
      const b = button('', () => chooseResult(i), { class: 'result' });
      b.append(icon('pin'), el('span', { class: 'result-text' }, el('strong', { text: r.label }), el('span', { text: [where, r.sub].filter(Boolean).join(' · ') })));
      return el('li', {}, b);
    }));
    $('addSearchMsg').textContent = results.length ? '' : 'No matches. Try another name, or save and place it on the map.';
  } catch (err) {
    if (err instanceof GeoError && err.kind === 'aborted') return;
    if (a.open) $('addSearchMsg').textContent = `${err.message}.`;
  }
}

function chooseResult(i) {
  const r = state.add.results[i];
  if (!r) return;
  state.add.loc = { lat: r.lat, lng: r.lng, label: r.address || r.label, address: r.address || null, source: 'geocoded' };
  if (!$('addName').value.trim()) $('addName').value = r.label;
  renderAddLoc();
  $('addLocClear').focus();
}

async function addUseGps() {
  const b = $('addUseGps');
  b.disabled = true;
  $('addMsg').textContent = '';
  try {
    const pos = await new Promise((resolve, reject) => {
      if (!('geolocation' in navigator)) { reject({ code: 0 }); return; }
      navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: true, timeout: 20000, maximumAge: 10000 });
    });
    if (!state.add.open) return;
    state.add.loc = { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy, address: null, source: 'device_gps' };
    renderAddLoc();
    $('addLocClear').focus();
  } catch (err) {
    $('addMsg').textContent = err && err.code === 1
      ? 'Location permission is off. Allow it in your browser or phone settings.'
      : 'Couldn’t get your location. Try again, or search instead.';
  } finally {
    b.disabled = false;
  }
}

async function saveAdd({ placeAfter }) {
  const a = state.add;
  const project = currentProject();
  if (!project || a.saving) return;
  const name = $('addName').value.trim();
  if (!name) { $('addMsg').textContent = 'Give the shot a name.'; $('addName').focus(); return; }
  if (!navigator.onLine) { $('addMsg').textContent = OFFLINE_MSG; return; }
  const loc = a.loc;
  const lat = loc ? Math.round(loc.lat * 1e6) / 1e6 : null;
  const lng = loc ? Math.round(loc.lng * 1e6) / 1e6 : null;
  if (loc && !validLatLng(lat, lng)) { $('addMsg').textContent = 'That location isn’t valid. Choose it again.'; return; }
  a.saving = true;
  $('addSave').disabled = true;
  $('addNoLoc').disabled = true;
  $('addMsg').textContent = '';
  state.inFlight++; renderSync();
  try {
    const res = await sb.rpc('add_field_shot', {
      p_project_id: project.id,
      p_location_name: name,
      p_category: $('addSection').value || null,
      p_shot_description: $('addDesc').value.trim() || null,
      p_notes: null,
      p_address: loc ? loc.address : null,
      p_latitude: lat,
      p_longitude: lng,
      p_location_source: loc ? loc.source : null,
    });
    const row = Array.isArray(res) ? res[0] : res;
    if (!row || !row.id) throw new Error('The shot may not have saved. Tap sync to check.');
    if (state.currentId === project.id && !findShot(row.id)) {
      state.shots.push(row);
      state.shots.sort((x, y) => x.display_order - y.display_order);
    }
    state.syncError = false;
    state.lastSync = new Date();
    closeAdd();
    state.filter = 'all';
    if (state.currentId !== project.id) return;
    if (isPlaced(row) && fieldMap) {
      showOnMap(row.id);
      toast(`Shot ${row.display_order} added.`);
    } else if (placeAfter && fieldMap) {
      startPlacing(row.id);
      toast(`Shot ${row.display_order} added. Tap the map where it is, then save the pin.`);
    } else {
      showInList(row.id);
      toast(`Shot ${row.display_order} added without a location.`);
    }
  } catch (err) {
    if (!(await handleAuthError(err))) $('addMsg').textContent = `Not saved: ${err.message}`;
  } finally {
    a.saving = false;
    $('addSave').disabled = false;
    $('addNoLoc').disabled = false;
    state.inFlight--;
    renderSync();
  }
}

/** Called after the user confirms in the action sheet. Only field-added shots can be deleted. */
async function deleteShot(id) {
  const shot = findShot(id);
  if (!shot || !shot.added_in_field) return;
  if (!navigator.onLine) { toast(OFFLINE_MSG); return; }
  state.inFlight++; renderSync();
  try {
    const rows = await sb.remove('video_shots', `id=eq.${q(id)}&added_in_field=is.true`);
    if (rows.length) {
      state.shots = state.shots.filter(s => s.id !== id);
      state.optimistic.delete(id);
      if (state.selectedId === id) state.selectedId = null;
      if (state.popupId === id) { state.popupId = null; fieldMap?.closePopup(); }
      toast('Shot deleted.');
    } else {
      toast('That shot couldn’t be deleted. Tap sync and try again.');
    }
    state.syncError = false;
    state.lastSync = new Date();
  } catch (err) {
    if (!(await handleAuthError(err))) toast(`Not deleted: ${err.message}`);
    state.syncError = true;
  } finally {
    state.inFlight--;
    renderProject();
    renderSync();
  }
}

// ---------- Photo checklist ----------
function photoView(row) {
  const pending = state.photoPending.get(row.id);
  return pending ? { ...row, ...pending } : row;
}

const hasTarget = v => v.required_qty !== null && v.required_qty !== undefined;

/** Done = marked N/A, or the target has been reached. Items with no target need one set first. */
function photoDone(v) {
  return !!v.not_applicable || (hasTarget(v) && (v.captured_qty || 0) >= v.required_qty);
}

function photoProgress() {
  const views = state.photos.map(photoView);
  return {
    total: views.length,
    done: views.filter(photoDone).length,
    images: views.reduce((n, v) => n + (v.not_applicable ? 0 : (v.captured_qty || 0)), 0),
  };
}

function renderPhotos() {
  const list = $('photoList');
  const focusKey = document.activeElement && list.contains(document.activeElement) ? document.activeElement.dataset.focusKey : null;
  const typed = state.editingTarget ? $(`target-${state.editingTarget}`)?.value : undefined;
  if (!state.photos.length) {
    list.replaceChildren(el('li', { class: 'list-empty', text: 'There’s no photo checklist for this project.' }));
    return;
  }
  list.replaceChildren(...state.photos.map(renderPhoto));
  if (typed !== undefined && state.editingTarget) {
    const input = $(`target-${state.editingTarget}`);
    if (input) input.value = typed;
  }
  if (focusKey) list.querySelector(`[data-focus-key="${focusKey}"]`)?.focus();
}

function renderPhoto(row, i) {
  const v = photoView(row);
  const name = v.category_name;
  const qty = v.captured_qty || 0;
  const target = hasTarget(v);
  const done = photoDone(v);
  const st = v.not_applicable ? 'na' : done ? 'done' : 'open';
  const label = v.not_applicable ? 'Not applicable'
    : done ? `Complete · ${qty} of ${v.required_qty}`
    : target ? `${qty} of ${v.required_qty}`
    : `${plural(qty, 'image')} · set a target to finish`;

  const num = applyPop(el('span', { class: 'num', 'aria-hidden': 'true' }, st === 'done' ? icon('check') : String(i + 1)), row.id);

  const status = el('div', { class: 'photo-status' }, el('span', { class: `status-text ${st}`, text: label }));
  if (target && !v.not_applicable) {
    const fill = el('span');
    fill.style.width = `${v.required_qty ? Math.min(100, Math.round(qty / v.required_qty * 100)) : 100}%`;
    status.append(el('div', { class: 'mini-bar', 'aria-hidden': 'true' }, fill));
  }

  const count = el('output', { class: 'count' }, String(qty));
  if (target) count.append(el('small', { text: ` / ${v.required_qty}` }));
  const stepper = el('div', { class: 'stepper', role: 'group', 'aria-label': `Images for ${name}` },
    button('−', () => changePhoto(row.id, { captured_qty: Math.max(0, qty - 1) }),
      { class: 'step', 'aria-label': `One fewer image for ${name}`, disabled: v.not_applicable || qty <= 0, dataset: { focusKey: `${row.id}:minus` } }),
    count,
    button('+', () => changePhoto(row.id, { captured_qty: Math.min(999, qty + 1) }),
      { class: 'step', 'aria-label': `One more image for ${name}`, disabled: v.not_applicable || qty >= 999, dataset: { focusKey: `${row.id}:plus` } }));

  let tools;
  if (state.editingTarget === row.id) {
    const input = el('input', {
      type: 'number', inputmode: 'numeric', min: '0', max: '99', step: '1', class: 'target-input',
      id: `target-${row.id}`, value: target ? String(v.required_qty) : '', dataset: { focusKey: `${row.id}:target` },
    });
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); saveTarget(row.id, input.value); }
      if (e.key === 'Escape') { e.stopPropagation(); cancelTarget(); }
    });
    tools = el('div', { class: 'photo-tools' },
      el('label', { for: input.id, class: 'target-label', text: 'Target' }),
      input,
      button('Save', () => saveTarget(row.id, input.value), { class: 'tool primary' }),
      button('Cancel', cancelTarget, { class: 'tool' }));
  } else {
    const targetBtn = button('', () => {
      state.editingTarget = row.id;
      renderPhotos();
      $(`target-${row.id}`)?.focus();
    }, { class: 'tool', disabled: v.not_applicable, dataset: { focusKey: `${row.id}:edit` } });
    targetBtn.append(icon('pencil'), el('span', { text: target ? `Target ${v.required_qty}` : 'Set target' }));
    tools = el('div', { class: 'photo-tools' },
      targetBtn,
      button(v.not_applicable ? 'Undo N/A' : 'N/A', () => changePhoto(row.id, { not_applicable: !v.not_applicable }, { immediate: true }),
        { class: 'tool', 'aria-pressed': String(!!v.not_applicable), 'aria-label': v.not_applicable ? `Undo not applicable for ${name}` : `Mark ${name} not applicable`, dataset: { focusKey: `${row.id}:na` } }));
  }

  return el('li', { class: 'photo', dataset: { state: st } },
    el('div', { class: 'photo-head' },
      num,
      el('div', { class: 'photo-main' },
        el('div', { class: 'photo-title', text: name }),
        v.capture_instructions ? el('p', { class: 'photo-desc', text: v.capture_instructions }) : null)),
    status,
    el('div', { class: 'photo-controls' }, stepper, tools));
}

function cancelTarget() {
  const id = state.editingTarget;
  state.editingTarget = null;
  renderPhotos();
  if (id) $('photoList').querySelector(`[data-focus-key="${id}:edit"]`)?.focus();
}

function saveTarget(id, raw) {
  const text = String(raw ?? '').trim();
  const n = text === '' ? null : Number(text);
  if (n !== null && (!Number.isInteger(n) || n < 0 || n > 99)) { toast('Enter a whole number from 0 to 99, or leave it blank.'); return; }
  state.editingTarget = null;
  changePhoto(id, { required_qty: n }, { immediate: true });
  $('photoList').querySelector(`[data-focus-key="${id}:edit"]`)?.focus();
}

function changePhoto(id, patch, { immediate = false } = {}) {
  if (!findPhoto(id)) return;
  if (!navigator.onLine) { toast(OFFLINE_MSG); return; }
  state.photoPending.set(id, { ...(state.photoPending.get(id) || {}), ...patch });
  renderProject();
  clearTimeout(state.photoTimers.get(id));
  state.photoTimers.set(id, setTimeout(() => queuePhotoSave(id), immediate ? 0 : PHOTO_SAVE_DELAY_MS));
}

function queuePhotoSave(id, rowHint) {
  clearTimeout(state.photoTimers.get(id));
  state.photoTimers.delete(id);
  const prior = state.photoQueues.get(id) || Promise.resolve();
  const job = prior.then(() => savePhoto(id, rowHint));
  state.photoQueues.set(id, job);
  job.finally(() => { if (state.photoQueues.get(id) === job) state.photoQueues.delete(id); });
}

/** Save anything waiting on a timer now (leaving a project, or the app going to the background). */
function flushPhotoSaves() {
  for (const id of [...state.photoTimers.keys()]) queuePhotoSave(id, findPhoto(id));
}

async function savePhoto(id, rowHint) {
  const pending = state.photoPending.get(id);
  const row = findPhoto(id) || rowHint;
  if (!pending || !row) return;
  const values = { ...pending, is_complete: photoDone({ ...row, ...pending }) };
  state.inFlight++; renderSync();
  try {
    // Only applies if nobody changed this item since this device loaded it.
    const rows = await sb.update('photo_shots', `id=eq.${q(id)}&updated_at=eq.${q(row.updated_at)}`, values);
    if (rows.length) {
      replacePhoto(rows[0]);
      if (state.photoPending.get(id) === pending) state.photoPending.delete(id);
    } else {
      const [fresh] = await sb.select('photo_shots', `select=*&id=eq.${q(id)}`);
      if (fresh) replacePhoto(fresh);
      if (state.photoPending.get(id) === pending) state.photoPending.delete(id);
      toast('This item was changed on another device. Showing the latest — tap again if needed.');
    }
    state.syncError = false;
    state.lastSync = new Date();
  } catch (err) {
    if (state.photoPending.get(id) === pending) state.photoPending.delete(id);
    if (!(await handleAuthError(err))) toast(`Not saved: ${err.message}`);
    state.syncError = true;
  } finally {
    state.inFlight--;
    renderProject();
    renderSync();
  }
}

function replacePhoto(row) {
  const i = state.photos.findIndex(p => p.id === row.id);
  if (i >= 0) state.photos[i] = row;
}

// ---------- Loading ----------
async function loadProjects() {
  state.projects = await sb.select('projects',
    'select=id,suburb,project_name,status,created_at,video_shots(status),photo_shots(is_complete,not_applicable)&status=in.(active,completed)&order=created_at.desc');
}

async function loadShots(projectId) {
  return sb.select('video_shots', `select=*&project_id=eq.${q(projectId)}&order=display_order.asc`);
}

async function loadPhotos(projectId) {
  return sb.select('photo_shots', `select=*&project_id=eq.${q(projectId)}&order=display_order.asc`);
}

function pickProject() {
  const fromHash = (location.hash.match(/^#\/project\/([^/?#]+)/) || [])[1];
  const candidates = [fromHash && decodeURIComponent(fromHash), localStorage.getItem(LAST_PROJECT_KEY)];
  for (const id of candidates) if (id && UUID_RE.test(id) && state.projects.some(p => p.id === id)) return id;
  return state.projects.find(p => p.status === 'active')?.id || state.projects[0]?.id || null;
}

function switchedProject() {
  stopLookup();
  flushPhotoSaves();
  closeAdd();
  closeActionSheet(false);
  if (state.placing) endPlacing();
  state.filter = 'all';
  state.selectedId = null;
  state.popupId = null;
  state.editingTarget = null;
  state.photos = [];
  state.prevDone = { shots: null, photos: null };
  state.popAt.clear();
  if (fieldMap) { fieldMap.closePopup(); fieldMap.render([], shotStatus, null); fieldMap.fitted = false; }
}

async function refresh({ quiet = false } = {}) {
  if (!navigator.onLine) { state.loaded = true; renderProject(); renderSync(); return; }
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
      const [rows, photos] = await Promise.all([loadShots(id), loadPhotos(id)]);
      if (state.currentId === id && !state.placing) state.shots = rows;
      if (state.currentId === id) state.photos = photos;
      loadedId = id;
    } else {
      state.shots = [];
      state.photos = [];
    }
    state.syncError = false;
    state.lastSync = new Date();
  } catch (err) {
    if (await handleAuthError(err)) return;
    state.syncError = true;
    if (!quiet) toast(err.message);
  } finally {
    state.inFlight = Math.max(0, state.inFlight - 1);
    state.loaded = true;
    renderProject();
    renderSync();
    if (fieldMap && !fieldMap.fitted && state.tab === 'video') fieldMap.fitAll(state.centres.get(state.currentId));
  }
  if (loadedId && loadedId === state.currentId) runLookup();
}

// ---------- Auth ----------
async function enterApp() {
  const session = await sb.getSession();
  if (!session) { show('signin'); return; }
  renderAccount(session.user?.email);
  show('main');
  renderProject();
  await refresh();
}

/** Large title → compact app-bar title once you scroll past it (iOS-style). */
function watchHeroTitle() {
  const bar = document.querySelector('.appbar');
  if (!bar) return;
  if (!('IntersectionObserver' in window)) { bar.classList.add('show-title'); return; }
  new IntersectionObserver(([entry]) => bar.classList.toggle('show-title', !entry.isIntersecting),
    { rootMargin: '-64px 0px 0px 0px' }).observe($('projSuburb'));
}

async function signOut() {
  switchedProject();
  fieldMap?.stopLocating();
  await sb.signOut();
  localStorage.removeItem(LAST_PROJECT_KEY);
  Object.assign(state, { projects: [], currentId: null, shots: [], photos: [], lastSync: null, loaded: false });
  state.optimistic.clear();
  state.photoPending.clear();
  state.centres.clear();
  openDrawer(false);
  show('signin');
}

function bindEvents() {
  $('signInForm').addEventListener('submit', async e => {
    e.preventDefault();
    $('signInBtn').disabled = true;
    $('signInBtn').textContent = 'Signing in…';
    $('signInMsg').textContent = '';
    try {
      await sb.signIn($('email').value.trim(), $('password').value);
      $('password').value = '';
      await enterApp();
    } catch (err) {
      $('signInMsg').textContent = err.message;
    } finally {
      $('signInBtn').disabled = false;
      $('signInBtn').textContent = 'Sign in';
    }
  });

  $('signOutBtn').addEventListener('click', () => {
    if (state.inFlight > 0) {
      confirmSheet({ title: 'A change is still saving', message: 'If you sign out now it may not be saved.', confirmLabel: 'Sign out anyway', destructive: true, onConfirm: signOut });
      return;
    }
    signOut();
  });

  $('menuBtn').addEventListener('click', () => openDrawer(true));
  $('closeDrawer').addEventListener('click', () => openDrawer(false));
  $('backdrop').addEventListener('click', () => openDrawer(false));
  $('actionBackdrop').addEventListener('click', () => closeActionSheet());
  $('actionCancel').addEventListener('click', () => closeActionSheet());
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if (state.sheet.open) { closeActionSheet(); return; }
    if (state.add.open) { closeAdd(); return; }
    openDrawer(false);
    if ($('mapSection').classList.contains('full')) setFull(false);
  });

  $('syncBtn').addEventListener('click', () => { flushPhotoSaves(); refresh(); });
  $('emptyRefresh').addEventListener('click', () => refresh());
  $('filters').addEventListener('click', e => {
    const b = e.target.closest('button[data-filter]');
    if (!b) return;
    state.filter = b.dataset.filter;
    renderProject();
  });

  // Tabs (click, or left/right arrow keys)
  $('tabs').addEventListener('click', e => {
    const b = e.target.closest('button[data-tab]');
    if (b) setTab(b.dataset.tab);
  });
  $('tabs').addEventListener('keydown', e => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    setTab(state.tab === 'video' ? 'photos' : 'video');
    $(state.tab === 'video' ? 'tabVideo' : 'tabPhotos').focus();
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

  // Add a shot
  $('addShotBtn').addEventListener('click', openAdd);
  $('addClose').addEventListener('click', closeAdd);
  $('sheetBackdrop').addEventListener('click', closeAdd);
  $('addForm').addEventListener('submit', e => { e.preventDefault(); saveAdd({ placeAfter: true }); });
  $('addNoLoc').addEventListener('click', () => saveAdd({ placeAfter: false }));
  $('addSearch').addEventListener('input', onSearchInput);
  $('addSearch').addEventListener('keydown', e => {
    if (e.key !== 'Enter') return;
    e.preventDefault(); // Enter in the search box searches; it doesn't save the form
    clearTimeout(state.add.timer);
    const text = $('addSearch').value.trim();
    if (text.length >= 3) runSearch(text);
  });
  $('addUseGps').addEventListener('click', addUseGps);
  $('addLocClear').addEventListener('click', () => {
    state.add.loc = null;
    renderAddLoc();
    (geocoder ? $('addSearch') : $('addUseGps')).focus();
  });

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
      flushPhotoSaves();          // don't leave counts waiting on a timer the phone may freeze
      fieldMap?.stopLocating();   // save battery while the app is in the background
      $('mapLocate').setAttribute('aria-pressed', 'false');
      return;
    }
    if ($('mainView').hidden || state.inFlight > 0 || state.placing || state.add.open) return;
    if (Date.now() - state.lastRefreshAt < MIN_FOCUS_REFRESH_MS) return;
    refresh({ quiet: true });
  });
  window.addEventListener('online', () => { renderSync(); if (!$('mainView').hidden && !state.add.open) refresh({ quiet: true }); });
  window.addEventListener('offline', renderSync);
  window.addEventListener('resize', () => fieldMap?.invalidate());
  // The Add shot button shrinks to a round + once you scroll into the list, so it covers less.
  let fabTick = false;
  window.addEventListener('scroll', () => {
    if (fabTick) return;
    fabTick = true;
    requestAnimationFrame(() => { fabTick = false; $('addShotBtn').classList.toggle('compact', window.scrollY > 480); });
  }, { passive: true });
  watchHeroTitle();
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  const hadController = !!navigator.serviceWorker.controller;
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloaded || state.inFlight > 0 || state.placing || state.add.open || state.photoTimers.size) return;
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
