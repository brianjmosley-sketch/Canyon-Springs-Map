import {
  initializeApp, getAuth, onAuthStateChanged, signInWithEmailAndPassword, createUserWithEmailAndPassword,
  sendPasswordResetEmail, signInWithPopup, GoogleAuthProvider, signOut, updateProfile, connectAuthEmulator,
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager, connectFirestoreEmulator,
  collection, doc, setDoc, updateDoc, deleteDoc, onSnapshot, getDocs, query, orderBy, limit, writeBatch, serverTimestamp
} from './firebase.js';
import { STREETS, ZONES, SEC_COLORS } from './data.js';

// ---------- Firebase ----------
// These values identify the Firebase project. They are not secret: access is controlled by firestore.rules.
const firebaseConfig = {
  apiKey: 'AIzaSyAA3ISLKUSg_mH9ttoXb9PfltrXKNuhys4',
  authDomain: 'canyon-springs-8eaed.firebaseapp.com',
  projectId: 'canyon-springs-8eaed',
  storageBucket: 'canyon-springs-8eaed.firebasestorage.app',
  messagingSenderId: '664902114497',
  appId: '1:664902114497:web:4b5ea920036844c59f4840',
  measurementId: 'G-RR1ZW9QBKV'
};
const fbApp = initializeApp(firebaseConfig);
const auth = getAuth(fbApp);
const fs = initializeFirestore(fbApp, { ignoreUndefinedProperties: true, localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });
if (['localhost', '127.0.0.1'].includes(location.hostname) && new URLSearchParams(location.search).has('emu')) {
  connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
  connectFirestoreEmulator(fs, '127.0.0.1', 8080);
}

// ---------- roles ----------
const ROLES = { admin: 'Admin', manager: 'Manager', maintenance: 'Maintenance coordinator', viewer: 'View only', pending: 'Waiting for approval' };
const ROLE_ORDER = ['pending', 'viewer', 'maintenance', 'manager', 'admin'];
let me = null; // { uid, name, email, role }
const can = {
  read: () => !!me && ['admin', 'manager', 'maintenance', 'viewer'].includes(me.role),
  write: () => !!me && ['admin', 'manager', 'maintenance'].includes(me.role),
  lead: () => !!me && ['admin', 'manager'].includes(me.role),
  admin: () => !!me && me.role === 'admin'
};

// ---------- map setup ----------
const N = 29.6906, S = 29.6641, W = -98.4922, E = -98.4688;
const BOUNDS = [[S, W], [N, E]];
const LAT0 = 29.677, KX = Math.cos(LAT0 * Math.PI / 180) * 111320, KY = 110574;
const CATS = {
  note: { label: 'Note', c: '#E8590C' },
  repair: { label: 'Repair needed', c: '#C92A2A' },
  irrigation: { label: 'Irrigation', c: '#1971C2' },
  landmark: { label: 'Landmark', c: '#6741D9' }
};
const $ = (id) => document.getElementById(id);
const sheet = $('sheet'), toastEl = $('toast');

const map = L.map('map', { zoomSnap: 0.25, zoomDelta: 0.5, attributionControl: false, zoomControl: false, maxBoundsViscosity: 0.9 });
L.control.zoom({ position: 'topright' }).addTo(map);
L.imageOverlay('map.webp', BOUNDS, { alt: 'Canyon Springs HOA map' }).addTo(map);
map.fitBounds(BOUNDS);
const z0 = map.getZoom();
map.setMinZoom(z0 - 0.5); map.setMaxZoom(z0 + 4.5);
map.setMaxBounds(L.latLngBounds(BOUNDS).pad(0.6));
const layer = L.layerGroup().addTo(map);
const tagLayer = L.layerGroup().addTo(map);

// ---------- helpers ----------
function el(tag, props, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null) continue;
    if (k === 'style') n.style.cssText = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k in n && k !== 'list') n[k] = v;
    else n.setAttribute(k, v);
  }
  for (const k of kids.flat(Infinity)) if (k != null && k !== false) n.append(k.nodeType ? k : String(k));
  return n;
}
function toast(msg) { toastEl.textContent = msg; toastEl.classList.add('on'); clearTimeout(toast.t); toast.t = setTimeout(() => toastEl.classList.remove('on'), 2800); }
const rid = (p) => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const xy = (lon, lat) => [(lon + 98.48) * KX, (lat - LAT0) * KY];
const SEGS = [];
for (const [name, sec, pts] of STREETS) for (let i = 0; i < pts.length - 1; i++) SEGS.push([name, sec, xy(...pts[i]), xy(...pts[i + 1])]);
function nearest(lat, lon) {
  const [px, py] = xy(lon, lat); let best = null;
  for (const [name, sec, a, b] of SEGS) {
    const dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy || 1;
    const t = Math.max(0, Math.min(1, ((px - a[0]) * dx + (py - a[1]) * dy) / L2));
    const d = Math.hypot(px - a[0] - t * dx, py - a[1] - t * dy);
    if (!best || d < best.d) best = { name, sec, d };
  }
  return best;
}
function grid(lat, lon) {
  const c = Math.min(5, Math.max(0, Math.floor((lon - W) / (E - W) * 6)));
  const r = Math.min(7, Math.max(0, Math.floor((N - lat) / (N - S) * 8)));
  return 'ABCDEFGH'[r] + (c + 1);
}
const dist = (lat1, lon1, lat2, lon2) => { const a = xy(lon1, lat1), b = xy(lon2, lat2); return Math.hypot(a[0] - b[0], a[1] - b[1]); };
function nearTags(lat, lon, within) { return TAGS.map((t) => ({ t, d: dist(lat, lon, t.lat, t.lon) })).filter((x) => x.d <= within).sort((a, b) => a.d - b.d); }
function where(lat, lon) {
  const n = nearest(lat, lon), g = grid(lat, lon);
  const sec = n.sec ? ' · ' + n.sec : '';
  const nt = nearTags(lat, lon, 150)[0];
  return (n.d > 140 ? 'Off-street, nearest ' : 'Near ') + n.name + sec + ' · grid ' + g + (nt ? ' · tag ' + nt.t.n : '');
}
const gmapsLL = (lat, lon) => 'https://www.google.com/maps/search/?api=1&query=' + lat.toFixed(6) + ',' + lon.toFixed(6);
const appLink = (hash) => location.origin + location.pathname + '#' + hash;
const when = (t) => new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
function shareText(s) {
  return ['Canyon Springs: ' + s.name + (s.done ? ' (done)' : ''),
    s.note || null,
    where(s.lat, s.lon),
    s.byName ? 'Added by ' + s.byName + ', ' + when(s.at) : null,
    'Pin: ' + gmapsLL(s.lat, s.lon),
    'In the app: ' + appLink('spot=' + s.id)].filter(Boolean).join('\n');
}
async function copy(text, area) {
  try { await navigator.clipboard.writeText(text); toast('Copied. Paste it into a text or email.'); }
  catch { if (area) { area.focus(); area.select(); } toast('Press and hold the text to copy it.'); }
}
async function share(text, title, area) {
  if (navigator.share) {
    try { await navigator.share({ title, text }); return; }
    catch (e) { if (e && e.name === 'AbortError') return; }
  }
  copy(text, area);
}
function errText(e) {
  const c = (e && e.code) || '';
  if (c.includes('permission-denied')) return "Your account isn't allowed to do that.";
  if (c.includes('unavailable')) return 'No signal. It will save when you are back online.';
  return 'Could not save. Check your signal and try again.';
}

// ---------- shared state ----------
let spots = new Map(), secNotes = new Map(), TAGS = [], INFO = null;
let selected = null, selTag = null, selLm = null, selSec = null, redrawNotes = null;
let placing = false, editing = null, temp = null, showTags = false;
try { showTags = localStorage.getItem('cs-show-tags') === '1'; } catch { }

// ---------- sync status ----------
const sync = { spots: null, pending: false };
function setSync() {
  const s = $('sync');
  if (!me || !can.read()) { s.textContent = 'Field map'; return; }
  if (!navigator.onLine) s.textContent = 'Offline · changes sync when back online';
  else if (sync.pending) s.textContent = 'Saving…';
  else if (sync.spots === 'cache') s.textContent = 'Connecting…';
  else if (sync.spots === 'error') s.textContent = 'Spots unavailable right now';
  else s.textContent = me.name + ' · ' + ROLES[me.role];
}
addEventListener('online', setSync); addEventListener('offline', setSync);

// ---------- writes ----------
function logActivity(action, kind, ref, label) {
  if (!can.write()) return;
  setDoc(doc(fs, 'activity', rid('a')), { uid: me.uid, name: me.name, action, kind, ref, label: String(label || '').slice(0, 120), at: Date.now(), srv: serverTimestamp() }).catch(() => { });
}
function saveSpot(s, isNew) {
  const prev = spots.get(s.id);
  const now = Date.now();
  const doneNow = !!s.done && !(prev && prev.done);
  const data = {
    name: s.name, note: s.note || '', cat: s.cat, done: !!s.done, lat: s.lat, lon: s.lon,
    at: isNew ? now : s.at, updated: now,
    by: isNew ? me.uid : s.by, byName: isNew ? me.name : s.byName,
    updatedBy: me.uid, updatedByName: me.name,
    doneAt: s.done ? (doneNow ? now : (prev && prev.doneAt) || now) : null,
    doneByName: s.done ? (doneNow ? me.name : (prev && prev.doneByName) || me.name) : null
  };
  spots.set(s.id, { id: s.id, ...data }); render();
  setDoc(doc(fs, 'spots', s.id), data).catch((e) => toast(errText(e)));
  const action = isNew ? 'added' : doneNow ? 'marked done' : (prev && prev.done && !s.done) ? 'reopened' : 'edited';
  logActivity(action, 'spot', s.id, s.name);
  return data;
}
function deleteSpot(s) {
  spots.delete(s.id); render();
  deleteDoc(doc(fs, 'spots', s.id)).catch((e) => toast(errText(e)));
  logActivity('deleted', 'spot', s.id, s.name);
}
function addNote(sec, text) {
  const id = rid('n'), data = { sec, text, at: Date.now(), by: me.uid, byName: me.name };
  secNotes.set(id, { id, ...data });
  setDoc(doc(fs, 'sectionNotes', id), data).catch((e) => toast(errText(e)));
  logActivity('added note', 'section', id, sec + ': ' + text);
}
function deleteNote(n) {
  secNotes.delete(n.id);
  deleteDoc(doc(fs, 'sectionNotes', n.id)).catch((e) => toast(errText(e)));
  logActivity('deleted note', 'section', n.id, n.sec + ': ' + n.text);
}
const mayDelete = (item) => can.lead() || (can.write() && item.by === me.uid);

// ---------- pins ----------
function icon(s) {
  const c = (CATS[s.cat] || CATS.note).c;
  return L.divIcon({ className: '', html: '<div class="pin' + (s.done ? ' done' : '') + (selected === s.id ? ' sel' : '') + '" style="--c:' + c + '"><i></i></div>', iconSize: [28, 28], iconAnchor: [14, 34] });
}
function render() {
  layer.clearLayers();
  for (const s of spots.values()) {
    if (editing && editing.id === s.id) continue;
    L.marker([s.lat, s.lon], { icon: icon(s), keyboard: true, title: s.name, riseOnHover: true, zIndexOffset: 1000 })
      .on('click', () => openDetail(s.id)).addTo(layer);
  }
  $('count').textContent = [...spots.values()].filter((s) => !s.done).length;
  if (sheet.dataset.view === 'list' && openList.redraw) openList.redraw();
}

// ---------- sections ----------
const ETR = 'Gated · RFID stickers · 24/7 guard at the Estates, Trails & Reserve entry';
const REM = 'Gated · 295-CRT-1 gate remotes';
const SEC_GATE = { 'The Estates': ETR, 'The Trails': ETR, 'The Reserve': ETR, 'The Bluffs': 'Not gated', 'The Enclave': 'Not gated' };
function inRing(ring, lat, lon) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ai, oi] = ring[i], [aj, oj] = ring[j];
    if ((ai > lat) !== (aj > lat) && lon < (oj - oi) * (lat - ai) / (aj - ai) + oi) inside = !inside;
  }
  return inside;
}
const inSec = (sec, lat, lon) => (ZONES[sec] || []).some((r) => inRing(r, lat, lon));
const secLayer = L.layerGroup().addTo(map);
const secPolys = {};
for (const [sec, rings] of Object.entries(ZONES)) {
  const poly = L.polygon(rings, { color: SEC_COLORS[sec], weight: 0, opacity: 0, fillColor: SEC_COLORS[sec], fillOpacity: 0, bubblingMouseEvents: false });
  poly.on('click', (e) => { if (placing) placeAt(e.latlng); else if (can.read()) openSection(sec); });
  poly.addTo(secLayer); secPolys[sec] = poly;
}
function highlightSec() {
  for (const [sec, p] of Object.entries(secPolys)) p.setStyle(sec === selSec ? { weight: 3, opacity: 0.95, fillOpacity: 0.14 } : { weight: 0, opacity: 0, fillOpacity: 0 });
}
function clearSelection() {
  if (temp) { map.removeLayer(temp); temp = null; }
  editing = null; selected = null; selTag = null; selLm = null;
  if (selSec) { selSec = null; redrawNotes = null; highlightSec(); }
}
function openSection(sec) {
  clearSelection(); selSec = sec;
  render(); drawTags(); drawLandmarks(); highlightSec();
  const streets = [...new Set(STREETS.filter((x) => x[1] === sec).map((x) => x[0]))].sort();
  const tags = TAGS.filter((t) => t.sec === sec);
  const here = [...spots.values()].filter((x) => inSec(sec, x.lat, x.lon));
  const list = el('ul', { className: 'nlist' });
  const notesFor = () => [...secNotes.values()].filter((n) => n.sec === sec).sort((a, b) => b.at - a.at);
  redrawNotes = () => {
    const ns = notesFor();
    list.replaceChildren(...ns.map((n) => {
      let armed = false;
      const del = mayDelete(n) ? el('button', { className: 'btn danger', type: 'button', onclick: () => {
        if (!armed) { armed = true; del.textContent = 'Tap again to delete'; return; }
        deleteNote(n); redrawNotes(); toast('Note deleted.');
      } }, 'Delete') : null;
      return el('li', {}, el('time', {}, when(n.at) + (n.byName ? ' · ' + n.byName : '')), el('p', {}, n.text), del);
    }));
    if (!ns.length) list.replaceChildren(el('li', { className: 'empty' }, 'No notes for ' + sec + ' yet.'));
  };
  const ta = el('textarea', { id: 'sec-note', placeholder: 'What you checked, fixed or need to follow up on…', maxLength: 2000 });
  const save = el('button', { className: 'btn pri', type: 'button', onclick: () => {
    const t = ta.value.trim(); if (!t) { ta.focus(); toast('Type a note first.'); return; }
    addNote(sec, t); ta.value = ''; redrawNotes(); toast('Note saved to ' + sec + '.');
  } }, 'Save note');
  const copyNotes = el('button', { className: 'btn', type: 'button', onclick: () => {
    const ns = notesFor(); if (!ns.length) { toast('No notes to copy yet.'); return; }
    share(sec + ' notes\n\n' + ns.map((n) => when(n.at) + (n.byName ? ' (' + n.byName + ')' : '') + ': ' + n.text).join('\n'), sec + ' notes');
  } }, 'Share notes');
  showSheet('section', closeBtn(),
    el('span', { className: 'chip', style: '--c:' + SEC_COLORS[sec] }, el('b'), 'Section'),
    el('h2', {}, sec),
    el('p', { className: 'meta' }, SEC_GATE[sec] || REM, el('br'), 'Trash & recycling: Monday & Thursday'),
    can.write() ? [el('label', { htmlFor: 'sec-note' }, 'Add a note'), ta] : null,
    el('div', { className: 'row' }, can.write() ? save : null, copyNotes),
    el('h3', {}, 'Notes'), list,
    el('details', { className: 'facts' }, el('summary', {}, 'Streets (' + streets.length + ')'), el('p', {}, streets.join(' · '))),
    tags.length ? el('details', { className: 'facts' }, el('summary', {}, 'Scan tags (' + tags.length + ')'),
      el('div', { className: 'links' }, tags.map((t) => el('button', { className: 'btn', type: 'button', onclick: () => openTag(t.n) }, t.n + ' · ' + t.addr)))) : null,
    el('details', { className: 'facts' }, el('summary', {}, 'Spots here (' + here.length + ')'),
      here.length ? el('div', { className: 'links' }, here.map((x) => el('button', { className: 'btn', type: 'button', onclick: () => openDetail(x.id) }, x.name))) : el('p', {}, 'None yet.')));
  redrawNotes();
  const c = secPolys[sec].getBounds().getCenter(); focus(c.lat, c.lng);
}

// ---------- landmarks ----------
const STAR = '<svg width="18" height="18" viewBox="0 0 22 22" aria-hidden="true"><polygon points="11,1 13.6,8 21,8.3 15.2,13 17.3,20.4 11,16.2 4.7,20.4 6.8,13 1,8.3 8.4,8" fill="#fff"/></svg>';
const G_POOL = '<svg width="16" height="16" viewBox="-8 -8 16 16" aria-hidden="true"><path d="M-6,-2 q1.5,-2 3,0 t3,0 t3,0 t3,0 M-6,3 q1.5,-2 3,0 t3,0 t3,0 t3,0" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round"/></svg>';
const G_COURT = '<svg width="16" height="16" viewBox="-8 -8 16 16" aria-hidden="true"><rect x="-4.5" y="-6.5" width="9" height="13" rx="1" fill="none" stroke="#fff" stroke-width="1.8"/><path d="M-4.5,0 H4.5" stroke="#fff" stroke-width="1.8"/></svg>';
const G_PLAY = '<svg width="16" height="16" viewBox="-8 -8 16 16" aria-hidden="true"><path d="M-6,6 L-3,-6 L3,-6 L6,6 M-1.5,-6 L-1.5,2 M1.5,-6 L1.5,2 M-2.5,2 H2.5" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const HOUSE = '<svg width="16" height="16" viewBox="-8 -8 16 16" aria-hidden="true"><path d="M-7,1 L0,-6 L7,1 M-5,0 L-5,7 L5,7 L5,0" fill="none" stroke="#fff" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/></svg>';
const LANDMARKS = [
  { id: 'rec', name: 'Rec Center', lat: 29.67355, lon: -98.47569, bg: '#1F3A5F', star: true, note: '25026 Canyon Golf Rd · parking lot. Pool to the north, playground behind the lot, basketball and tennis courts to the south.' },
  { id: 'pool', name: 'Pool', kind: 'amen', lat: 29.67415, lon: -98.47567, bg: '#0B7285', glyph: G_POOL, note: 'Open 6 AM–11 PM daily, year-round. Cleanings Tue, Thu & Sat 6:30–8:30 AM.' },
  { id: 'play', name: 'Playground', kind: 'amen', lat: 29.67338, lon: -98.47532, bg: '#E67700', glyph: G_PLAY, note: 'Behind the Rec Center parking lot.' },
  { id: 'bball', name: 'Basketball court', kind: 'amen', lat: 29.67293, lon: -98.47553, bg: '#2B8A3E', glyph: G_COURT, note: 'South of the Rec Center parking lot.' },
  { id: 'tennis', name: 'Tennis court', kind: 'amen', lat: 29.67272, lon: -98.47545, bg: '#2B8A3E', glyph: G_COURT, note: 'South of the Rec Center parking lot.' },
  { id: 'guard', name: 'Guard shack', lat: 29.668536, lon: -98.478672, note: 'Garda headquarters · 24450 Fairway Springs' },
  { id: 'shop', name: 'Maintenance shop', lat: 29.668094, lon: -98.477059, note: 'Maintenance shack and office · home base' }
];
const lmLayer = L.layerGroup().addTo(map);
function drawLandmarks() {
  lmLayer.clearLayers();
  for (const m of LANDMARKS) {
    const amen = m.kind === 'amen';
    L.marker([m.lat, m.lon], { icon: L.divIcon({ className: '', html: '<div class="lm' + (amen ? ' amen' : '') + (selLm === m.id ? ' sel' : '') + '"' + (m.bg ? ' style="background:' + m.bg + '"' : '') + '>' + (m.glyph || (m.star ? STAR : HOUSE)) + '<span>' + m.name + '</span></div>', iconSize: amen ? [26, 26] : [30, 30], iconAnchor: amen ? [13, 13] : [15, 15] }), title: m.name, keyboard: true, zIndexOffset: amen ? 400 : 500 })
      .on('click', () => { if (placing) placeAt(L.latLng(m.lat, m.lon)); else openLandmark(m.id); }).addTo(lmLayer);
  }
}
function openLandmark(id) {
  const m = LANDMARKS.find((x) => x.id === id); if (!m) return;
  clearSelection(); selLm = id; render(); drawTags(); drawLandmarks();
  const phone = INFO && INFO.landmarkPhones && INFO.landmarkPhones[id];
  const tags = nearTags(m.lat, m.lon, 90);
  const text = ['Canyon Springs: ' + m.name, m.note, where(m.lat, m.lon), 'Pin: ' + gmapsLL(m.lat, m.lon)].join('\n');
  showSheet('landmark', closeBtn(),
    el('span', { className: 'chip', style: '--c:' + (m.bg || '#6741D9') }, el('b'), 'Landmark'),
    el('h2', {}, m.name),
    el('p', { className: 'meta' }, where(m.lat, m.lon)),
    el('div', { className: 'note' }, m.note, phone ? [el('br'), phone[0] + ': ', el('a', { href: 'tel:' + phone[2] }, phone[1])] : null),
    tags.length ? [el('h3', {}, 'Scan tags nearby'), el('div', { className: 'links' }, tags.map(({ t }) => el('button', { className: 'btn', type: 'button', onclick: () => openTag(t.n) }, t.n + ' · ' + t.obj)))] : null,
    el('div', { className: 'row' },
      el('button', { className: 'btn pri', type: 'button', onclick: () => share(text, m.name) }, 'Share'),
      el('a', { className: 'btn', href: gmapsLL(m.lat, m.lon), target: '_blank', rel: 'noopener' }, 'Open in Maps')),
    can.write() ? el('div', { className: 'row' }, el('button', { className: 'btn', type: 'button', onclick: () => { closeSheet(); openForm({ id: rid('s'), name: m.name + ': ', note: '', cat: 'note', done: false, lat: m.lat, lon: m.lon }, true); } }, 'Add a spot here')) : null);
  if (m.kind === 'amen' || m.id === 'rec') map.setZoom(Math.max(map.getZoom(), z0 + 2.75), { animate: false });
  focus(m.lat, m.lon);
}
const zoomCls = () => { const c = map.getContainer(), z = map.getZoom(); c.classList.toggle('zoomed', z >= z0 + 1.25); c.classList.toggle('close', z >= z0 + 2.5); };
map.on('zoomend', zoomCls); zoomCls(); drawLandmarks();

// ---------- scan tags (loaded from the protected database) ----------
function drawTags() {
  tagLayer.clearLayers();
  for (const t of TAGS) {
    if (!showTags && t.n !== selTag) continue;
    L.marker([t.lat, t.lon], { icon: L.divIcon({ className: '', html: '<div class="tag' + (selTag === t.n ? ' sel' : '') + '">' + t.n + '</div>', iconSize: [26, 26], iconAnchor: [13, 13] }), title: 'Scan tag ' + t.n, keyboard: true })
      .on('click', () => openTag(t.n)).addTo(tagLayer);
  }
}
function openTag(n) {
  const t = TAGS.find((x) => x.n === n); if (!t) return;
  clearSelection(); selTag = n; render(); drawTags(); drawLandmarks();
  const text = ['Canyon Springs scan tag ' + t.n, t.addr + ' (' + t.obj.toLowerCase() + ')', t.sec + ' · grid ' + grid(t.lat, t.lon), 'Pin: ' + gmapsLL(t.lat, t.lon)].join('\n');
  showSheet('tag', closeBtn(),
    el('span', { className: 'chip', style: '--c:#1F3A5F' }, el('b'), 'Scan tag ' + t.n),
    el('h2', {}, t.addr),
    el('p', { className: 'meta' }, 'Scan: ' + t.obj, el('br'), t.sec + ' · grid ' + grid(t.lat, t.lon)),
    t.approx ? el('div', { className: 'note' }, 'Spot estimated from the scan sheet. If the pin is off, add a spot where the tag really is.') : null,
    el('div', { className: 'row' },
      el('button', { className: 'btn pri', type: 'button', onclick: () => share(text, 'Scan tag ' + t.n) }, 'Share'),
      el('a', { className: 'btn', href: gmapsLL(t.lat, t.lon), target: '_blank', rel: 'noopener' }, 'Open in Maps')),
    can.write() ? el('div', { className: 'row' }, el('button', { className: 'btn', type: 'button', onclick: () => { closeSheet(); openForm({ id: rid('s'), name: 'Tag ' + t.n + ': ', note: '', cat: 'note', done: false, lat: t.lat, lon: t.lon }, true); } }, 'Add a spot at this tag')) : null);
  focus(t.lat, t.lon);
}
function setTagToggle() {
  const b = $('tagToggle'); b.hidden = !TAGS.length;
  b.setAttribute('aria-pressed', String(showTags)); b.textContent = showTags ? 'Hide scan tags' : 'Show scan tags';
}
$('tagToggle').addEventListener('click', () => {
  showTags = !showTags; setTagToggle(); drawTags();
  try { localStorage.setItem('cs-show-tags', showTags ? '1' : '0'); } catch { }
});

// ---------- my location ----------
let watchId = null, meMarker = null, meCircle = null, firstFix = true;
const inArea = (lat, lon) => L.latLngBounds(BOUNDS).pad(0.15).contains([lat, lon]);
function stopLocate() {
  if (watchId != null) navigator.geolocation.clearWatch(watchId);
  watchId = null;
  if (meMarker) { map.removeLayer(meMarker); map.removeLayer(meCircle); meMarker = meCircle = null; }
  $('locateBtn').setAttribute('aria-pressed', 'false');
}
function locErr(e) { toast(e && e.code === 1 ? 'Location is blocked. Allow it for this app in your phone settings.' : "Can't get your location right now."); }
function startLocate() {
  if (!navigator.geolocation) { toast("This phone can't share its location."); return; }
  firstFix = true; $('locateBtn').setAttribute('aria-pressed', 'true'); toast('Finding you…');
  watchId = navigator.geolocation.watchPosition((p) => {
    const { latitude: lat, longitude: lon, accuracy } = p.coords;
    if (!meMarker) {
      meCircle = L.circle([lat, lon], { radius: accuracy, color: '#1C7ED6', weight: 1, fillOpacity: 0.12, interactive: false }).addTo(map);
      meMarker = L.marker([lat, lon], { icon: L.divIcon({ className: '', html: '<div class="medot"></div>', iconSize: [18, 18], iconAnchor: [9, 9] }), interactive: false, zIndexOffset: 2000 }).addTo(map);
    } else { meMarker.setLatLng([lat, lon]); meCircle.setLatLng([lat, lon]).setRadius(accuracy); }
    if (firstFix) {
      firstFix = false;
      if (inArea(lat, lon)) map.setView([lat, lon], Math.max(map.getZoom(), z0 + 2));
      else toast("You're outside Canyon Springs right now.");
    }
  }, (e) => { locErr(e); stopLocate(); }, { enableHighAccuracy: true, maximumAge: 10000, timeout: 25000 });
}
$('locateBtn').addEventListener('click', () => (watchId != null ? stopLocate() : startLocate()));

// ---------- placing a new spot ----------
function applyWrite() { $('addBtn').hidden = !can.write() || placing; }
function startPlacing() { closeSheet(); placing = true; $('banner').hidden = false; $('stage').classList.add('placing'); applyWrite(); }
function stopPlacing() { placing = false; $('banner').hidden = true; $('stage').classList.remove('placing'); applyWrite(); }
function placeAt(ll) {
  stopPlacing();
  openForm({ id: rid('s'), name: '', note: '', cat: 'note', done: false, lat: ll.lat, lon: ll.lng }, true);
}
map.on('click', (e) => { if (placing) placeAt(e.latlng); });
$('addBtn').addEventListener('click', startPlacing);
$('cancelPlace').addEventListener('click', stopPlacing);
$('hereBtn').addEventListener('click', () => {
  if (!navigator.geolocation) { toast("This phone can't share its location."); return; }
  toast('Finding you…');
  navigator.geolocation.getCurrentPosition((p) => {
    const { latitude: lat, longitude: lon, accuracy } = p.coords;
    if (!inArea(lat, lon)) { toast("You're outside Canyon Springs. Tap the map instead."); return; }
    placeAt(L.latLng(lat, lon));
    if (accuracy > 25) toast('Location is rough (±' + Math.round(accuracy) + ' m). Drag the pin if needed.');
  }, locErr, { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 });
});

// ---------- sheet views ----------
function closeSheet() {
  sheet.hidden = true; document.body.classList.remove('sheet-on'); sheet.dataset.view = ''; sheet.replaceChildren(); openList.redraw = null;
  if (usersUnsub) { usersUnsub(); usersUnsub = null; }
  const had = selTag || selLm || selSec;
  clearSelection();
  if (had) { drawTags(); drawLandmarks(); }
  render();
}
function showSheet(view, ...kids) {
  if (usersUnsub && view !== 'users') { usersUnsub(); usersUnsub = null; }
  sheet.dataset.view = view; sheet.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false)); sheet.hidden = false; document.body.classList.add('sheet-on'); sheet.scrollTop = 0;
}
function focus(lat, lon) {
  requestAnimationFrame(() => {
    const wide = window.innerWidth >= 760;
    const off = sheet.hidden ? [0, 0] : wide ? [sheet.offsetWidth / 2, 0] : [0, sheet.offsetHeight / 2];
    const z = Math.max(map.getZoom(), z0 + 1.5);
    map.setView(map.unproject(map.project([lat, lon], z).add(off), z), z);
  });
}
const closeBtn = () => el('button', { className: 'btn x', type: 'button', onclick: closeSheet, 'aria-label': 'Close' }, 'Close');

function openForm(s, isNew) {
  clearSelection(); editing = { ...s }; render();
  temp = L.marker([s.lat, s.lon], { icon: icon(editing), draggable: true, autoPan: true }).addTo(map);
  const whereLine = el('p', { className: 'meta' }, where(s.lat, s.lon));
  temp.on('drag', (e) => { const p = e.target.getLatLng(); editing.lat = p.lat; editing.lon = p.lng; whereLine.textContent = where(p.lat, p.lng); });
  const name = el('input', { type: 'text', id: 'f-name', value: s.name, placeholder: 'e.g. Broken sprinkler head', maxLength: 80, required: true, autocomplete: 'off' });
  const cat = el('select', { id: 'f-cat' }, Object.entries(CATS).map(([k, v]) => el('option', { value: k, selected: k === s.cat }, v.label)));
  cat.addEventListener('change', () => { editing.cat = cat.value; temp.setIcon(icon(editing)); });
  const note = el('textarea', { id: 'f-note', value: s.note || '', placeholder: 'What you saw, what it needs, who to call…', maxLength: 2000 });
  const done = el('input', { type: 'checkbox', id: 'f-done', checked: !!s.done });
  const form = el('form', {
    onsubmit: (ev) => {
      ev.preventDefault();
      const n = name.value.trim(); if (!n) { name.focus(); toast('Give the spot a short name.'); return; }
      const out = { ...editing, name: n, note: note.value.trim(), cat: cat.value, done: done.checked };
      saveSpot(out, isNew);
      closeSheet(); openDetail(out.id); toast(isNew ? 'Spot saved.' : 'Changes saved.');
    }
  },
    el('label', { htmlFor: 'f-name' }, 'Name'), name,
    el('label', { htmlFor: 'f-cat' }, 'Type'), cat,
    el('label', { htmlFor: 'f-note' }, 'Notes'), note,
    el('label', { className: 'check', htmlFor: 'f-done' }, done, 'Done / fixed'),
    el('div', { className: 'row' },
      el('button', { className: 'btn', type: 'button', onclick: () => { const id = editing.id; closeSheet(); if (!isNew) openDetail(id); } }, 'Cancel'),
      el('button', { className: 'btn pri', type: 'submit' }, 'Save spot')));
  showSheet('form', closeBtn(), el('h2', {}, isNew ? 'New spot' : 'Edit spot'), whereLine,
    el('p', { className: 'meta', style: 'margin-top:-6px' }, 'Drag the pin to fine-tune where it sits.'), form);
  focus(s.lat, s.lon);
  if (isNew) setTimeout(() => name.focus(), 50);
}

function openDetail(id) {
  const s = spots.get(id); if (!s) return;
  clearSelection(); selected = id; render(); drawTags(); drawLandmarks();
  const cat = CATS[s.cat] || CATS.note;
  const text = shareText(s);
  let armed = false;
  const del = mayDelete(s) ? el('button', {
    className: 'btn danger', type: 'button', onclick: () => {
      if (!armed) { armed = true; del.textContent = 'Tap again to delete'; return; }
      deleteSpot(s); closeSheet(); toast('Spot deleted.');
    }
  }, 'Delete') : null;
  const toggleDone = can.write() ? el('button', { className: 'btn', type: 'button', onclick: () => {
    saveSpot({ ...s, done: !s.done }, false); openDetail(id); toast(s.done ? 'Reopened.' : 'Marked done.');
  } }, s.done ? 'Reopen' : 'Mark done') : null;
  const who = [
    s.byName ? 'Added by ' + s.byName + ' · ' + when(s.at) : 'Added ' + when(s.at),
    s.done && s.doneByName ? 'Done by ' + s.doneByName + (s.doneAt ? ' · ' + when(s.doneAt) : '') : null,
    s.updatedByName && s.updated && s.updated - s.at > 60000 ? 'Last changed by ' + s.updatedByName + ' · ' + when(s.updated) : null
  ].filter(Boolean);
  showSheet('detail', closeBtn(),
    el('span', { className: 'chip', style: '--c:' + cat.c }, el('b'), s.done ? cat.label + ' · done' : cat.label),
    el('h2', {}, s.name),
    el('p', { className: 'meta' }, where(s.lat, s.lon)),
    s.note ? el('div', { className: 'note' }, s.note) : null,
    el('p', { className: 'who' }, who.map((w, i) => [i ? el('br') : null, w])),
    el('div', { className: 'row' },
      el('button', { className: 'btn pri', type: 'button', onclick: () => share(text, s.name) }, 'Share'),
      el('a', { className: 'btn', href: gmapsLL(s.lat, s.lon), target: '_blank', rel: 'noopener' }, 'Open in Maps')),
    can.write() ? el('div', { className: 'row' }, toggleDone, el('button', { className: 'btn', type: 'button', onclick: () => { closeSheet(); openForm(s, false); } }, 'Edit or move'), del) : null);
  focus(s.lat, s.lon);
}

function dayReport(mineOnly) {
  const start = new Date(); start.setHours(0, 0, 0, 0); const t0 = start.getTime();
  const sp = [...spots.values()].filter((s) => (s.updated || s.at) >= t0 && (!mineOnly || s.updatedBy === me.uid || s.by === me.uid)).sort((a, b) => a.at - b.at);
  const ns = [...secNotes.values()].filter((n) => n.at >= t0 && (!mineOnly || n.by === me.uid)).sort((a, b) => a.at - b.at);
  const head = 'Canyon Springs, ' + start.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }) + (mineOnly ? ' · ' + me.name : '');
  const text = head
    + (sp.length ? '\n\nSPOTS\n\n' + sp.map((s) => shareText(s).split('\nIn the app:')[0]).join('\n\n') : '')
    + (ns.length ? '\n\nSECTION NOTES\n' + ns.map((n) => n.sec + (mineOnly ? '' : ' (' + n.byName + ')') + ': ' + n.text).join('\n') : '');
  return { count: sp.length + ns.length, text };
}
function openList() {
  let filter = 'open';
  const q = el('input', { type: 'search', placeholder: 'Search spots, names or scan tags', 'aria-label': 'Search spots or scan tags' });
  const ul = el('ul', { className: 'list' });
  const segs = ['open', 'done', 'all'].map((f) => el('button', { className: 'btn', type: 'button', 'aria-pressed': String(f === filter), onclick: () => { filter = f; segs.forEach((b, i) => b.setAttribute('aria-pressed', String(['open', 'done', 'all'][i] === f))); draw(); } }, { open: 'Open', done: 'Done', all: 'All' }[f]));
  const draw = () => {
    const t = q.value.trim().toLowerCase();
    const all = [...spots.values()].sort((a, b) => (b.updated || b.at) - (a.updated || a.at));
    const rows = all.filter((s) => (filter === 'all' || (filter === 'done') === !!s.done) && (!t || [s.name, s.note, s.byName, s.updatedByName].join(' ').toLowerCase().includes(t)));
    ul.replaceChildren(...rows.map((s) => el('li', {}, el('button', { type: 'button', onclick: () => openDetail(s.id) },
      el('span', { className: 'dot', style: '--c:' + (s.done ? '#7A8088' : (CATS[s.cat] || CATS.note).c) }),
      el('span', { className: 'nm' }, s.name + (s.done ? ' (done)' : '')),
      el('span', { className: 'sub' }, where(s.lat, s.lon)),
      el('span', { className: 'sub' }, (s.byName || '') + ' · ' + when(s.updated || s.at))))));
    if (t) for (const tg of TAGS.filter((x) => String(x.n) === t || (x.addr + ' ' + x.sec + ' ' + x.obj).toLowerCase().includes(t)))
      ul.append(el('li', {}, el('button', { type: 'button', onclick: () => openTag(tg.n) },
        el('span', { className: 'dot', style: '--c:#1F3A5F' }),
        el('span', { className: 'nm' }, 'Scan tag ' + tg.n + ' · ' + tg.addr),
        el('span', { className: 'sub' }, tg.obj + ' · ' + tg.sec + ' · grid ' + grid(tg.lat, tg.lon)))));
    if (!ul.children.length) ul.replaceChildren(el('li', { className: 'empty' }, t ? 'Nothing matches that search.' : filter === 'done' ? 'No finished spots yet.' : can.write() ? 'No open spots. Tap Add spot, then tap the map.' : 'No open spots.'));
  };
  q.addEventListener('input', draw);
  const mine = dayReport(true), every = dayReport(false);
  showSheet('list', closeBtn(), el('h2', {}, 'Spots'),
    el('p', { className: 'meta' }, spots.size + ' saved · ' + every.count + ' added or changed today', el('br'), 'Tap any section on the map to add notes for it. Type a tag number or street to find a scan tag.'),
    every.count ? el('div', { className: 'row', style: 'margin-top:0' },
      can.write() && mine.count ? el('button', { className: 'btn', type: 'button', onclick: () => share(dayReport(true).text, 'My day at Canyon Springs') }, 'Share my day') : null,
      el('button', { className: 'btn', type: 'button', onclick: () => share(dayReport(false).text, 'Canyon Springs today') }, "Share today's report")) : null,
    el('div', { className: 'seg' }, segs), q, ul);
  openList.redraw = draw; draw();
}

function openInfo() {
  clearSelection(); render();
  if (!INFO) { showSheet('info', closeBtn(), el('h2', {}, 'Canyon Springs info'), el('p', { className: 'meta' }, can.admin() ? 'No info loaded yet. Open the menu and choose Import setup file.' : 'Info has not been loaded yet. Ask an admin.')); return; }
  const body = el('div', { className: 'info' });
  INFO.sections.forEach((sec, i) => {
    const d = el('details', { open: i === 0 }, el('summary', {}, sec.title));
    if (sec.rows && sec.rows.length) d.append(el('dl', {}, sec.rows.map((r) => el('div', {}, el('dt', {}, r.k),
      el('dd', {}, r.v || null, r.v && r.tel ? ' · ' : null, r.tel ? el('a', { href: 'tel:' + r.tel }, r.tl) : null, r.sub ? el('span', {}, r.sub) : null)))));
    if (sec.steps) d.append(el('ol', { className: 'steps' }, sec.steps.map((s) => el('li', {}, s))));
    if (sec.fine) d.append(el('p', { className: 'fine' }, sec.fine));
    body.append(d);
  });
  if (INFO.foot) body.append(el('p', { className: 'fine' }, INFO.foot));
  const q = el('input', { type: 'search', placeholder: 'Search: gate, pool, trash, board…', 'aria-label': 'Search info' });
  const secs = [...body.querySelectorAll('details')];
  q.addEventListener('input', () => {
    const t = q.value.trim().toLowerCase();
    for (const d of secs) {
      const hit = !t || d.textContent.toLowerCase().includes(t);
      d.hidden = !hit; d.open = t ? hit : d === secs[0];
      const head = d.querySelector('summary').textContent.toLowerCase().includes(t);
      for (const r of d.querySelectorAll('dl>div, li')) r.hidden = !!t && !head && !r.textContent.toLowerCase().includes(t);
    }
  });
  showSheet('info', closeBtn(), el('h2', {}, 'Canyon Springs info'), el('p', { className: 'meta' }, 'Tap a number to call it.'), q, body);
}

// ---------- menu, users, activity, import ----------
let installEvt = null;
addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; });
const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
function openMenu() {
  clearSelection(); render();
  const install = !standalone() && installEvt ? el('button', { className: 'btn pri', type: 'button', onclick: async () => { installEvt.prompt(); await installEvt.userChoice; installEvt = null; openMenu(); } }, 'Install the app')
    : !standalone() && isIOS ? el('div', { className: 'note' }, 'To install on iPhone: tap the Share button in Safari, then Add to Home Screen.') : null;
  showSheet('menu', closeBtn(), el('h2', {}, me.name), el('p', { className: 'meta' }, me.email, el('br'), ROLES[me.role]),
    install,
    el('div', { className: 'row' }, can.lead() ? el('button', { className: 'btn', type: 'button', onclick: openActivity }, 'Activity log') : null,
      can.admin() ? el('button', { className: 'btn', type: 'button', onclick: openUsers }, 'People & roles') : null),
    can.admin() ? el('div', { className: 'row' }, el('button', { className: 'btn', type: 'button', onclick: openImport }, 'Import setup file')) : null,
    el('div', { className: 'row' }, el('button', { className: 'btn danger', type: 'button', onclick: () => { closeSheet(); signOut(auth); } }, 'Sign out')),
    el('p', { className: 'fine' }, 'Location is only used on this phone, to show where you are and to drop pins. It is not sent to anyone.'));
}
$('menuBtn').addEventListener('click', () => (sheet.dataset.view === 'menu' ? closeSheet() : openMenu()));

let usersUnsub = null;
function openUsers() {
  const ul = el('ul', { className: 'list users' }, el('li', { className: 'empty' }, 'Loading…'));
  showSheet('users', closeBtn(), el('h2', {}, 'People & roles'),
    el('p', { className: 'meta' }, 'Managers and maintenance coordinators can add and change spots. View only can look but not change anything. Waiting means no access.'), ul);
  usersUnsub = onSnapshot(collection(fs, 'users'), (snap) => {
    const us = snap.docs.map((d) => ({ uid: d.id, ...d.data() })).sort((a, b) => (a.role === 'pending' ? 0 : 1) - (b.role === 'pending' ? 0 : 1) || (a.name || '').localeCompare(b.name || ''));
    ul.replaceChildren(...us.map((u) => {
      const sel = el('select', { 'aria-label': 'Role for ' + u.name, disabled: u.uid === me.uid }, ROLE_ORDER.map((r) => el('option', { value: r, selected: r === u.role }, r === 'pending' ? 'Waiting (no access)' : ROLES[r])));
      sel.addEventListener('change', () => {
        const role = sel.value;
        updateDoc(doc(fs, 'users', u.uid), { role, roleBy: me.name, roleAt: Date.now() })
          .then(() => toast(u.name + ' is now ' + (role === 'pending' ? 'waiting (no access)' : ROLES[role]) + '.'))
          .catch((e) => toast(errText(e)));
        logActivity('set role ' + role, 'user', u.uid, u.name);
      });
      return el('li', {}, el('div', {}, el('b', {}, u.name || '(no name)'), u.role === 'pending' ? el('span', { className: 'badge' }, 'New') : null, el('div', { className: 'sub' }, u.email || '')), sel);
    }));
    if (!us.length) ul.replaceChildren(el('li', { className: 'empty' }, 'No one has signed in yet.'));
  }, (e) => ul.replaceChildren(el('li', { className: 'empty' }, errText(e))));
}

async function openActivity() {
  const ul = el('ul', { className: 'nlist' }, el('li', { className: 'empty' }, 'Loading…'));
  showSheet('activity', closeBtn(), el('h2', {}, 'Activity log'), el('p', { className: 'meta' }, 'The last 150 changes, newest first. Entries can’t be edited or deleted.'), ul);
  try {
    const snap = await getDocs(query(collection(fs, 'activity'), orderBy('at', 'desc'), limit(150)));
    const rows = snap.docs.map((d) => d.data());
    ul.replaceChildren(...rows.map((a) => el('li', {}, el('time', {}, when(a.at)), el('p', {}, a.name + ' ' + a.action + (a.kind === 'spot' ? ' spot: ' : a.kind === 'user' ? ' for ' : ' · ') + a.label))));
    if (!rows.length) ul.replaceChildren(el('li', { className: 'empty' }, 'Nothing yet.'));
  } catch (e) { ul.replaceChildren(el('li', { className: 'empty' }, errText(e))); }
}

function openImport() {
  const input = el('input', { type: 'file', accept: '.json,application/json', id: 'imp' });
  const status = el('p', { className: 'meta' });
  const go = el('button', { className: 'btn pri', type: 'button', onclick: async () => {
    const f = input.files && input.files[0]; if (!f) { toast('Choose the setup file first.'); return; }
    let d; try { d = JSON.parse(await f.text()); } catch { status.textContent = "That file isn't readable."; return; }
    if (!d || d.kind !== 'canyon-springs-setup') { status.textContent = "That isn't a Canyon Springs setup file."; return; }
    go.disabled = true; status.textContent = 'Importing…';
    try {
      const b = writeBatch(fs), now = Date.now();
      b.set(doc(fs, 'content', 'info'), { sections: d.info || [], foot: d.infoFoot || '', landmarkPhones: d.landmarkPhones || {}, updated: now, updatedByName: me.name });
      b.set(doc(fs, 'content', 'tags'), { list: d.tags || [], updated: now, updatedByName: me.name });
      for (const s of d.spots || []) if (!spots.has(s.id)) b.set(doc(fs, 'spots', s.id), { name: s.name, note: s.note || '', cat: s.cat || 'note', done: !!s.done, lat: s.lat, lon: s.lon, at: s.at, updated: s.updated || s.at, by: me.uid, byName: me.name, updatedBy: me.uid, updatedByName: me.name, doneAt: null, doneByName: null });
      for (const n of d.sectionNotes || []) if (!secNotes.has(n.id)) b.set(doc(fs, 'sectionNotes', n.id), { sec: n.sec, text: n.text, at: n.at, by: me.uid, byName: me.name });
      await b.commit();
      logActivity('imported setup file', 'content', 'import', (d.tags || []).length + ' tags, ' + (d.spots || []).length + ' spots');
      status.textContent = 'Done. Info, scan tags and saved spots are loaded.'; toast('Setup file imported.');
    } catch (e) { status.textContent = errText(e); go.disabled = false; }
  } }, 'Import');
  showSheet('import', closeBtn(), el('h2', {}, 'Import setup file'),
    el('p', { className: 'meta' }, 'Loads the Info tab, scan tags and the spots and notes from the old map. Running it again updates Info and tags and skips spots that are already here.'),
    el('label', { htmlFor: 'imp' }, 'Setup file (.json)'), input, el('div', { className: 'row' }, go), status);
}

$('infoBtn').addEventListener('click', () => (sheet.dataset.view === 'info' ? closeSheet() : openInfo()));
$('listBtn').addEventListener('click', () => (sheet.dataset.view === 'list' ? closeSheet() : openList()));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { if (placing) stopPlacing(); else if (!sheet.hidden) closeSheet(); } });

// ---------- data subscriptions ----------
let dataUnsubs = [], deepLink = location.hash.slice(1);
function stopData() {
  dataUnsubs.forEach((u) => u()); dataUnsubs = [];
  spots = new Map(); secNotes = new Map(); TAGS = []; INFO = null; sync.spots = null;
  closeSheet(); stopPlacing(); setTagToggle(); drawTags(); render();
}
function startData() {
  stopData();
  sync.spots = 'cache'; setSync();
  dataUnsubs.push(onSnapshot(collection(fs, 'spots'), { includeMetadataChanges: true }, (snap) => {
    spots = new Map(snap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]));
    sync.spots = snap.metadata.fromCache ? 'cache' : 'live'; sync.pending = snap.metadata.hasPendingWrites; setSync();
    render();
    if (sheet.dataset.view === 'detail' && selected && !spots.has(selected)) closeSheet();
    if (deepLink.startsWith('spot=') && spots.has(deepLink.slice(5))) { const id = deepLink.slice(5); deepLink = ''; history.replaceState(null, '', location.pathname + location.search); openDetail(id); }
  }, () => { sync.spots = 'error'; setSync(); }));
  dataUnsubs.push(onSnapshot(collection(fs, 'sectionNotes'), (snap) => {
    secNotes = new Map(snap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]));
    if (sheet.dataset.view === 'section' && redrawNotes) redrawNotes();
  }, () => { }));
  dataUnsubs.push(onSnapshot(doc(fs, 'content', 'tags'), (snap) => {
    TAGS = (snap.exists() && snap.data().list) || []; setTagToggle(); drawTags();
  }, () => { }));
  dataUnsubs.push(onSnapshot(doc(fs, 'content', 'info'), (snap) => { INFO = snap.exists() ? snap.data() : null; }, () => { }));
}

// ---------- sign-in screens ----------
const gateCard = $('gateCard');
const logo = () => el('div', { className: 'logo' }, el('img', { src: 'icons/icon-192.png', alt: '' }), el('div', {}, el('h1', {}, 'Canyon Springs'), el('p', { style: 'margin:0' }, 'Field map')));
function gate(...kids) { $('gate').hidden = false; gateCard.replaceChildren(logo(), ...kids.flat(Infinity).filter(Boolean)); }
function authErr(e) {
  const c = (e && e.code) || '';
  return ({
    'auth/invalid-credential': 'Email or password is wrong.', 'auth/wrong-password': 'Email or password is wrong.', 'auth/user-not-found': 'No account with that email. Create one instead.',
    'auth/invalid-email': "That email doesn't look right.", 'auth/email-already-in-use': 'That email already has an account. Sign in instead.',
    'auth/weak-password': 'Use at least 6 characters for the password.', 'auth/missing-password': 'Type your password.',
    'auth/network-request-failed': 'No signal. Try again when you are connected.', 'auth/too-many-requests': 'Too many tries. Wait a few minutes and try again.',
    'auth/operation-not-allowed': 'This sign-in method is turned off in Firebase. Ask Brian to turn it on.',
    'auth/unauthorized-domain': "This web address isn't approved for sign-in yet. Ask Brian to add it in Firebase.",
    'auth/popup-blocked': 'The Google window was blocked. Use email and password instead.'
  })[c] || 'Sign-in failed. Try again.';
}
let pendingName = '';
function showSignIn(mode = 'in') {
  const err = el('p', { className: 'err', role: 'alert' });
  const name = el('input', { type: 'text', id: 'g-name', autocomplete: 'name', maxLength: 60, placeholder: 'First and last name' });
  const email = el('input', { type: 'email', id: 'g-email', autocomplete: 'email', inputMode: 'email', placeholder: 'you@example.com' });
  const pass = el('input', { type: 'password', id: 'g-pass', autocomplete: mode === 'in' ? 'current-password' : 'new-password', placeholder: mode === 'in' ? '' : 'At least 6 characters' });
  const submit = el('button', { className: 'btn pri', type: 'submit' }, mode === 'in' ? 'Sign in' : 'Create account');
  const form = el('form', { onsubmit: async (ev) => {
    ev.preventDefault(); err.textContent = '';
    if (mode === 'up' && !name.value.trim()) { err.textContent = 'Type your name so the team knows who added what.'; name.focus(); return; }
    submit.disabled = true;
    try {
      if (mode === 'in') await signInWithEmailAndPassword(auth, email.value.trim(), pass.value);
      else {
        pendingName = name.value.trim();
        const cred = await createUserWithEmailAndPassword(auth, email.value.trim(), pass.value);
        updateProfile(cred.user, { displayName: pendingName }).catch(() => { });
      }
    } catch (e) { err.textContent = authErr(e); submit.disabled = false; }
  } },
    mode === 'up' ? [el('label', { htmlFor: 'g-name' }, 'Your name'), name] : null,
    el('label', { htmlFor: 'g-email' }, 'Email'), email,
    el('label', { htmlFor: 'g-pass' }, 'Password'), pass,
    err, submit);
  const tabs = el('div', { className: 'tabs' },
    el('button', { className: 'btn', type: 'button', 'aria-pressed': String(mode === 'in'), onclick: () => showSignIn('in') }, 'Sign in'),
    el('button', { className: 'btn', type: 'button', 'aria-pressed': String(mode === 'up'), onclick: () => showSignIn('up') }, 'New here'));
  const forgot = mode === 'in' ? el('button', { className: 'linkbtn', type: 'button', onclick: async () => {
    if (!email.value.trim()) { err.textContent = 'Type your email first, then tap Forgot password.'; email.focus(); return; }
    try { await sendPasswordResetEmail(auth, email.value.trim()); err.textContent = ''; toast('Reset email sent. Check your inbox.'); err.style.color = 'var(--mute)'; err.textContent = 'Reset email sent to ' + email.value.trim() + '.'; }
    catch (e) { err.style.color = ''; err.textContent = authErr(e); }
  } }, 'Forgot password?') : null;
  const google = el('button', { className: 'btn', type: 'button', onclick: async () => {
    err.textContent = '';
    try { await signInWithPopup(auth, new GoogleAuthProvider()); }
    catch (e) { if (!['auth/popup-closed-by-user', 'auth/cancelled-popup-request'].includes(e.code)) err.textContent = authErr(e); }
  } }, 'Continue with Google');
  gate(el('p', {}, mode === 'in' ? 'Sign in to see the map, spots and notes.' : 'Create an account. Brian approves new people before they can see anything.'),
    tabs, form, forgot, el('div', { className: 'or' }, 'or'), google);
  setTimeout(() => (mode === 'up' ? name : email).focus(), 50);
}
function showWaiting() {
  gate(el('p', { style: 'color:var(--ink);font-weight:650;font-size:16px' }, 'Thanks, ' + me.name + '. Your account is waiting for approval.'),
    el('p', {}, 'An admin will set your role. This screen opens the map on its own once you are approved.'),
    el('p', {}, 'Signed in as ' + me.email),
    el('button', { className: 'btn', type: 'button', onclick: () => signOut(auth) }, 'Sign out'));
}
function showGateError(e) {
  gate(el('p', { className: 'err' }, (e && e.code && e.code.includes('unavailable')) ? 'No signal. The map will load when you are connected.' : 'Something went wrong loading your account.'),
    el('button', { className: 'btn pri', type: 'button', onclick: () => location.reload() }, 'Try again'),
    el('button', { className: 'btn', type: 'button', onclick: () => signOut(auth) }, 'Sign out'));
}

let profileUnsub = null;
onAuthStateChanged(auth, (u) => {
  if (profileUnsub) { profileUnsub(); profileUnsub = null; }
  me = null; stopData(); stopLocate(); applyWrite(); setSync();
  if (!u) { showSignIn('in'); return; }
  gate(el('p', {}, 'Loading your account…'));
  const ref = doc(fs, 'users', u.uid);
  let creating = false;
  profileUnsub = onSnapshot(ref, async (snap) => {
    if (!snap.exists()) {
      if (snap.metadata.fromCache || creating) return;
      creating = true;
      const name = (pendingName || u.displayName || (u.email || 'New user').split('@')[0]).slice(0, 60);
      try { await setDoc(ref, { name, email: u.email || '', role: 'pending', created: Date.now() }); }
      catch (e) { showGateError(e); }
      return;
    }
    const d = snap.data(), prev = me && me.role;
    me = { uid: u.uid, name: d.name, email: d.email || u.email || '', role: d.role };
    applyWrite(); setSync();
    if (!can.read()) { if (prev && prev !== me.role) stopData(); showWaiting(); return; }
    $('gate').hidden = true;
    map.invalidateSize();
    if (prev !== me.role) startData();
  }, (e) => showGateError(e));
});

// ---------- offline app shell ----------
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => { });
