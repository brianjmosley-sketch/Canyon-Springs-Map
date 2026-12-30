import {
  initializeApp, getAuth, onAuthStateChanged, signInWithEmailAndPassword, createUserWithEmailAndPassword,
  sendPasswordResetEmail, signInWithPopup, GoogleAuthProvider, signOut, updateProfile, connectAuthEmulator,
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager, connectFirestoreEmulator,
  collection, doc, setDoc, updateDoc, deleteDoc, onSnapshot, getDocs, query, orderBy, limit, where as fsWhere, writeBatch, serverTimestamp, getDoc,
  arrayUnion, arrayRemove, increment, getStorage, storageRef, uploadBytes, getDownloadURL, deleteObject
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
const store = getStorage(fbApp);
if (['localhost', '127.0.0.1'].includes(location.hostname) && new URLSearchParams(location.search).has('emu')) {
  connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
  connectFirestoreEmulator(fs, '127.0.0.1', 8080);
}

// ---------- roles ----------
const RULES_VERSION = 'rules-2026-12-11'; // must match the meta/{v} block in firestore.rules
let preview = null; // 'resident' or 'board' while an admin previews those screens (nothing is saved)
const ROLES = { admin: 'Admin', manager: 'Manager', maintenance: 'Maintenance coordinator', viewer: 'View only', board: 'Board member', resident: 'Resident', suspended: 'Suspended', pending: 'Waiting for approval' };
const STAFF_ROLES = ['pending', 'viewer', 'maintenance', 'manager', 'admin', 'board', 'suspended'];
const RESIDENT_ROLES = ['pending', 'resident', 'board', 'suspended'];
let me = null; // { uid, name, email, role }
const can = {
  read: () => !!me && ['admin', 'manager', 'maintenance', 'viewer'].includes(me.role),
  write: () => !!me && ['admin', 'manager', 'maintenance'].includes(me.role),
  lead: () => !!me && ['admin', 'manager'].includes(me.role),
  admin: () => !!me && me.role === 'admin',
  resident: () => !!me && me.role === 'resident',
  // Board members see day-to-day work (map, spots, progress, resident reports without names) but not Lifetime's internal tools.
  board: () => !!me && me.role === 'board',
  view: () => can.read() || can.board(),
  report: () => can.resident() || can.board()
};

// ---------- map setup ----------
const N = 29.6906, S = 29.6641, W = -98.4922, E = -98.4688;
const BOUNDS = [[S, W], [N, E]];
const LAT0 = 29.677, KX = Math.cos(LAT0 * Math.PI / 180) * 111320, KY = 110574;
const CATS = {
  note: { label: 'Note', c: '#E8590C' },
  repair: { label: 'Repair needed', c: '#C92A2A' },
  irrigation: { label: 'Irrigation control (location only)', c: '#1971C2' },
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
// replaceChildren() turns null into the text "null", so flatten and drop empties first.
const fill = (node, ...kids) => node.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false));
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
  if (c.includes('permission-denied')) return rulesOld && can.admin() ? 'Firebase blocked that because its database rules are out of date. See the yellow bar at the top.' : "Your account isn't allowed to do that.";
  if (c.includes('unavailable')) return 'No signal. It will save when you are back online.';
  return 'Could not save. Check your signal and try again.';
}

// ---------- shared state ----------
let spots = new Map(), secNotes = new Map(), TAGS = [], METERS = [], INFO = null;
// Items in the scan-tag list that are irrigation meters are fixed equipment, not guard scan points:
// they show on the map as irrigation meters, at the same position, and stay out of the scan tags.
const isMeter = (t) => /meter|irrigation/i.test((t.obj || '') + ' ' + (t.addr || ''));
let selected = null, selTag = null, selLm = null, selSec = null, redrawNotes = null;
let placing = false, editing = null, temp = null, showTags = false;
try { showTags = localStorage.getItem('cs-show-tags') === '1'; } catch { }

// ---------- sync status ----------
const sync = { spots: null, pending: false };
function setSync() {
  const s = $('sync');
  if (me && preview) { s.textContent = me.name + ' · previewing ' + ROLES[me.role].toLowerCase(); return; }
  if (me && can.resident()) { s.textContent = me.name + ' · Resident'; return; }
  if (!me || !can.view()) { s.textContent = 'Field map'; return; }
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
  const a = { uid: me.uid, name: me.name, action, kind, ref, label: String(label || '').slice(0, 120), at: Date.now(), srv: serverTimestamp() };
  // While clocked in, stamp the entry with where the person actually was.
  if (shift && lastFix && Date.now() - lastFix.t < 180000) { a.lat = lastFix.lat; a.lon = lastFix.lon; }
  setDoc(doc(fs, 'activity', rid('a')), a).catch(() => { });
}
// ---------- work orders ----------
// Every spot with a deadline is a work order: priority sets the targets, someone can be assigned, and it moves
// through assigned → in progress → waiting on… → done. Two clocks: since it was reported (what residents feel)
// and since it was assigned (the crew). Each change goes on the spot's own timeline (spots/{id}/log).
const H = 3600000;
const PRIORITY = {
  urgent: { label: 'Urgent (safety)', short: 'Urgent', respond: 4 * H, fix: 24 * H },
  normal: { label: 'Normal', short: 'Normal', respond: 24 * H, fix: 7 * 24 * H },
  low: { label: 'Low', short: 'Low', respond: 3 * 24 * H, fix: 30 * 24 * H },
  none: { label: 'Info only, no deadline', short: 'Info' }
};
const WAIT_REASONS = ['Parts or materials', 'A vendor or contractor', 'The homeowner', 'Weather', 'A board decision', 'Management approval', 'Something else'];
const WO_FIELDS = ['priority', 'assignee', 'assigneeName', 'assignedAt', 'assignedByName', 'stage', 'waitReason', 'reportedAt', 'startedAt'];
// Irrigation spots only mark where the irrigation controls are, so they are never work orders.
// Irrigation problems go in as Repair needed.
const isLoc = (x) => x.cat === 'irrigation';
const defaultPriority = (cat) => (cat === 'repair' ? 'normal' : 'none');
const prOf = (x) => (isLoc(x) ? 'none' : x.priority || defaultPriority(x.cat));
const span = (ms) => {
  const m = Math.max(0, Math.round(Math.abs(ms) / 60000));
  if (m < 60) return m + ' min';
  const h = Math.floor(m / 60); if (h < 48) return h + 'h' + (h < 10 && m % 60 ? ' ' + (m % 60) + 'm' : '');
  const d = Math.floor(h / 24); return d + 'd' + (h % 24 ? ' ' + (h % 24) + 'h' : '');
};
function clockOf(x, now = Date.now()) {
  const p = PRIORITY[prOf(x)]; if (!p || !p.fix) return null;
  const start = x.reportedAt || x.at, end = x.done ? (x.doneAt || x.updated || now) : now;
  const age = end - start, frac = age / p.fix;
  const level = frac >= 1 ? 'late' : frac >= 0.75 && !x.done ? 'soon' : 'ok';
  const respLate = ((x.assignedAt || (x.done ? end : now)) - start) > p.respond;
  return { p, start, age, left: p.fix - age, level, respLate };
}
function logWO(id, kind, text) {
  if (previewBlocked() || (!can.write() && !can.board())) return;
  setDoc(doc(fs, 'spots', id, 'log', rid('l')), { kind, text: String(text || '').slice(0, 500), by: me.uid, byName: me.name, role: me.role, at: Date.now(), srv: serverTimestamp() }).catch((e) => toast(errText(e)));
}
function updateWO(id, changes, text) {
  const s = spots.get(id); if (!s) return;
  saveSpot({ ...s, ...changes }, false, { log: ['change', text] });
  openDetail(id);
}
let directory = new Map(); // staff uid -> { name, role }, for the Assign list

function saveSpot(s, isNew, opts = {}) {
  const prev = spots.get(s.id);
  const now = Date.now();
  const doneNow = !!s.done && !(prev && prev.done);
  const data = {
    name: s.name, note: s.note || '', cat: s.cat, done: !!s.done, lat: s.lat, lon: s.lon,
    at: isNew ? now : s.at, updated: now,
    by: isNew ? me.uid : s.by, byName: isNew ? me.name : s.byName,
    updatedBy: me.uid, updatedByName: me.name,
    doneAt: s.done ? (doneNow ? now : (prev && prev.doneAt) || now) : null,
    doneBy: s.done ? (doneNow ? me.uid : (prev && prev.doneBy) || null) : null,
    doneByName: s.done ? (doneNow ? me.name : (prev && prev.doneByName) || me.name) : null,
    photos: (prev && prev.photos) || [],
    reportId: s.reportId || (prev && prev.reportId) || null
  };
  for (const k of WO_FIELDS) data[k] = s[k] !== undefined ? s[k] : prev && prev[k] !== undefined ? prev[k] : null;
  if (!data.priority) data.priority = defaultPriority(data.cat);
  const reopened = !!(prev && prev.done && !s.done);
  if (data.done) { data.stage = null; data.waitReason = null; }
  else if (reopened) data.stage = data.assignee ? 'assigned' : null;
  spots.set(s.id, { id: s.id, ...data }); render();
  setDoc(doc(fs, 'spots', s.id), data).catch((e) => toast(errText(e)));
  const action = isNew ? 'added' : doneNow ? 'marked done' : reopened ? 'reopened' : opts.log ? opts.log[1] : 'edited';
  logActivity(action, 'spot', s.id, s.name);
  if (isNew) logWO(s.id, 'created', data.reportId ? 'Created from a resident report' : 'Added');
  else if (doneNow) logWO(s.id, 'done', 'Marked done');
  else if (reopened) logWO(s.id, 'reopened', 'Reopened');
  else if (opts.log) logWO(s.id, opts.log[0], opts.log[1]);
  else if (prev && (prev.name !== data.name || prev.note !== data.note || prev.cat !== data.cat || prev.lat !== data.lat || prev.priority !== data.priority)) logWO(s.id, 'edit', 'Edited the details' + (prev.priority !== data.priority ? ' · priority ' + PRIORITY[data.priority].short.toLowerCase() : ''));
  // A spot made from a resident report closes that report when it's marked done.
  const r = data.reportId && reports.get(data.reportId);
  if (doneNow && r && OPEN.includes(r.status)) setReportStatus(r, 'fixed', '', '');
  return data;
}
function deleteSpot(s) {
  spots.delete(s.id); render();
  Promise.allSettled((s.photos || []).map((p) => deleteObject(storageRef(store, p.path))))
    .then(() => deleteDoc(doc(fs, 'spots', s.id))).catch((e) => toast(errText(e)));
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

// ---------- photos ----------
// Phone photos are shrunk to about 1600 px (roughly 200-400 KB) before upload, then kept in Firebase Storage.
const photoJobs = new Map(); // spot or report id -> { done, total }
let photoBox = null; // { id, redraw } for the spot or report sheet that's open
async function shrink(file, max = 1600, q = 0.72) {
  let src, w, h, url;
  try { src = await createImageBitmap(file, { imageOrientation: 'from-image' }); w = src.width; h = src.height; }
  catch {
    url = URL.createObjectURL(file); src = new Image(); src.src = url; await src.decode(); w = src.naturalWidth; h = src.naturalHeight;
  }
  const k = Math.min(1, max / Math.max(w, h));
  const c = document.createElement('canvas'); c.width = Math.round(w * k); c.height = Math.round(h * k);
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  if (url) URL.revokeObjectURL(url); if (src.close) src.close();
  const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', q));
  if (!blob) throw new Error('encode');
  return { blob, w: c.width, h: c.height };
}
function photoErr(e) {
  const c = String((e && e.code) || '');
  if (c.includes('unauthorized')) return "Your account can't add or remove photos here.";
  if (c.includes('bucket') || c.includes('project-not-found') || c.includes('402')) return "Photo storage isn't set up in Firebase yet.";
  if (c.includes('retry-limit') || c.includes('canceled') || !navigator.onLine) return 'Upload stopped. Check your signal and try again.';
  if (c.startsWith('storage/')) return 'The photo did not upload. Try again.';
  return "Couldn't read that photo. Try a different one.";
}
// Photos live on spots (crew, up to 12) and on resident reports (the resident, up to 3).
const PHOTO_KIND = {
  spots: { max: 12, items: () => spots, word: 'spot', canAdd: () => can.write(),
    stamp: () => ({ updated: Date.now(), updatedBy: me.uid, updatedByName: me.name }) },
  reports: { max: 3, items: () => reports, word: 'report', canAdd: (it) => can.resident() && it.uid === me.uid && OPEN.includes(it.status),
    stamp: () => ({ updated: Date.now() }) }
};
async function uploadPhotos(itemId, fileList, kind = 'spots') {
  if (previewBlocked()) return;
  const K = PHOTO_KIND[kind];
  let files = [...fileList].filter((f) => /^image\//.test(f.type) || /\.(jpe?g|png|webp|heic|heif)$/i.test(f.name));
  if (!files.length) return;
  if (!navigator.onLine) { toast('Photos need signal. Add them when you are back online.'); return; }
  const room = K.max - ((K.items().get(itemId) || {}).photos || []).length;
  if (room <= 0) { toast('This ' + K.word + ' already has ' + K.max + ' photos.'); return; }
  if (files.length > room) { toast('Only ' + room + ' more photo' + (room > 1 ? 's fit' : ' fits') + ' on this ' + K.word + '.'); files = files.slice(0, room); }
  const job = { done: 0, total: files.length, failed: 0 };
  photoJobs.set(itemId, job); if (photoBox && photoBox.id === itemId) photoBox.redraw();
  for (const f of files) {
    try {
      const { blob, w, h } = await shrink(f);
      const id = rid('p'), path = kind + '/' + itemId + '/' + id + '.jpg', r = storageRef(store, path);
      await uploadBytes(r, blob, { contentType: 'image/jpeg', customMetadata: { by: me.uid } });
      const url = await getDownloadURL(r);
      const p = { id, path, url, w, h, at: Date.now(), by: me.uid, byName: me.name };
      await updateDoc(doc(fs, kind, itemId), { photos: arrayUnion(p), ...K.stamp() });
      if (kind === 'spots') { logActivity('added photo', 'spot', itemId, (spots.get(itemId) || {}).name); logWO(itemId, 'photo', 'Added a photo'); }
      else markSeen(itemId);
    } catch (e) { job.failed++; toast(photoErr(e)); }
    job.done++; if (photoBox && photoBox.id === itemId) photoBox.redraw();
  }
  photoJobs.delete(itemId);
  if (photoBox && photoBox.id === itemId) photoBox.redraw();
  if (job.total - job.failed > 0) toast(job.total - job.failed === 1 ? 'Photo added.' : (job.total - job.failed) + ' photos added.');
}
const mayDeletePhoto = (p, kind) => kind === 'spots' && (can.lead() || (can.write() && p.by === me.uid));
async function deletePhoto(spotId, p) {
  try { await deleteObject(storageRef(store, p.path)); }
  catch (e) { if (!String(e && e.code).includes('object-not-found')) { toast(photoErr(e)); return false; } }
  updateDoc(doc(fs, 'spots', spotId), { photos: arrayRemove(p), updated: Date.now(), updatedBy: me.uid, updatedByName: me.name }).catch((e) => toast(errText(e)));
  logActivity('deleted photo', 'spot', spotId, (spots.get(spotId) || {}).name);
  return true;
}
function openPhoto(itemId, index, kind = 'spots') {
  let k = index;
  const list = () => (PHOTO_KIND[kind].items().get(itemId) || {}).photos || [];
  const img = el('img', { alt: '' }), cap = el('p', {});
  let armed = false;
  const close = () => ov.remove();
  const step = (d) => { const n = list().length; if (!n) return close(); k = (k + d + n) % n; show(); };
  const prev = el('button', { className: 'btn', type: 'button', 'aria-label': 'Previous photo', onclick: () => step(-1) }, '‹');
  const next = el('button', { className: 'btn', type: 'button', 'aria-label': 'Next photo', onclick: () => step(1) }, '›');
  const del = el('button', { className: 'btn danger', type: 'button', onclick: async () => {
    if (!armed) { armed = true; del.textContent = 'Tap again to delete'; return; }
    const p = list()[k]; if (!p) return;
    del.disabled = true;
    if (await deletePhoto(itemId, p)) { toast('Photo deleted.'); close(); } else del.disabled = false;
  } }, 'Delete');
  const ov = el('div', { className: 'lightbox', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Photo', onclick: (e) => { if (e.target === ov) close(); } },
    img, el('div', { className: 'lbbar' }, cap, el('div', { className: 'lbbtns' }, prev, next, del,
      el('button', { className: 'btn pri', type: 'button', onclick: close }, 'Close'))));
  function show() {
    const ps = list(), p = ps[k]; if (!p) return close();
    img.src = p.url; img.alt = 'Photo ' + (k + 1) + ' of ' + ps.length;
    const who = kind === 'reports' && !can.read() ? 'You' : (p.byName || '');
    cap.textContent = (ps.length > 1 ? (k + 1) + ' of ' + ps.length + ' · ' : '') + who + ' · ' + when(p.at);
    prev.hidden = next.hidden = ps.length < 2; del.hidden = !mayDeletePhoto(p, kind);
    armed = false; del.textContent = 'Delete';
  }
  document.body.append(ov); show(); ov.querySelector('.btn.pri').focus();
}
function photoSection(item, kind = 'spots') {
  const K = PHOTO_KIND[kind], box = el('div', {});
  const pick = el('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true, onchange: () => { uploadPhotos(item.id, pick.files, kind); pick.value = ''; } });
  const redraw = () => {
    const cur = K.items().get(item.id) || item, ps = cur.photos || [], job = photoJobs.get(item.id);
    fill(box,
      ps.length ? el('div', { className: 'photos' }, ps.map((p, i) => el('button', { type: 'button', 'aria-label': 'Open photo ' + (i + 1), onclick: () => openPhoto(item.id, i, kind) },
        el('img', { src: p.url, alt: '', loading: 'lazy' })))) : null,
      job ? el('p', { className: 'meta', style: 'margin:8px 0 0' }, 'Uploading photo ' + Math.min(job.done + 1, job.total) + ' of ' + job.total + '…') : null,
      K.canAdd(cur) && ps.length < K.max ? el('div', { className: 'row', style: 'margin-top:10px' },
        el('button', { className: 'btn', type: 'button', disabled: !!job, onclick: () => pick.click() },
          el('span', { 'aria-hidden': 'true' }, '📷'), ps.length ? 'Add more photos' : 'Add photos')) : null,
      pick);
  };
  photoBox = { id: item.id, redraw }; redraw();
  return box;
}

// ---------- pins ----------
// Irrigation control locations get a water drop so they can't be mistaken for work-order pins.
const DROP_PIN = '<svg width="31" height="38" viewBox="0 0 26 32" aria-hidden="true"><path d="M13 2C9 8 3.5 13.5 3.5 20a9.5 9.5 0 0 0 19 0C22.5 13.5 17 8 13 2z" fill="#1971C2" stroke="#fff" stroke-width="2.5" stroke-linejoin="round"/><path d="M9 20.5a4 4 0 0 0 3 3.8" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" opacity=".85"/></svg>';
function icon(s) {
  if (isLoc(s)) return L.divIcon({ className: '', html: '<div class="drop' + (selected === s.id ? ' sel' : '') + '">' + DROP_PIN + '</div>', iconSize: [31, 38], iconAnchor: [15, 36] });
  const c = (CATS[s.cat] || CATS.note).c, k = !s.done && s.at ? clockOf(s) : null;
  return L.divIcon({ className: '', html: '<div class="pin' + (s.done ? ' done' : '') + (k && k.level === 'late' ? ' late' : '') + (selected === s.id ? ' sel' : '') + '" style="--c:' + c + '"><i></i></div>', iconSize: [28, 28], iconAnchor: [14, 34] });
}
function render() {
  layer.clearLayers();
  for (const s of spots.values()) {
    if (editing && editing.id === s.id) continue;
    L.marker([s.lat, s.lon], { icon: icon(s), keyboard: true, title: s.name, riseOnHover: true, zIndexOffset: 1000 })
      .on('click', () => openDetail(s.id)).addTo(layer);
  }
  $('count').textContent = [...spots.values()].filter((s) => !s.done && !isLoc(s)).length;
  if (sheet.dataset.view === 'list' && openList.redraw) openList.redraw();
  if (sheet.dataset.view === 'detail' && photoBox) photoBox.redraw();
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
  poly.on('click', (e) => { if (placing) placeAt(e.latlng); else if (can.view()) openSection(sec); });
  poly.addTo(secLayer); secPolys[sec] = poly;
}
function highlightSec() {
  for (const [sec, p] of Object.entries(secPolys)) p.setStyle(sec === selSec ? { weight: 3, opacity: 0.95, fillOpacity: 0.14 } : { weight: 0, opacity: 0, fillOpacity: 0 });
}
function clearSelection() {
  if (temp) { map.removeLayer(temp); temp = null; }
  editing = null; selected = null; selTag = null; selLm = null;
  if (selReport) { selReport = null; drawReports(); }
  if (selSec) { selSec = null; redrawNotes = null; highlightSec(); }
}
function openSection(sec) {
  clearSelection(); selSec = sec;
  render(); drawTags(); drawLandmarks(); highlightSec();
  const streets = [...new Set(STREETS.filter((x) => x[1] === sec).map((x) => x[0]))].sort();
  const tags = TAGS.filter((t) => t.sec === sec), meters = METERS.filter((t) => t.sec === sec);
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
    meters.length ? el('details', { className: 'facts' }, el('summary', {}, 'Irrigation meters (' + meters.length + ')'),
      el('div', { className: 'links' }, meters.map((t) => el('button', { className: 'btn', type: 'button', onclick: () => openMeter(t.n) }, t.addr)))) : null,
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
    can.write() ? el('div', { className: 'row' }, el('button', { className: 'btn', type: 'button', onclick: () => { closeSheet(); openForm({ id: rid('s'), name: m.name + ': ', note: '', cat: 'note', done: false, lat: m.lat, lon: m.lon }, true); } }, 'Add a spot here')) : null,
    can.resident() ? el('div', { className: 'row' }, el('button', { className: 'btn acc', type: 'button', onclick: () => { closeSheet(); openReportForm(m.lat, m.lon); } }, 'Report a problem here')) : null);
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
  drawMeters();
}

// ---------- irrigation meters (stationary equipment, always on the map) ----------
const DROP = '<svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.5C9 7 5.5 10.6 5.5 14.5a6.5 6.5 0 0 0 13 0C18.5 10.6 15 7 12 2.5z" fill="#fff"/></svg>';
const meterLayer = L.layerGroup().addTo(map);
function drawMeters() {
  meterLayer.clearLayers();
  for (const t of METERS) {
    const id = 'm' + t.n;
    L.marker([t.lat, t.lon], { icon: L.divIcon({ className: '', html: '<div class="meter' + (selTag === id ? ' sel' : '') + '">' + DROP + '</div>', iconSize: [24, 24], iconAnchor: [12, 12] }), title: 'Irrigation meter · ' + t.addr, keyboard: true, zIndexOffset: 300 })
      .on('click', () => { if (placing) placeAt(L.latLng(t.lat, t.lon)); else openMeter(t.n); }).addTo(meterLayer);
  }
}
function openMeter(n) {
  const t = METERS.find((x) => x.n === n); if (!t) return;
  clearSelection(); selTag = 'm' + n; render(); drawTags(); drawLandmarks();
  const text = ['Canyon Springs irrigation meter', t.addr, t.sec + ' · grid ' + grid(t.lat, t.lon), 'Pin: ' + gmapsLL(t.lat, t.lon)].join('\n');
  showSheet('meter', closeBtn(),
    el('span', { className: 'chip', style: '--c:#1971C2' }, el('b'), 'Irrigation meter'),
    el('h2', {}, t.addr),
    el('p', { className: 'meta' }, t.sec + ' · grid ' + grid(t.lat, t.lon)),
    t.approx ? el('div', { className: 'note' }, 'Position estimated from the old sheet. If the pin is off, add a spot where the meter really is.') : null,
    el('div', { className: 'row' },
      el('button', { className: 'btn pri', type: 'button', onclick: () => share(text, 'Irrigation meter') }, 'Share'),
      el('a', { className: 'btn', href: gmapsLL(t.lat, t.lon), target: '_blank', rel: 'noopener' }, 'Open in Maps')),
    can.write() ? el('div', { className: 'row' }, el('button', { className: 'btn', type: 'button', onclick: () => { closeSheet(); openForm({ id: rid('s'), name: 'Irrigation meter, ' + t.addr + ': ', note: '', cat: 'repair', done: false, lat: t.lat, lon: t.lon }, true); } }, 'Report a problem at this meter')) : null);
  focus(t.lat, t.lon);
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
function applyWrite() {
  const res = can.resident();
  document.body.classList.toggle('is-resident', res);
  $('addBtn').hidden = !can.write() || placing;
  $('reportBtn').hidden = !can.report() || placing;
  $('infoBtn').hidden = $('listBtn').hidden = res;
  $('inboxBtn').hidden = !can.read();
  $('dashBtn').hidden = !can.board();
  $('myBtn').hidden = !res;
}
function startPlacing() {
  closeSheet(); placing = true;
  $('bannerText').textContent = can.write() ? 'Tap the map where the spot is' : 'Tap the map where the problem is';
  $('banner').hidden = false; $('stage').classList.add('placing'); applyWrite();
}
function stopPlacing() { placing = false; $('banner').hidden = true; $('stage').classList.remove('placing'); applyWrite(); }
function placeAt(ll) {
  stopPlacing();
  if (!can.write() && can.report()) { openReportForm(ll.lat, ll.lng); return; }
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
  sheet.hidden = true; document.body.classList.remove('sheet-on'); sheet.dataset.view = ''; sheet.replaceChildren(); openList.redraw = null; photoBox = null;
  if (msgUnsub) { msgUnsub(); msgUnsub = null; } openReportDetail.redraw = null;
  if (usersUnsub) { usersUnsub(); usersUnsub = null; }
  const had = selTag || selLm || selSec;
  clearSelection();
  if (had) { drawTags(); drawLandmarks(); }
  render();
}
function showSheet(view, ...kids) {
  if (view !== 'detail' && view !== 'rdetail') photoBox = null;
  if (msgUnsub) { msgUnsub(); msgUnsub = null; }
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
  const pri = el('select', { id: 'f-pri' }, Object.entries(PRIORITY).map(([k, v]) => el('option', { value: k, selected: k === prOf(s) }, v.label + (v.fix ? ' · fix within ' + span(v.fix) : ''))));
  let priTouched = false;
  pri.addEventListener('change', () => { priTouched = true; });
  const priWrap = el('div', {}, el('label', { htmlFor: 'f-pri' }, 'Priority'), pri);
  const syncPri = () => { priWrap.hidden = cat.value === 'irrigation'; if (cat.value === 'irrigation') pri.value = 'none'; };
  cat.addEventListener('change', () => { editing.cat = cat.value; temp.setIcon(icon(editing)); if (isNew && !priTouched) pri.value = defaultPriority(cat.value); syncPri(); });
  syncPri();
  const note = el('textarea', { id: 'f-note', value: s.note || '', placeholder: 'What you saw, what it needs, who to call…', maxLength: 2000 });
  const done = el('input', { type: 'checkbox', id: 'f-done', checked: !!s.done });
  const picked = el('p', { className: 'meta', style: 'margin:6px 0 0' });
  const photosIn = el('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true, onchange: () => {
    const n = photosIn.files.length; picked.textContent = n ? n + (n > 1 ? ' photos' : ' photo') + ' will upload when you save.' : '';
  } });
  const form = el('form', {
    onsubmit: (ev) => {
      ev.preventDefault();
      const n = name.value.trim(); if (!n) { name.focus(); toast('Give the spot a short name.'); return; }
      const out = { ...editing, name: n, note: note.value.trim(), cat: cat.value, priority: pri.value, done: done.checked };
      const files = [...photosIn.files];
      saveSpot(out, isNew);
      closeSheet(); openDetail(out.id); toast(isNew ? 'Spot saved.' : 'Changes saved.');
      if (files.length) uploadPhotos(out.id, files);
    }
  },
    el('label', { htmlFor: 'f-name' }, 'Name'), name,
    el('label', { htmlFor: 'f-cat' }, 'Type'), cat,
    priWrap,
    el('label', { htmlFor: 'f-note' }, 'Notes'), note,
    el('label', { className: 'check', htmlFor: 'f-done' }, done, 'Done / fixed'),
    el('div', { className: 'row', style: 'margin-top:8px' }, el('button', { className: 'btn', type: 'button', onclick: () => photosIn.click() },
      el('span', { 'aria-hidden': 'true' }, '📷'), isNew ? 'Add photos' : 'Add more photos')), photosIn, picked,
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
  const tl = el('div', {});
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
    isLoc(s) ? el('p', { className: 'meta', style: 'margin-top:14px' }, 'Irrigation control location. Not a work order. To report a problem here, add a Repair needed spot.') : woSection(s),
    photoSection(s),
    el('p', { className: 'who' }, who.map((w, i) => [i ? el('br') : null, w])),
    el('div', { className: 'row' },
      el('button', { className: 'btn pri', type: 'button', onclick: () => share(text, s.name) }, 'Share'),
      el('a', { className: 'btn', href: gmapsLL(s.lat, s.lon), target: '_blank', rel: 'noopener' }, 'Open in Maps')),
    can.write() ? el('div', { className: 'row' }, isLoc(s) ? null : toggleDone, el('button', { className: 'btn', type: 'button', onclick: () => { closeSheet(); openForm(s, false); } }, 'Edit or move'), del) : null,
    tl);
  tl.append(timelineSection(s)); // after showSheet, which clears the previous sheet's listener
  focus(s.lat, s.lon);
}
function woSection(s) {
  const c = clockOf(s), now = Date.now(), box = el('div', { className: 'wo' });
  const pr = PRIORITY[prOf(s)];
  const lines = [];
  if (c) {
    const txt = s.done
      ? 'Fixed in ' + span(c.age) + (c.level === 'late' ? ', past the ' + span(c.p.fix) + ' target' : ', within the ' + span(c.p.fix) + ' target')
      : c.level === 'late' ? 'Overdue by ' + span(-c.left) + ' (target ' + span(c.p.fix) + ')' : span(c.left) + ' left to fix (target ' + span(c.p.fix) + ')';
    lines.push(el('div', { className: 'clk big ' + c.level }, txt));
    lines.push(el('p', { className: 'meta', style: 'margin:6px 0 0' }, pr.short + ' priority · ' + (s.done ? 'was open ' : 'open ') + span(c.age) + (s.reportedAt ? ', since a resident reported it' : ', since it was added')));
  } else lines.push(el('p', { className: 'meta', style: 'margin:0' }, 'Info only, no deadline.'));
  if (s.assignee) lines.push(el('p', { className: 'meta', style: 'margin:4px 0 0' }, 'Assigned to ' + s.assigneeName + ' · ' + span(now - s.assignedAt) + ' ago' + (s.assignedByName && s.assignedByName !== s.assigneeName ? ' by ' + s.assignedByName : '')));
  else if (c && !s.done) lines.push(el('p', { className: 'meta' + (c.respLate ? ' latetxt' : ''), style: 'margin:4px 0 0' }, 'Not assigned yet' + (c.respLate ? ', past the ' + span(c.p.respond) + ' response target' : ' · assign within ' + span(c.p.respond))));
  if (!s.done && s.stage === 'progress') lines.push(el('p', { className: 'meta', style: 'margin:4px 0 0' }, 'In progress' + (s.startedAt ? ' since ' + when(s.startedAt) : '')));
  if (!s.done && s.stage === 'waiting') lines.push(el('p', { className: 'waitline' }, 'Waiting on ' + (s.waitReason || 'something').toLowerCase()));
  fill(box, el('h3', { style: 'margin-top:14px' }, 'Work order'), lines);
  if (!can.write() || s.done) return box;
  // Controls: assign (managers pick anyone; maintenance can take it), stage, priority.
  const ctl = el('div', { className: 'row', style: 'margin-top:10px' });
  const writers = [...directory.entries()].filter(([, d]) => ['maintenance', 'manager', 'admin'].includes(d.role)).sort((a, b) => a[1].name.localeCompare(b[1].name));
  const assignTo = (uid) => {
    if (!uid) { updateWO(s.id, { assignee: null, assigneeName: null, assignedAt: null, assignedByName: null, stage: null }, 'Unassigned'); toast('Unassigned.'); return; }
    const name = uid === me.uid ? me.name : (directory.get(uid) || {}).name || 'someone';
    updateWO(s.id, { assignee: uid, assigneeName: name, assignedAt: Date.now(), assignedByName: me.name, stage: 'assigned', waitReason: null }, 'Assigned to ' + name);
    toast('Assigned to ' + name + '.');
  };
  if (can.lead()) {
    const opts = writers.some(([u]) => u === me.uid) ? writers : [[me.uid, { name: me.name }], ...writers];
    const sel = el('select', { 'aria-label': 'Assign to', style: 'flex:1 1 160px' }, el('option', { value: '' }, s.assignee ? 'Unassign' : 'Assign to…'),
      opts.map(([u, d]) => el('option', { value: u, selected: u === s.assignee }, d.name + (u === me.uid ? ' (me)' : ''))));
    sel.addEventListener('change', () => { if (sel.value !== (s.assignee || '')) assignTo(sel.value); });
    ctl.append(sel);
  } else if (s.assignee !== me.uid) ctl.append(el('button', { className: 'btn', type: 'button', onclick: () => assignTo(me.uid) }, s.assignee ? 'Take it over' : 'Take it'));
  else ctl.append(el('button', { className: 'btn', type: 'button', onclick: () => assignTo(null) }, 'Unassign me'));
  if (s.assignee && s.stage !== 'progress') ctl.append(el('button', { className: 'btn ok', type: 'button', onclick: () => { updateWO(s.id, { stage: 'progress', startedAt: s.startedAt || Date.now(), waitReason: null }, s.stage === 'waiting' ? 'Resumed work' : 'Started work'); toast(s.stage === 'waiting' ? 'Back in progress.' : 'Started.'); } }, s.stage === 'waiting' ? 'Resume' : 'Start work'));
  const waitBox = el('div', {});
  if (s.stage !== 'waiting') ctl.append(el('button', { className: 'btn', type: 'button', onclick: () => {
    const reason = el('select', { id: 'w-reason' }, WAIT_REASONS.map((r) => el('option', { value: r }, r)));
    const detail = el('input', { type: 'text', id: 'w-detail', maxLength: 80, placeholder: 'Optional detail, e.g. pump motor ordered, ETA Friday' });
    fill(waitBox, el('div', { className: 'nearby' }, el('label', { htmlFor: 'w-reason', style: 'margin-top:0' }, 'Waiting on'), reason,
      el('label', { htmlFor: 'w-detail' }, 'Detail'), detail,
      el('div', { className: 'row' }, el('button', { className: 'btn', type: 'button', onclick: () => fill(waitBox) }, 'Cancel'),
        el('button', { className: 'btn pri', type: 'button', onclick: () => {
          const why = reason.value + (detail.value.trim() ? ': ' + detail.value.trim() : '');
          updateWO(s.id, { stage: 'waiting', waitReason: why.slice(0, 120) }, 'Waiting on ' + why.toLowerCase()); toast('Marked waiting.');
        } }, 'Save'))));
    reason.focus();
  } }, 'Waiting on…'));
  box.append(ctl, waitBox);
  return box;
}
function timelineSection(s) {
  const ul = el('ul', { className: 'timeline' }, el('li', { className: 'empty' }, 'Loading…'));
  const base = [{ kind: 'created', text: 'Added', byName: s.byName, at: s.at, synth: true }];
  msgUnsub = onSnapshot(query(collection(fs, 'spots', s.id, 'log'), orderBy('at')), (snap) => {
    const log = snap.docs.map((d) => d.data());
    const rows = (log.some((x) => x.kind === 'created') ? [] : base).concat(log);
    if (s.done && !log.some((x) => x.kind === 'done')) rows.push({ kind: 'done', text: 'Marked done', byName: s.doneByName, at: s.doneAt || s.updated, synth: true });
    fill(ul, rows.map((x) => el('li', { className: 'tl-' + x.kind + (x.role === 'board' ? ' tl-board' : '') },
      el('time', {}, (x.byName || '') + (x.role === 'board' ? ' (board)' : '') + ' · ' + when(x.at)),
      el('p', {}, x.text))));
  }, () => fill(ul, base.map((x) => el('li', {}, el('time', {}, (x.byName || '') + ' · ' + when(x.at)), el('p', {}, x.text)))));
  const canPost = can.write() || can.board();
  const box = el('div', {}, el('h3', {}, 'Timeline'), ul);
  if (canPost) {
    const ta = el('textarea', { id: 'c-text', maxLength: 500, style: 'min-height:64px', placeholder: can.board() ? 'Ask a question or give direction…' : 'Add an update: what you did, what is next…' });
    const post = (text) => { if (!text) { ta.focus(); return; } logWO(s.id, 'comment', text); ta.value = ''; toast('Posted.'); };
    const boardAsk = can.board() && !s.done && s.stage === 'waiting' && /board/i.test(s.waitReason || '');
    box.append(...[el('label', { htmlFor: 'c-text', className: 'sr' }, 'Update'), ta,
      boardAsk ? el('div', { className: 'row', style: 'margin-top:8px' },
        ['Approved, go ahead', 'Not approved', 'Need more info'].map((t) => el('button', { className: 'btn', type: 'button', onclick: () => post('Board: ' + t) }, t))) : null,
      el('div', { className: 'row', style: 'margin-top:8px' }, el('button', { className: 'btn pri', type: 'button', onclick: () => post(ta.value.trim()) }, can.board() ? 'Post to the timeline' : 'Post update'))].filter(Boolean));
  }
  return box;
}

function clockChip(x) {
  const c = clockOf(x); if (!c) return null;
  const t = x.done ? 'fixed in ' + span(c.age) : c.level === 'late' ? span(-c.left) + ' late' : span(c.left) + ' left';
  return el('span', { className: 'clk ' + c.level }, t);
}
function openList(initial) {
  let filter = initial || 'open';
  const F = { open: 'Open', mine: 'Mine', late: 'Late', done: 'Done' };
  const keys = can.write() ? ['open', 'mine', 'late', 'done'] : ['open', 'late', 'done'];
  const q = el('input', { type: 'search', placeholder: 'Search spots, names or scan tags', 'aria-label': 'Search spots or scan tags' });
  const ul = el('ul', { className: 'list' });
  const segs = keys.map((f) => el('button', { className: 'btn', type: 'button', 'aria-pressed': String(f === filter), onclick: () => { filter = f; segs.forEach((b, i) => b.setAttribute('aria-pressed', String(keys[i] === f))); draw(); } }, F[f]));
  const rank = (x) => { const c = clockOf(x); return c ? (c.level === 'late' ? 0 : c.level === 'soon' ? 1 : 2) + (prOf(x) === 'urgent' ? -0.5 : 0) : 3; };
  const draw = () => {
    const t = q.value.trim().toLowerCase();
    // Irrigation control locations stay off the work lists; a search still finds them.
    const pass = (x) => isLoc(x) ? !!t : filter === 'done' ? x.done : x.done ? false
      : filter === 'mine' ? x.assignee === me.uid : filter === 'late' ? (clockOf(x) || {}).level === 'late' : true;
    let rows = [...spots.values()].filter((x) => pass(x) && (!t || [x.name, x.note, x.byName, x.updatedByName, x.assigneeName].join(' ').toLowerCase().includes(t)));
    rows = filter === 'done' ? rows.sort((a, b) => (b.doneAt || b.updated) - (a.doneAt || a.updated)) : rows.sort((a, b) => rank(a) - rank(b) || (b.updated || b.at) - (a.updated || a.at));
    fill(ul, rows.map((x) => el('li', {}, el('button', { type: 'button', onclick: () => openDetail(x.id) },
      el('span', { className: 'dot', style: '--c:' + (x.done ? '#7A8088' : (CATS[x.cat] || CATS.note).c) }),
      el('span', { className: 'nm' }, x.name + (x.done ? ' (done)' : ''), prOf(x) === 'urgent' && !x.done ? el('span', { className: 'badge red' }, 'Urgent') : null),
      el('span', { className: 'sub' }, where(x.lat, x.lon)),
      el('span', { className: 'sub' }, clockChip(x), clockOf(x) ? ' ' : null,
        x.done ? (x.doneByName ? 'Done by ' + x.doneByName : 'Done') : x.assignee ? (x.stage === 'waiting' ? 'Waiting · ' : x.stage === 'progress' ? 'In progress · ' : '') + x.assigneeName : clockOf(x) ? 'Unassigned' : (x.byName || ''),
        ((x.photos || []).length ? ' · 📷 ' + x.photos.length : ''))))));
    if (t && TAGS.length) for (const tg of TAGS.filter((x) => String(x.n) === t || (x.addr + ' ' + x.sec + ' ' + x.obj).toLowerCase().includes(t)))
      ul.append(el('li', {}, el('button', { type: 'button', onclick: () => openTag(tg.n) },
        el('span', { className: 'dot', style: '--c:#1F3A5F' }),
        el('span', { className: 'nm' }, 'Scan tag ' + tg.n + ' · ' + tg.addr),
        el('span', { className: 'sub' }, tg.obj + ' · ' + tg.sec + ' · grid ' + grid(tg.lat, tg.lon)))));
    if (t && METERS.length) for (const m of METERS.filter((x) => ('irrigation meter ' + x.addr + ' ' + x.sec + ' ' + x.obj).toLowerCase().includes(t)))
      ul.append(el('li', {}, el('button', { type: 'button', onclick: () => openMeter(m.n) },
        el('span', { className: 'dot', style: '--c:#1971C2' }),
        el('span', { className: 'nm' }, 'Irrigation meter · ' + m.addr),
        el('span', { className: 'sub' }, m.sec + ' · grid ' + grid(m.lat, m.lon)))));
    if (!ul.children.length) fill(ul, el('li', { className: 'empty' }, t ? 'Nothing matches that search.' : { done: 'No finished spots yet.', mine: 'Nothing assigned to you right now.', late: 'Nothing is overdue. Nice.', open: can.write() ? 'No open spots. Tap Add spot, then tap the map.' : 'No open spots.' }[filter]));
  };
  q.addEventListener('input', draw);
  const open = [...spots.values()].filter((x) => !x.done && !isLoc(x)), late = open.filter((x) => (clockOf(x) || {}).level === 'late').length;
  const mine = open.filter((x) => x.assignee === me.uid).length;
  showSheet('list', closeBtn(), el('h2', {}, 'Spots & work orders'),
    el('p', { className: 'meta' }, open.length + ' open' + (late ? ' · ' + late + ' overdue' : '') + (can.write() && mine ? ' · ' + mine + ' assigned to you' : ''), el('br'),
      can.write() ? 'Tap a section on the map to add notes for it.' : 'Tap any spot for its progress and timeline.'),
    el('div', { className: 'row', style: 'margin-top:0' },
      el('button', { className: 'btn', type: 'button', onclick: openDash }, 'Dashboard'),
      can.write() ? el('button', { className: 'btn', type: 'button', onclick: () => openReport() }, 'Daily report') : null),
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


// ---------- daily report ----------
// A plain checklist for the manager: hours on the clock, what got finished, what was found, and section notes.
const DAY = 86400000;
const dayStart = (t) => { const x = new Date(t); x.setHours(0, 0, 0, 0); return x.getTime(); };
const timeOf = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const dur = (ms) => { const m = Math.max(0, Math.round(ms / 60000)); return Math.floor(m / 60) + 'h ' + String(m % 60).padStart(2, '0') + 'm'; };
const isoDay = (t) => { const d = new Date(t); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
function place(lat, lon) {
  const lm = LANDMARKS.map((m) => ({ m, d: dist(lat, lon, m.lat, m.lon) })).sort((a, b) => a.d - b.d)[0];
  if (lm && lm.d < 60) return lm.m.name;
  const n = nearest(lat, lon); return n.name + (n.sec ? ', ' + n.sec : '');
}
function people() {
  const m = new Map(), add = (uid, name) => { if (uid && name && !m.has(uid)) m.set(uid, name); };
  if (me) add(me.uid, me.name);
  for (const c of crew.values()) add(c.id, c.name);
  for (const x of spots.values()) { add(x.by, x.byName); add(x.doneBy, x.doneByName); add(x.updatedBy, x.updatedByName); }
  for (const n of secNotes.values()) add(n.by, n.byName);
  return [...m].map(([uid, name]) => ({ uid, name })).sort((a, b) => a.name.localeCompare(b.name));
}
async function shiftsFor(uid, t0, t1) {
  try {
    const q = can.lead()
      ? query(collection(fs, 'shifts'), fsWhere('start', '>=', t0 - DAY), fsWhere('start', '<', t1))
      : query(collection(fs, 'shifts'), fsWhere('uid', '==', uid));
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }))
      .filter((x) => (!uid || x.uid === uid) && x.start < t1 && (x.end == null || x.end > t0)).sort((a, b) => a.start - b.start);
  } catch { return null; }
}
function buildReport(person, t0, shifts) {
  const t1 = t0 + DAY, inDay = (t) => t >= t0 && t < t1;
  const { uid, name } = person;
  const short = (t, max) => { t = String(t || '').split(/\n+/).map((x) => x.trim()).filter(Boolean).join(' · ').replace(/\s+/g, ' '); return t.length > max ? t.slice(0, max - 1) + '…' : t; };
  const done = [...spots.values()].filter((x) => x.done && x.doneAt && inDay(x.doneAt) && (x.doneBy ? x.doneBy === uid : x.doneByName === name)).sort((a, b) => a.doneAt - b.doneAt);
  const doneIds = new Set(done.map((x) => x.id));
  const found = [...spots.values()].filter((x) => inDay(x.at) && x.by === uid && !doneIds.has(x.id) && !isLoc(x)).sort((a, b) => a.at - b.at);
  const notes = [...secNotes.values()].filter((n) => inDay(n.at) && n.by === uid).sort((a, b) => a.at - b.at);
  const date = new Date(t0).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  const L = ['CANYON SPRINGS · DAILY REPORT', name, date, ''];
  if (shifts && shifts.length) {
    let total = 0;
    for (const sh of shifts) {
      const end = sh.end == null ? null : sh.end; total += (end || Date.now()) - sh.start;
      L.push('Clocked in ' + timeOf(sh.start) + (dayStart(sh.start) !== t0 ? ' (' + new Date(sh.start).toLocaleDateString([], { month: 'short', day: 'numeric' }) + ')' : '')
        + ' · ' + (end == null ? 'still clocked in' : 'out ' + timeOf(end) + (sh.manualEnd ? ' (entered later)' : '')));
    }
    L.push('Time on the clock: ' + dur(total));
  } else if (shifts) L.push('No clock-in recorded');
  L.push(done.length + ' completed · ' + found.length + ' reported · ' + notes.length + (notes.length === 1 ? ' section note' : ' section notes'), '');
  L.push('COMPLETED (' + done.length + ')');
  if (!done.length) L.push('   None');
  for (const x of done) { L.push('✅ ' + x.name + ' — ' + place(x.lat, x.lon) + ' · ' + timeOf(x.doneAt)); if (x.note) L.push('      ' + short(x.note, 140)); }
  L.push('', 'REPORTED (' + found.length + ')');
  if (!found.length) L.push('   None');
  for (const x of found) {
    L.push((x.done ? '✅ ' : '⬜ ') + x.name + ' — ' + place(x.lat, x.lon) + ' · ' + timeOf(x.at) + (x.done ? ' (fixed later by ' + (x.doneByName || 'someone') + ')' : ' (still open)'));
    if (x.note) L.push('      ' + short(x.note, 140));
  }
  L.push('', 'SECTION NOTES (' + notes.length + ')');
  if (!notes.length) L.push('   None');
  for (const n of notes) L.push('• ' + n.sec + ', ' + timeOf(n.at) + ': ' + short(n.text, 400));
  L.push('', 'Sent from the Canyon Springs Field Map');
  const subject = 'Daily report: ' + name + ', ' + new Date(t0).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
  return { text: L.join('\n'), subject };
}
function openReport(personUid, dayT) {
  clearSelection(); render();
  const ppl = can.lead() ? people() : [{ uid: me.uid, name: me.name }];
  let person = ppl.find((p) => p.uid === (personUid || me.uid)) || ppl[0];
  const dateIn = el('input', { type: 'date', id: 'r-date', value: isoDay(dayT || Date.now()), max: isoDay(Date.now()) });
  const who = ppl.length > 1 ? el('select', { id: 'r-who' }, ppl.map((p) => el('option', { value: p.uid, selected: p.uid === person.uid }, p.name))) : null;
  const box = el('div', { className: 'report', 'aria-live': 'polite' }, 'Building the report…');
  let saved = ''; try { saved = localStorage.getItem('cs-report-to') || ''; } catch { }
  const toIn = el('input', { type: 'email', id: 'r-to', value: saved, placeholder: 'manager@example.com', autocomplete: 'email', multiple: true });
  let cur = { text: '', subject: '' }, n = 0;
  const build = async () => {
    const my = ++n;
    const [y, m, d] = dateIn.value.split('-').map(Number); if (!y) return;
    const t0 = new Date(y, m - 1, d).getTime();
    if (who) person = ppl.find((p) => p.uid === who.value) || person;
    box.textContent = 'Building the report…';
    const sh = await shiftsFor(person.uid, t0, t0 + DAY);
    if (my !== n) return;
    cur = buildReport(person, t0, sh); box.textContent = cur.text;
  };
  dateIn.addEventListener('change', build); if (who) who.addEventListener('change', build);
  const send = el('button', { className: 'btn pri', type: 'button', onclick: () => {
    const to = toIn.value.trim(); try { localStorage.setItem('cs-report-to', to); } catch { }
    location.href = 'mailto:' + encodeURI(to) + '?subject=' + encodeURIComponent(cur.subject) + '&body=' + encodeURIComponent(cur.text);
  } }, 'Email it');
  showSheet('report', closeBtn(), el('h2', {}, 'Daily report'),
    el('p', { className: 'meta' }, 'A checklist of what got done. No photos or links, just the list.'),
    who ? [el('label', { htmlFor: 'r-who' }, 'Person'), who] : null,
    el('label', { htmlFor: 'r-date' }, 'Day'), dateIn, box,
    el('label', { htmlFor: 'r-to' }, 'Send to'), toIn,
    el('p', { className: 'meta', style: 'margin:4px 0 0' }, 'Saved on this phone for next time. Separate more than one with commas.'),
    el('div', { className: 'row' }, send,
      el('button', { className: 'btn', type: 'button', onclick: () => share(cur.text, cur.subject) }, 'Share'),
      el('button', { className: 'btn', type: 'button', onclick: () => copy(cur.text) }, 'Copy')));
  build();
}

// ---------- clock in / out and crew locations ----------
// While someone is clocked in and has the app open, their position is sent to crew/{uid} for managers.
// Clocking out clears it. Browsers can't read GPS with the app closed or the screen off.
let shift = null, crew = new Map(), shiftWatch = null, lastFix = null, lastSent = null, locState = 'off';
const crewLayer = L.layerGroup().addTo(map);
const clockBtn = $('clockBtn');
function updateClock() {
  clockBtn.hidden = !can.write();
  if (shift) { clockBtn.classList.add('on'); clockBtn.textContent = 'On shift · ' + dur(Date.now() - shift.start); clockBtn.setAttribute('aria-label', 'On shift for ' + dur(Date.now() - shift.start) + '. Open shift'); }
  else { clockBtn.classList.remove('on'); clockBtn.textContent = 'Clock in'; clockBtn.removeAttribute('aria-label'); }
  drawCrew();
  if (sheet.dataset.view === 'shift' && openShift.redraw) openShift.redraw();
}
setInterval(updateClock, 30000);
function sendFix(force) {
  if (!shift || !lastFix) return;
  const now = Date.now();
  const moved = !lastSent || dist(lastFix.lat, lastFix.lon, lastSent.lat, lastSent.lon) > 25;
  if (!force && lastSent && !(now - lastSent.t > 120000 || (moved && now - lastSent.t > 30000))) return;
  lastSent = { lat: lastFix.lat, lon: lastFix.lon, t: now };
  updateDoc(doc(fs, 'crew', me.uid), { lat: lastFix.lat, lon: lastFix.lon, acc: Math.round(lastFix.acc), at: now, srv: serverTimestamp() }).catch(() => { });
}
function startShiftTracking() {
  if (shiftWatch != null || !navigator.geolocation) { if (!navigator.geolocation) locState = 'none'; return; }
  locState = 'waiting';
  shiftWatch = navigator.geolocation.watchPosition((p) => {
    lastFix = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy, t: Date.now() };
    const first = locState !== 'on'; locState = 'on'; sendFix(first);
    if (first && sheet.dataset.view === 'shift' && openShift.redraw) openShift.redraw();
  }, (e) => {
    if (e.code === 1) { locState = 'blocked'; toast("Location is blocked, so managers can't see where you are. Allow it in your phone settings."); stopShiftTracking(true); }
  }, { enableHighAccuracy: true, maximumAge: 15000, timeout: 30000 });
}
function stopShiftTracking(keepState) {
  if (shiftWatch != null) navigator.geolocation.clearWatch(shiftWatch);
  shiftWatch = null; lastSent = null; if (!keepState) locState = 'off';
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && shift) { startShiftTracking(); sendFix(true); } });
function noticeSeen() { try { return localStorage.getItem('cs-loc-notice') === '1'; } catch { return false; } }
function clockIn() {
  try { localStorage.setItem('cs-loc-notice', '1'); } catch { }
  const id = rid('w'), now = Date.now();
  shift = { id, start: now };
  setDoc(doc(fs, 'shifts', id), { uid: me.uid, name: me.name, start: now, end: null, srvStart: serverTimestamp(), srvEnd: null, manualEnd: false }).catch((e) => toast(errText(e)));
  setDoc(doc(fs, 'crew', me.uid), { name: me.name, onShift: true, shiftId: id, shiftStart: now, lat: null, lon: null, acc: null, at: null, srv: serverTimestamp() }).catch((e) => toast(errText(e)));
  startShiftTracking();
  logActivity('clocked in', 'shift', id, timeOf(now));
  updateClock(); toast('Clocked in at ' + timeOf(now) + '.');
}
function clockOut(endAt, manual) {
  const sh = shift; if (!sh) return;
  const end = endAt || Date.now();
  updateDoc(doc(fs, 'shifts', sh.id), { end, srvEnd: serverTimestamp(), manualEnd: !!manual }).catch((e) => toast(errText(e)));
  logActivity('clocked out', 'shift', sh.id, dur(end - sh.start) + ' on the clock');
  setDoc(doc(fs, 'crew', me.uid), { name: me.name, onShift: false, shiftId: null, shiftStart: null, lat: null, lon: null, acc: null, at: null, srv: serverTimestamp() }).catch(() => { });
  shift = null; stopShiftTracking(); updateClock();
  return end - sh.start;
}
function openShift() {
  clearSelection(); render();
  const body = el('div', {});
  const redraw = () => {
    if (!shift) {
      fill(body,
        el('h2', {}, 'Clock in'),
        el('div', { className: 'note' }, 'While you are clocked in and this app is open, your location is shared with managers so they can see where the crew is working. It stops when you clock out. Your clock-in and clock-out times go on your daily report.'),
        el('div', { className: 'row' }, el('button', { className: 'btn ok', type: 'button', onclick: () => { clockIn(); openShift(); } }, 'Clock in now')));
      return;
    }
    const age = Date.now() - shift.start, old = age > 14 * 3600000;
    const loc = { on: 'Your location is shared with managers while this app is open.', waiting: 'Finding your location…', blocked: "Location is blocked on this phone, so managers can't see where you are. Allow it in your phone settings for this app.", none: "This phone can't share its location.", off: 'Location sharing is starting…' }[locState];
    const endIn = old ? el('input', { type: 'datetime-local', id: 's-end', value: isoDay(shift.start + 8 * 3600000) + 'T' + new Date(shift.start + 8 * 3600000).toTimeString().slice(0, 5) }) : null;
    fill(body,
      el('span', { className: 'chip', style: '--c:#2B8A3E' }, el('b'), 'On shift'),
      el('h2', {}, dur(age) + ' on the clock'),
      el('p', { className: 'meta' }, 'Clocked in ' + new Date(shift.start).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })),
      el('div', { className: 'note' }, loc),
      old ? [el('p', { className: 'meta', style: 'margin-top:14px' }, "You're still clocked in from " + new Date(shift.start).toLocaleDateString([], { weekday: 'long' }) + '. Enter when you actually left. Your manager sees that it was entered later.'),
        el('label', { htmlFor: 's-end' }, 'Clocked out at'), endIn] : null,
      el('div', { className: 'row' },
        el('button', { className: 'btn pri', type: 'button', onclick: () => {
          let end = null;
          if (endIn) { end = new Date(endIn.value).getTime(); if (!end || end <= shift.start || end > Date.now()) { toast('Pick a time after you clocked in and not in the future.'); return; } }
          const start = shift.start, worked = clockOut(end, !!endIn);
          toast('Clocked out. ' + dur(worked) + ' on the clock.');
          openReport(me.uid, start);
        } }, 'Clock out'),
        el('button', { className: 'btn', type: 'button', onclick: () => openReport() }, 'Daily report')));
  };
  openShift.redraw = redraw;
  showSheet('shift', closeBtn(), body); redraw();
}
clockBtn.addEventListener('click', () => {
  if (sheet.dataset.view === 'shift') { closeSheet(); return; }
  if (!shift && noticeSeen()) { clockIn(); return; }
  openShift();
});

const initials = (n) => String(n || '?').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('');
const ago = (t) => { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : dur(Date.now() - t) + ' ago'; };
function drawCrew() {
  crewLayer.clearLayers();
  if (!can.lead()) return;
  for (const c of crew.values()) {
    if (!c.onShift || c.lat == null) continue;
    const stale = Date.now() - (c.at || 0) > 10 * 60000;
    L.marker([c.lat, c.lon], { icon: L.divIcon({ className: '', html: '<div class="crewdot' + (stale ? ' stale' : '') + '">' + initials(c.name) + '</div>', iconSize: [32, 32], iconAnchor: [16, 16] }), title: c.name + ', seen ' + ago(c.at), keyboard: true, zIndexOffset: 1500 })
      .on('click', () => openCrewMember(c.id)).addTo(crewLayer);
  }
}
function openCrewMember(uid) {
  const c = crew.get(uid); if (!c) return;
  clearSelection(); render();
  showSheet('crewone', closeBtn(),
    el('span', { className: 'chip', style: '--c:' + (c.onShift ? '#2B8A3E' : '#7A8088') }, el('b'), c.onShift ? 'On shift' : 'Off shift'),
    el('h2', {}, c.name),
    c.onShift ? el('p', { className: 'meta' }, 'Clocked in ' + timeOf(c.shiftStart) + ' · ' + dur(Date.now() - c.shiftStart) + ' on the clock') : null,
    c.onShift && c.lat != null ? el('p', { className: 'meta' }, 'Last seen ' + ago(c.at) + ' · ' + place(c.lat, c.lon) + (c.acc ? ' (±' + c.acc + ' m)' : '')) : c.onShift ? el('p', { className: 'meta' }, "No location yet. Their app may be closed or location may be off.") : null,
    el('div', { className: 'row' },
      c.onShift && c.lat != null ? el('a', { className: 'btn', href: gmapsLL(c.lat, c.lon), target: '_blank', rel: 'noopener' }, 'Open in Maps') : null,
      el('button', { className: 'btn pri', type: 'button', onclick: () => openReport(uid) }, 'Daily report')));
  if (c.onShift && c.lat != null) focus(c.lat, c.lon);
}
async function openCrew() {
  clearSelection(); render();
  const now = [...crew.values()].filter((c) => c.onShift).sort((a, b) => a.name.localeCompare(b.name));
  const hours = el('ul', { className: 'nlist' }, el('li', { className: 'empty' }, 'Loading…'));
  showSheet('crew', closeBtn(), el('h2', {}, 'Crew & hours'),
    el('p', { className: 'meta' }, 'Locations show only while someone is clocked in with the app open.'),
    el('h3', {}, 'On shift now (' + now.length + ')'),
    now.length ? el('ul', { className: 'list' }, now.map((c) => el('li', {}, el('button', { type: 'button', onclick: () => openCrewMember(c.id) },
      el('span', { className: 'dot', style: '--c:' + (c.lat != null && Date.now() - c.at < 600000 ? '#2B8A3E' : '#7A8088') }),
      el('span', { className: 'nm' }, c.name),
      el('span', { className: 'sub' }, 'Since ' + timeOf(c.shiftStart) + ' · ' + (c.lat != null ? 'seen ' + ago(c.at) : 'no location yet')))))) : el('p', { className: 'empty' }, 'Nobody is clocked in.'),
    el('h3', {}, 'Today'), hours);
  const t0 = dayStart(Date.now()), list = await shiftsFor(null, t0, t0 + DAY);
  if (sheet.dataset.view !== 'crew') return;
  if (!list) { hours.replaceChildren(el('li', { className: 'empty' }, "Couldn't load today's hours.")); return; }
  const by = new Map();
  for (const sh of list) { if (!by.has(sh.uid)) by.set(sh.uid, { name: sh.name, items: [] }); by.get(sh.uid).items.push(sh); }
  hours.replaceChildren(...[...by].map(([uid, g]) => {
    const total = g.items.reduce((a, sh) => a + ((sh.end || Date.now()) - Math.max(sh.start, t0)), 0);
    return el('li', {}, el('time', {}, g.name + ' · ' + dur(total)),
      el('p', {}, g.items.map((sh) => timeOf(sh.start) + '–' + (sh.end ? timeOf(sh.end) + (sh.manualEnd ? ' (entered later)' : '') : 'now')).join(', ')),
      el('button', { className: 'btn', type: 'button', onclick: () => openReport(uid) }, 'Daily report'));
  }));
  if (!by.size) hours.replaceChildren(el('li', { className: 'empty' }, 'No one has clocked in today.'));
}


// ---------- resident reports ----------
// Residents drop a pin, pick a category and describe the problem. Staff see it in the Inbox and on the map,
// update its status, reply, or turn it into a crew spot. Residents only ever see their own reports, plus the
// category, date and "me too" count of open reports near a new one (reportPins), never names or contact info.
const RCATS = {
  trip: { label: 'Trip hazard or sidewalk', c: '#C92A2A' },
  lighting: { label: 'Lighting', c: '#E67700' },
  water: { label: 'Water leak or irrigation', c: '#1971C2' },
  landscape: { label: 'Landscaping or trees', c: '#2B8A3E' },
  amenity: { label: 'Pool, courts or playground', c: '#0B7285' },
  gate: { label: 'Gate or access', c: '#5F3DC4' },
  trash: { label: 'Trash or debris', c: '#795548' },
  other: { label: 'Something else', c: '#5E636B' }
};
const RSTATUS = {
  new: { staff: 'New', res: 'Sent', c: '#E8590C' },
  received: { staff: 'Received', res: 'Received', c: '#E67700' },
  scheduled: { staff: 'Scheduled', res: 'Scheduled', c: '#1971C2' },
  fixed: { staff: 'Fixed', res: 'Fixed', c: '#2B8A3E' },
  forwarded: { staff: 'Not ours, forwarded', res: 'Handled by someone else', c: '#5E636B' },
  closed: { staff: 'Closed', res: 'Closed', c: '#5E636B' }
};
const OPEN = ['new', 'received', 'scheduled'];
const FORWARD_TO = ['City of San Antonio 311', 'Bexar County', 'CPS Energy', 'SAWS', "Homeowner's own property"];
const rcat = (r) => RCATS[r.cat] || RCATS.other;
const clip = (t, max) => { t = String(t || '').split(/\n+/).map((x) => x.trim()).filter(Boolean).join(' · ').replace(/\s+/g, ' '); return t.length > max ? t.slice(0, max - 1) + '…' : t; };
let reports = new Map(), pins = new Map(), msgUnsub = null, selReport = null;
const rptLayer = L.layerGroup().addTo(map);
let seen = {}; try { seen = JSON.parse(localStorage.getItem('cs-seen') || '{}'); } catch { }
let metooDone = new Set(); try { metooDone = new Set(JSON.parse(localStorage.getItem('cs-metoo') || '[]')); } catch { }
function markSeen(id) { seen[id] = Date.now(); try { localStorage.setItem('cs-seen', JSON.stringify(seen)); } catch { } updateBadges(); }
// Staff: new reports, and open ones where the resident wrote back. Residents: their reports with news they haven't opened.
const needsStaff = (r) => r.status === 'new' || (OPEN.includes(r.status) && r.lastFrom === 'resident' && r.lastMsgAt > r.at);
const unreadRes = (r) => (r.updated || r.at) > (seen[r.id] || r.at);
function updateBadges() {
  if (can.read()) $('inboxCount').textContent = [...reports.values()].filter(needsStaff).length;
  if (can.resident() && !can.board()) $('myCount').textContent = [...reports.values()].filter(unreadRes).length || [...reports.values()].filter((r) => OPEN.includes(r.status)).length;
}
function rptIcon(r, color) {
  const sel = selReport === r.id;
  return L.divIcon({ className: '', iconSize: [30, 28], iconAnchor: [15, 24],
    html: '<svg class="rpt' + (sel ? ' sel' : '') + '" width="30" height="28" viewBox="0 0 30 28" aria-hidden="true"><path d="M15 2 L28 26 H2 Z" fill="' + color + '" stroke="#fff" stroke-width="2.5" stroke-linejoin="round"/><text x="15" y="22.5" text-anchor="middle" font-size="14" font-weight="800" fill="#fff" font-family="system-ui,sans-serif">!</text></svg>' });
}
function drawReports() {
  rptLayer.clearLayers();
  const recent = Date.now() - 14 * DAY;
  for (const r of reports.values()) {
    const open = OPEN.includes(r.status);
    if (can.view() ? !open : !(open || (r.updated || r.at) > recent)) continue;
    const color = !open ? RSTATUS[r.status].c : r.hazard ? '#C92A2A' : r.status === 'scheduled' ? '#1971C2' : '#E67700';
    L.marker([r.lat, r.lon], { icon: rptIcon(r, color), title: rcat(r).label + (r.hazard ? ', safety hazard' : ''), keyboard: true, zIndexOffset: r.hazard ? 1300 : 1200 })
      .on('click', () => { if (placing) placeAt(L.latLng(r.lat, r.lon)); else openReportDetail(r.id); }).addTo(rptLayer);
  }
}
function setReportStatus(r0, status, note, forwardTo, spotId) {
  const r = reports.get(r0.id) || r0, now = Date.now(), upd = { status, statusNote: note || '', forwardTo: forwardTo || '', updated: now, updatedByName: me.name };
  if (spotId) upd.spotId = spotId;
  const b = writeBatch(fs);
  b.update(doc(fs, 'reports', r.id), upd);
  b.update(doc(fs, 'reportPins', r.id), { status, open: OPEN.includes(status) });
  b.commit().catch((e) => toast(errText(e)));
  reports.set(r.id, { ...r, ...upd }); drawReports(); updateBadges();
  logActivity('marked ' + RSTATUS[status].staff.toLowerCase(), 'report', r.id, rcat(r).label + ': ' + clip(r.text, 80));
}
async function sendMessage(r, text) {
  if (preview) throw { code: 'preview' };
  const now = Date.now(), staff = can.read(), b = writeBatch(fs);
  b.set(doc(fs, 'reports', r.id, 'messages', rid('m')), { uid: me.uid, name: me.name, from: staff ? 'staff' : 'resident', text, at: now, srv: serverTimestamp() });
  b.update(doc(fs, 'reports', r.id), staff ? { lastFrom: 'staff', lastMsgAt: now, updated: now, updatedByName: me.name } : { lastFrom: 'resident', lastMsgAt: now, updated: now });
  if (staff) logActivity('replied to', 'report', r.id, rcat(r).label + ': ' + clip(text, 80));
  await b.commit();
  if (!staff) markSeen(r.id);
}
async function meToo(pinId, btn) {
  if (previewBlocked() || metooDone.has(pinId)) return;
  btn.disabled = true;
  try {
    const b = writeBatch(fs);
    b.set(doc(fs, 'reportPins', pinId, 'metoo', me.uid), { at: Date.now() });
    b.update(doc(fs, 'reportPins', pinId), { count: increment(1) });
    await b.commit();
    metooDone.add(pinId); try { localStorage.setItem('cs-metoo', JSON.stringify([...metooDone])); } catch { }
    btn.textContent = 'Added ✓'; toast('Thanks. Management sees that more people noticed this.');
  } catch (e) {
    metooDone.add(pinId); btn.textContent = 'Added ✓';
    if (!String(e && e.code).includes('permission')) { btn.disabled = false; btn.textContent = 'Me too'; metooDone.delete(pinId); toast(errText(e)); }
  }
}
async function submitReport(d, files) {
  if (preview) throw { code: 'preview' };
  if (!navigator.onLine) throw { code: 'offline' };
  const limRef = doc(fs, 'limits', me.uid), lim = await getDoc(limRef), L0 = lim.exists() ? lim.data() : null, now = Date.now();
  let count = 1;
  if (L0 && L0.last) {
    const last = typeof L0.last === 'number' ? L0.last : L0.last.toMillis();
    if (now - last < 10 * 60000) throw { code: 'limit-wait', mins: Math.ceil((10 * 60000 - (now - last)) / 60000) };
    if (new Date(last).toISOString().slice(0, 10) === new Date(now).toISOString().slice(0, 10)) {
      if (L0.count >= 5) throw { code: 'limit-day' };
      count = L0.count + 1;
    }
  }
  const id = rid('r'), b = writeBatch(fs);
  b.set(limRef, { last: serverTimestamp(), count });
  b.set(doc(fs, 'reports', id), { uid: me.uid, name: me.name, cat: d.cat, hazard: d.hazard, text: d.text, lat: d.lat, lon: d.lon, photos: [],
    status: 'new', statusNote: '', forwardTo: '', at: now, srv: serverTimestamp(), updated: now, updatedByName: '', spotId: null, lastFrom: 'resident', lastMsgAt: now });
  b.set(doc(fs, 'reportPins', id), { cat: d.cat, hazard: d.hazard, lat: d.lat, lon: d.lon, status: 'new', open: true, at: now, count: 1 });
  await b.commit();
  markSeen(id);
  if (files.length) uploadPhotos(id, files, 'reports');
  return id;
}
function openReportForm(lat, lon) {
  clearSelection(); render();
  const pos = { lat, lon };
  temp = L.marker([lat, lon], { icon: rptIcon({ id: '' }, '#E8590C'), draggable: true, autoPan: true }).addTo(map);
  const whereLine = el('p', { className: 'meta' }, where(lat, lon));
  const near = el('div', {});
  const drawNear = () => {
    const list = [...pins.values()].filter((p) => p.open && dist(pos.lat, pos.lon, p.lat, p.lon) < 90).sort((a, b) => dist(pos.lat, pos.lon, a.lat, a.lon) - dist(pos.lat, pos.lon, b.lat, b.lon)).slice(0, 4);
    fill(near, list.length ? el('div', { className: 'nearby' },
      el('b', {}, 'Already reported near here'),
      el('p', { className: 'meta', style: 'margin:2px 0 6px' }, 'If one of these is your problem, tap Me too instead of sending a new report.'),
      list.map((p) => {
        const mine = (reports.get(p.id) || {}).uid === me.uid;
        const btn = el('button', { className: 'btn', type: 'button', disabled: mine || metooDone.has(p.id), onclick: () => meToo(p.id, btn) }, mine ? 'Yours' : metooDone.has(p.id) ? 'Added ✓' : 'Me too');
        return el('div', { className: 'nearrow' }, el('div', {}, el('span', { className: 'nm' }, (RCATS[p.cat] || RCATS.other).label + (p.hazard ? ' · hazard' : '')),
          el('span', { className: 'sub' }, RSTATUS[p.status].res + ' · ' + when(p.at) + (p.count > 1 ? ' · ' + p.count + ' people' : ''))), btn);
      })) : null);
  };
  temp.on('drag', (e) => { const q = e.target.getLatLng(); pos.lat = q.lat; pos.lon = q.lng; whereLine.textContent = where(q.lat, q.lng); drawNear(); });
  const cat = el('select', { id: 'r-cat' }, el('option', { value: '' }, 'Choose one'), Object.entries(RCATS).map(([k, v]) => el('option', { value: k }, v.label)));
  const hazard = el('input', { type: 'checkbox', id: 'r-haz' });
  const text = el('textarea', { id: 'r-text', maxLength: 1000, placeholder: 'What is it, and exactly where? e.g. Deep hole in the grass behind the mailboxes, hard to see.' });
  const picked = el('p', { className: 'meta', style: 'margin:6px 0 0' });
  const photosIn = el('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true, onchange: () => {
    const n = Math.min(3, photosIn.files.length); picked.textContent = n ? n + (n > 1 ? ' photos' : ' photo') + ' will upload when you send.' + (photosIn.files.length > 3 ? ' (Up to 3.)' : '') : '';
  } });
  const err = el('p', { className: 'err', role: 'alert' });
  const send = el('button', { className: 'btn acc', type: 'submit' }, 'Send report');
  const form = el('form', { onsubmit: async (ev) => {
    ev.preventDefault(); err.textContent = '';
    if (!cat.value) { cat.focus(); err.textContent = 'Pick the kind of problem.'; return; }
    const t = text.value.trim(); if (t.length < 5) { text.focus(); err.textContent = 'Describe the problem in a few words.'; return; }
    send.disabled = true; send.textContent = 'Sending…';
    try {
      const id = await submitReport({ cat: cat.value, hazard: hazard.checked, text: t, lat: pos.lat, lon: pos.lon }, [...photosIn.files].slice(0, 3));
      closeSheet(); openReportDetail(id); toast('Report sent. Management will see it right away.');
    } catch (e) {
      const c = (e && e.code) || '';
      err.textContent = c === 'preview' ? 'Preview only: reports are not sent while you preview.' : c === 'offline' ? 'You need signal to send a report.'
        : c === 'limit-wait' ? 'You can send one report every 10 minutes. Try again in ' + e.mins + (e.mins > 1 ? ' minutes.' : ' minute.')
        : c === 'limit-day' ? "You've sent 5 reports today, the daily limit. For an emergency, call the guardhouse or 911."
        : c.includes('permission') ? 'That report was not accepted. You may have hit the limit of one report every 10 minutes or 5 a day.'
        : 'Could not send. Check your signal and try again.';
      send.disabled = false; send.textContent = 'Send report';
    }
  } },
    near,
    el('label', { htmlFor: 'r-cat' }, 'What kind of problem?'), cat,
    el('label', { className: 'check', htmlFor: 'r-haz' }, hazard, 'Safety hazard: someone could get hurt'),
    el('label', { htmlFor: 'r-text' }, 'Describe it'), text,
    el('div', { className: 'row', style: 'margin-top:8px' }, el('button', { className: 'btn', type: 'button', onclick: () => photosIn.click() },
      el('span', { 'aria-hidden': 'true' }, '📷'), 'Add photos')), photosIn, picked,
    err,
    el('div', { className: 'row' }, el('button', { className: 'btn', type: 'button', onclick: closeSheet }, 'Cancel'), send),
    el('p', { className: 'fine' }, 'For emergencies, call 911. Management sees your name with the report; only management sees your email and address.'));
  showSheet('rform', closeBtn(), el('h2', {}, 'Report a problem'), whereLine,
    el('p', { className: 'meta', style: 'margin-top:-6px' }, 'Drag the pin to the exact spot.'), form);
  drawNear(); focus(lat, lon);
}
function statusSteps(r) {
  if (r.status === 'forwarded' || r.status === 'closed') return null;
  const steps = ['new', 'received', 'scheduled', 'fixed'], at = steps.indexOf(r.status);
  return el('ol', { className: 'steps4' }, steps.map((k, i) => el('li', { className: i <= at ? 'on' : '' }, RSTATUS[k].res)));
}
function openReportDetail(id) {
  const r0 = reports.get(id); if (!r0) return;
  clearSelection(); selReport = id; drawReports(); render();
  const staff = can.read(), board = can.board() && !staff;
  if (staff && can.write() && r0.status === 'new') setReportStatus(r0, 'received', '', '');
  if (!staff && !board) markSeen(id);
  const top = el('div', {}), actions = el('div', {}), contact = el('div', {});
  const thread = el('ul', { className: 'thread' }, el('li', { className: 'empty' }, 'Loading messages…'));
  const redraw = () => {
    const r = reports.get(id); if (!r) return;
    const st = RSTATUS[r.status];
    const resolvedNote = r.status === 'forwarded' ? [(staff ? 'Forwarded to ' : 'This is handled by ') + (r.forwardTo || 'someone else') + '.', r.statusNote ? el('br') : null, r.statusNote || null]
      : r.statusNote ? r.statusNote : null;
    const pin = pins.get(id);
    fill(top,
      el('span', { className: 'chip', style: '--c:' + st.c }, el('b'), staff || board ? st.staff : st.res),
      r.hazard ? el('span', { className: 'badge red', style: 'margin-left:6px' }, 'Safety hazard') : null,
      el('h2', {}, rcat(r).label),
      el('p', { className: 'meta' }, where(r.lat, r.lon)),
      staff || board ? null : statusSteps(r),
      resolvedNote ? el('div', { className: 'note statusnote' }, resolvedNote) : null,
      el('div', { className: 'note' }, r.text),
      el('p', { className: 'who' }, (staff ? 'Reported by ' + r.name : board ? 'Reported by a resident' : 'You reported this') + ' · ' + when(r.at),
        pin && pin.count > 1 ? [el('br'), (pin.count - 1) + (pin.count === 2 ? ' neighbor also said ' : ' neighbors also said ') + '"me too"'] : null,
        (staff || board) && r.updatedByName ? [el('br'), 'Last updated by ' + r.updatedByName + ' · ' + when(r.updated)] : null,
        (staff || board) && r.spotId && spots.get(r.spotId) ? [el('br'), el('a', { href: '#', onclick: (e) => { e.preventDefault(); openDetail(r.spotId); } }, 'Open the crew work order')] : null));
    const key = r.status + '|' + (r.spotId || '');
    if (staff && can.write() && actions.dataset.k !== key) { actions.dataset.k = key; fill(actions, statusActions(r)); }
  };
  redraw();
  if (staff && can.lead()) getDoc(doc(fs, 'users', r0.uid)).then((snap) => {
    const u = snap.exists() ? snap.data() : {};
    fill(contact, el('div', { className: 'contact' }, el('b', {}, 'Contact (managers only)'),
      u.email ? el('div', {}, el('a', { href: 'mailto:' + u.email + '?subject=' + encodeURIComponent('Your Canyon Springs report: ' + rcat(r0).label) }, u.email)) : null,
      u.address ? el('div', {}, u.address) : null));
  }).catch(() => { });
  const msg = el('textarea', { id: 'm-text', maxLength: 1000, placeholder: staff ? 'Reply to the resident…' : 'Add a detail or ask a question…', style: 'min-height:70px' });
  const sendBtn = el('button', { className: 'btn pri', type: 'button', onclick: async () => {
    const t = msg.value.trim(); if (!t) { msg.focus(); return; }
    sendBtn.disabled = true;
    try { await sendMessage(reports.get(id) || r0, t); msg.value = ''; } catch (e) { toast(e && e.code === 'preview' ? 'Preview only. Nothing is saved.' : errText(e)); }
    sendBtn.disabled = false;
  } }, staff ? 'Send reply' : 'Send message');
  const canMsg = board ? false : staff ? can.write() : true;
  showSheet('rdetail', closeBtn(), top,
    photoSection(r0, 'reports'), contact, actions,
    board ? null : [el('h3', {}, staff ? 'Messages with the resident' : 'Messages with management'), thread],
    canMsg ? [el('label', { htmlFor: 'm-text', className: 'sr' }, 'Message'), msg, el('div', { className: 'row', style: 'margin-top:8px' }, sendBtn)] : null,
    el('div', { className: 'row' }, el('a', { className: 'btn', href: gmapsLL(r0.lat, r0.lon), target: '_blank', rel: 'noopener' }, 'Open in Maps')));
  openReportDetail.redraw = redraw;
  if (!board) msgUnsub = onSnapshot(query(collection(fs, 'reports', id, 'messages'), orderBy('at')), (snap) => {
    const ms = snap.docs.map((d) => d.data());
    fill(thread, ms.length ? ms.map((m) => el('li', { className: m.from === 'staff' ? 'staff' : 'res' },
      el('time', {}, (m.from === 'staff' ? (staff ? m.name + ' (staff)' : 'Canyon Springs management') : (staff ? m.name : 'You')) + ' · ' + when(m.at)),
      el('p', {}, m.text))) : el('li', { className: 'empty' }, staff ? 'No messages yet.' : 'No messages yet. Management will reply here.'));
    if (!staff) markSeen(id);
  }, () => fill(thread, el('li', { className: 'empty' }, "Couldn't load messages.")));
  focus(r0.lat, r0.lon);
}
function statusActions(r) {
  const box = el('div', { className: 'actions' });
  const extra = el('div', {});
  const btn = (label, onclick, cls) => el('button', { className: 'btn' + (cls ? ' ' + cls : ''), type: 'button', onclick }, label);
  const noteForm = (status) => {
    const fwd = status === 'forwarded' ? el('input', { type: 'text', id: 'f-to', list: 'fwd-list', maxLength: 80, placeholder: 'e.g. City of San Antonio 311' }) : null;
    const note = el('textarea', { id: 'f-note2', maxLength: 500, style: 'min-height:70px', placeholder: status === 'forwarded' ? 'What the resident should do next (optional)' : 'Why it was closed. The resident sees this.' });
    fill(extra, el('div', { className: 'nearby' },
      fwd ? [el('label', { htmlFor: 'f-to' }, 'Who handles it?'), fwd, el('datalist', { id: 'fwd-list' }, FORWARD_TO.map((x) => el('option', { value: x })))] : null,
      el('label', { htmlFor: 'f-note2' }, status === 'forwarded' ? 'Note for the resident' : 'Reason'), note,
      el('div', { className: 'row' }, btn('Cancel', () => fill(extra)), btn('Save', () => {
        if (fwd && !fwd.value.trim()) { fwd.focus(); toast('Say who handles it.'); return; }
        if (!fwd && !note.value.trim()) { note.focus(); toast('Give a short reason.'); return; }
        setReportStatus(reports.get(r.id) || r, status, note.value.trim(), fwd ? fwd.value.trim() : '');
        fill(extra); openReportDetail.redraw && openReportDetail.redraw(); toast(status === 'forwarded' ? 'Marked as not ours.' : 'Report closed.');
      }, 'pri'))));
    (fwd || note).focus();
  };
  const open = OPEN.includes(r.status);
  const spot = r.spotId && spots.get(r.spotId);
  fill(box,
    el('h3', {}, 'Update status'),
    el('div', { className: 'row', style: 'margin-top:4px' },
      open && r.status !== 'scheduled' ? btn('Scheduled', () => { setReportStatus(r, 'scheduled', '', ''); openReportDetail.redraw(); toast('Marked scheduled.'); }) : null,
      open ? btn('Fixed', () => { setReportStatus(r, 'fixed', '', ''); openReportDetail.redraw(); toast('Marked fixed.'); }, 'ok') : null,
      open ? btn('Not ours…', () => noteForm('forwarded')) : null,
      open ? btn('Close…', () => noteForm('closed')) : null,
      !open ? btn('Reopen', () => { setReportStatus(r, 'received', '', ''); openReportDetail.redraw(); toast('Reopened.'); }) : null),
    extra,
    el('div', { className: 'row' },
      spot ? btn('Open crew spot', () => openDetail(spot.id))
        : open ? btn('Make it a crew spot', () => {
          const id = rid('s');
          saveSpot({ id, name: clip(rcat(r).label + ': ' + r.text, 80), note: 'From a resident report (' + r.name + ', ' + when(r.at) + '):\n' + r.text, cat: 'repair', done: false, lat: r.lat, lon: r.lon, reportId: r.id }, true);
          setReportStatus(r, 'scheduled', '', '', id);
          toast('Added to the crew spots and marked scheduled. Marking the spot done will mark this fixed.');
          openReportDetail(r.id);
        }) : null));
  return box;
}
function openInbox() {
  clearSelection(); render();
  let filter = 'open';
  const ul = el('ul', { className: 'list' });
  const segs = ['open', 'done'].map((f) => el('button', { className: 'btn', type: 'button', 'aria-pressed': String(f === filter), onclick: () => { filter = f; segs.forEach((b, i) => b.setAttribute('aria-pressed', String(['open', 'done'][i] === f))); draw(); } }, f === 'open' ? 'Open' : 'Resolved'));
  const draw = () => {
    const rows = [...reports.values()].filter((r) => (filter === 'open') === OPEN.includes(r.status))
      .sort((a, b) => (needsStaff(b) - needsStaff(a)) || (b.hazard - a.hazard) || ((b.lastMsgAt || b.at) - (a.lastMsgAt || a.at)));
    fill(ul, rows.length ? rows.map((r) => {
      const pin = pins.get(r.id);
      return el('li', {}, el('button', { type: 'button', onclick: () => openReportDetail(r.id) },
        el('span', { className: 'dot', style: '--c:' + (r.hazard && OPEN.includes(r.status) ? '#C92A2A' : RSTATUS[r.status].c) }),
        el('span', { className: 'nm' }, rcat(r).label,
          r.hazard ? el('span', { className: 'badge red' }, 'Hazard') : null,
          can.read() && needsStaff(r) ? el('span', { className: 'badge' }, r.status === 'new' ? 'New' : 'Reply') : null),
        el('span', { className: 'sub' }, clip(r.text, 90)),
        el('span', { className: 'sub' }, RSTATUS[r.status].staff + ' · ' + place(r.lat, r.lon) + (can.read() ? ' · ' + r.name : '') + ' · ' + when(r.at) + (pin && pin.count > 1 ? ' · +' + (pin.count - 1) : ''))));
    }) : el('li', { className: 'empty' }, filter === 'open' ? 'No open reports from residents.' : 'Nothing resolved yet.'));
  };
  showSheet('inbox', closeBtn(), el('h2', {}, 'Resident reports'),
    el('p', { className: 'meta' }, can.read() ? 'From verified residents. Opening a new report marks it received, and the resident sees that.' : 'From verified residents. Names and contact details stay with management.'),
    el('div', { className: 'seg' }, segs), ul);
  openInbox.redraw = draw; draw();
}
function openMine() {
  clearSelection(); render();
  const ul = el('ul', { className: 'list' });
  const draw = () => {
    const rows = [...reports.values()].sort((a, b) => (b.updated || b.at) - (a.updated || a.at));
    fill(ul, rows.length ? rows.map((r) => el('li', {}, el('button', { type: 'button', onclick: () => openReportDetail(r.id) },
      el('span', { className: 'dot', style: '--c:' + RSTATUS[r.status].c }),
      el('span', { className: 'nm' }, rcat(r).label, unreadRes(r) ? el('span', { className: 'badge' }, 'Update') : null),
      el('span', { className: 'sub' }, clip(r.text, 90)),
      el('span', { className: 'sub' }, RSTATUS[r.status].res + ' · ' + when(r.at))))) : el('li', { className: 'empty' }, 'No reports yet. Tap Report a problem, then tap the map where it is.'));
  };
  showSheet('mine', closeBtn(), el('h2', {}, 'My reports'),
    el('p', { className: 'meta' }, 'Status updates and replies from management show up here.'), ul);
  openMine.redraw = draw; draw();
}
function openResMenu() {
  clearSelection(); render();
  const install = !standalone() && installEvt ? el('button', { className: 'btn pri', type: 'button', onclick: async () => { installEvt.prompt(); await installEvt.userChoice; installEvt = null; openResMenu(); } }, 'Install the app')
    : !standalone() && isIOS ? el('div', { className: 'note' }, 'To install on iPhone: tap the Share button in Safari, then Add to Home Screen.') : null;
  showSheet('menu', closeBtn(), el('h2', {}, me.name), el('p', { className: 'meta' }, me.email, me.address ? [el('br'), me.address] : null, el('br'), 'Resident'),
    install,
    el('div', { className: 'row' }, el('button', { className: 'btn', type: 'button', onclick: openMine }, 'My reports'),
      el('button', { className: 'btn acc', type: 'button', onclick: startPlacing }, 'Report a problem')),
    el('div', { className: 'row' }, el('button', { className: 'btn danger', type: 'button', onclick: () => { closeSheet(); signOut(auth); } }, 'Sign out')),
    el('p', { className: 'fine' }, 'Only Canyon Springs management can see your email and address. For emergencies, call 911.'));
}
function openBoardMenu() {
  clearSelection(); render();
  const install = !standalone() && installEvt ? el('button', { className: 'btn pri', type: 'button', onclick: async () => { installEvt.prompt(); await installEvt.userChoice; installEvt = null; openBoardMenu(); } }, 'Install the app')
    : !standalone() && isIOS ? el('div', { className: 'note' }, 'To install on iPhone: tap the Share button in Safari, then Add to Home Screen.') : null;
  showSheet('menu', closeBtn(), el('h2', {}, me.name), el('p', { className: 'meta' }, me.email, el('br'), 'Board member'),
    install,
    el('div', { className: 'row' }, el('button', { className: 'btn', type: 'button', onclick: openDash }, 'Dashboard'),
      el('button', { className: 'btn', type: 'button', onclick: () => openInbox() }, 'Resident reports')),
    el('div', { className: 'row' }, el('button', { className: 'btn', type: 'button', onclick: openInfo }, 'Info & contacts'),
      el('button', { className: 'btn acc', type: 'button', onclick: startPlacing }, 'Report a problem')),
    el('div', { className: 'row' }, el('button', { className: 'btn danger', type: 'button', onclick: () => { closeSheet(); signOut(auth); } }, 'Sign out')),
    el('p', { className: 'fine' }, 'You see the day-to-day work: every spot, its progress and timeline, and resident reports without names or contact details. Post questions or decisions on any work order’s timeline.'));
}
$('inboxBtn').addEventListener('click', () => (sheet.dataset.view === 'inbox' ? closeSheet() : openInbox()));
$('myBtn').addEventListener('click', () => (sheet.dataset.view === 'mine' ? closeSheet() : openMine()));
$('reportBtn').addEventListener('click', startPlacing);


// ---------- dashboard (staff and board) ----------
const median = (a) => { if (!a.length) return null; const b = [...a].sort((x, y) => x - y), m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };
function dashStats() {
  const now = Date.now(), all = [...spots.values()];
  const open = all.filter((x) => !x.done && clockOf(x));
  const done30 = all.filter((x) => x.done && x.doneAt > now - 30 * DAY && clockOf(x));
  const ages = done30.map((x) => clockOf(x).age);
  return {
    open, late: open.filter((x) => clockOf(x).level === 'late'), urgent: open.filter((x) => prOf(x) === 'urgent'),
    unassigned: open.filter((x) => !x.assignee), waiting: open.filter((x) => x.stage === 'waiting'),
    board: open.filter((x) => x.stage === 'waiting' && /board/i.test(x.waitReason || '')),
    fixedWeek: all.filter((x) => x.done && x.doneAt > now - 7 * DAY).sort((a, b) => b.doneAt - a.doneAt),
    medianFix: median(ages), onTime: done30.length ? Math.round(100 * done30.filter((x) => clockOf(x).level !== 'late').length / done30.length) : null, done30: done30.length,
    rOpen: [...reports.values()].filter((r) => OPEN.includes(r.status)), rWeek: [...reports.values()].filter((r) => r.at > now - 7 * DAY)
  };
}
function openDash() {
  clearSelection(); render();
  const st = dashStats();
  const tile = (n, label, cls, onclick) => el('button', { className: 'tile' + (cls ? ' ' + cls : ''), type: 'button', onclick }, el('b', {}, String(n)), el('span', {}, label));
  const row = (x) => el('li', {}, el('button', { type: 'button', onclick: () => openDetail(x.id) },
    el('span', { className: 'dot', style: '--c:' + (x.done ? '#2B8A3E' : (CATS[x.cat] || CATS.note).c) }),
    el('span', { className: 'nm' }, x.name),
    el('span', { className: 'sub' }, clockChip(x), ' ', x.done ? (x.doneByName ? 'Done by ' + x.doneByName + ' · ' + when(x.doneAt) : when(x.doneAt))
      : x.stage === 'waiting' ? 'Waiting on ' + (x.waitReason || '').toLowerCase() : x.assignee ? (x.stage === 'progress' ? 'In progress · ' : 'Assigned · ') + x.assigneeName : 'Unassigned')));
  const section = (title, list, empty) => [el('h3', {}, title + ' (' + list.length + ')'),
    list.length ? el('ul', { className: 'list' }, list.slice(0, 8).map(row)) : el('p', { className: 'empty' }, empty)];
  const summary = () => {
    const L = ['CANYON SPRINGS · MAINTENANCE UPDATE', new Date().toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }), '',
      st.open.length + ' open work orders · ' + st.late.length + ' overdue · ' + st.urgent.length + ' urgent',
      st.fixedWeek.length + ' fixed in the last 7 days',
      st.medianFix != null ? 'Typical time to fix (last 30 days): ' + span(st.medianFix) + (st.onTime != null ? ' · ' + st.onTime + '% on time' : '') : null,
      st.rOpen.length + ' resident reports open · ' + st.rWeek.length + ' new this week'].filter((x) => x != null);
    if (st.board.length) L.push('', 'NEEDS A BOARD DECISION', ...st.board.map((x) => '• ' + x.name + ' — ' + (x.waitReason || '')));
    if (st.late.length) L.push('', 'OVERDUE', ...st.late.map((x) => '• ' + x.name + ' — ' + span(-clockOf(x).left) + ' late' + (x.assigneeName ? ' (' + x.assigneeName + ')' : '')));
    if (st.waiting.length) L.push('', 'WAITING ON', ...st.waiting.filter((x) => !st.board.includes(x)).map((x) => '• ' + x.name + ' — ' + (x.waitReason || '')));
    if (st.fixedWeek.length) L.push('', 'FIXED THIS WEEK', ...st.fixedWeek.map((x) => '✅ ' + x.name + ' — ' + place(x.lat, x.lon)));
    return L.join('\n');
  };
  showSheet('dash', closeBtn(), el('h2', {}, 'Dashboard'),
    el('p', { className: 'meta' }, 'Live from the crew’s updates. Tap any item for its full timeline.'),
    el('div', { className: 'tiles' },
      tile(st.open.length, 'Open work orders', '', () => openList('open')),
      tile(st.late.length, 'Overdue', st.late.length ? 'bad' : 'good', () => openList('late')),
      tile(st.urgent.length, 'Urgent / safety', st.urgent.length ? 'warn' : ''),
      tile(st.fixedWeek.length, 'Fixed in 7 days', 'good', () => openList('done')),
      tile(st.medianFix != null ? span(st.medianFix) : '–', 'Typical time to fix (30 days)'),
      tile(st.onTime != null ? st.onTime + '%' : '–', 'Fixed on time (30 days)', st.onTime != null && st.onTime < 80 ? 'warn' : ''),
      tile(st.rOpen.length, 'Resident reports open', '', () => openInbox()),
      tile(st.unassigned.length, 'Not assigned yet', st.unassigned.length ? 'warn' : '')),
    st.board.length || can.board() ? section('Needs a board decision', st.board, 'Nothing is waiting on the board.') : null,
    section('Overdue', st.late, 'Nothing is overdue.'),
    section('Waiting on something', st.waiting.filter((x) => !st.board.includes(x)), 'Nothing is on hold.'),
    section('Fixed in the last 7 days', st.fixedWeek, 'Nothing finished this week yet.'),
    el('div', { className: 'row' }, el('button', { className: 'btn pri', type: 'button', onclick: () => share(summary(), 'Canyon Springs maintenance update') }, 'Share summary'),
      el('button', { className: 'btn', type: 'button', onclick: () => copy(summary()) }, 'Copy')),
    el('p', { className: 'fine' }, 'Targets: urgent (safety) fixed within 24 hours, normal within 7 days, low within 30 days, counted from when it was first reported.'));
}
$('dashBtn').addEventListener('click', () => (sheet.dataset.view === 'dash' ? closeSheet() : openDash()));

// ---------- menu, users, activity, import ----------
let installEvt = null;
addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; });
const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
// ---------- preview and rules check ----------
function previewBlocked() { if (!preview) return false; toast('Preview only. Nothing is saved.'); return true; }
function showBars() {
  $('previewBar').hidden = !preview;
  if (preview) $('previewText').textContent = 'Previewing as a ' + ROLES[preview].toLowerCase() + '. Nothing is saved.';
  $('rulesBar').hidden = !(rulesOld && me && (me.realRole || me.role) === 'admin');
}
function startPreview(role) {
  if (!me || (me.realRole || me.role) !== 'admin') return;
  me.realRole = me.realRole || me.role; me.role = role; preview = role;
  closeSheet(); showBars(); startData(); setSync(); map.invalidateSize();
  toast('Previewing as a ' + ROLES[role].toLowerCase() + '.');
}
function endPreview() {
  if (!preview) return;
  me.role = me.realRole; delete me.realRole; preview = null;
  closeSheet(); showBars(); startData(); setSync(); map.invalidateSize();
}
$('previewExit').addEventListener('click', endPreview);
let rulesOld = false, rulesChecked = false;
async function checkRules() {
  try { await getDoc(doc(fs, 'meta', RULES_VERSION)); rulesOld = false; }
  catch (e) { if (String(e && e.code).includes('permission')) rulesOld = true; }
  showBars(); map.invalidateSize();
  if (rulesOld && !can.admin() && can.write()) toast('The app was updated but the database rules were not. Ask an admin to publish them.');
}

function openMenu() {
  if (can.resident()) { openResMenu(); return; }
  if (can.board()) { openBoardMenu(); return; }
  clearSelection(); render();
  const install = !standalone() && installEvt ? el('button', { className: 'btn pri', type: 'button', onclick: async () => { installEvt.prompt(); await installEvt.userChoice; installEvt = null; openMenu(); } }, 'Install the app')
    : !standalone() && isIOS ? el('div', { className: 'note' }, 'To install on iPhone: tap the Share button in Safari, then Add to Home Screen.') : null;
  showSheet('menu', closeBtn(), el('h2', {}, me.name), el('p', { className: 'meta' }, me.email, el('br'), ROLES[me.role]),
    install,
    el('div', { className: 'row' }, el('button', { className: 'btn', type: 'button', onclick: openDash }, 'Dashboard'), el('button', { className: 'btn', type: 'button', onclick: openInfo }, 'Info & contacts')),
    can.write() ? el('div', { className: 'row' }, el('button', { className: 'btn', type: 'button', onclick: () => openReport() }, 'Daily report'),
      can.lead() ? el('button', { className: 'btn', type: 'button', onclick: openCrew }, 'Crew & hours') : null) : null,
    el('div', { className: 'row' }, can.lead() ? el('button', { className: 'btn', type: 'button', onclick: openActivity }, 'Activity log') : null,
      can.admin() ? el('button', { className: 'btn', type: 'button', onclick: openUsers }, 'People & roles') : null),
    can.admin() ? el('div', { className: 'row' }, el('button', { className: 'btn', type: 'button', onclick: () => startPreview('resident') }, 'Preview as resident'),
      el('button', { className: 'btn', type: 'button', onclick: () => startPreview('board') }, 'Preview as board')) : null,
    can.admin() ? el('div', { className: 'row' }, el('button', { className: 'btn', type: 'button', onclick: openImport }, 'Import setup file')) : null,
    el('div', { className: 'row' }, el('button', { className: 'btn danger', type: 'button', onclick: () => { closeSheet(); signOut(auth); } }, 'Sign out')),
    el('p', { className: 'fine' }, can.write() ? 'Your location is shared with managers only while you are clocked in and the app is open. The rest of the time it stays on this phone.' : 'Location is only used on this phone, to show where you are and to drop pins.'));
}
$('menuBtn').addEventListener('click', () => (sheet.dataset.view === 'menu' ? closeSheet() : openMenu()));

let usersUnsub = null;
function openUsers() {
  const ul = el('ul', { className: 'list users' }, el('li', { className: 'empty' }, 'Loading…'));
  showSheet('users', closeBtn(), el('h2', {}, 'People & roles'),
    el('p', { className: 'meta' }, 'Managers and maintenance coordinators add and update work. View only can look. Board members see day-to-day progress and resident reports without names, not crew locations, hours or this list. Residents send reports; check the address before approving. Waiting or suspended means no access.'), ul);
  usersUnsub = onSnapshot(collection(fs, 'users'), (snap) => {
    const us = snap.docs.map((d) => ({ uid: d.id, ...d.data() }))
      .sort((a, b) => (a.role === 'pending' ? 0 : 1) - (b.role === 'pending' ? 0 : 1) || ((a.kind === 'resident') - (b.kind === 'resident')) || (a.name || '').localeCompare(b.name || ''));
    fill(ul, us.length ? us.map((u) => {
      const resident = u.kind === 'resident';
      const opts = resident ? RESIDENT_ROLES : STAFF_ROLES;
      const sel = el('select', { 'aria-label': 'Role for ' + u.name, disabled: u.uid === me.uid },
        (opts.includes(u.role) ? opts : [u.role, ...opts]).map((r) => el('option', { value: r, selected: r === u.role }, r === 'pending' ? 'Waiting (no access)' : r === 'suspended' ? 'Suspended (no access)' : ROLES[r])));
      sel.addEventListener('change', () => {
        const role = sel.value;
        if (['viewer', 'maintenance', 'manager', 'admin'].includes(role)) setDoc(doc(fs, 'directory', u.uid), { name: u.name, role }).catch(() => { });
        else deleteDoc(doc(fs, 'directory', u.uid)).catch(() => { });
        updateDoc(doc(fs, 'users', u.uid), { role, roleBy: me.name, roleAt: Date.now() })
          .then(() => toast(u.name + ' is now ' + (role === 'pending' ? 'waiting (no access)' : ROLES[role].toLowerCase()) + '.'))
          .catch((e) => toast(errText(e)));
        logActivity('set role ' + role, 'user', u.uid, u.name);
      });
      return el('li', {}, el('div', {}, el('b', {}, u.name || '(no name)'),
        el('span', { className: 'badge ' + (u.role === 'board' ? 'brd' : resident ? 'res' : 'staff') }, u.role === 'board' ? 'Board' : resident ? 'Resident' : 'Staff'),
        u.role === 'pending' ? el('span', { className: 'badge' }, 'New') : null,
        el('div', { className: 'sub' }, u.email || ''),
        resident ? el('div', { className: 'sub' }, u.address ? 'Address: ' + u.address : 'No address given') : null), sel);
    }) : el('li', { className: 'empty' }, 'No one has signed in yet.'));
  }, (e) => fill(ul, el('li', { className: 'empty' }, errText(e))));
}

async function openActivity() {
  const ul = el('ul', { className: 'nlist' }, el('li', { className: 'empty' }, 'Loading…'));
  showSheet('activity', closeBtn(), el('h2', {}, 'Activity log'), el('p', { className: 'meta' }, 'The last 150 changes, newest first. Entries can’t be edited or deleted.'), ul);
  try {
    const snap = await getDocs(query(collection(fs, 'activity'), orderBy('at', 'desc'), limit(150)));
    const rows = snap.docs.map((d) => d.data());
    ul.replaceChildren(...rows.map((a) => el('li', {}, el('time', {}, when(a.at)),
      el('p', {}, a.name + ' ' + a.action + (a.kind === 'spot' ? ' spot: ' : a.kind === 'report' ? ' resident report · ' : a.kind === 'user' ? ' for ' : ' · ') + a.label,
        a.lat != null ? [' · ', el('a', { href: gmapsLL(a.lat, a.lon), target: '_blank', rel: 'noopener' }, 'where')] : null))));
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
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const lb = document.querySelector('.lightbox');
  if (lb) lb.remove(); else if (placing) stopPlacing(); else if (!sheet.hidden) closeSheet();
});

// ---------- data subscriptions ----------
let dataUnsubs = [], deepLink = location.hash.slice(1);
function stopData() {
  dataUnsubs.forEach((u) => u()); dataUnsubs = [];
  spots = new Map(); secNotes = new Map(); TAGS = []; METERS = []; INFO = null; sync.spots = null;
  shift = null; stopShiftTracking(); crew = new Map(); directory = new Map();
  reports = new Map(); pins = new Map(); onReports.seenOnce = false; rptLayer.clearLayers();
  closeSheet(); stopPlacing(); setTagToggle(); drawTags(); render(); updateClock();
}
function startData() {
  stopData();
  applyWrite();
  if (can.resident()) {
    // Residents load only their own reports and the open report pins (for "me too").
    dataUnsubs.push(onSnapshot(query(collection(fs, 'reports'), fsWhere('uid', '==', me.uid)), (snap) => {
      reports = new Map(snap.docs.map((d) => [d.id, { id: d.id, ...d.data() }])); onReports();
    }, () => { }));
    dataUnsubs.push(onSnapshot(query(collection(fs, 'reportPins'), fsWhere('open', '==', true)), (snap) => {
      pins = new Map(snap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]));
    }, () => { }));
    setSync(); return;
  }
  sync.spots = 'cache'; setSync();
  let spotsLoaded = false;
  dataUnsubs.push(onSnapshot(collection(fs, 'spots'), { includeMetadataChanges: true }, (snap) => {
    const before = spots;
    spots = new Map(snap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]));
    // Heads-up when someone else assigns you a work order while the app is open.
    if (spotsLoaded && can.write()) for (const x of spots.values())
      if (x.assignee === me.uid && x.assignedByName !== me.name && (before.get(x.id) || {}).assignee !== me.uid) { toast('Assigned to you: ' + x.name); break; }
    if (!snap.metadata.fromCache) spotsLoaded = true;
    sync.spots = snap.metadata.fromCache ? 'cache' : 'live'; sync.pending = snap.metadata.hasPendingWrites; setSync();
    render();
    if (sheet.dataset.view === 'detail' && selected && !spots.has(selected)) closeSheet();
    if (deepLink.startsWith('spot=') && spots.has(deepLink.slice(5))) { const id = deepLink.slice(5); deepLink = ''; history.replaceState(null, '', location.pathname + location.search); openDetail(id); }
  }, () => { sync.spots = 'error'; setSync(); }));
  dataUnsubs.push(onSnapshot(collection(fs, 'sectionNotes'), (snap) => {
    secNotes = new Map(snap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]));
    if (sheet.dataset.view === 'section' && redrawNotes) redrawNotes();
  }, () => { }));
  if (can.read()) dataUnsubs.push(onSnapshot(doc(fs, 'content', 'tags'), (snap) => {
    const all = (snap.exists() && snap.data().list) || [];
    METERS = all.filter(isMeter); TAGS = all.filter((t) => !isMeter(t)); setTagToggle(); drawTags();
  }, () => { }));
  // Staff directory for the Assign list. Each staff member keeps their own entry current.
  if (can.read()) dataUnsubs.push(onSnapshot(collection(fs, 'directory'), (snap) => {
    directory = new Map(snap.docs.map((d) => [d.id, d.data()]));
    const mine = directory.get(me.uid);
    if (!snap.metadata.fromCache && (!mine || mine.name !== me.name || mine.role !== me.role))
      setDoc(doc(fs, 'directory', me.uid), { name: me.name, role: me.role }).catch(() => { });
  }, () => { }));
  dataUnsubs.push(onSnapshot(doc(fs, 'content', 'info'), (snap) => { INFO = snap.exists() ? snap.data() : null; }, () => { }));
  if (can.write()) dataUnsubs.push(onSnapshot(doc(fs, 'crew', me.uid), (snap) => {
    const c = snap.exists() ? snap.data() : null;
    if (c && c.onShift && c.shiftId) { shift = { id: c.shiftId, start: c.shiftStart }; startShiftTracking(); }
    else if (!snap.metadata.hasPendingWrites) { shift = null; stopShiftTracking(); }
    updateClock();
  }, () => { }));
  if (can.lead()) dataUnsubs.push(onSnapshot(collection(fs, 'crew'), (snap) => {
    crew = new Map(snap.docs.map((d) => [d.id, { id: d.id, ...d.data() }])); drawCrew();
  }, () => { }));
  dataUnsubs.push(onSnapshot(collection(fs, 'reports'), (snap) => {
    const before = new Set(reports.keys()), first = !reports.size && !onReports.seenOnce;
    reports = new Map(snap.docs.map((d) => [d.id, { id: d.id, ...d.data() }])); onReports(); onReports.seenOnce = true;
    if (!first) for (const r of reports.values()) if (!before.has(r.id) && r.status === 'new') { toast('New resident report: ' + rcat(r).label + (r.hazard ? ' (safety hazard)' : '')); break; }
  }, () => { }));
  dataUnsubs.push(onSnapshot(query(collection(fs, 'reportPins'), fsWhere('open', '==', true)), (snap) => {
    pins = new Map(snap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]));
  }, () => { }));
  updateClock();
}
function onReports() {
  drawReports(); updateBadges();
  const v = sheet.dataset.view;
  if (v === 'inbox' && openInbox.redraw) openInbox.redraw();
  if (v === 'mine' && openMine.redraw) openMine.redraw();
  if (v === 'rdetail') { if (selReport && !reports.has(selReport)) closeSheet(); else { if (openReportDetail.redraw) openReportDetail.redraw(); if (photoBox) photoBox.redraw(); } }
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
let pendingName = '', pendingKind = '', pendingAddress = '';
function kindPicker(kind, onPick) {
  return el('div', { className: 'tabs', role: 'group', 'aria-label': 'Who are you?' },
    el('button', { className: 'btn', type: 'button', 'aria-pressed': String(kind === 'resident'), onclick: () => onPick('resident') }, 'I live here'),
    el('button', { className: 'btn', type: 'button', 'aria-pressed': String(kind === 'staff'), onclick: () => onPick('staff') }, 'I work here'));
}
function showSignIn(mode = 'in', kind = 'resident') {
  const err = el('p', { className: 'err', role: 'alert' });
  const address = el('input', { type: 'text', id: 'g-addr', autocomplete: 'street-address', maxLength: 120, placeholder: 'e.g. 123 Fairway Springs' });
  const name = el('input', { type: 'text', id: 'g-name', autocomplete: 'name', maxLength: 60, placeholder: 'First and last name' });
  const email = el('input', { type: 'email', id: 'g-email', autocomplete: 'email', inputMode: 'email', placeholder: 'you@example.com' });
  const pass = el('input', { type: 'password', id: 'g-pass', autocomplete: mode === 'in' ? 'current-password' : 'new-password', placeholder: mode === 'in' ? '' : 'At least 6 characters' });
  const submit = el('button', { className: 'btn pri', type: 'submit' }, mode === 'in' ? 'Sign in' : 'Create account');
  const form = el('form', { onsubmit: async (ev) => {
    ev.preventDefault(); err.textContent = '';
    if (mode === 'up' && !name.value.trim()) { err.textContent = 'Type your name.'; name.focus(); return; }
    if (mode === 'up' && kind === 'resident' && address.value.trim().length < 5) { err.textContent = 'Type your street address so management can confirm you live here.'; address.focus(); return; }
    submit.disabled = true;
    try {
      if (mode === 'in') await signInWithEmailAndPassword(auth, email.value.trim(), pass.value);
      else {
        pendingName = name.value.trim(); pendingKind = kind; pendingAddress = kind === 'resident' ? address.value.trim() : '';
        const cred = await createUserWithEmailAndPassword(auth, email.value.trim(), pass.value);
        updateProfile(cred.user, { displayName: pendingName }).catch(() => { });
      }
    } catch (e) { err.textContent = authErr(e); submit.disabled = false; }
  } },
    mode === 'up' ? [kindPicker(kind, (k) => showSignIn('up', k)), el('label', { htmlFor: 'g-name' }, 'Your name'), name] : null,
    mode === 'up' && kind === 'resident' ? [el('label', { htmlFor: 'g-addr' }, 'Your address in Canyon Springs'), address] : null,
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
    if (mode === 'up') { pendingKind = kind; pendingAddress = kind === 'resident' ? address.value.trim() : ''; }
    try { await signInWithPopup(auth, new GoogleAuthProvider()); }
    catch (e) { if (!['auth/popup-closed-by-user', 'auth/cancelled-popup-request'].includes(e.code)) err.textContent = authErr(e); }
  } }, 'Continue with Google');
  gate(el('p', {}, mode === 'in' ? 'Residents: report problems around the neighborhood. Staff: the work map.' : kind === 'resident' ? 'Create a resident account. Management confirms your address before you can send reports.' : 'Create a staff account. An admin approves new staff before they can see anything.'),
    tabs, form, forgot, el('div', { className: 'or' }, 'or'), google);
  setTimeout(() => (mode === 'up' ? name : email).focus(), 50);
}
function showWaiting() {
  if (me.role === 'suspended') {
    gate(el('p', { style: 'color:var(--ink);font-weight:650;font-size:16px' }, 'Your account is paused.'),
      el('p', {}, 'Contact Canyon Springs management if you think this is a mistake.'),
      el('button', { className: 'btn', type: 'button', onclick: () => signOut(auth) }, 'Sign out'));
    return;
  }
  // Accounts made with Google from the sign-in tab haven't said whether they're a resident yet.
  if (!me.kind) {
    let kind = 'resident';
    const address = el('input', { type: 'text', id: 'w-addr', autocomplete: 'street-address', maxLength: 120, placeholder: 'e.g. 123 Fairway Springs' });
    const err = el('p', { className: 'err', role: 'alert' });
    const draw = () => gate(el('p', { style: 'color:var(--ink);font-weight:650;font-size:16px' }, 'Thanks, ' + me.name + '. One more thing:'),
      kindPicker(kind, (k) => { kind = k; draw(); }),
      kind === 'resident' ? [el('label', { htmlFor: 'w-addr' }, 'Your address in Canyon Springs'), address] : null, err,
      el('button', { className: 'btn pri', type: 'button', onclick: async () => {
        if (kind === 'resident' && address.value.trim().length < 5) { err.textContent = 'Type your street address.'; address.focus(); return; }
        try { await updateDoc(doc(fs, 'users', me.uid), kind === 'resident' ? { kind, address: address.value.trim() } : { kind }); }
        catch (e) { err.textContent = errText(e); }
      } }, 'Continue'),
      el('button', { className: 'btn', type: 'button', onclick: () => signOut(auth) }, 'Sign out'));
    draw(); return;
  }
  gate(el('p', { style: 'color:var(--ink);font-weight:650;font-size:16px' }, 'Thanks, ' + me.name + '. Your account is waiting for approval.'),
    el('p', {}, me.kind === 'resident' ? 'Canyon Springs management will confirm your address and approve you. This screen opens the map on its own once you are approved.' : 'An admin will set your role. This screen opens the map on its own once you are approved.'),
    me.address ? el('p', {}, 'Address: ' + me.address) : null,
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
  me = null; preview = null; rulesOld = false; rulesChecked = false; showBars(); stopData(); stopLocate(); applyWrite(); setSync();
  if (!u) { showSignIn('in'); return; }
  gate(el('p', {}, 'Loading your account…'));
  const ref = doc(fs, 'users', u.uid);
  let creating = false;
  profileUnsub = onSnapshot(ref, async (snap) => {
    if (!snap.exists()) {
      if (snap.metadata.fromCache || creating) return;
      creating = true;
      const name = (pendingName || u.displayName || (u.email || 'New user').split('@')[0]).slice(0, 60);
      const prof = { name, email: u.email || '', role: 'pending', created: Date.now() };
      if (pendingKind) prof.kind = pendingKind;
      if (pendingKind === 'resident' && pendingAddress) prof.address = pendingAddress.slice(0, 120);
      try { await setDoc(ref, prof); }
      catch (e) { showGateError(e); }
      return;
    }
    const d = snap.data(), prev = me && me.role;
    me = { uid: u.uid, name: d.name, email: d.email || u.email || '', role: d.role, kind: d.kind || (d.role !== 'pending' ? 'staff' : ''), address: d.address || '' };
    if (preview && d.role === 'admin') { me.realRole = 'admin'; me.role = preview; }
    else if (preview) { preview = null; showBars(); }
    applyWrite(); setSync();
    if (!can.view() && !can.resident()) { if (prev && prev !== me.role) stopData(); showWaiting(); return; }
    $('gate').hidden = true;
    map.invalidateSize();
    if (prev !== me.role) { startData(); if (!rulesChecked) { rulesChecked = true; checkRules(); } }
  }, (e) => showGateError(e));
});

// ---------- offline app shell ----------
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => { });
