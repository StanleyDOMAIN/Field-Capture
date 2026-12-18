import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from './config.js';
import { createClient, isConfigured, q } from './sb.js';

// Phase 1: online-only. Status changes are optimistic and confirmed by the server.
//
// Data is reloaded ONLY when there is a reason to (no background polling):
//   - the app opens or a project is selected
//   - the app comes back to the foreground (e.g. after using the camera)
//   - the connection comes back
//   - the photographer taps the sync indicator / "Check again"
//   - a save is rejected because the shot changed on another device
// This keeps Supabase egress very low for 60+ photographers.

const $ = id => document.getElementById(id);
const LAST_PROJECT_KEY = 'nfc.lastProject';
const MIN_FOCUS_REFRESH_MS = 15000; // ignore rapid foreground/background flicks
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
};

let sb = null;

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

let toastTimer = null;
function toast(message) {
  const t = $('toast');
  t.textContent = message;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 4000);
}

const shotStatus = shot => state.optimistic.get(shot.id) ?? shot.status;
const isPlaced = shot => typeof shot.latitude === 'number' && typeof shot.longitude === 'number';

function navLinks(shot) {
  let google = null;
  let apple = null;
  if (isPlaced(shot)) {
    const ll = `${shot.latitude},${shot.longitude}`;
    google = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(ll)}`;
    apple = `https://maps.apple.com/?daddr=${encodeURIComponent(ll)}`;
  } else if (shot.address) {
    // WE's own link carries a Google place id, which is more precise than the address text.
    google = /^https:\/\/www\.google\.com\/maps\//.test(shot.source_map_url || '')
      ? shot.source_map_url
      : `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(shot.address)}`;
    apple = `https://maps.apple.com/?daddr=${encodeURIComponent(shot.address)}`;
  }
  const links = [];
  if (google) links.push(el('a', { href: google, target: '_blank', rel: 'noopener noreferrer', text: 'Google Maps' }));
  if (apple) links.push(el('a', { href: apple, target: '_blank', rel: 'noopener noreferrer', text: 'Apple Maps' }));
  return links;
}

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
function renderProject() {
  const project = state.projects.find(p => p.id === state.currentId);
  $('emptyState').hidden = !!project || state.projects.length > 0;
  $('projectView').hidden = !project;
  if (!project) { $('topTitle').textContent = 'Field Capture'; renderDrawer(); return; }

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

  const counts = { all: total, outstanding: 0, completed: 0, skipped: 0, unplaced };
  for (const s of state.shots) counts[shotStatus(s)]++;
  const labels = { all: 'All', outstanding: 'To do', completed: 'Done', skipped: 'Skipped', unplaced: 'Not placed' };
  for (const b of $('filters').querySelectorAll('button')) {
    const f = b.dataset.filter;
    b.setAttribute('aria-pressed', String(f === state.filter));
    b.textContent = `${labels[f]} (${counts[f]})`;
  }

  const visible = state.shots.filter(s => {
    if (state.filter === 'all') return true;
    if (state.filter === 'unplaced') return !isPlaced(s);
    return shotStatus(s) === state.filter;
  });
  $('shotList').replaceChildren(...visible.map(renderShot));
  $('filterEmpty').hidden = visible.length > 0;
  renderDrawer();
}

function renderShot(shot) {
  const status = shotStatus(shot);
  const actions = el('div', { class: 'actions', role: 'group', 'aria-label': `Status for ${shot.location_name}` },
    ...['completed', 'skipped', 'outstanding'].map(value => {
      const b = el('button', { type: 'button', dataset: { set: value }, 'aria-pressed': String(status === value),
        text: value === 'completed' ? '✓ Done' : value === 'skipped' ? 'Skip' : 'To do' });
      b.addEventListener('click', () => setStatus(shot.id, value));
      return b;
    }));
  const links = navLinks(shot);
  return el('li', { class: 'shot', dataset: { status }, id: `shot-${shot.id}` },
    el('div', { class: 'shot-top' },
      el('span', { class: 'num', 'aria-hidden': 'true', text: String(shot.display_order) }),
      el('div', {},
        el('div', { class: 'shot-title', text: shot.location_name }),
        el('div', { class: 'shot-sub', text: [shot.category, shot.address].filter(Boolean).join(' · ') }),
        el('div', { class: `status-label ${status}`, text: STATUS_LABEL[status] }),
        isPlaced(shot) ? null : el('span', { class: 'chip warn badge-unplaced', text: '⚑ Location not placed' }))),
    shot.shot_description ? el('p', { class: 'shot-desc', text: shot.shot_description }) : null,
    shot.capture_instructions ? el('p', { class: 'shot-note', text: shot.capture_instructions }) : null,
    actions,
    links.length ? el('div', { class: 'nav-links' }, ...links) : null);
}

// ---------- Saving (optimistic, per-shot serialised, conflict-checked) ----------
function setStatus(shotId, status) {
  const shot = state.shots.find(s => s.id === shotId);
  if (!shot || shotStatus(shot) === status) return;
  if (!navigator.onLine) { toast('You are offline. Changes can’t be saved until the signal returns.'); return; }
  state.optimistic.set(shotId, status);
  renderProject();

  const prior = state.queues.get(shotId) || Promise.resolve();
  const job = prior.then(() => saveStatus(shotId, status));
  state.queues.set(shotId, job);
  job.finally(() => { if (state.queues.get(shotId) === job) state.queues.delete(shotId); });
}

async function saveStatus(shotId, status) {
  if (state.optimistic.get(shotId) !== status) return; // superseded by a later tap
  const shot = state.shots.find(s => s.id === shotId);
  if (!shot) return;
  state.inFlight++; renderSync();
  try {
    // Only applies if nobody changed the row since this device loaded it.
    const rows = await sb.update('video_shots', `id=eq.${q(shotId)}&updated_at=eq.${q(shot.updated_at)}`, { status });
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

async function refresh({ quiet = false } = {}) {
  if (!navigator.onLine) { renderSync(); return; }
  state.lastRefreshAt = Date.now();
  state.inFlight++; renderSync();
  try {
    await loadProjects();
    const id = pickProject();
    if (id !== state.currentId) { state.currentId = id; state.filter = 'all'; }
    if (id) {
      localStorage.setItem(LAST_PROJECT_KEY, id);
      if (location.hash !== `#/project/${id}`) history.replaceState(null, '', `#/project/${id}`);
      const rows = await loadShots(id);
      if (state.currentId === id) state.shots = rows;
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
  }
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
    await sb.signOut();
    localStorage.removeItem(LAST_PROJECT_KEY);
    Object.assign(state, { projects: [], currentId: null, shots: [], lastSync: null });
    state.optimistic.clear();
    openDrawer(false);
    show('signin');
  });

  $('menuBtn').addEventListener('click', () => openDrawer(true));
  $('closeDrawer').addEventListener('click', () => openDrawer(false));
  $('backdrop').addEventListener('click', () => openDrawer(false));
  document.addEventListener('keydown', e => { if (e.key === 'Escape') openDrawer(false); });

  $('syncBtn').addEventListener('click', () => refresh());
  $('emptyRefresh').addEventListener('click', () => refresh());

  $('filters').addEventListener('click', e => {
    const b = e.target.closest('button[data-filter]');
    if (!b) return;
    state.filter = b.dataset.filter;
    renderProject();
  });

  window.addEventListener('hashchange', async () => {
    const id = (location.hash.match(/^#\/project\/([^/?#]+)/) || [])[1];
    if (!id || decodeURIComponent(id) === state.currentId) return;
    state.shots = [];
    state.currentId = null;
    await refresh();
    $('content').focus();
    window.scrollTo(0, 0);
  });

  // Refresh when the app returns to the foreground (throttled).
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || $('mainView').hidden || state.inFlight > 0) return;
    if (Date.now() - state.lastRefreshAt < MIN_FOCUS_REFRESH_MS) return;
    refresh({ quiet: true });
  });
  window.addEventListener('online', () => { renderSync(); if (!$('mainView').hidden) refresh({ quiet: true }); });
  window.addEventListener('offline', renderSync);
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  const hadController = !!navigator.serviceWorker.controller;
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    // A new version took over: reload once so the page and its scripts match.
    if (!hadController || reloaded || state.inFlight > 0) return;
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
