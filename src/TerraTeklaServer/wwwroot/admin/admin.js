// TERRA server admin page: connected devices (rename, recolour), what each one did recently, and
// every job, load, stack, piece and photo the server keeps, with links between them. It reads the
// same /api routes the iPads use and stays live over the same /ws connection.
//
// The whole board sits behind the access key (the same one the iPads use) and the admin code,
// entered on an on-screen keypad. The server checks the code and every /api/admin route itself;
// this page keeps the token it gets in localStorage, shared with the iPad app (same server), and
// sends it as X-Terra-Admin. The token is good for 30 minutes from the IP address it was got from.
// It installs as an app (manifest.webmanifest, sw.js).

const $ = (sel) => document.querySelector(sel);
const KEY = 'terra.admin.key';
const UNLOCK = 'terra.admin.unlock';
const PALETTE = ['#ffb000', '#2f9bff', '#2bd96b', '#ff5c8a', '#b57cff', '#00d1c1', '#ff7a2f', '#e6e14a'];

let devices = [];
let health = null;
const photoUrls = new Map(); // "job/load/name" -> object URL

// ---- Requests -------------------------------------------------------------------------

// This page's own saved key, else the iPad app's when the app uses this same server.
function key() {
  try {
    const own = localStorage.getItem(KEY);
    if (own) return own;
    const app = JSON.parse(localStorage.getItem('terra.api') ?? 'null');
    return app && !app.url ? app.key ?? '' : '';
  } catch { return ''; }
}

// { token, until } while unlocked. The iPad app writes the same entry.
function unlockEntry() {
  try {
    const e = JSON.parse(localStorage.getItem(UNLOCK) ?? 'null');
    return e?.token && new Date(e.until).getTime() > Date.now() ? e : null;
  } catch { return null; }
}

function adminToken() {
  return unlockEntry()?.token ?? '';
}

function setAdminToken(token, until) {
  try {
    if (token) localStorage.setItem(UNLOCK, JSON.stringify({ token, until: until ?? unlockEntry()?.until }));
    else localStorage.removeItem(UNLOCK);
  } catch { /* private window */ }
  drawLockButton();
}

function drawLockButton() {
  const e = unlockEntry();
  document.body.classList.toggle('unlocked', !!e);
  $('#btn-lock').hidden = !e;
  if (e) $('#lock-left').textContent = `Lock · ${Math.max(1, Math.ceil((new Date(e.until).getTime() - Date.now()) / 60000))} min`;
}

class ApiError extends Error {
  constructor(message, status, problem) {
    super(message);
    this.status = status;
    this.problem = problem ?? {};
  }
}

async function api(path, { method = 'GET', body } = {}) {
  const token = adminToken();
  const res = await fetch(`../api${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${key()}`,
      ...(token ? { 'X-Terra-Admin': token } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });
  if (res.status === 401) {
    askKey('That key was refused.');
    throw new ApiError('The access key was refused.', 401);
  }
  if (!res.ok) {
    const problem = await res.json().catch(() => null);
    // The admin code timed out (or the server restarted): back to the lock screen.
    if (res.status === 403 && problem?.locked) setAdminToken('');
    throw new ApiError(problem?.detail || problem?.title || `Server error ${res.status}`, res.status, problem);
  }
  if (res.status === 204) return null;
  return res.headers.get('content-type')?.includes('json') ? res.json() : res.text();
}

async function photoUrl(job, load, name) {
  const id = `${job}/${load}/${name}`;
  if (photoUrls.has(id)) return photoUrls.get(id);
  const res = await fetch(`../api/photos/${enc(job)}/${enc(load)}/${enc(name)}`, { headers: { Authorization: `Bearer ${key()}` } });
  const url = res.ok ? URL.createObjectURL(await res.blob()) : '';
  photoUrls.set(id, url);
  return url;
}

function askKey(message = '') {
  $('#key-error').textContent = message;
  if (!$('#dlg-key').open) $('#dlg-key').showModal();
}

// ---- Formatting -----------------------------------------------------------------------

const enc = encodeURIComponent;

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function when(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const today = new Date().toDateString() === d.toDateString();
  return today
    ? d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit' })
    : d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function ago(iso) {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (!Number.isFinite(s)) return '';
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

function bytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let x = v / 1024;
  let i = 0;
  while (x >= 1024 && i < units.length - 1) { x /= 1024; i++; }
  return `${x.toFixed(x < 10 ? 1 : 0)} ${units[i]}`;
}

function duration(seconds) {
  const s = Math.max(0, Math.round(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d ? `${d} d ${h} h` : h ? `${h} h ${m} min` : m ? `${m} min` : `${s} s`;
}

const num = (n) => (Number(n) || 0).toLocaleString('en-US');

const lbs = (n) => `${Math.round(Number(n) || 0).toLocaleString('en-US')} lbs`;

// A device by its id, or by an old id merged into it.
function deviceOf(id) {
  return devices.find((d) => d.id === id) ?? devices.find((d) => d.aliases?.includes(id));
}

// A device name in its colour, linking to its page.
function who(id, fallback = '') {
  if (!id) return fallback ? `<span class="muted">${esc(fallback)}</span>` : '<span class="muted">PowerFab</span>';
  if (id === 'admin') return '<span class="muted">Admin page</span>';
  const d = deviceOf(id);
  return `<a class="who" style="--c:${esc(d?.color ?? '#777')}" href="#/device/${enc(id)}">${esc(d?.name ?? fallback ?? id)}</a>`;
}

// Who took a photo: the iPad (linked, in its colour) and its fixed "User N". Photos from before
// the server kept that say what their file name says ("probably"), or "unknown".
function photoWho(p) {
  const id = p.byId ?? p.deviceId;
  const d = deviceOf(id);
  const user = d?.user ?? p.user;
  const name = d?.name ?? p.by ?? p.deviceName;
  if (!id && !name) return '<span class="muted">taken by unknown</span>';
  const link = id ? who(id, name) : `<span class="who" style="--c:${esc(p.color ?? '#777')}">${esc(name ?? user)}</span>`;
  return `${p.byGuess ? '<span class="muted">probably</span> ' : ''}${link}${user && user !== name ? ` <span class="muted">(${esc(user)})</span>` : ''}`;
}

// ---- Truck check (the same matching as the app's js/check.js) --------------------------

function cleanMark(m) {
  return String(m ?? '').trim().toUpperCase().replace(/-+$/, '');
}

// A scan of a piece code (scan.code) checks off the row loaded with that code; failing that, a row
// of its mark loaded without a code. A scan of a mark takes rows without a code first.
function checkStatus(state) {
  const rows = [];
  const byCode = new Map();
  let total = 0;
  for (const st of state.stacks) for (const e of st.items) {
    total++;
    const row = { e, scan: null };
    rows.push(row);
    if (e.code) byCode.set(String(e.code).toUpperCase(), row);
  }
  const checked = new Map();
  let extras = 0;
  const later = [];
  for (const scan of state.truckCheck?.scans ?? []) {
    const row = scan.code ? byCode.get(String(scan.code).toUpperCase()) : null;
    if (row && !row.scan) { row.scan = scan; checked.set(row.e.id, scan); } else if (row) extras++; else later.push(scan);
  }
  for (const scan of later) {
    const k = cleanMark(scan.mark);
    const free = rows.filter((r) => !r.scan && cleanMark(r.e.mark) === k).sort((a, b) => Boolean(a.e.code) - Boolean(b.e.code));
    let short = false;
    // A pallet is checked with one scan for all its pieces (scan.qty).
    for (let i = 0; i < Math.max(1, Number(scan.qty) || 1); i++) {
      const r = free[i];
      if (r && !(scan.code && r.e.code)) { r.scan = scan; checked.set(r.e.id, scan); } else short = true;
    }
    if (short) extras++;
  }
  return { total, checked, extras, complete: total > 0 && checked.size === total && !extras };
}

function checkPill(state) {
  if (!state.truckCheck) return '<span class="muted">Not started</span>';
  const s = checkStatus(state);
  if (s.complete) return `<span class="pill ok">Done (${s.total})</span>`;
  return `<span class="pill warn">${s.checked.size} of ${s.total}${s.extras ? `, ${s.extras} extra` : ''}</span>`;
}

function loadTotals(state) {
  let pieces = 0;
  let weight = 0;
  for (const st of state.stacks) for (const e of st.items) {
    pieces++;
    weight += Number(e.weight) || 0;
  }
  return { pieces, weight };
}

// ---- Shared pieces --------------------------------------------------------------------

function feed(items, { empty = 'Nothing yet.', fresh = new Set() } = {}) {
  if (!items.length) return `<p class="muted">${empty}</p>`;
  return `<ul class="feed">${items.map((a) => `
    <li class="${fresh.has(a.id) ? 'fresh' : ''}">
      <time title="${esc(new Date(a.at).toLocaleString())}">${esc(when(a.at))}</time>
      <span class="what"><span class="kind ${esc(a.kind)}">${esc(a.kind.replace('-', ' '))}</span>${who(a.deviceId, a.deviceName)} ${esc(a.text)}</span>
      <span class="where">${[
        a.job ? `<a href="#/job/${enc(a.job)}">Job ${esc(a.job)}</a>` : '',
        a.loadId ? `<a href="#/load/${enc(a.loadId)}">Load ${esc(a.loadNumber ?? '')}</a>` : a.loadNumber ? `<a href="#/job/${enc(a.job ?? '')}">Load ${esc(a.loadNumber)}</a>` : '',
        a.stackName && a.loadId ? `<a href="#/load/${enc(a.loadId)}?stack=${enc(a.stackId ?? '')}">${esc(a.stackName)}</a>` : '',
        a.mark ? `<a href="#/mark/${enc(a.mark)}${a.job ? `?job=${enc(a.job)}` : ''}">${esc(a.mark)}</a>` : '',
      ].filter(Boolean).join('')}</span>
    </li>`).join('')}</ul>`;
}

// A "Show older" button that pages the feed back by id.
function moreButton(items, limit) {
  return items.length >= limit ? `<button class="btn more" type="button" data-more="${items.at(-1).id}">Show older</button>` : '';
}

// Each grid drawn keeps its list, so the big viewer can step through the photos it was opened from.
const grids = new Map(); // grid id -> [photo]
let gridSeq = 0;

const photoJob = (p) => p.job;
const photoLoad = (p) => p.load ?? p.loadNumber;
const photoName = (p) => p.name ?? p.fileName;
const photoId = (p) => `${photoJob(p)}|${photoLoad(p)}|${photoName(p)}`;
const photoWhen = (p) => p.takenAt ?? p.modified;

// A press-and-hold delete button: nothing happens on a tap, the photo goes after HOLD_MS held.
const HOLD_MS = 1000;
function holdDelete(label = 'Hold to delete') {
  return `<button class="btn btn-small danger hold" type="button" data-photo-delete style="--hold-ms:${HOLD_MS}ms"><span>${label}</span></button>`;
}

async function photoGrid(list, { empty = 'No photos.', deletable = false } = {}) {
  if (!list.length) return `<p class="muted">${empty}</p>`;
  const id = `g${++gridSeq}`;
  grids.set(id, list.slice());
  return `<div class="photos" data-grid="${id}">${list.map((p, i) => `
    <figure class="photo" style="--c:${esc(deviceOf(p.byId ?? p.deviceId)?.color ?? p.color ?? '#555')}" data-photo="${esc(photoId(p))}" data-i="${i}">
      <button type="button" data-photo-open aria-label="View photo"><img alt=""></button>
      <figcaption class="cap">${esc(p.mark || 'Whole load')}
        <span>${photoWho(p)} · ${p.job ? `<a href="#/photos/${enc(p.job)}">${esc(p.job)}</a> <a href="#/photos/${enc(p.job)}/${enc(photoLoad(p))}">load ${esc(photoLoad(p))}</a>` : ''}</span>
        <span title="${esc(new Date(photoWhen(p)).toLocaleString())}">${esc(when(photoWhen(p)))}</span>
        ${deletable ? `<span class="path">${esc(photoName(p))}</span>${holdDelete()}` : ''}</figcaption>
    </figure>`).join('')}</div>`;
}

// Fills the pictures in after the grid is drawn, as each comes near the screen (a long newest-first
// list doesn't fetch every photo at once).
let photoSeen = null;
function fillPhotos() {
  photoSeen?.disconnect();
  const show = (fig) => {
    const [job, load, name] = fig.dataset.photo.split('|');
    photoUrl(job, load, name).then((url) => {
      const img = fig.querySelector('img');
      if (img && url) img.src = url;
    });
  };
  const figs = document.querySelectorAll('#main [data-photo]');
  if (!('IntersectionObserver' in window)) { figs.forEach(show); return; }
  photoSeen = new IntersectionObserver((seen) => {
    for (const e of seen) if (e.isIntersecting) { photoSeen.unobserve(e.target); show(e.target); }
  }, { rootMargin: '600px 0px' });
  figs.forEach((f) => photoSeen.observe(f));
}

// ---- Pages ----------------------------------------------------------------------------

let freshIds = new Set();

async function pageHome() {
  const [items] = await Promise.all([api(`/activity?limit=${RECENT}`), refreshHealth()]);
  const online = devices.filter((d) => d.online).length;
  return `<div class="grid">
    <div>
      <section class="panel">
        <h2>Devices <span class="muted">· ${online} connected</span></h2>
        ${devices.length ? `<div class="table-wrap"><table><thead><tr><th>Number</th><th>Name</th><th>Status</th><th>Last seen</th><th>App</th></tr></thead><tbody>${devices.map(deviceRow).join('')}</tbody></table></div>` : '<p class="muted">No iPad has connected yet. Open the app on one: it shows up here.</p>'}
        ${devices.length > 1 ? '<p class="muted">One iPad listed more than once (Safari and the home screen app, or the app installed again)? Open the extra one and merge it into the one to keep.</p>' : ''}
      </section>
      <section class="panel">
        <h2>Set up an iPad</h2>
        <p class="muted">On the iPad: open this site in Safari, then Server settings / Admin › Scan QR with camera (or scan this with the barcode scanner into the setup code box). It holds this server’s address and the access key, so don’t share a photo of it.</p>
        <div class="setup-qr" id="setup-qr">${qrHtml || QR_BUTTON}</div>
      </section>
      <section class="panel">
        <h2>Server</h2>
        ${healthList()}
      </section>
    </div>
    <section class="panel">
      <h2>Recent activity</h2>
      <div data-feed>${recent(items, '')}</div>
    </section>
  </div>`;
}

function deviceRow(d) {
  return `<tr>
    <td><span class="dot-swatch" style="--c:${esc(d.color)}"></span> ${esc(d.user ?? '')}</td>
    <td><a href="#/device/${enc(d.id)}"><b>${esc(d.name)}</b></a></td>
    <td>${d.online ? '<span class="pill ok">Connected</span>' : '<span class="muted">Not connected</span>'}</td>
    <td data-v="${esc(d.lastSeenAt ?? '')}">${d.online ? 'Now' : esc(ago(d.lastSeenAt))}</td>
    <td>${esc(d.appVersion ? `v${d.appVersion}` : '')}</td>
  </tr>`;
}

function deviceCard(d) {
  return `<a class="device${d.online ? ' online' : ''}" style="--c:${esc(d.color)}" href="#/device/${enc(d.id)}">
    <span class="dot" title="${d.online ? 'Connected' : 'Not connected'}"></span>
    <span class="device-name">${esc(d.name)}</span>
    ${d.user && d.user !== d.name ? `<span class="device-user">${esc(d.user)}</span>` : ''}
    <span class="muted">${d.online ? 'Connected' : `Seen ${esc(ago(d.lastSeenAt))}`}</span>
    <span class="device-meta">${d.appVersion ? `App v${esc(d.appVersion)} · ` : ''}${esc(d.lastIp ?? '')}</span>
  </a>`;
}

async function refreshHealth() {
  try { health = await api('/status'); } catch { health = null; }
}

function healthList() {
  if (!health) return '<p class="error">Couldn’t read /api/status.</p>';
  const c = health.conversion;
  return `<dl class="health">
    <dt>Server</dt><dd>v${esc(health.version)}${health.accessKeySet ? '' : ' · <span class="error">ACCESS_KEY not set: anyone on the network can use it</span>'}</dd>
    <dt>iPad app</dt><dd>${health.client.served ? `v${esc(health.client.version ?? '?')}` : '<span class="error">Not served: the iPad app folder (CLIENT_ROOT) has no index.html</span>'}</dd>
    <dt>PowerFab bridge</dt><dd>${c?.ok ? `Reachable (${num(c.ms)} ms) · ${esc(c.health?.mode ?? '')} mode · writes ${c.health?.writesEnabled ? 'on' : '<span class="error">off</span>'}` : `<span class="error">${esc(c?.error ?? 'Unreachable')}</span>`}</dd>
    <dt>Photos</dt><dd>${health.photosEnabled ? 'On' : 'Off'}</dd>
    <dt>Admin code</dt><dd>Set</dd>
  </dl>
  <p><a href="#/server">Full server stats and health ›</a></p>`;
}

async function pageDevice(id) {
  const d = deviceOf(id);
  if (!d) return '<p class="error">No such device.</p>';
  const [items, photos] = await Promise.all([
    api(`/activity?device=${enc(id)}&limit=${RECENT}`),
    health?.photosEnabled ? api(`/photos/recent?device=${enc(id)}&limit=24`).catch(() => []) : [],
  ]);
  const swatches = [...new Set([...PALETTE, d.color])].map((c) => `<button type="button" class="swatch${c === d.color ? ' on' : ''}" style="--c:${c}" data-color="${c}" aria-label="Colour ${c}"></button>`).join('');
  return `<p class="crumbs"><a href="#/">Devices</a> › ${esc(d.name)}</p>
  <div class="grid">
    <div>
      <section class="panel" style="border-left:6px solid ${esc(d.color)}">
        <h1>${esc(d.name)}</h1>
        <p class="muted"><b>${esc(d.user ?? '')}</b>: this iPad’s fixed number, kept for good whatever its name.</p>
        <p class="muted">${d.online ? 'Connected now' : `Last seen ${esc(ago(d.lastSeenAt))}`} · first seen ${esc(when(d.createdAt))}${d.appVersion ? ` · app v${esc(d.appVersion)}` : ''}</p>
        <form class="edit" id="form-device" data-id="${esc(id)}">
          <label for="device-name">Name (shown on every iPad and on their scans and photos; only changed here, with the admin code)</label>
          <input id="device-name" type="text" maxlength="40" value="${esc(d.name)}">
          <button class="btn primary" type="submit">Save</button>
          <label>Colour</label>
          <div class="swatches">${swatches}<input type="color" value="${esc(d.color)}" data-color-pick aria-label="Any colour"></div>
        </form>
        <p class="muted" id="device-saved"></p>
        <p class="muted">${esc(d.userAgent ?? '')}</p>
      </section>
      ${mergePanel(d)}
      ${photos.length ? `<section class="panel"><h2>Recent photos</h2>${await photoGrid(photos)}</section>` : ''}
    </div>
    <section class="panel">
      <h2>What ${esc(d.name)} did recently</h2>
      <div data-feed>${recent(items, `device=${enc(id)}`)}</div>
    </section>
  </div>`;
}

// One iPad can show up as several devices: Safari and the home screen app, and every new install of
// the app, start with their own storage, so their own device id. Merging puts them back together.
function mergePanel(d) {
  const others = devices.filter((x) => x.id !== d.id).sort((a, b) => a.number - b.number);
  if (!others.length) return '';
  return `<section class="panel">
    <h2>Same iPad as another device?</h2>
    <p class="muted">Safari and the home screen app, or the app installed again, each show up as a new device. Pick the device to keep: ${esc(d.name)}’s scans, stacks, truck checks, history and photos move to it, ${esc(d.name)} goes, and an app still using it carries on as the kept device.</p>
    <form class="edit" id="form-merge" data-id="${esc(d.id)}" data-name="${esc(d.name)}">
      <label for="merge-into">Merge ${esc(d.name)} into</label>
      <select id="merge-into">${others.map((x) => `<option value="${esc(x.id)}">${esc(x.name)}${x.user !== x.name ? ` (${esc(x.user)})` : ''} · ${x.online ? 'connected' : `seen ${esc(ago(x.lastSeenAt))}`}${x.appVersion ? ` · v${esc(x.appVersion)}` : ''}</option>`).join('')}</select>
      <button class="btn danger" type="submit">Merge</button>
    </form>
    <p class="muted" id="merge-result"></p>
  </section>`;
}

async function mergeDevice(form) {
  const into = deviceOf($('#merge-into').value);
  const out = $('#merge-result');
  if (!into) return;
  if (!confirm(`Merge ${form.dataset.name} into ${into.name}? ${form.dataset.name} goes; everything it did becomes ${into.name}’s. This can’t be undone.`)) return;
  try {
    if (!adminToken() && !(await unlock())) { out.textContent = 'Not merged: it needs the admin code.'; return; }
    const kept = await api(`/admin/devices/${enc(form.dataset.id)}/merge`, { method: 'POST', body: { into: into.id } });
    devices = await api('/devices');
    location.hash = `#/device/${enc(kept.id)}`;
  } catch (err) {
    out.textContent = err.message;
  }
}

// Every job PowerFab lets this server reach (the list the iPads pick from), with what the server has
// for each and where its photos go.
let jobFilter = '';

async function pageJobs() {
  const r = await api('/jobs/powerfab');
  const inPf = r.jobs.filter((j) => j.inPowerFab).length;
  return `<section class="panel">
    <h2>Jobs <span class="muted">· ${r.ok ? `${inPf} in PowerFab` : 'PowerFab not reachable'}</span></h2>
    ${r.ok ? `<p class="muted">Every job PowerFab gives this server's PowerFab user, open or closed: the same list the iPads pick from. Read ${esc(when(r.fetchedAt))}.</p>`
      : `<div class="banner bad"><span>Couldn’t read PowerFab’s job list: ${esc(r.error)}</span><a class="btn" href="#/settings">Settings</a></div>`}
    <input class="filter" type="search" id="job-filter" placeholder="Filter jobs" value="${esc(jobFilter)}" autocomplete="off">
    <form class="open-job" id="form-open-job"><span class="muted">A job PowerFab doesn’t list yet (to put in its piece codes or BOM ahead of time):</span>
      <input type="text" id="open-job" placeholder="Job number" autocomplete="off" spellcheck="false"> <button class="btn" type="submit">Open</button></form>
    ${r.jobs.length ? `<div style="overflow-x:auto"><table id="jobs-table"><thead><tr><th>Job</th><th>Description</th><th>Location</th><th class="num">Loads here</th><th class="num">Pieces in stacks</th><th>Last activity</th>${r.photosEnabled ? '<th>Photos go to</th>' : ''}</tr></thead><tbody>
    ${r.jobs.map((j) => `<tr class="${j.inPowerFab ? '' : 'not-pf'}" data-search="${esc(`${j.job} ${j.description} ${j.location}`.toLowerCase())}">
      <td><a href="#/job/${enc(j.job)}"><b>${esc(j.job)}</b></a>${j.inPowerFab ? '' : ' <span class="pill warn" title="The server has stacks, piece codes or a BOM for it, but PowerFab didn’t list it">not in PowerFab</span>'}</td>
      <td>${esc(j.description)}</td><td>${esc(j.location)}</td>
      <td class="num">${j.loads || ''}</td><td class="num">${j.pieces || ''}</td><td data-v="${esc(j.lastAt ?? '')}">${j.lastAt ? esc(ago(j.lastAt)) : ''}</td>
      ${r.photosEnabled ? `<td class="path">${j.photoError ? `<span class="error">${esc(j.photoError)}</span>` : `${esc(j.photoFolder ?? '')}<br><span class="muted">${j.photoRule === 'default' ? 'default' : `rule ${esc(j.photoRule ?? '')}`}</span>`}</td>` : ''}
    </tr>`).join('')}
    </tbody></table></div>` : '<p class="muted">No jobs.</p>'}
    ${r.photosEnabled ? '<p class="muted">Photo folders come from the folder rules: <a href="#/settings">Settings › Photo folders</a>.</p>' : ''}
  </section>`;
}

function filterJobs() {
  const q = jobFilter.trim().toLowerCase();
  document.querySelectorAll('#jobs-table tbody tr').forEach((tr) => { tr.hidden = q && !tr.dataset.search.includes(q); });
}

async function pageJob(job) {
  const [loads, items] = await Promise.all([api(`/jobs/${enc(job)}/loads`), api(`/activity?job=${enc(job)}&limit=${RECENT}`)]);
  return `<p class="crumbs"><a href="#/jobs">Jobs</a> › ${esc(job)}</p>
  <div class="grid wide-left">
    <section class="panel"><h1>Job ${esc(job)}</h1>
      <p class="muted">Loads the iPads have opened. PowerFab itself has the full list.</p>
      ${loads.length ? `<div class="table-wrap"><table><thead><tr><th>Load</th><th class="num">Stacks</th><th class="num">Pieces</th><th class="num">Weight</th><th>Truck check</th><th>Changed</th></tr></thead><tbody>
      ${loads.map((l) => {
        const t = loadTotals(l);
        return `<tr><td><a href="#/load/${enc(l.loadId)}"><b>Load ${esc(l.loadNumber)}</b></a></td><td class="num">${l.stacks.length}</td><td class="num">${t.pieces}</td><td class="num">${lbs(t.weight)}</td><td>${checkPill(l)}</td><td data-v="${esc(l.updatedAt ?? '')}">${esc(ago(l.updatedAt))}</td></tr>`;
      }).join('')}</tbody></table></div>` : '<p class="muted">No loads yet.</p>'}
    </section>
    <section class="panel"><h2>Activity on ${esc(job)}</h2><div data-feed>${recent(items, `job=${enc(job)}`)}</div></section>
  </div>
  ${await bomPanel(job)}
  ${await codesPanel(job)}`;
}

// The job's BOM slot (docs/JOB-BOM.md): the workbook the BOM script makes, for transmittals and
// other details PowerFab doesn't have. Information only.
async function bomPanel(job) {
  let info = null;
  try { info = (await api(`/jobs/${enc(job)}/bom/info`)).info; } catch { /* 404: empty slot */ }
  const open = Boolean(adminToken());
  const off = open ? '' : ' disabled';
  return `<section class="panel" id="bom-panel" data-bom-job="${esc(job)}">
    <h2>BOM <span class="muted">· ${info ? `${num(info.assemblies)} assemblies` : 'none yet'}</span></h2>
    <p class="muted">The BOM workbook for this job (the “Master BOM” sheet is read). It tells the iPads which transmittal each assembly is in, with its due date, paint / notes and revision. Information only: it never changes scanning or shipping. Upload again when there’s a newer one.${open ? '' : ' Changing it needs the admin code.'}</p>
    ${info ? `<dl class="bom-info">
      <dt>File</dt><dd>${esc(info.fileName)}</dd>
      <dt>Uploaded</dt><dd>${esc(when(info.uploadedAt))}${info.uploadedBy ? ` by ${esc(info.uploadedBy)}` : ''}</dd>
      <dt>Transmittals</dt><dd>${info.transmittals.length ? info.transmittals.map(esc).join(', ') : '<span class="muted">none in the file</span>'}</dd>
      ${info.bomJob ? `<dt>BOM’s job #</dt><dd>${esc(info.bomJob)}${info.bomJob.toUpperCase() !== job.toUpperCase() ? ' <span class="pill warn">not this job</span>' : ''}</dd>` : ''}
    </dl>` : ''}
    ${open ? '' : '<p><button class="btn" type="button" data-unlock>Enter code to change</button></p>'}
    <form id="form-bom" class="codes-form"><p><input type="file" id="bom-file" accept=".xlsx,.csv,.txt,.tsv"${off}>
      <button class="btn primary" type="submit"${off}>Upload</button>
      ${info ? `<button class="btn" type="button" data-bom-clear${off}>Remove</button>` : ''}</p></form>
    <div id="bom-out"></div>
  </section>`;
}

async function uploadBom() {
  const job = $('#bom-panel').dataset.bomJob;
  const file = $('#bom-file').files?.[0];
  const out = $('#bom-out');
  if (!file) { out.innerHTML = '<p class="error">Pick the BOM file first.</p>'; return; }
  out.textContent = 'Reading…';
  try {
    const res = await fetch(`/api/admin/jobs/${enc(job)}/bom`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key()}`, 'X-Terra-Admin': adminToken(), 'X-File-Name': encodeURIComponent(file.name), 'Content-Type': 'application/octet-stream' },
      body: file,
    });
    const r = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(r.detail || r.title || `Server error ${res.status}`);
    await draw();
    $('#bom-out').innerHTML = `<p class="ok-text">Read ${num(r.info.assemblies)} assemblies from ${num(r.info.lines)} lines${r.info.sheet ? ` (sheet “${esc(r.info.sheet)}”)` : ''}.</p>`
      + (r.otherJob ? `<p class="error">The BOM says it is for job ${esc(r.otherJob)}, not ${esc(job)}. Check it’s in the right job.</p>` : '');
  } catch (err) {
    out.innerHTML = `<p class="error">${esc(err.message)}</p>`;
  }
}

let bomClearArmedAt = 0;
async function clearBom(btn) {
  const job = $('#bom-panel').dataset.bomJob;
  if (Date.now() - bomClearArmedAt > 5000) {
    bomClearArmedAt = Date.now();
    btn.textContent = 'Tap again to remove it';
    return;
  }
  bomClearArmedAt = 0;
  try {
    await api(`/admin/jobs/${enc(job)}/bom`, { method: 'DELETE' });
    await draw();
  } catch (err) {
    $('#bom-out').innerHTML = `<p class="error">${esc(err.message)}</p>`;
  }
}

// Piece codes (docs/PIECE-CODES.md): on some jobs every piece has its own code. Seen by anyone with
// the key; changed with the admin code.
async function codesPanel(job) {
  const r = await api(`/jobs/${enc(job)}/codes?since=9007199254740991`);
  const s = r.settings;
  const open = Boolean(adminToken());
  const off = open ? '' : ' disabled';
  return `<section class="panel" id="codes-panel" data-codes-job="${esc(job)}">
    <h2>Piece codes <span class="muted">· ${s.enabled ? 'on' : 'off'} · ${num(r.count)} code${r.count === 1 ? '' : 's'}</span></h2>
    <p class="muted">For jobs where every piece has its own code (a mark with 40 pieces has 40 codes): scanning a code loads or truck checks that one piece. Off, the job works by mark as usual.${open ? '' : ' Changing this needs the admin code.'}</p>
    ${open ? '' : '<p><button class="btn" type="button" data-unlock>Enter code to change</button></p>'}
    <form id="form-codes" class="codes-form">
      <label class="check"><input type="checkbox" id="codes-enabled"${s.enabled ? ' checked' : ''}${off}> Piece codes on for job ${esc(job)}</label>
      <div class="field"><label for="codes-pattern">What a code looks like</label>
        <input type="text" id="codes-pattern" value="${esc(s.pattern)}" spellcheck="false" autocomplete="off"${off}>
        <div class="help">A regex. A scan the job's list doesn't have yet counts as a code when it matches this, and as a mark when it doesn't. Blank: <code>${esc('^[A-Za-z0-9]{12,}$')}</code> (12 or more letters and digits, no dashes). A named group <code>(?&lt;code&gt;…)</code> takes just that part of the scan, e.g. <code>${esc('id=(?<code>[A-Z0-9]+)')}</code> for a QR code holding a link.</div></div>
      <label class="check"><input type="checkbox" id="codes-learn"${s.learn ? ' checked' : ''}${off}> A code not on the list is paired on the iPad (scan the code, then its mark). Off: it is refused.</label>
      <p><button class="btn primary" type="submit"${off}>Save</button> <span id="codes-saved" class="muted"></span></p>
    </form>
    <h3>Add codes</h3>
    <p class="muted">Pick an export file (a CSV with a first line naming its columns: Barcode, Assembly, Sequence, Status, Description, Weight…), or paste one code per line: code, mark, sequence, description, weight. The description and weight are printed on the piece labels (Labels tab). Importing the same export again later refreshes each piece's status.</p>
    <p><input type="file" id="codes-file" accept=".csv,.txt,.tsv,text/csv,text/plain"${off}></p>
    <textarea id="codes-text" rows="6" placeholder="One per line: code, mark, sequence, description, weight (all after the mark optional). Paste from a spreadsheet works too."${off}></textarea>
    <label class="check"><input type="checkbox" id="codes-overwrite"${off}> Move a code already paired with another mark to the mark in this list</label>
    <p class="codes-actions"><button class="btn primary" type="button" data-codes-import${off}>Add to the list</button>
      <button class="btn" type="button" data-codes-clear${off || (r.count ? '' : ' disabled')}>Remove all ${num(r.count)} codes</button></p>
    <div id="codes-out"></div>
    <h3>Write codes into PowerFab</h3>
    <p class="muted">Puts each code into one piece’s <b>Instance location</b> in PowerFab (the only per-piece field PowerFab’s API can write; cost code, remarks and user fields can’t be changed through it). A mark with 9 pieces in a sequence gets its 9 codes on instances 1 to 9. Nothing changes in PowerFab until you press Write. If your shop uses instance location for yard locations, don’t use this.</p>
    <p class="codes-actions"><button class="btn" type="button" data-slot-preview${off || (r.count ? '' : ' disabled')}>Preview</button>
      <button class="btn" type="button" data-slot-clear${off}>Clear the codes written</button></p>
    <div id="slot-out"></div>
  </section>`;
}

// Writing piece codes into PowerFab's instance location (PowerFabSlot.cs on the server).
async function previewSlot() {
  const job = $('#codes-panel').dataset.codesJob;
  const out = $('#slot-out');
  out.innerHTML = '<p class="muted">Reading the job’s assemblies from PowerFab…</p>';
  try {
    const r = await api(`/admin/jobs/${enc(job)}/codes/powerfab`);
    let html = `<p class="ok-text">${num(r.writeCount)} code${r.writeCount === 1 ? '' : 's'} to write · ${num(r.doneCount)} already in PowerFab · ${num(r.skippedCount)} can’t be written. PowerFab has ${num(r.assemblies)} mark/sequence${r.assemblies === 1 ? '' : 's'} on job ${esc(job)}.</p>`;
    if (r.writeCount) {
      html += `<div style="overflow-x:auto;max-height:24rem"><table><thead><tr><th>Code</th><th>Mark</th><th>Seq</th><th>Piece</th></tr></thead><tbody>${r.write.map((w) => `<tr><td><code>${esc(w.code)}</code></td><td>${esc(w.mainMark)}</td><td>${esc(w.sequence)}</td><td>${w.instance}</td></tr>`).join('')}</tbody></table></div>`;
      if (r.writeCount > r.write.length) html += `<p class="muted">…and ${num(r.writeCount - r.write.length)} more.</p>`;
      const now = Math.min(r.writeCount, r.maxPerRun);
      html += `<p><button class="btn primary" type="button" data-slot-write="${r.writeCount}">Write ${num(now)} code${now === 1 ? '' : 's'} into PowerFab</button>${r.writeCount > now ? ` <span class="muted">(${num(r.maxPerRun)} per press; press again for the rest)</span>` : ''}</p>`;
    }
    if (r.skippedCount) html += `<p class="error">Can’t be written:</p><ul>${r.skipped.map((k) => `<li><code>${esc(k.code)}</code>: ${esc(k.reason)}</li>`).join('')}</ul>${r.skippedCount > r.skipped.length ? `<p class="muted">…and ${num(r.skippedCount - r.skipped.length)} more.</p>` : ''}`;
    out.innerHTML = html;
  } catch (err) {
    out.innerHTML = `<p class="error">${esc(err.message)}</p>`;
  }
}

async function writeSlot(btn) {
  const job = $('#codes-panel').dataset.codesJob;
  const out = $('#slot-out');
  btn.disabled = true;
  out.innerHTML = '<p class="muted">Writing into PowerFab, one code at a time…</p>';
  try {
    const r = await api(`/admin/jobs/${enc(job)}/codes/powerfab`, { method: 'POST', body: { expected: Number(btn.dataset.slotWrite) } });
    let html = `<p class="ok-text">Wrote ${num(r.written)} code${r.written === 1 ? '' : 's'} into PowerFab.${r.left > 0 ? ` ${num(r.left)} left: press Preview again.` : ''}</p>`;
    if (r.failed.length) html += `<p class="error">PowerFab refused ${num(r.failed.length)}${r.stopped ? ' (stopped after 3 in a row)' : ''}:</p><ul>${r.failed.map((f) => `<li><code>${esc(f.code)}</code> (${esc(f.mark)}, seq ${esc(f.sequence)}, piece ${f.instance}): ${esc(f.error)}</li>`).join('')}</ul>`;
    out.innerHTML = html;
  } catch (err) {
    out.innerHTML = `<p class="error">${esc(err.message)}</p>`;
  }
}

async function clearSlot(btn) {
  const job = $('#codes-panel').dataset.codesJob;
  if (btn.dataset.armed !== '1') {
    btn.dataset.armed = '1';
    btn.textContent = 'Press again to clear them in PowerFab';
    setTimeout(() => { btn.dataset.armed = ''; btn.textContent = 'Clear the codes written'; }, 4000);
    return;
  }
  const out = $('#slot-out');
  btn.disabled = true;
  out.innerHTML = '<p class="muted">Clearing…</p>';
  try {
    const r = await api(`/admin/jobs/${enc(job)}/codes/powerfab`, { method: 'DELETE' });
    let html = `<p class="ok-text">Cleared ${num(r.cleared)} piece${r.cleared === 1 ? '' : 's'} in PowerFab.</p>`;
    if (r.failed.length) html += `<p class="error">PowerFab refused: ${r.failed.map((f) => `${esc(f.code)}: ${esc(f.error)}`).join('; ')}</p>`;
    out.innerHTML = html;
  } catch (err) {
    out.innerHTML = `<p class="error">${esc(err.message)}</p>`;
  } finally {
    btn.disabled = false;
    btn.dataset.armed = '';
    btn.textContent = 'Clear the codes written';
  }
}

async function saveCodeSettings() {
  const job = $('#codes-panel').dataset.codesJob;
  const out = $('#codes-saved');
  out.textContent = 'Saving…';
  try {
    await api(`/admin/jobs/${enc(job)}/codes/settings`, { method: 'PUT', body: { enabled: $('#codes-enabled').checked, pattern: $('#codes-pattern').value.trim(), learn: $('#codes-learn').checked } });
    await draw();
    $('#codes-saved').textContent = 'Saved. The iPads use it now.';
  } catch (err) {
    out.textContent = err.message;
    out.className = 'error';
  }
}

async function importCodes() {
  const job = $('#codes-panel').dataset.codesJob;
  const out = $('#codes-out');
  out.textContent = 'Adding…';
  try {
    const r = await api(`/admin/jobs/${enc(job)}/codes/import`, { method: 'POST', body: { text: $('#codes-text').value, overwrite: $('#codes-overwrite').checked } });
    const lines = [`Read ${num(r.read)} line${r.read === 1 ? '' : 's'}: ${num(r.added)} added, ${num(r.updated)} changed, ${num(r.unchanged)} already there.`];
    if (r.conflictCount) lines.push(`${num(r.conflictCount)} already paired with another mark, left as they were (tick “Move a code…” to change them): ${r.conflicts.map((c) => `${esc(c.code)} is ${esc(c.mark)}, not ${esc(c.wanted)}`).join('; ')}`);
    if (r.errorCount) lines.push(`${num(r.errorCount)} line${r.errorCount === 1 ? '' : 's'} skipped: ${r.errors.map(esc).join(' ')}`);
    const statuses = Object.entries(r.statuses ?? {});
    const pattern = $('#codes-pattern')?.value.trim();
    await draw();
    let html = lines.map((l, i) => `<p class="${i ? 'error' : 'ok-text'}">${l}</p>`).join('');
    if (r.bom && r.bom.inBom < r.bom.marks) html += `<p class="${r.bom.inBom * 2 < r.bom.marks ? 'error' : 'muted'}">${num(r.bom.inBom)} of the list’s ${num(r.bom.marks)} marks are in this job’s BOM.${r.bom.inBom * 2 < r.bom.marks ? ' Is this list for another job?' : ''}</p>`;
    if (statuses.length) html += `<p class="muted">Status in the file (kept, but not shown on the iPads: it isn’t live): ${statuses.map(([k, n]) => `${esc(k)} ${num(n)}`).join(' · ')}</p>`;
    if (r.suggestedPattern && r.suggestedPattern !== pattern) {
      html += `<p class="muted">These codes all look like <code>${esc(r.suggestedPattern)}</code>. <button class="btn" type="button" data-codes-pattern="${esc(r.suggestedPattern)}">Use it as the code pattern</button></p>`;
    }
    $('#codes-out').innerHTML = html;
  } catch (err) {
    out.innerHTML = `<p class="error">${esc(err.message)}</p>`;
  }
}

let clearArmedAt = 0;
async function clearCodes(btn) {
  const job = $('#codes-panel').dataset.codesJob;
  if (Date.now() - clearArmedAt > 5000) {
    clearArmedAt = Date.now();
    btn.textContent = 'Tap again to remove them all';
    return;
  }
  clearArmedAt = 0;
  try {
    const r = await api(`/admin/jobs/${enc(job)}/codes`, { method: 'DELETE' });
    await draw();
    $('#codes-out').innerHTML = `<p class="ok-text">Removed ${num(r.removed)} codes.</p>`;
  } catch (err) {
    $('#codes-out').innerHTML = `<p class="error">${esc(err.message)}</p>`;
  }
}

async function pageLoad(loadId, query) {
  const state = await api(`/loads/${enc(loadId)}`);
  const [items, photoList] = await Promise.all([
    api(`/activity?load=${enc(loadId)}&limit=${RECENT}`),
    health?.photosEnabled && state.job ? api(`/photos/${enc(state.job)}/${enc(state.loadNumber)}`).then((r) => r.files.map((f) => ({ ...f, job: state.job, load: state.loadNumber }))).catch(() => []) : [],
  ]);
  const t = loadTotals(state);
  const check = checkStatus(state);
  const focus = query.get('stack');
  const stacks = state.stacks.map((st) => {
    const w = st.items.reduce((n, e) => n + (Number(e.weight) || 0), 0);
    const pallet = st.pallet ? `<span class="pill">Pallet: ${num(st.items.length)} × <span class="mark">${esc(st.pallet.mark)}</span> · ${num(st.pallet.photos)} photo${st.pallet.photos === 1 ? '' : 's'}</span>` : '';
    return `<section class="stack" id="stack-${esc(st.id)}"${st.id === focus ? ' style="outline:2px solid var(--accent)"' : ''}>
      <div class="stack-head"><b>${esc(st.name)}</b>${pallet}<span class="muted">${st.items.length} pcs · ${lbs(w)}</span>${st.createdBy ? `<span class="muted">made by ${who(st.createdBy)}</span>` : ''}</div>
      ${st.items.length ? `<table><thead><tr><th>#</th><th>Mark</th><th>Seq</th><th>Description</th><th class="num">Weight</th><th>Scanned by</th><th>When</th>${state.truckCheck ? '<th>Checked</th>' : ''}</tr></thead><tbody>
      ${st.items.map((e, i) => {
        const scan = check.checked.get(e.id);
        return `<tr class="${e.pending ? 'pending' : ''}${e.manual ? ' manual' : ''}">
          <td>${i + 1}</td><td class="mark"><a href="#/mark/${enc(e.mark)}?job=${enc(state.job)}">${esc(e.mark)}</a>${e.code ? `<br><span class="muted code">${esc(e.code)}</span>` : ''}</td><td>${esc(e.sequence)}</td>
          <td>${e.pending ? 'Waiting on PowerFab…' : e.removing ? 'Being taken off…' : esc(e.description ?? '')}${e.manual ? ' <span class="pill warn">typed</span>' : ''}</td>
          <td class="num">${lbs(e.weight)}</td><td>${who(e.scannedBy)}</td><td data-v="${esc(e.scannedAt ?? '')}">${e.scannedAt ? esc(when(e.scannedAt)) : '<span class="muted">loaded in PowerFab</span>'}</td>
          ${state.truckCheck ? `<td>${scan ? `✓ ${who(scan.scannedBy, 'solo')}` : ''}</td>` : ''}</tr>`;
      }).join('')}</tbody></table>` : '<p class="muted" style="padding:.5rem .85rem">Empty.</p>'}
    </section>`;
  }).join('');
  return `<p class="crumbs"><a href="#/jobs">Jobs</a> › <a href="#/job/${enc(state.job)}">${esc(state.job)}</a> › Load ${esc(state.loadNumber)}</p>
  <div class="grid wide-left">
    <div>
      <section class="panel">
        <h1>Load ${esc(state.loadNumber)} <span class="muted">· ${esc(state.job)}</span></h1>
        <div class="stats">
          <div class="stat"><b>${t.pieces}</b><span>pieces</span></div>
          <div class="stat"><b>${lbs(t.weight)}</b><span>weight</span></div>
          <div class="stat"><b>${state.stacks.length}</b><span>stacks</span></div>
          <div class="stat"><b>${checkPill(state)}</b><span>shared truck check</span></div>
        </div>
        ${stacks}
      </section>
      ${health?.photosEnabled ? `<section class="panel"><h2>Photos</h2>${await photoGrid(photoList.slice().reverse(), { empty: 'No photos of this load.' })}</section>` : ''}
    </div>
    <section class="panel"><h2>Activity on this load</h2><div data-feed>${recent(items, `load=${enc(loadId)}&loadNumber=${enc(state.loadNumber)}`)}</div></section>
  </div>`;
}

async function pageMark(mark, query) {
  const job = query.get('job') ?? '';
  const items = await api(`/activity?mark=${enc(mark)}${job ? `&job=${enc(job)}` : ''}&limit=${RECENT}`);
  return `<p class="crumbs">${job ? `<a href="#/job/${enc(job)}">${esc(job)}</a> › ` : ''}Piece ${esc(mark)}</p>
    <section class="panel"><h1 class="mark">${esc(mark)}</h1><h2>Everything done with this mark</h2><div data-feed>${recent(items, `mark=${enc(mark)}${job ? `&job=${enc(job)}` : ''}`)}</div></section>`;
}

// Photos: every job with photos › its loads › the photos, read from the photo folders (so photos
// put there by hand or from before this server show too), or every photo the most recently taken
// first. Tap a photo for the big viewer (the same as the iPads': arrows step through). Deleting is
// on this board only: hold the button for a second (the admin code is already in, or is asked for).
let photoJobFilter = '';
const NEWEST_PAGE = 60;
let newestShown = NEWEST_PAGE;

function photoTabs(active) {
  return `<div class="tabs"><a href="#/photos" class="${active === 'jobs' ? 'active' : ''}">By job</a><a href="#/photos?view=newest" class="${active === 'newest' ? 'active' : ''}">Newest first</a></div>`;
}

async function pagePhotos([job, load] = [], query = new URLSearchParams()) {
  if (!health) await refreshHealth();
  if (!health?.photosEnabled) return '<section class="panel"><h2>Photos</h2><p class="muted">Photos are off on this server (PHOTOS_ENABLED). See Docs › Photos.</p></section>';
  const holdNote = 'Tap a photo to see it big. To delete, hold <b>Hold to delete</b> for a second: the photo moves into its load’s <code>.deleted</code> folder, so it can be put back by hand.';
  if (job && load) {
    const r = await api(`/browse/${enc(job)}/${enc(load)}`);
    const files = r.files.slice().reverse().map((f) => ({ ...f, job, load }));
    return `<p class="crumbs"><a href="#/photos">Photos</a> › <a href="#/photos/${enc(job)}">${esc(job)}</a> › Load ${esc(load)}</p>
      <section class="panel"><h2>Job ${esc(job)} · load ${esc(load)} <span class="muted">· ${files.length} photo${files.length === 1 ? '' : 's'}</span></h2>
        <p class="muted path">Stored in ${esc(r.folder ?? '')}</p>
        <p class="muted">${holdNote} <a href="#/job/${enc(job)}">Job ${esc(job)}’s loads and stacks ›</a></p>
        ${await photoGrid(files, { empty: 'No photos of this load.', deletable: true })}</section>`;
  }
  if (job) {
    const r = await api(`/browse/${enc(job)}`);
    return `<p class="crumbs"><a href="#/photos">Photos</a> › ${esc(job)}</p>
      <section class="panel"><h2>Job ${esc(job)} <span class="muted">· ${r.loads.length} load${r.loads.length === 1 ? '' : 's'} with photos</span></h2>
        <p class="muted path">Stored in ${esc(r.folder ?? '')}</p>
        ${r.loads.length ? `<table><thead><tr><th>Load</th><th class="num">Photos</th><th>Last photo</th><th>Folder</th></tr></thead><tbody>
          ${r.loads.map((l) => `<tr><td><a href="#/photos/${enc(job)}/${enc(l.load)}"><b>Load ${esc(l.load)}</b></a></td><td class="num">${num(l.photos)}</td><td data-v="${esc(l.lastAt ?? '')}">${l.lastAt ? esc(ago(l.lastAt)) : ''}</td><td class="path">${esc(l.folder ?? '')}</td></tr>`).join('')}
        </tbody></table>` : '<p class="muted">No photos for this job.</p>'}</section>`;
  }
  if (query.get('view') === 'newest') {
    const r = await api(`/photos/newest?limit=${newestShown}`);
    return `${photoTabs('newest')}
      <section class="panel"><h2>Newest photos <span class="muted">· ${num(r.total)} in all</span></h2>
        <p class="muted">Every photo in every job’s folder, the most recently taken first (by when the iPad took it; photos copied in by hand by the file’s date). ${holdNote}</p>
        ${await photoGrid(r.photos, { empty: 'No photos yet.', deletable: true })}
        ${r.photos.length < r.total ? `<p><button class="btn more" type="button" data-newest-more>Show ${num(Math.min(NEWEST_PAGE, r.total - r.photos.length))} more (${num(r.photos.length)} of ${num(r.total)} shown)</button></p>` : ''}
      </section>`;
  }
  const [r, recent] = await Promise.all([api('/browse'), api('/photos/newest?limit=24')]);
  return `${photoTabs('jobs')}
    <section class="panel"><h2>Photos <span class="muted">· ${r.jobs.length} job${r.jobs.length === 1 ? '' : 's'}</span></h2>
      <p class="muted">Every job with photos in its folder. Pick one, then a load. The iPads have the same explorer (home screen › Photos), look only.</p>
      <input class="filter" type="search" id="photo-job-filter" placeholder="Filter jobs" value="${esc(photoJobFilter)}" autocomplete="off">
      ${r.jobs.length ? `<div style="overflow-x:auto"><table id="photo-jobs-table"><thead><tr><th>Job</th><th>Description</th><th class="num">Loads</th><th class="num">Photos</th><th>Last photo</th><th>Folder</th></tr></thead><tbody>
        ${r.jobs.map((j) => `<tr data-search="${esc(`${j.job} ${j.description}`.toLowerCase())}"><td><a href="#/photos/${enc(j.job)}"><b>${esc(j.job)}</b></a></td><td>${esc(j.description)}</td><td class="num">${num(j.loads)}</td><td class="num">${num(j.photos)}</td><td data-v="${esc(j.lastAt ?? '')}">${j.lastAt ? esc(ago(j.lastAt)) : ''}</td><td class="path">${esc(j.folder ?? '')}</td></tr>`).join('')}
      </tbody></table></div>` : '<p class="muted">No photos yet.</p>'}
    </section>
    <section class="panel"><h2>Latest taken <span class="muted">· <a href="#/photos?view=newest">all, newest first ›</a></span></h2>${await photoGrid(recent.photos, { deletable: true })}</section>`;
}

function filterPhotoJobs() {
  const q = photoJobFilter.trim().toLowerCase();
  document.querySelectorAll('#photo-jobs-table tbody tr').forEach((tr) => { tr.hidden = q && !tr.dataset.search.includes(q); });
}

// ---- Photo viewer (like the iPads': big picture, who and when, arrows step through the grid) ----

const viewer = { list: [], i: 0, deleted: false };

async function openViewer(gridId, i) {
  viewer.list = grids.get(gridId) ?? [];
  viewer.i = i;
  viewer.deleted = false;
  if (!$('#dlg-photo').open) $('#dlg-photo').showModal();
  drawViewer();
}

function closeViewer() {
  $('#dlg-photo').close();
}

async function drawViewer() {
  const p = viewer.list[viewer.i];
  if (!p) { closeViewer(); return; }
  const [job, load, name] = [photoJob(p), photoLoad(p), photoName(p)];
  $('#photo-title').innerHTML = `<b>${esc(p.mark || 'Whole load')}</b> · <a href="#/photos/${enc(job)}" data-viewer-link>Job ${esc(job)}</a> · <a href="#/photos/${enc(job)}/${enc(load)}" data-viewer-link>load ${esc(load)}</a>`;
  $('#photo-meta').innerHTML = [`Taken by ${photoWho(p)}`, esc(new Date(photoWhen(p)).toLocaleString()), p.bytes ? esc(bytes(p.bytes)) : '', `<span class="path">${esc(name)}</span>`].filter(Boolean).join(' · ');
  $('#photo-count').textContent = `${viewer.i + 1} of ${viewer.list.length}`;
  $('#photo-prev').disabled = viewer.i === 0;
  $('#photo-next').disabled = viewer.i === viewer.list.length - 1;
  const img = $('#photo-img');
  img.removeAttribute('src');
  img.alt = name;
  const url = await photoUrl(job, load, name);
  if (viewer.list[viewer.i] === p) img.src = url;
  // The next one is fetched ahead, so stepping is quick.
  const next = viewer.list[viewer.i + 1];
  if (next) photoUrl(photoJob(next), photoLoad(next), photoName(next));
}

function stepViewer(by) {
  const i = viewer.i + by;
  if (i < 0 || i >= viewer.list.length) return;
  viewer.i = i;
  drawViewer();
}

// Deletes one photo (the hold is the confirmation). Locked: asks for the admin code, then goes on.
async function deletePhoto(id) {
  const [job, load, name] = id.split('|');
  try {
    await api(`/admin/photos/${enc(job)}/${enc(load)}/${enc(name)}`, { method: 'DELETE' });
  } catch (err) {
    if (err.problem?.locked) { if (await unlock()) deletePhoto(id); return; }
    window.alert(err.message);
    return;
  }
  const url = photoUrls.get(`${job}/${load}/${name}`);
  if (url) URL.revokeObjectURL(url);
  photoUrls.delete(`${job}/${load}/${name}`);
  document.querySelectorAll('#main [data-photo]').forEach((f) => { if (f.dataset.photo === id) f.remove(); });
  for (const list of grids.values()) {
    const at = list.findIndex((p) => photoId(p) === id);
    if (at >= 0) list.splice(at, 1);
  }
  if ($('#dlg-photo').open) {
    viewer.deleted = true;
    if (viewer.i >= viewer.list.length) viewer.i = viewer.list.length - 1;
    if (viewer.list.length) drawViewer(); else closeViewer();
  }
}

// Press and hold: the button fills over HOLD_MS, and the photo is deleted when it is full. Lifting
// the finger (or sliding off) early does nothing; a plain tap says to hold.
let holding = null; // { btn, timer }

const holdLabel = (btn, text) => { const l = btn.querySelector('span'); if (l) l.textContent = text; };

function startHold(btn) {
  stopHold();
  clearTimeout(btn.hint);
  holdLabel(btn, 'Keep holding…');
  btn.classList.add('holding');
  holding = {
    btn,
    timer: setTimeout(() => {
      holding = null;
      btn.classList.remove('holding');
      holdLabel(btn, 'Hold to delete');
      btn.dataset.held = String(Date.now());
      const id = btn.closest('[data-photo]')?.dataset.photo ?? (viewer.list[viewer.i] && photoId(viewer.list[viewer.i]));
      if (id) deletePhoto(id);
    }, HOLD_MS),
  };
}

function stopHold() {
  if (!holding) return;
  clearTimeout(holding.timer);
  holding.btn.classList.remove('holding');
  const btn = holding.btn;
  btn.hint = setTimeout(() => holdLabel(btn, 'Hold to delete'), 1500);
  holding = null;
}

function bindHold(root) {
  root.addEventListener('pointerdown', (e) => {
    const btn = e.target.closest('[data-photo-delete]');
    if (btn && e.button === 0) startHold(btn);
  });
  root.addEventListener('pointerup', stopHold);
  root.addEventListener('pointercancel', stopHold);
  root.addEventListener('pointerout', (e) => { if (holding && e.target.closest?.('[data-photo-delete]') === holding.btn && !holding.btn.contains(e.relatedTarget)) stopHold(); });
  root.addEventListener('contextmenu', (e) => { if (e.target.closest('[data-photo-delete]')) e.preventDefault(); });
  // A keyboard hold: Space or Enter held down.
  root.addEventListener('keydown', (e) => {
    const btn = e.target.closest?.('[data-photo-delete]');
    if (btn && (e.key === ' ' || e.key === 'Enter')) { e.preventDefault(); if (!e.repeat) startHold(btn); }
  });
  root.addEventListener('keyup', (e) => { if (e.key === ' ' || e.key === 'Enter') stopHold(); });
  root.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-photo-delete]');
    if (!btn) return;
    e.preventDefault();
    if (Date.now() - Number(btn.dataset.held || 0) < 800) return;
    // A tap: say to hold (stopHold has already set the label back in a moment).
    holdLabel(btn, 'Hold for 1 second');
  });
}

// ---- Admin code -------------------------------------------------------------------------

const PIN_KEYS = ['7', '8', '9', '4', '5', '6', '1', '2', '3', 'clear', '0', 'back'];
let pad = null;

function renderPin() {
  const display = $('#pin-display');
  display.innerHTML = pad.value ? '<i></i>'.repeat(pad.value.length) : '<span class="placeholder">4 to 8 digits</span>';
  $('#pin-ok').disabled = pad.value.length < 4;
}

function pressPin(k) {
  if (!pad) return;
  if (k === 'back') pad.value = pad.value.slice(0, -1);
  else if (k === 'clear') pad.value = '';
  else if (/^\d$/.test(k) && pad.value.length < 8) pad.value += k;
  $('#pin-error').textContent = '';
  renderPin();
}

function closePin(result) {
  const p = pad;
  pad = null;
  if ($('#dlg-pin').open) $('#dlg-pin').close();
  p?.resolve(result);
}

// Opens the keypad. Resolves with the digits entered, or null on Cancel.
function openPinPad({ title = 'Admin code', note = '', error = '', okLabel = 'Unlock' } = {}) {
  if (pad) closePin(null);
  return new Promise((resolve) => {
    pad = { value: '', resolve };
    $('#pin-title').textContent = title;
    $('#pin-note').textContent = note;
    $('#pin-error').textContent = error;
    $('#pin-ok').textContent = okLabel;
    $('#pin-keys').innerHTML = PIN_KEYS.map((k) => `<button class="btn key${k.length > 1 ? ' key-fn' : ''}" type="button" data-pin="${k}">${k === 'back' ? '&#9003;' : k === 'clear' ? 'Clear' : k}</button>`).join('');
    const dlg = $('#dlg-pin');
    dlg.classList.remove('shake');
    if (error) requestAnimationFrame(() => dlg.classList.add('shake'));
    renderPin();
    if (!dlg.open) dlg.showModal();
    $('#pin-ok').focus({ preventScroll: true });
  });
}

// Asks for the admin code. Resolves true once unlocked. The server makes up the first code itself
// (DATA_DIR\\admin-code.txt on the server) so nobody who merely reaches it can pick one.
async function unlock() {
  let lock;
  try { lock = await api('/admin/lock'); } catch (err) { return false; }
  if (lock.unlocked) { drawLockButton(); return true; }
  let error = lock.retryAfter ? `Too many wrong codes. Try again in ${lock.retryAfter} s.` : '';
  for (;;) {
    const pin = await openPinPad({ title: 'Admin code', note: 'The admin board is locked. It stays open on this device for 30 minutes after the code. The code in use is in data\\admin-code.txt in the server’s install folder.', error });
    if (pin === null) return false;
    try {
      const r = await api('/admin/unlock', { method: 'POST', body: { pin } });
      setAdminToken(r.token, r.until);
      return true;
    } catch (err) {
      error = err.message;
    }
  }
}

function lockedPage() {
  return `<section class="panel locked-panel">
    <div class="big" aria-hidden="true">🔒</div>
    <h1>The admin board is locked</h1>
    <p class="muted">Enter the admin code (the same one the iPads use). This device then stays unlocked for 30 minutes.</p>
    <p><button class="btn btn-lg primary" type="button" data-unlock>Enter code</button></p>
  </section>`;
}

async function lockNow() {
  try { await api('/admin/lock', { method: 'POST' }); } catch { /* locked anyway */ }
  setAdminToken('');
  draw();
}

// Runs a locked page: asks for the code first when needed.
async function locked(what, page) {
  // The keypad opens by itself when the page is opened, not on a live redraw after Cancel.
  const ask = redrawReason === 'nav';
  if (!adminToken()) {
    if (ask) setTimeout(async () => { if (await unlock()) draw(); }, 0);
    return lockedPage();
  }
  try {
    return await page();
  } catch (err) {
    if (err.status === 403 && err.problem?.locked) {
      if (ask) setTimeout(async () => { if (await unlock()) draw(); }, 0);
      return lockedPage();
    }
    throw err;
  }
}

// ---- Server: stats and health (locked) ---------------------------------------------------

function tile(value, label, sub = '', bad = false) {
  return `<div class="tile${bad ? ' bad' : ''}"><b>${value}</b><span>${esc(label)}</span>${sub ? `<small>${sub}</small>` : ''}</div>`;
}

// Bars, one per slot, each with up to two stacked parts: a (blue) and b (red).
function bars(points, { a, b, aLabel, bLabel, label }) {
  const max = Math.max(1, ...points.map((p) => (p[a] || 0) + (b ? p[b] || 0 : 0)));
  return `<div class="legend"><span><i style="background:var(--blue)"></i>${esc(aLabel)}</span>${b ? `<span><i style="background:var(--bad)"></i>${esc(bLabel)}</span>` : ''}<span style="margin-left:auto">most: ${num(max)}</span></div>
  <div class="bars">${points.map((p) => `<div class="bar" title="${esc(`${label(p)}: ${num(p[a])} ${aLabel.toLowerCase()}${b ? `, ${num(p[b])} ${bLabel.toLowerCase()}` : ''}`)}">
    <span class="seg a" style="height:${((p[a] || 0) / max) * 100}%"></span>${b && p[b] ? `<span class="seg b" style="height:${(p[b] / max) * 100}%"></span>` : ''}</div>`).join('')}</div>`;
}

function diskMeter(d) {
  const used = 1 - d.disk.freeBytes / d.disk.totalBytes;
  const cls = d.disk.freeBytes < 5 * 2 ** 30 || used > 0.95 ? 'bad' : used > 0.85 ? 'warn' : '';
  return `<div style="margin-bottom:.75rem"><b>${esc(d.name)}</b> <span class="muted">${esc(d.disk.drive)}</span>
    <div class="meter ${cls}"><i style="width:${(used * 100).toFixed(1)}%"></i></div>
    <span class="muted">${bytes(d.disk.freeBytes)} free of ${bytes(d.disk.totalBytes)}</span></div>`;
}

// The last 14 days, with days that had nothing filled in.
function lastDays(days) {
  const byDay = new Map(days.map((d) => [d.day, d]));
  const out = [];
  for (let i = 13; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    out.push(byDay.get(day) ?? { day, scans: 0, refused: 0, checks: 0, photos: 0 });
  }
  return out;
}

// Speed (docs/SPEED.md): how long scans take on each device, and where the time goes in PowerFab.
// The bridge runs one PowerFab command at a time, so a slow read holds up every scan behind it.
const msText = (ms) => (ms >= 10000 ? `${(ms / 1000).toFixed(0)} s` : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${num(ms)} ms`);
function speedPanel(pf, scans) {
  if (!pf || !scans) return '';
  const slow = (ms) => (ms >= 3000 ? ' class="error"' : '');
  const devs = scans.devices ?? [];
  return `<section class="panel speed"><h2>Speed <span class="muted">· since the server started, in memory only</span></h2>
    <div class="grid">
      <div>
        <h3>Scans on each device</h3>
        <p class="muted">From the scan on the device to PowerFab having it loaded. “Waited” is time spent behind the scans before it.</p>
        ${devs.length ? `<table><thead><tr><th>Device</th><th class="num">Scans</th><th class="num">Average</th><th class="num">Slowest</th><th class="num">Waited, avg</th><th>Last</th></tr></thead><tbody>
          ${devs.map((d) => `<tr><td>${esc(d.device)}</td><td class="num">${num(d.scans)}</td><td class="num"${slow(d.averageMs)}>${msText(d.averageMs)}</td><td class="num"${slow(d.slowestMs)}>${msText(d.slowestMs)}</td><td class="num">${msText(d.averageWaitMs)}</td><td data-v="${esc(d.last ?? '')}">${d.last ? esc(ago(d.last)) : ''}</td></tr>`).join('')}
        </tbody></table>` : '<p class="muted">No scan times yet (devices send them from app v0.26.0).</p>'}
        ${scans.newest?.length ? `<details><summary>Last ${scans.newest.length} scans</summary><table class="small"><thead><tr><th>When</th><th>Device</th><th>Mark</th><th class="num">Total</th><th class="num">Waited</th><th>Steps</th></tr></thead><tbody>
          ${scans.newest.map((x) => `<tr><td data-v="${esc(x.at ?? '')}">${x.at ? esc(when(x.at)) : ''}</td><td>${esc(x.device)}</td><td>${esc(x.mark ?? '')}${x.ok === false ? ` <span class="error" title="${esc(x.error ?? '')}">refused</span>` : ''}</td><td class="num"${slow(x.totalMs ?? 0)}>${x.totalMs == null ? '' : msText(x.totalMs)}</td><td class="num">${msText(x.waitMs ?? 0)}${x.ahead ? ` <span class="muted">(${x.ahead} ahead)</span>` : ''}</td><td class="muted">${(x.steps ?? []).map((st) => `${esc(st.name)} ${msText(st.ms)}`).join(' · ')}</td></tr>`).join('')}
        </tbody></table></details>` : ''}
      </div>
      <div>
        <h3>PowerFab calls</h3>
        <p class="muted">${pf.running ? `<b>${pf.running} running now.</b> ` : ''}The last ${num(pf.kept)} calls. Reads several devices asked for at once are shared, and a read is reused for a moment.</p>
        ${pf.commands.length ? `<table><thead><tr><th>Command</th><th class="num">Calls</th><th class="num">Shared</th><th class="num">Average</th><th class="num">Slowest</th><th class="num">Reply</th></tr></thead><tbody>
          ${pf.commands.map((c) => `<tr><td>${esc(c.command)}${c.errors ? ` <span class="error">${c.errors} failed</span>` : ''}</td><td class="num">${num(c.toPowerFab)}</td><td class="num">${num(c.sharedOrReused)}</td><td class="num"${slow(c.averageMs)}>${msText(c.averageMs)}</td><td class="num"${slow(c.slowestMs)}>${msText(c.slowestMs)}</td><td class="num">${bytes(c.averageBytes)}</td></tr>`).join('')}
        </tbody></table>` : '<p class="muted">No PowerFab calls yet.</p>'}
        ${pf.newest?.length ? `<details><summary>Last ${pf.newest.length} calls</summary><table class="small"><thead><tr><th>When</th><th>Command</th><th>Device</th><th class="num">Time</th><th class="num">Reply</th><th>How</th></tr></thead><tbody>
          ${pf.newest.map((x) => `<tr><td data-v="${esc(x.at ?? '')}">${esc(when(x.at))}</td><td>${esc(x.command)}${x.error || x.status >= 400 ? ` <span class="error" title="${esc(x.error ?? '')}">${x.status}</span>` : ''}</td><td>${esc(x.device ?? '')}</td><td class="num"${slow(x.ms)}>${msText(x.ms)}</td><td class="num">${bytes(x.bytes)}</td><td class="muted">${esc(x.how)}${x.waiting ? ` · ${x.waiting} ahead` : ''}</td></tr>`).join('')}
        </tbody></table></details>` : ''}
      </div>
    </div>
  </section>`;
}

async function pageServer() {
  const s = await api('/admin/stats');
  const p = s.process;
  const r = s.requests;
  const d = s.database.data;
  const c = s.conversion;
  const dayLabel = (x) => new Date(`${x.day}T12:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  const days = lastDays(d.days);
  const problems = [
    !c.ok && `PowerFab bridge: ${c.error}`,
    !s.client.served && 'The iPad app isn’t being served (iPad app folder has no index.html).',
    !s.accessKeySet && 'No access key is set: anyone who can reach the server can use it.',
    s.photos.rulesError && `Photo folder rules: ${s.photos.rulesError}`,
    ...s.disks.filter((x) => x.disk.freeBytes < 5 * 2 ** 30).map((x) => `${x.name} drive has only ${bytes(x.disk.freeBytes)} free.`),
  ].filter(Boolean);
  return `
  ${s.restartNeeded ? '<div class="banner"><span>Some saved settings take effect after a restart.</span><a class="btn" href="#/settings">Settings</a></div>' : ''}
  ${problems.length ? `<div class="banner bad"><span><b>Needs attention</b><br>${problems.map(esc).join('<br>')}</span></div>` : '<div class="banner" style="background:#17391f;border-color:var(--ok)"><span class="ok-text"><b>✓ All good</b></span><span class="muted">PowerFab bridge reachable, app served, no problems found.</span></div>'}
  <div class="tiles">
    ${tile(duration(p.uptimeSeconds), 'Up for', `since ${esc(when(p.startedAt))}`)}
    ${tile(`${s.connections.ipads}`, 'iPads connected', `${s.connections.devices} known · ${s.connections.admins} admin page${s.connections.admins === 1 ? '' : 's'}`)}
    ${tile(c.ok ? `${num(c.ms)} ms` : 'Down', 'PowerFab bridge', c.ok ? `${esc(c.health?.mode ?? '')} · writes ${c.health?.writesEnabled ? 'on' : 'off'}` : esc(c.error ?? ''), !c.ok)}
    ${tile(num(d.today.scans), 'Scans today', `${num(d.today.refused)} refused · ${num(d.today.checks)} truck checks`, false)}
    ${tile(num(d.today.photos), 'Photos today', `${num(d.counts.photos)} in all · ${bytes(d.counts.photoBytes)}`)}
    ${tile(num(r.lastHour.requests), 'Requests, last hour', `${num(r.lastHour.averageMs)} ms average`)}
    ${tile(num(r.lastHour.errors), 'Server errors, last hour', `${num(r.totalErrors)} since start`, r.lastHour.errors > 0)}
    ${tile(num(r.lastHour.bridgeCalls), 'PowerFab calls, last hour', `${num(r.lastHour.bridgeAverageMs)} ms average${r.lastHour.bridgeErrors ? ` · ${r.lastHour.bridgeErrors} failed` : ''}`, r.lastHour.bridgeErrors > 0)}
    ${tile(bytes(p.memoryBytes), 'Memory', `${p.threads} threads · ${p.cpuSeconds} s CPU`)}
    ${tile(bytes(s.database.bytes + s.database.walBytes), 'Database', `${num(d.counts.loads)} loads · ${num(d.counts.activity)} history lines`)}
  </div>
  ${speedPanel(s.powerFab, s.scans)}
  <div class="grid">
    <div>
      <section class="panel"><h2>Scans, last 14 days</h2>
        ${bars(days, { a: 'scans', b: 'refused', aLabel: 'Scans', bLabel: 'Refused', label: dayLabel })}
        <div class="bars-axis"><span>${esc(dayLabel(days[0]))}</span><span>Today</span></div>
      </section>
      <section class="panel"><h2>Requests, last hour</h2>
        ${bars(r.perMinute, { a: 'requests', b: 'errors', aLabel: 'Requests', bLabel: 'Errors', label: (x) => new Date(x.minute).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) })}
        <div class="bars-axis"><span>60 min ago</span><span>Now</span></div>
      </section>
      <section class="panel"><h2>iPads, last 7 days</h2>
        ${d.byDevice.length ? `<table><thead><tr><th>iPad</th><th class="num">Scans today</th><th class="num">7 days</th><th>Last scan</th></tr></thead><tbody>
        ${d.byDevice.map((x) => `<tr><td>${who(x.deviceId, x.deviceName)}</td><td class="num">${num(x.today)}</td><td class="num">${num(x.week)}</td><td data-v="${esc(x.lastAt ?? '')}">${x.lastAt ? esc(ago(x.lastAt)) : ''}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">No scans in the last 7 days.</p>'}
      </section>
      <section class="panel"><h2>What happened, last 7 days</h2>
        ${d.kinds.length ? `<table><tbody>${d.kinds.map((k) => `<tr><td><span class="kind ${esc(k.kind)}">${esc(k.kind.replace('-', ' '))}</span></td><td class="num">${num(k.count)}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">Nothing.</p>'}
      </section>
    </div>
    <div>
      <section class="panel"><h2>Warnings and errors</h2>
        <p class="muted">The server’s last warnings and errors since it started (the full log is in the Windows Event Log).</p>
        ${r.log.length ? `<ul class="log">${r.log.map((l) => `<li><time title="${esc(new Date(l.at).toLocaleString())}">${esc(when(l.at))}</time><span class="${esc(l.level)}">${esc(l.level)}</span><span class="msg">${esc(l.message)} <span class="muted">${esc(l.category)}</span></span></li>`).join('')}</ul>` : '<p class="ok-text">None.</p>'}
      </section>
      <section class="panel"><h2>Disk space</h2>${s.disks.length ? s.disks.map(diskMeter).join('') : '<p class="muted">Couldn’t read.</p>'}</section>
      <section class="panel"><h2>Server</h2>
        <dl class="health">
          <dt>Version</dt><dd>v${esc(s.version)}</dd>
          <dt>Computer</dt><dd>${esc(p.machine)} · ${p.processors} CPUs</dd>
          <dt>System</dt><dd>${esc(p.os)} · .NET ${esc(p.dotnet)}</dd>
          <dt>Running as</dt><dd>${p.service ? 'Windows service' : 'a console program (not the service)'}</dd>
          <dt>iPad app</dt><dd>${s.client.served ? `v${esc(s.client.version ?? '?')}` : '<span class="error">not served</span>'} from <code>${esc(s.client.root || '(not set)')}</code></dd>
          <dt>Database</dt><dd><code>${esc(s.database.path)}</code><br>${bytes(s.database.bytes)} + ${bytes(s.database.walBytes)} log</dd>
          <dt>Holds</dt><dd>${num(d.counts.jobs)} jobs · ${num(d.counts.loads)} loads · ${num(d.counts.stacks)} stacks · ${num(d.counts.pieces)} pieces · ${num(d.counts.checkScans)} truck check scans · ${num(d.counts.devices)} iPads</dd>
          <dt>Photos</dt><dd>${s.photos.enabled ? `On · <code>${esc(s.photos.root)}</code> · ${s.photos.rules} folder rule${s.photos.rules === 1 ? '' : 's'}` : 'Off'}</dd>
          <dt>Requests</dt><dd>${num(r.totalRequests)} since start</dd>
        </dl>
        <div class="form-foot"><a class="btn" href="../api/admin/backup" data-download>Download a database backup</a></div>
      </section>
    </div>
  </div>
  <p class="muted">Updates every 10 seconds.</p>`;
}

// ---- Settings (locked) -------------------------------------------------------------------

let rulesDraft = null; // the photo rules being edited, kept across live redraws

function field(s, view) {
  const id = `set-${s.key}`;
  const tags = `${s.restart ? '' : '<span class="tag">applies now</span>'}${s.pending ? '<span class="tag pending">saved · restart to apply</span>' : ''}`;
  let input;
  if (s.kind === 'bool') {
    input = `<label class="switch"><input type="checkbox" id="${id}" data-key="${s.key}" ${s.value === 'true' ? 'checked' : ''}> ${esc(s.label)}</label>`;
    return `<div class="field">${input}${tags}<div class="help">${esc(s.help)}</div></div>`;
  }
  if (s.kind === 'types') {
    const on = new Set(String(s.value || s.default).split(',').map((t) => t.trim()));
    input = `<div class="checks" id="${id}" data-key="${s.key}" data-kind="types">${view.photoTypes.map((t) => `<label><input type="checkbox" value="${t}" ${on.has(t) ? 'checked' : ''}> ${t}</label>`).join('')}</div>`;
  } else if (s.kind === 'secret') {
    input = `<input type="password" id="${id}" data-key="${s.key}" data-kind="secret" autocomplete="new-password" placeholder="${s.set ? 'Set · leave blank to keep it' : 'Not set'}">`;
  } else if (s.kind === 'number') {
    input = `<input type="number" id="${id}" data-key="${s.key}" min="1" step="any" value="${esc(s.value)}">`;
  } else if (s.key === 'CONVERSION_URL') {
    input = `<div class="row"><input type="text" id="${id}" data-key="${s.key}" value="${esc(s.value)}" spellcheck="false"><button class="btn" type="button" data-test-conversion>Test</button></div><div class="help" id="conversion-test"></div>`;
  } else {
    input = `<input type="text" id="${id}" data-key="${s.key}" value="${esc(s.value)}" spellcheck="false">`;
  }
  return `<div class="field"><label for="${id}">${esc(s.label)}${tags}</label>${input}<div class="help">${esc(s.help)}${s.default ? ` Default: <code>${esc(s.default)}</code>.` : ''}</div></div>`;
}

function rulesEditor(r) {
  const d = rulesDraft;
  return `<section class="panel" id="rules">
    <h2>Photo folders</h2>
    <p class="muted">Which folder each job’s photos go in. Rules are checked top to bottom; the first whose pattern matches the job number wins.
      Saving takes effect at once, no restart. File: <code>${esc(r.path)}</code>${r.exists ? '' : ' (not made yet)'}.${r.photosEnabled ? '' : ' <span class="warn-text">Photos are off (Photos section above).</span>'}</p>
    ${r.error ? `<div class="banner bad"><span>The rules file on disk is broken: ${esc(r.error)}. Saving here replaces it (the old one is kept as .bak).</span></div>` : ''}
    <div class="form-grid">
      <div class="field"><label for="rules-default">Default job folder</label>
        <input type="text" id="rules-default" value="${esc(d.default ?? '')}" placeholder="${esc(r.root ? `${r.root}\\{job}` : 'e.g. D:\\TerraPhotos\\{job}')}" spellcheck="false">
        <div class="help">For jobs no rule matches. Blank: <code>${esc(r.root || 'PHOTOS_ROOT')}\\{job}</code>. Can use <code>{job}</code>.</div></div>
      <div class="field"><label for="rules-load">Load folder name</label>
        <input type="text" id="rules-load" value="${esc(d.loadFolder ?? '{load}')}" spellcheck="false">
        <div class="help">One folder per load, inside the job folder. Can use <code>{load}</code> and <code>{job}</code>, e.g. <code>Load {load}</code>.</div></div>
      <div class="field"><label>Rules</label>
        <div class="rules">${d.rules.length ? d.rules.map((x, i) => `<div class="rule" data-rule="${i}">
          <span class="n">${i + 1}</span>
          <input type="text" data-rule-match value="${esc(x.match)}" placeholder="Job pattern (regex), e.g. ^26\\d{3}$" spellcheck="false" aria-label="Rule ${i + 1} pattern">
          <input type="text" data-rule-folder value="${esc(x.folder)}" placeholder="Job folder, e.g. \\\\fileserver\\Jobs\\{job}\\Photos" spellcheck="false" aria-label="Rule ${i + 1} folder">
          <span class="tools"><button class="btn" type="button" data-rule-up ${i === 0 ? 'disabled' : ''} aria-label="Move up">↑</button><button class="btn" type="button" data-rule-down ${i === d.rules.length - 1 ? 'disabled' : ''} aria-label="Move down">↓</button><button class="btn" type="button" data-rule-remove aria-label="Remove">✕</button></span>
        </div>`).join('') : '<p class="muted">No rules: every job uses the default folder.</p>'}</div>
        <div class="form-foot"><button class="btn" type="button" data-rule-add>Add a rule</button></div>
        <div class="help">A pattern is a regex tested against the job number, ignoring case: <code>^25-\\d+$</code> matches 25-001, 25-002… A folder is a full path and can use <code>{job}</code> and the pattern’s named groups, e.g. pattern <code>^(?&lt;year&gt;\\d{2})\\d{3}$</code> with folder <code>\\\\fileserver\\Jobs\\20{year}\\{job}</code>. See Docs › Photos.</div>
      </div>
      <div class="field"><label for="rules-test-job">Try a job number</label>
        <div class="row"><input type="text" id="rules-test-job" placeholder="Job number, e.g. 26101" spellcheck="false"><input type="text" id="rules-test-load" placeholder="Load" style="max-width:7rem" value="1"><button class="btn" type="button" data-rules-test>Show folder</button></div>
        <div class="test-out" id="rules-test-out" hidden></div>
        <div class="help">Uses the rules on screen, saved or not.</div></div>
    </div>
    <div class="form-foot"><button class="btn primary" type="button" data-rules-save>Save photo folders</button><button class="btn" type="button" data-rules-reset>Undo changes</button><span class="muted" id="rules-saved"></span></div>
  </section>`;
}

async function pageSettings() {
  const [view, rules, updates] = await Promise.all([api('/admin/settings'), api('/admin/photo-rules'), api('/admin/update')]);
  if (!rulesDraft) rulesDraft = { default: rules.default ?? '', loadFolder: rules.loadFolder, rules: rules.rules.map((x) => ({ ...x })) };
  const groups = [...new Set(view.settings.map((s) => s.group))];
  return `
  ${view.restartNeeded.length ? `<div class="banner"><span><b>Restart needed.</b> Saved changes to ${esc(view.restartNeeded.map((k) => view.settings.find((s) => s.key === k)?.label ?? k).join(', '))} take effect after the server restarts. The iPads reconnect by themselves.</span>
    ${view.canRestart ? '<button class="btn primary" type="button" data-restart>Restart server now</button>' : '<span class="muted">Not running as the Windows service: restart it by hand.</span>'}</div>` : ''}
  <div class="grid">
    <div>
      <form class="panel" id="form-settings">
        <h2>Server settings</h2>
        <p class="muted">Saved to <code>${esc(view.file)}</code> (the old file is kept as .bak). A setting that would stop the server from starting is refused.</p>
        ${groups.map((g) => `<h3>${esc(g)}</h3><div class="form-grid">${view.settings.filter((s) => s.group === g).map((s) => field(s, view)).join('')}</div>`).join('')}
        <div class="form-foot"><button class="btn primary" type="submit">Save settings</button><span class="muted" id="settings-saved"></span></div>
      </form>
    </div>
    <div>
      ${rulesEditor(rules)}
      <section class="panel">
        <h2>Admin code</h2>
        <p class="muted">Locks this board and the admin part of the iPads’ Server settings. It is kept on the server only as a hash. <b>Make a new code</b> picks 6 random digits; <b>Choose a code</b> lets you type one. Either way every other device has to enter the new code. The current code is always in <code>${esc(view.dataDir)}\\admin-code.txt</code> on the server. Forgot it and lost that file? Remove <code>ADMIN_PIN_HASH</code> from <code>${esc(view.file)}</code> and restart: the server makes up a new one.</p>
        <div class="form-foot"><button class="btn primary" type="button" data-generate-pin>Make a new code</button><button class="btn" type="button" data-change-pin>Choose a code</button><button class="btn" type="button" data-lock-now>Lock now</button><span class="muted" id="pin-saved"></span></div>
        <div class="new-code" id="new-code" hidden></div>
      </section>
      <section class="panel" id="updates">${updatesPanel(updates)}</section>
      <section class="panel">
        <h2>Maintenance</h2>
        <div class="form-foot" style="margin-top:0">
          <a class="btn" href="../api/admin/backup" data-download>Download a database backup</a>
          ${view.canRestart ? '<button class="btn" type="button" data-restart>Restart server</button>' : ''}
        </div>
        <p class="muted">The backup is a copy of <code>terra.db</code> (stacks, devices, history, truck checks, photo records) taken while the server runs. The database folder is <code>${esc(view.dataDir)}</code>; it isn’t changed here.</p>
      </section>
    </div>
  </div>`;
}

function updatesPanel(u) {
  const c = u.client;
  const why = !u.supported ? 'Updates run only on the Windows server.' : '';
  return `<h2>Updates</h2>
    <p class="muted">The iPad app is served from <code>${esc(u.clientRoot || '(no iPad app folder set)')}</code>, now v${esc(u.clientVersion ?? '?')}.
      <b>Update iPad app</b> runs <code>update-client.ps1</code>: it gets the latest terra-tekla-client from GitHub. No restart; the iPads get it when they press Update or next open the app.
      <b>Update server</b> runs <code>deploy.ps1</code> from <code>${esc(u.serverRepo ?? 'SERVER_REPO (not set)')}</code>: it gets the latest server, builds it, restarts the service and updates the iPad app too. The iPads reconnect by themselves.</p>
    ${why ? `<p class="warn-text">${esc(why)}</p>` : ''}
    <div class="form-foot" style="margin-top:0">
      <button class="btn primary" type="button" data-update="client" ${!u.supported || !u.clientScript || c?.running ? 'disabled' : ''}>${c?.running ? 'Updating iPad app…' : 'Update iPad app'}</button>
      <button class="btn" type="button" data-update="server" ${!u.supported || !u.service || !u.serverScript ? 'disabled' : ''}>Update server</button>
      <span class="muted" id="update-result"></span>
    </div>
    ${u.supported && !u.serverScript ? '<p class="muted">Update server needs <b>Server git clone</b> (Updates, in the settings on the left) set to the terra-tekla-server git clone.</p>' : ''}
    ${c ? `<h3>iPad app update ${c.running ? '(running)' : c.exitCode === 0 ? `<span class="ok-text">done ${esc(when(c.finishedAt))}</span>` : `<span class="error">failed ${esc(when(c.finishedAt))}</span>`}</h3>
      <pre class="test-out" style="white-space:pre-wrap;max-height:220px;overflow:auto">${esc(c.output.join('\n') || '…')}</pre>` : ''}
    ${u.server ? `<h3>Last server update <span class="muted">${esc(when(u.server.changedAt))}</span></h3>
      <pre class="test-out" style="white-space:pre-wrap;max-height:220px;overflow:auto">${esc(u.server.output.join('\n'))}</pre>` : ''}`;
}

let updatePoll = null;

async function refreshUpdates() {
  clearTimeout(updatePoll);
  if (currentPage !== 'settings' || !$('#updates')) return;
  try {
    const u = await api('/admin/update');
    $('#updates').innerHTML = updatesPanel(u);
    if (u.client?.running) updatePoll = setTimeout(refreshUpdates, 1500);
  } catch { /* locked or gone: the next draw shows it */ }
}

async function startUpdate(which) {
  const out = $('#update-result');
  if (which === 'server' && !confirm('Update the server now? It gets the latest code from GitHub, builds it and restarts. The iPads lose the connection for about a minute and reconnect by themselves.')) return;
  try {
    await api(`/admin/update/${which}`, { method: 'POST' });
  } catch (err) {
    out.textContent = err.message;
    out.className = 'error';
    return;
  }
  if (which === 'client') { refreshUpdates(); return; }
  $('#main').innerHTML = '<section class="panel locked-panel"><h1>Updating the server…</h1><p class="muted" id="restart-wait">deploy.ps1 is pulling, building and restarting. This page reloads when the server is back; Settings › Updates then shows how it went.</p></section>';
  await waitForServer(240000, true);
}

function readSettingsForm() {
  const changes = {};
  for (const el of document.querySelectorAll('#form-settings [data-key]')) {
    const k = el.dataset.key;
    if (el.dataset.kind === 'types') changes[k] = [...el.querySelectorAll('input:checked')].map((i) => i.value).join(',');
    else if (el.type === 'checkbox') changes[k] = el.checked ? 'true' : 'false';
    else if (el.dataset.kind === 'secret') { if (el.value !== '') changes[k] = el.value; }
    else changes[k] = el.value;
  }
  return changes;
}

function readRules() {
  rulesDraft = {
    default: $('#rules-default')?.value ?? '',
    loadFolder: $('#rules-load')?.value ?? '{load}',
    rules: [...document.querySelectorAll('[data-rule]')].map((row) => ({
      match: row.querySelector('[data-rule-match]').value,
      folder: row.querySelector('[data-rule-folder]').value,
    })),
  };
  return rulesDraft;
}

function redrawRules() {
  const scroll = window.scrollY;
  api('/admin/photo-rules').then((r) => {
    $('#rules').outerHTML = rulesEditor(r);
    window.scrollTo(0, scroll);
  }).catch((err) => { $('#rules-saved').textContent = err.message; });
}

async function restartServer() {
  if (!confirm('Restart the server now? The iPads lose the connection for a few seconds and reconnect by themselves.')) return;
  try {
    await api('/admin/restart', { method: 'POST' });
  } catch (err) {
    alert(err.message);
    return;
  }
  $('#main').innerHTML = '<section class="panel locked-panel"><h1>Restarting…</h1><p class="muted" id="restart-wait">Waiting for the server to come back.</p></section>';
  await waitForServer(120000, false);
}

// Waits for the server to go away (when it should) and answer again, then reloads the page.
async function waitForServer(limit, expectDown) {
  const started = Date.now();
  const up = async () => {
    try { return (await fetch('../health', { cache: 'no-store' })).ok; } catch { return false; }
  };
  await new Promise((r) => setTimeout(r, 4000));
  if (expectDown) while (await up() && Date.now() - started < limit) await new Promise((r) => setTimeout(r, 2000));
  while (!(await up())) {
    if (Date.now() - started > limit) {
      $('#restart-wait').textContent = `It hasn’t come back after ${Math.round(limit / 60000)} minutes. Check the TerraTeklaServer service on the server, and data\\deploy-last.log.`;
      return;
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  setAdminToken(''); // sessions don't survive a restart
  location.hash = '#/settings';
  location.reload();
}

// A new random code from the server, shown once.
async function generatePin() {
  if (!window.confirm('Make a new random admin code? The old one stops working, and every other device has to enter the new one.')) return;
  try {
    const r = await api('/admin/pin/generate', { method: 'POST' });
    setAdminToken(r.token, r.until);
    const box = $('#new-code');
    box.innerHTML = `<p>The new admin code:</p><p class="code">${esc(r.code)}</p><p class="muted">It is also in admin-code.txt on the server. Other devices have to enter it.</p>`;
    box.hidden = false;
    $('#pin-saved').textContent = '';
  } catch (err) {
    $('#pin-saved').textContent = err.message;
    if (err.problem?.locked) draw();
  }
}

// The iPads' setup code (as their Server settings read it): this server's address and the key.
function setupCode() {
  const json = JSON.stringify({ u: location.origin, k: key() });
  const b64 = btoa(String.fromCharCode(...new TextEncoder().encode(json)));
  return `TERRACFG:${b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

const QR_BUTTON = '<button class="btn" type="button" data-show-qr>Show setup QR code</button>';
let qrHtml = ''; // kept while shown, so a live redraw of the page doesn't hide it

async function showSetupQr() {
  const box = $('#setup-qr');
  if (!self.qrcode) {
    await new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'vendor/qrcode.js';
      s.onload = resolve;
      s.onerror = () => reject(new Error('Couldn’t load the QR maker.'));
      document.head.appendChild(s);
    }).catch((err) => { box.textContent = err.message; });
    if (!self.qrcode) return;
  }
  const code = setupCode();
  const qr = self.qrcode(0, 'M');
  qr.addData(code);
  qr.make();
  qrHtml = `${qr.createSvgTag({ cellSize: 6, margin: 4, scalable: true })}
    <p class="muted">Address: <code>${esc(location.origin)}</code></p>
    <details><summary>Setup code as text</summary><code class="setup-text">${esc(code)}</code></details>
    <button class="btn" type="button" data-hide-qr>Hide</button>`;
  if ($('#setup-qr')) $('#setup-qr').innerHTML = qrHtml;
}

async function changePin() {
  let error = '';
  for (;;) {
    const pin = await openPinPad({ title: 'New admin code', note: 'Type the new code you want, 4 to 8 digits.', error, okLabel: 'Next' });
    if (pin === null) return;
    const again = await openPinPad({ title: 'New code again', note: 'The same new code, to be sure.', okLabel: 'Change code' });
    if (again === null) return;
    if (pin !== again) { error = 'The two codes didn’t match. Start again.'; continue; }
    try {
      const r = await api('/admin/pin', { method: 'PUT', body: { pin } });
      setAdminToken(r.token, r.until);
      $('#new-code').hidden = true;
      $('#pin-saved').textContent = 'Code changed (and written to admin-code.txt). Other devices have to enter the new one.';
    } catch (err) {
      $('#pin-saved').textContent = err.message;
      if (err.problem?.locked) draw();
    }
    return;
  }
}

// The id a docs heading gets, for the contents links.
function docId(text) {
  return `doc-${text.toLowerCase().replace(/[`*]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
}

// Jump-to links for a doc's ## and ### headings (not inside code blocks).
function docContents(md) {
  let code = false;
  const items = [];
  for (const line of md.replace(/\r/g, '').split('\n')) {
    if (line.startsWith('```')) code = !code;
    const m = !code && line.match(/^(##|###) (.+)/);
    if (m) items.push({ level: m[1].length, text: m[2] });
  }
  if (items.length < 3) return '';
  const plain = (t) => esc(t.replace(/[`*]/g, ''));
  return `<nav class="panel doc-toc" aria-label="Contents"><h2>Contents</h2><ul>${items.map((h) =>
    `<li class="toc-${h.level}"><a href="#" data-jump="${docId(h.text)}">${plain(h.text)}</a></li>`).join('')}</ul></nav>`;
}

// A small Markdown reader for the docs: headings, paragraphs, lists, tables, code.
function markdown(md) {
  const inline = (s) => esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, text, href) => `<a href="${/^https?:/.test(href) ? href : '#/docs'}" target="_blank" rel="noopener">${text}</a>`);
  const out = [];
  const lines = md.replace(/\r/g, '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('```')) {
      const code = [];
      for (i++; i < lines.length && !lines[i].startsWith('```'); i++) code.push(lines[i]);
      out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`);
    } else if (/^#{1,4} /.test(line)) {
      const n = line.match(/^#+/)[0].length;
      out.push(`<h${n} id="${docId(line.slice(n + 1))}">${inline(line.slice(n + 1))}</h${n}>`);
    } else if (line.startsWith('|')) {
      const rows = [];
      for (; i < lines.length && lines[i].startsWith('|'); i++) rows.push(lines[i]);
      i--;
      const cells = (r) => r.slice(1, r.endsWith('|') ? -1 : undefined).split(/(?<!\\)\|/).map((c) => inline(c.trim().replace(/\\\|/g, '|')));
      const body = rows.filter((r, k) => k !== 1);
      out.push(`<table><thead><tr>${cells(body[0]).map((c) => `<th>${c}</th>`).join('')}</tr></thead><tbody>${body.slice(1).map((r) => `<tr>${cells(r).map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
    } else if (/^\s*([-*]|\d+\.) /.test(line)) {
      const ordered = /^\s*\d+\./.test(line);
      const items = [];
      for (; i < lines.length && /^\s*([-*]|\d+\.) /.test(lines[i]); i++) {
        let item = lines[i].replace(/^\s*([-*]|\d+\.) /, '');
        while (i + 1 < lines.length && /^ {2,}\S/.test(lines[i + 1])) item += ` ${lines[++i].trim()}`;
        items.push(`<li>${inline(item)}</li>`);
      }
      i--;
      out.push(ordered ? `<ol>${items.join('')}</ol>` : `<ul>${items.join('')}</ul>`);
    } else if (line.trim()) {
      const para = [line];
      while (i + 1 < lines.length && lines[i + 1].trim() && !/^(#|```|\||\s*([-*]|\d+\.) )/.test(lines[i + 1])) para.push(lines[++i]);
      out.push(`<p>${inline(para.join(' '))}</p>`);
    }
  }
  return out.join('\n');
}

async function pageDocs(name = 'setup') {
  const text = await api(`/docs/${enc(name)}`);
  return `<div class="tabs"><a href="#/docs/setup" class="${name === 'setup' ? 'active' : ''}">Setup &amp; reference</a><a href="#/docs/photos" class="${name === 'photos' ? 'active' : ''}">Photos</a><a href="#/docs/codes" class="${name === 'codes' ? 'active' : ''}">Piece codes</a><a href="#/docs/bom" class="${name === 'bom' ? 'active' : ''}">Job BOM</a><a href="#/docs/speed" class="${name === 'speed' ? 'active' : ''}">Scan speed</a><a href="#/docs/labels" class="${name === 'labels' ? 'active' : ''}">Labels</a></div>
    ${docContents(text)}
    <article class="panel doc">${markdown(text)}</article>
    <p><a href="#" data-jump="top">↑ Back to the top</a></p>`;
}

// ---- Router ---------------------------------------------------------------------------

let drawing = 0;

async function draw() {
  const seq = ++drawing;
  const [path, qs] = location.hash.replace(/^#\/?/, '').split('?');
  const [page, ...rest] = path.split('/');
  const arg = decodeURIComponent(rest.join('/'));
  const query = new URLSearchParams(qs ?? '');
  document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('active',
    a.dataset.nav === (page === '' || page === 'device' || page === 'history' ? 'home' : ['job', 'load', 'mark'].includes(page) ? 'jobs' : page)));
  if (redrawReason === 'nav') newestShown = NEWEST_PAGE; // "Show more" stays through live redraws only
  if (redrawReason === 'nav') filterState.clear(); // a table's filter box is for the page it was typed on
  grids.clear();
  currentPage = page;
  try {
    const html = await locked('The admin board', () => page === 'device' ? pageDevice(arg)
      : page === 'jobs' ? pageJobs()
      : page === 'server' ? pageServer()
      : page === 'settings' ? pageSettings()
      : page === 'job' ? pageJob(arg)
      : page === 'load' ? pageLoad(arg, query)
      : page === 'mark' ? pageMark(arg, query)
      : page === 'photos' ? pagePhotos(rest.map(decodeURIComponent), query)
      : page === 'docs' ? pageDocs(arg || 'setup')
      : page === 'history' ? pageHistory(query)
      : page === 'labels' ? pageLabels(query)
      : pageHome());
    if (seq !== drawing) return;
    const nav = redrawReason === 'nav';
    const scroll = window.scrollY;
    const inner = nav ? [] : innerScrolls();
    $('#main').innerHTML = html;
    // A new page starts at its top. A live redraw keeps where you were, in the page and in any box
    // that scrolls by itself (activity log, wide tables), and only moves the page if it moved.
    if (nav) window.scrollTo(0, 0);
    else {
      if (window.scrollY !== scroll) window.scrollTo(0, scroll);
      restoreScrolls(inner);
    }
    fillPhotos();
    enhanceTables($('#main'), page);
    if (page === 'jobs') filterJobs();
    if (page === 'photos') filterPhotoJobs();
    if (page === 'settings') refreshUpdates();
    if (page === 'labels') labelsRefresh();
    const focus = query.get('stack');
    if (focus && redrawReason === 'nav') document.getElementById(`stack-${focus}`)?.scrollIntoView({ block: 'start' });
  } catch (err) {
    if (seq === drawing) $('#main').innerHTML = `<p class="error">${esc(err.message)}</p>`;
  }
  redrawReason = 'nav';
  freshIds = new Set();
}

let redrawReason = 'nav';
let redrawTimer = null;
let currentPage = '';

// Live changes redraw the page, at most a few times a second. Settings is never redrawn by itself,
// so nothing being typed there is lost.
function redrawSoon() {
  if (currentPage === 'settings' || currentPage === 'labels' || $('#dlg-pin').open) return;
  if (document.querySelector('input:focus') || $('#dlg-photo').open) return;
  clearTimeout(redrawTimer);
  redrawTimer = setTimeout(() => {
    // Not while a finger or wheel is scrolling: redrawing then stops the scroll dead or jumps it.
    if (touching || Date.now() - lastScrollAt < 800) { redrawSoon(); return; }
    redrawReason = 'live';
    draw();
  }, 250);
}

let lastScrollAt = 0;
let touching = false;
function watchScrolling() {
  const mark = () => { lastScrollAt = Date.now(); };
  window.addEventListener('scroll', mark, { passive: true, capture: true });
  window.addEventListener('wheel', mark, { passive: true });
  window.addEventListener('touchstart', () => { touching = true; mark(); }, { passive: true });
  window.addEventListener('touchend', () => { touching = false; mark(); }, { passive: true });
  window.addEventListener('touchcancel', () => { touching = false; }, { passive: true });
}

const SCROLLERS = '#main .log, #main .stack, #main .panel table, #main .doc table';
function innerScrolls() {
  return [...document.querySelectorAll(SCROLLERS)].map((el) => [el.scrollLeft, el.scrollTop]);
}
function restoreScrolls(saved) {
  document.querySelectorAll(SCROLLERS).forEach((el, i) => {
    if (saved[i] && (saved[i][0] || saved[i][1])) { el.scrollLeft = saved[i][0]; el.scrollTop = saved[i][1]; }
  });
}

// ---- Live connection --------------------------------------------------------------------

let socket = null;

function connect() {
  const url = new URL('../ws', location.href);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  socket = new WebSocket(url);
  socket.onopen = () => socket.send(JSON.stringify({ type: 'hello', key: key(), kind: 'admin' }));
  socket.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.type === 'welcome' || msg.type === 'devices') {
      devices = msg.devices;
      $('#live').textContent = 'Live';
      $('#live').classList.add('on');
      redrawSoon();
    } else if (msg.type === 'activity') {
      for (const a of msg.items) freshIds.add(a.id);
      redrawSoon();
    } else if (msg.type === 'load' || msg.type === 'photos') {
      redrawSoon();
    }
  };
  socket.onclose = (e) => {
    $('#live').textContent = 'Reconnecting…';
    $('#live').classList.remove('on');
    if (e.code === 4401) askKey('That key was refused.');
    else setTimeout(connect, 3000);
  };
}

// ---- Wiring ---------------------------------------------------------------------------

// Behind the admin code: asks for it first when this device is locked.
async function saveDevice(form, changes) {
  try {
    if (!adminToken() && !(await unlock())) { $('#device-saved').textContent = 'Not saved: renaming needs the admin code.'; return; }
    await api(`/admin/devices/${enc(form.dataset.id)}`, { method: 'PUT', body: changes });
    devices = await api('/devices');
    $('#device-saved').textContent = 'Saved. Every iPad shows the change now.';
    draw();
  } catch (err) {
    $('#device-saved').textContent = err.message;
  }
}

function bind() {
  watchScrolling();
  window.addEventListener('hashchange', () => {
    redrawReason = 'nav';
    draw();
    document.querySelector('.top nav a.active')?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  });
  $('#form-key').addEventListener('submit', () => {
    try { localStorage.setItem(KEY, $('#input-key').value.trim()); } catch { /* private window */ }
    socket?.close();
    start();
  });
  $('#main').addEventListener('submit', async (e) => {
    if (e.target.id === 'form-open-job') {
      e.preventDefault();
      const job = $('#open-job').value.trim();
      if (job) location.hash = `#/job/${enc(job)}`;
      return;
    }
    if (e.target.id === 'form-bom') {
      e.preventDefault();
      uploadBom();
      return;
    }
    if (e.target.id === 'form-settings') {
      e.preventDefault();
      const out = $('#settings-saved');
      out.textContent = 'Saving…';
      try {
        await api('/admin/settings', { method: 'PUT', body: readSettingsForm() });
        readRules();
        await draw();
        $('#settings-saved').textContent = 'Saved.';
      } catch (err) {
        out.textContent = err.message;
        out.className = 'error';
      }
      return;
    }
    if (e.target.id === 'form-codes') {
      e.preventDefault();
      saveCodeSettings();
      return;
    }
    if (e.target.id === 'form-merge') {
      e.preventDefault();
      mergeDevice(e.target);
      return;
    }
    if (e.target.id !== 'form-device') return;
    e.preventDefault();
    saveDevice(e.target, { name: $('#device-name').value });
  });
  $('#main').addEventListener('change', async (e) => {
    if (currentPage === 'labels' && await labelsChange(e.target)) return;
    if (e.target.id !== 'codes-file' || !e.target.files?.[0]) return;
    // Reads the export here and puts it in the box, so what will be added can be seen first.
    const file = e.target.files[0];
    if (file.size > 20 * 1024 * 1024) { $('#codes-out').innerHTML = '<p class="error">That file is over 20 MB.</p>'; return; }
    $('#codes-text').value = await file.text();
    const rows = $('#codes-text').value.split('\n').filter((l) => l.trim()).length;
    $('#codes-out').innerHTML = `<p class="muted">${esc(file.name)}: ${num(Math.max(rows - 1, 0))} rows read. Press “Add to the list”.</p>`;
  });
  // Sortable headings work from the keyboard too.
  $('#main').addEventListener('keydown', (e) => {
    const th = e.target.closest?.('table.sortable thead th');
    if (th && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); sortByHeading(th); }
  });
  $('#main').addEventListener('input', (e) => {
    if (e.target.id === 'job-filter') { jobFilter = e.target.value; filterJobs(); }
    if (e.target.id === 'photo-job-filter') { photoJobFilter = e.target.value; filterPhotoJobs(); }
    labelsInput(e.target);
    const tf = e.target.closest?.('[data-table-filter]');
    if (tf) {
      filterState.set(tf.dataset.tableFilter, tf.value);
      const table = document.querySelector(`table[data-table-key="${tf.dataset.tableFilter}"]`);
      if (table) filterTable(table, tf.value);
    }
  });
  $('#main').addEventListener('click', async (e) => {
    const t = e.target;
    if (t.closest('[data-unlock]')) { if (await unlock()) draw(); return; }
    if (t.closest('[data-restart]')) { restartServer(); return; }
    if (t.closest('[data-update]')) { startUpdate(t.closest('[data-update]').dataset.update); return; }
    if (t.closest('[data-change-pin]')) { changePin(); return; }
    if (t.closest('[data-generate-pin]')) { generatePin(); return; }
    const jump = t.closest('[data-jump]');
    if (jump) {
      e.preventDefault();
      const target = jump.dataset.jump === 'top' ? null : document.getElementById(jump.dataset.jump);
      if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      else window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    const heading = t.closest('table.sortable thead th');
    if (heading) { sortByHeading(heading); return; }
    if (await labelsClick(t)) return;
    const histMore = t.closest('[data-hist-more]');
    if (histMore) {
      histMore.disabled = true;
      const filter = histMore.dataset.histFilter;
      try {
        const older = await api(`/activity?${filter ? `${filter}&` : ''}before=${histMore.dataset.histMore}&limit=${HISTORY_PAGE}`);
        if (historyOlder.filter !== filter) historyOlder = { filter, items: [], done: false };
        historyOlder.items.push(...older);
        historyOlder.done = older.length < HISTORY_PAGE;
        redrawReason = 'live';
        draw();
      } catch (err) {
        histMore.disabled = false;
        histMore.textContent = err.message;
      }
      return;
    }
    if (t.closest('[data-hist-csv]')) { historyCsv(); return; }
    if (t.closest('[data-codes-import]')) { importCodes(); return; }
    if (t.closest('[data-slot-preview]')) { previewSlot(); return; }
    if (t.closest('[data-slot-write]')) { writeSlot(t.closest('[data-slot-write]')); return; }
    if (t.closest('[data-slot-clear]')) { clearSlot(t.closest('[data-slot-clear]')); return; }
    if (t.closest('[data-bom-clear]')) { clearBom(t.closest('[data-bom-clear]')); return; }
    if (t.closest('[data-codes-clear]')) { clearCodes(t.closest('[data-codes-clear]')); return; }
    if (t.closest('[data-codes-pattern]')) { $('#codes-pattern').value = t.closest('[data-codes-pattern]').dataset.codesPattern; saveCodeSettings(); return; }
    if (t.closest('[data-show-qr]')) { showSetupQr(); return; }
    if (t.closest('[data-hide-qr]')) { qrHtml = ''; $('#setup-qr').innerHTML = QR_BUTTON; return; }
    if (t.closest('[data-lock-now]')) { lockNow(); return; }
    if (t.closest('[data-download]')) {
      // A plain link can't send the key and code, so fetch it and hand the browser the file.
      e.preventDefault();
      const link = t.closest('[data-download]');
      link.textContent = 'Preparing…';
      try {
        const res = await fetch(link.href, { headers: { Authorization: `Bearer ${key()}`, 'X-Terra-Admin': adminToken() } });
        if (!res.ok) throw new Error(res.status === 403 ? 'Locked: enter the admin code again.' : `Server error ${res.status}`);
        const name = /filename="?([^";]+)/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'terra-backup.db';
        const a = document.createElement('a');
        a.href = URL.createObjectURL(await res.blob());
        a.download = name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 10000);
        link.textContent = 'Download a database backup';
      } catch (err) {
        link.textContent = err.message;
      }
      return;
    }
    if (t.closest('[data-test-conversion]')) {
      const out = $('#conversion-test');
      out.textContent = 'Trying…';
      try {
        const r = await api('/admin/test-conversion', { method: 'POST', body: { url: $('#set-CONVERSION_URL').value } });
        out.innerHTML = r.ok ? `<span class="ok-text">✓ Answered in ${num(r.ms)} ms · ${esc(r.health?.mode ?? '')} mode${r.health?.version ? ` · v${esc(r.health.version)}` : ''}</span>` : `<span class="error">✕ ${esc(r.error)}</span>`;
      } catch (err) {
        out.innerHTML = `<span class="error">${esc(err.message)}</span>`;
      }
      return;
    }
    const ruleRow = t.closest('[data-rule]');
    if (t.closest('[data-rule-add]') || (ruleRow && t.closest('[data-rule-up],[data-rule-down],[data-rule-remove]'))) {
      const d = readRules();
      const i = ruleRow ? Number(ruleRow.dataset.rule) : -1;
      if (t.closest('[data-rule-add]')) d.rules.push({ match: '', folder: '' });
      else if (t.closest('[data-rule-remove]')) d.rules.splice(i, 1);
      else {
        const j = t.closest('[data-rule-up]') ? i - 1 : i + 1;
        [d.rules[i], d.rules[j]] = [d.rules[j], d.rules[i]];
      }
      redrawRules();
      return;
    }
    if (t.closest('[data-rules-reset]')) { rulesDraft = null; draw(); return; }
    if (t.closest('[data-rules-test]')) {
      const d = readRules();
      const out = $('#rules-test-out');
      out.hidden = false;
      try {
        const r = await api('/admin/photo-rules/test', { method: 'POST', body: { ...d, rules: d.rules.filter((x) => x.match.trim() || x.folder.trim()), job: $('#rules-test-job').value.trim(), load: $('#rules-test-load').value.trim() } });
        out.innerHTML = `${esc(r.loadFolder)}<br><span class="muted">${r.rule === 'default' ? 'No rule matched: default folder' : `Rule “${esc(r.rule)}” matched`}</span>`;
      } catch (err) {
        out.innerHTML = `<span class="error">${esc(err.message)}</span>`;
      }
      return;
    }
    if (t.closest('[data-rules-save]')) {
      const d = readRules();
      const out = $('#rules-saved');
      try {
        await api('/admin/photo-rules', { method: 'PUT', body: { ...d, rules: d.rules.filter((x) => x.match.trim() || x.folder.trim()) } });
        rulesDraft = null;
        await draw();
        $('#rules-saved').textContent = 'Saved. New photos use these folders now.';
      } catch (err) {
        out.textContent = err.message;
        out.className = 'error';
      }
    }
  });
  $('#main').addEventListener('click', async (e) => {
    const sw = e.target.closest('[data-color]');
    if (sw) saveDevice($('#form-device'), { color: sw.dataset.color });
    const more = e.target.closest('[data-more]');
    if (more) {
      const [path, qs] = location.hash.replace(/^#\/?/, '').split('?');
      const [page, ...rest] = path.split('/');
      const arg = decodeURIComponent(rest.join('/'));
      const filter = page === 'device' ? `device=${enc(arg)}` : page === 'job' ? `job=${enc(arg)}` : page === 'load' ? `load=${enc(arg)}`
        : page === 'mark' ? `mark=${enc(arg)}${new URLSearchParams(qs ?? '').get('job') ? `&job=${enc(new URLSearchParams(qs).get('job'))}` : ''}` : '';
      const older = await api(`/activity?${filter}&before=${more.dataset.more}&limit=100`);
      more.insertAdjacentHTML('beforebegin', feed(older, { empty: 'Nothing older.' }));
      more.remove();
      if (older.length >= 100) document.querySelector('[data-feed]').parentElement.insertAdjacentHTML('beforeend', moreButton(older, 100));
    }
    if (e.target.closest('[data-newest-more]')) { newestShown += NEWEST_PAGE; redrawReason = 'live'; draw(); return; }
    const open = e.target.closest('[data-photo-open]');
    if (open) {
      const fig = open.closest('[data-photo]');
      openViewer(fig.closest('[data-grid]')?.dataset.grid, Number(fig.dataset.i));
    }
  });
  $('#main').addEventListener('change', (e) => {
    if (e.target.matches('[data-color-pick]')) saveDevice($('#form-device'), { color: e.target.value });
  });
  const dlg = $('#dlg-photo');
  bindHold($('#main'));
  bindHold(dlg);
  $('#btn-photo-close').addEventListener('click', closeViewer);
  $('#photo-prev').addEventListener('click', () => stepViewer(-1));
  $('#photo-next').addEventListener('click', () => stepViewer(1));
  dlg.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft') stepViewer(-1);
    if (e.key === 'ArrowRight') stepViewer(1);
  });
  dlg.addEventListener('click', (e) => { if (e.target.closest('[data-viewer-link]')) closeViewer(); });
  // Swipe left or right on the picture to step.
  let swipe = null;
  $('#photo-stage').addEventListener('pointerdown', (e) => { swipe = { x: e.clientX, y: e.clientY }; });
  $('#photo-stage').addEventListener('pointerup', (e) => {
    if (!swipe) return;
    const dx = e.clientX - swipe.x;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(e.clientY - swipe.y)) stepViewer(dx < 0 ? 1 : -1);
    swipe = null;
  });
  // After deleting from the viewer, the page underneath catches up once it closes.
  dlg.addEventListener('close', () => { stopHold(); if (viewer.deleted) { viewer.deleted = false; redrawSoon(); } });
  $('#btn-lock').addEventListener('click', lockNow);

  const pin = $('#dlg-pin');
  pin.addEventListener('click', (e) => {
    const k = e.target.closest('[data-pin]');
    if (k) pressPin(k.dataset.pin);
  });
  pin.addEventListener('keydown', (e) => {
    if (!pad) return;
    if (/^\d$/.test(e.key)) pressPin(e.key);
    else if (e.key === 'Backspace') pressPin('back');
    else if (e.key === 'Enter') { if (pad.value.length >= 4) closePin(pad.value); }
    else return;
    e.preventDefault();
  });
  pin.addEventListener('cancel', (e) => { e.preventDefault(); closePin(null); });
  $('#pin-cancel').addEventListener('click', () => closePin(null));
  $('#pin-ok').addEventListener('click', () => closePin(pad?.value ?? null));

  // The lock button counts down; when the 30 minutes are up the board locks.
  setInterval(() => {
    const was = document.body.classList.contains('unlocked');
    drawLockButton();
    if (was && !unlockEntry()) { redrawReason = 'nav'; draw(); }
  }, 20000);

  // The Server page keeps itself up to date.
  setInterval(() => {
    if (currentPage === 'server' && adminToken() && !document.hidden && !$('#dlg-pin').open && !touching && Date.now() - lastScrollAt > 800) { redrawReason = 'live'; draw(); }
  }, 10000);
  $('#dlg-photo').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });
}

// ---- Recent activity: a short list on each page, the rest on the History page ----------------

const RECENT = 10;

// The last few lines of an activity list, and a link to all of it (History page, same filter).
function recent(items, filter) {
  return `${feed(items.slice(0, RECENT), { fresh: freshIds })}
    <p class="more-link"><a href="#/history?${filter}">All history ›</a></p>`;
}

// The History page: every line of an activity filter as a sortable table, "Show older" adds more.
function historyRow(a) {
  const link = (href, text) => (text ? `<a href="${href}">${esc(text)}</a>` : '');
  return `<tr class="${freshIds.has(a.id) ? 'fresh' : ''}">
    <td data-v="${esc(a.at)}"><time title="${esc(new Date(a.at).toLocaleString())}">${esc(when(a.at))}</time></td>
    <td>${who(a.deviceId, a.deviceName)}</td>
    <td><span class="kind ${esc(a.kind)}">${esc(a.kind.replace('-', ' '))}</span></td>
    <td class="wrap">${esc(a.text)}</td>
    <td>${a.job ? link(`#/job/${enc(a.job)}`, `Job ${a.job}`) : ''}</td>
    <td>${a.loadId ? link(`#/load/${enc(a.loadId)}`, `Load ${a.loadNumber ?? ''}`) : a.loadNumber ? link(`#/job/${enc(a.job ?? '')}`, `Load ${a.loadNumber}`) : ''}</td>
    <td>${a.stackName && a.loadId ? link(`#/load/${enc(a.loadId)}?stack=${enc(a.stackId ?? '')}`, a.stackName) : ''}</td>
    <td>${a.mark ? link(`#/mark/${enc(a.mark)}${a.job ? `?job=${enc(a.job)}` : ''}`, a.mark) : ''}</td>
  </tr>`;
}

function historyFilter(query) {
  return ['device', 'job', 'load', 'mark'].filter((k) => query.get(k)).map((k) => `${k}=${enc(query.get(k))}`).join('&');
}

// Lines already pulled in with "Show older", kept through live redraws of the same History page.
const HISTORY_PAGE = 200;
let historyOlder = { filter: null, items: [], done: false };

function historyTitle(query) {
  const parts = [];
  if (query.get('device')) parts.push(deviceOf(query.get('device'))?.name ?? 'a removed device');
  if (query.get('job')) parts.push(`Job ${query.get('job')}`);
  if (query.get('load')) parts.push(`Load ${query.get('loadNumber') ?? ''}`.trim());
  if (query.get('mark')) parts.push(query.get('mark'));
  return parts.join(' · ');
}

// Where "‹ Back" on the History page goes: the page its "All history" link was on.
function historyBack(query) {
  if (query.get('device')) return [`#/device/${enc(query.get('device'))}`, deviceOf(query.get('device'))?.name ?? 'Device'];
  if (query.get('mark')) return [`#/mark/${enc(query.get('mark'))}${query.get('job') ? `?job=${enc(query.get('job'))}` : ''}`, query.get('mark')];
  if (query.get('load')) return [`#/load/${enc(query.get('load'))}`, `Load ${query.get('loadNumber') ?? ''}`.trim()];
  if (query.get('job')) return [`#/job/${enc(query.get('job'))}`, `Job ${query.get('job')}`];
  return ['#/', 'Devices & activity'];
}

async function pageHistory(query) {
  const filter = historyFilter(query);
  if (historyOlder.filter !== filter) historyOlder = { filter, items: [], done: false };
  const newest = await api(`/activity?${filter ? `${filter}&` : ''}limit=${HISTORY_PAGE}`);
  const lowest = newest.length ? newest.at(-1).id : Infinity;
  const items = [...newest, ...historyOlder.items.filter((a) => a.id < lowest)];
  const more = !historyOlder.done && (historyOlder.items.length ? true : newest.length >= HISTORY_PAGE);
  historyShown = items;
  const title = historyTitle(query);
  const [backHref, backText] = historyBack(query);
  return `<p class="crumbs"><a href="${backHref}">‹ ${esc(backText)}</a> › History</p>
    <section class="panel"><h1>History${title ? ` <span class="muted">· ${esc(title)}</span>` : ''}</h1>
      <p class="muted">Every change, newest first. Click a column heading to sort, type in the box to narrow it down. ${num(items.length)} line${items.length === 1 ? '' : 's'} shown${more ? ': “Show older” adds the ones before' : ', all there is'}.</p>
      ${items.length ? `<p class="codes-actions"><button class="btn btn-small" type="button" data-hist-csv>Download as a spreadsheet (CSV)</button></p>
        <div class="table-wrap sheet"><table id="history-table" class="sheet" data-filter-rows="1"><thead><tr>
        <th>When</th><th>Who</th><th>Kind</th><th>What</th><th>Job</th><th>Load</th><th>Stack</th><th>Mark</th></tr></thead>
        <tbody>${items.map(historyRow).join('')}</tbody></table></div>
        ${more ? `<p><button class="btn more" type="button" data-hist-more="${items.at(-1).id}" data-hist-filter="${esc(filter)}">Show ${HISTORY_PAGE} older</button></p>` : ''}`
        : '<p class="muted">Nothing yet.</p>'}
    </section>`;
}

let historyShown = [];

// The History lines on screen as a CSV file Excel opens.
function historyCsv() {
  const cell = (v) => { const t = String(v ?? ''); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const rows = [['When', 'Who', 'Kind', 'What', 'Job', 'Load', 'Stack', 'Mark'],
    ...historyShown.map((a) => [new Date(a.at).toLocaleString(), deviceOf(a.deviceId)?.name ?? a.deviceName ?? '', a.kind, a.text, a.job, a.loadNumber, a.stackName, a.mark])];
  const blob = new Blob([`\ufeff${rows.map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`], { type: 'text/csv' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `terra-history-${new Date().toISOString().slice(0, 10)}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

// ---- Labels (docs/LABELS.md): job, what to print, the sheet positions, then check and print ----
// The page keeps its state here and redraws itself (live changes don't redraw it, so half-typed
// assemblies or a half-marked sheet are never lost). Typing only redraws the parts that change.

const labels = {
  job: '',
  mode: 'all', // all | asm | qty | codes
  style: localStorage.getItem('terra.labels.style') === 'qr' ? 'qr' : 'barcode', // barcode (piece code) | qr (assembly number)
  asmText: '', // assemblies typed: "10121601-10121610, 10121615, 1012*, 52312003-4"
  eachText: '', // how many stickers each assembly gets when typed without a -n (blank = all its pieces)
  qtyText: '', // assemblies with how many of each: "10121601 4" a line, or the same mark pasted 4 times
  seqText: '', // only these sequences (all, asm)
  pcsText: '', // only these pieces, "n of N" (all, asm)
  codesText: '', // barcodes scanned, pasted or typed as ranges
  all: [], // every label of the job, in print order (from /jobs/{job}/labels)
  unticked: new Set(), // keys (code, or mark#seq#n) of pieces in the pick not to print
  used: new Set(), // positions 1-30 already used on the sheet in the printer (kept on the server)
  skip: new Set(), // free positions to leave empty this time only
  tapMeans: 'used', // what a tap on a free position does: used | skip
  last: null, // the last print: { used: [...] } to save once it printed OK
  info: null, // /labels/marks of the job
  preview: 0, // which label of the pick the preview shows
  previewCode: '', // the key of the label the preview shows
  previews: new Map(), // style + key -> preview page (HTML), this job only
};

const SHEET = 30;
const PICK_ROWS = 300; // pieces listed under the pick (all of them print)

// ---- Typed picks, like a print dialog's pages box --------------------------------------------
// Commas (or spaces, or new lines) between items. "A-B" is a range when A and B differ only in
// one run of digits: 10121601-10121610, B1-B12, C9227601Q1-C9227640Q1, 1-5. "to" works too.
// * and ? are wildcards: 1012*. A mark with a dash in it (1001-C1) still matches itself.

function pickTokens(text) {
  return text.replace(/\s*[-–]\s*/g, '-').replace(/\s+to\s+/gi, '-').split(/[\s,;]+/).map((t) => t.trim()).filter(Boolean);
}

// A test for one value between the ends of a range, or null when a and b aren't a range.
function rangeTest(a, b) {
  const A = a.toUpperCase().split(/(\d+)/);
  const B = b.toUpperCase().split(/(\d+)/);
  if (!a || !b || A.length !== B.length) return null;
  let at = -1;
  for (let k = 0; k < A.length; k++) {
    if (A[k] === B[k]) continue;
    if (k % 2 === 0 || at >= 0) return null; // text differs, or more than one number does
    at = k;
  }
  if (at < 0) return null;
  const lo = Math.min(Number(A[at]), Number(B[at]));
  const hi = Math.max(Number(A[at]), Number(B[at]));
  return (v) => {
    const V = String(v).toUpperCase().split(/(\d+)/);
    if (V.length !== A.length) return false;
    return V.every((x, k) => (k === at ? Number(x) >= lo && Number(x) <= hi : x === A[k]));
  };
}

function tokenTest(tok) {
  const up = tok.toUpperCase();
  if (/[*?]/.test(up)) {
    const re = new RegExp(`^${up.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
    return (v) => re.test(String(v).toUpperCase());
  }
  const ranges = [];
  for (let i = tok.indexOf('-'); i > 0; i = tok.indexOf('-', i + 1)) {
    const r = rangeTest(tok.slice(0, i), tok.slice(i + 1));
    if (r) ranges.push(r);
  }
  return (v) => String(v).toUpperCase() === up || ranges.some((r) => r(v));
}

// The labels matching any typed item, and the items that matched nothing.
function pickBy(list, text, field) {
  const tests = pickTokens(text).map((tok) => ({ tok, test: tokenTest(tok), hit: false }));
  const out = list.filter((l) => {
    let any = false;
    for (const t of tests) if (t.test(l[field])) { t.hit = true; any = true; }
    return any;
  });
  return { out, missed: tests.filter((t) => !t.hit).map((t) => t.tok) };
}

// 1,2,3,4,7,9,10 -> "1-4, 7, 9-10"
function rangesText(nums) {
  const s = [...new Set(nums)].sort((a, b) => a - b);
  const parts = [];
  for (let i = 0; i < s.length; i++) {
    let j = i;
    while (j + 1 < s.length && s[j + 1] === s[j] + 1) j++;
    parts.push(j > i ? `${s[i]}-${s[j]}` : `${s[i]}`);
    i = j;
  }
  return parts.join(', ');
}

// "Quantities": one assembly per line with how many: "10121601 4", "10121601 x 4", "10121601<tab>4"
// (pasted from a spreadsheet), or a bare mark = 1. The same mark again takes the next pieces, so
// pasting it 4 times = its first 4. Lines can also be split with ";", and bare marks with commas.
// Returns [{ mark, count }] in the order typed, and the lines that couldn't be read.
function qtyLines(text) {
  const items = [];
  for (const raw of text.split(/[\n;]+/)) {
    const toks = raw.trim().split(/[\s,]+/).filter(Boolean).filter((t) => !/^[x×*]$/i.test(t));
    if (!toks.length) continue;
    const n = toks.length === 2 ? toks[1].match(/^[x×*]?(\d{1,4})(?:pcs?|ea)?$/i) : null;
    if (n && Number(n[1]) > 0) items.push({ mark: toks[0], count: Number(n[1]) });
    else toks.forEach((mark) => items.push({ mark, count: 1 }));
  }
  return { items };
}

// A piece the job has no code for, made for a typed count above the known pieces: n of `of`, with
// its mark's description and weight. The server prints it from its key (mark#sequence#n).
function extraPiece(like, n, of) {
  return { ...like, key: `${like.mark}#${like.sequence}#${n}`, code: '', index: n, of };
}

// The pieces "Quantities" asks for: per line, the next `count` pieces of the mark not taken yet
// (by sequence, then piece number), from `list` (already narrowed by Only sequences).
function pickQty(list, text) {
  const byMark = new Map();
  for (const l of list) {
    const k = l.mark.toUpperCase();
    if (!byMark.has(k)) byMark.set(k, []);
    byMark.get(k).push(l);
  }
  const clean = (m) => m.toUpperCase().replace(/-+$/, '');
  const taken = new Map();
  const out = [];
  const missing = [];
  for (const { mark, count } of qtyLines(text).items) {
    const k = clean(mark);
    const pieces = byMark.get(k);
    if (!pieces) { missing.push(mark); continue; }
    const from = taken.get(k) ?? 0;
    const got = pieces.slice(from, from + count);
    out.push(...got);
    // Asked for more than the job's known pieces: the rest are made as extra labels, all of them printed.
    for (let n = from + got.length + 1; n <= from + count; n++) out.push(extraPiece(pieces[0], n, from + count));
    taken.set(k, from + count);
  }
  return { out, missing, short: [] };
}

// "52312003-4": how many stickers of that assembly. Only a whole number after the last dash counts,
// and only when the part before it is a mark the job has. A number as long as the mark is a range end
// (10121601-10121610), and a mark that is the job's own (1001-C1) is never split.
function countItem(tok, marks) {
  const up = tok.toUpperCase();
  if (marks.has(up)) return null;
  const m = up.match(/^(.+)-(\d+)$/);
  if (!m || !marks.has(m[1]) || m[2].length >= m[1].length) return null;
  return { mark: m[1], count: Number(m[2]) };
}

// Assemblies: the labels of the marks typed (ranges, wildcards, or mark-count). A mark typed with a
// count takes that many of its pieces; the rest take `each` (blank = all). `from` is the pick so far
// (after Only sequences), `all` the whole job, used to say what was typed and matched nothing.
// Returns { out, missed: [tok], short: ["MARK (has N)"] }.
function pickAsm(all, from, text, each) {
  const up = (s) => String(s).toUpperCase();
  const marks = new Set(all.map((l) => up(l.mark)));
  const tests = pickTokens(text).map((tok) => {
    const c = countItem(tok, marks);
    return c
      ? { tok, count: c.count, test: (v) => up(v) === c.mark, hit: false }
      : { tok, count: null, test: tokenTest(tok), hit: false };
  });
  const explicit = new Map(); // mark -> count typed
  const picked = new Set(); // marks matched without a count
  for (const t of tests) {
    for (const l of all) {
      if (!t.test(l.mark)) continue;
      t.hit = true;
      if (t.count != null) explicit.set(up(l.mark), t.count);
      else picked.add(up(l.mark));
    }
  }
  // A typed count is what prints, even above the pieces the job knows (the extras are made here).
  const cap = (k) => (explicit.has(k) ? Infinity : each || Infinity);
  const seen = new Map();
  const out = from.filter((l) => {
    const k = up(l.mark);
    if (!explicit.has(k) && !picked.has(k)) return false;
    const n = seen.get(k) ?? 0;
    seen.set(k, n + 1);
    return n < cap(k);
  });
  for (const [k, count] of explicit) {
    const have = from.filter((l) => up(l.mark) === k);
    for (let n = have.length + 1; n <= count && have.length; n++) out.push(extraPiece(have[0], n, count));
  }
  return { out, missed: tests.filter((t) => !t.hit).map((t) => t.tok), short: [] };
}

// The pick before ticks: { list, missed: { what, items }[], hint }.
function labelsBase() {
  const missed = [];
  let list = [];
  let hint = '';
  if (labels.mode === 'all') list = labels.all;
  else if (labels.mode === 'asm') {
    if (!pickTokens(labels.asmText).length) hint = 'Type the assemblies to print.';
    let from = labels.all;
    if (pickTokens(labels.seqText).length) {
      const r = pickBy(from, labels.seqText, 'sequence');
      from = r.out;
      if (r.missed.length) missed.push({ what: 'No sequence', items: r.missed });
    }
    const r = pickAsm(labels.all, from, labels.asmText, Math.max(0, Math.floor(Number(labels.eachText) || 0)));
    list = r.out;
    if (r.missed.length) missed.push({ what: 'No assembly', items: r.missed });
    if (pickTokens(labels.pcsText).length) list = pickBy(list, labels.pcsText, 'index').out;
    return { list, missed, hint };
  } else if (labels.mode === 'qty') {
    if (!qtyLines(labels.qtyText).items.length) hint = 'Paste or type the assemblies, each with how many: 10121601 4.';
    let from = labels.all;
    if (pickTokens(labels.seqText).length) {
      const r = pickBy(from, labels.seqText, 'sequence');
      from = r.out;
      if (r.missed.length) missed.push({ what: 'No sequence', items: r.missed });
    }
    const r = pickQty(from, labels.qtyText);
    list = r.out;
    if (r.missing.length) missed.push({ what: 'No assembly', items: r.missing });
    return { list, missed, hint };
  } else {
    if (!pickTokens(labels.codesText).length) hint = 'Scan, paste or type the barcodes to print.';
    const r = pickBy(labels.all, labels.codesText, 'code');
    list = r.out;
    if (r.missed.length) missed.push({ what: 'Not on this job’s code list', items: r.missed });
  }
  if (labels.mode !== 'codes') {
    if (pickTokens(labels.seqText).length) {
      const r = pickBy(list, labels.seqText, 'sequence');
      list = r.out;
      if (r.missed.length) missed.push({ what: 'No sequence', items: r.missed });
    }
    if (pickTokens(labels.pcsText).length) list = pickBy(list, labels.pcsText, 'index').out;
  }
  return { list, missed, hint };
}

// What prints: the pick without the unticked pieces. Typed items that matched nothing are only
// reported (they are left out); the rest always prints. A piece with no code of its own prints as its
// assembly-number label (the server does that), so barcode style never stops a print.
function labelsPick() {
  const base = labelsBase();
  const noCode = [...new Set(base.list.filter((l) => !l.code).map((l) => l.mark))];
  if (labelsStyle() === 'barcode' && noCode.length) base.hint = `${noCode.length === 1 ? 'An assembly with no piece codes prints' : `${noCode.length} assemblies with no piece codes print`} as QR assembly number labels: ${noCode.slice(0, 8).join(', ')}${noCode.length > 8 ? ' …' : ''}.`;
  return { ...base, print: base.list.filter((l) => !labels.unticked.has(l.key)) };
}

// The style that prints: a job without piece codes can only print QR labels (assembly number).
function labelsStyle() {
  return labels.info && !labels.info.codes ? 'qr' : labels.style;
}

// The free positions to fill on the sheet in the printer, in order (same rule as Labels.Place).
function labelsFree() {
  return Array.from({ length: SHEET }, (_, i) => i + 1).filter((p) => !labels.used.has(p) && !labels.skip.has(p));
}

// Where `count` labels go: [{ sheet, pos }], first sheet into the free positions, then new sheets.
function labelsPlace(count) {
  const out = [];
  let sheet = 0;
  let queue = labelsFree();
  if (!queue.length) queue = Array.from({ length: SHEET }, (_, i) => i + 1);
  while (out.length < count) {
    if (!queue.length) { sheet++; queue = Array.from({ length: SHEET }, (_, i) => i + 1); }
    out.push({ sheet, pos: queue.shift() });
  }
  return out;
}

async function pageLabels(query) {
  const jobs = await api('/admin/labels/jobs');
  const withCodes = jobs.map((j) => j.job);
  const job = query.get('job') || labels.job || withCodes[0] || '';
  if (job !== labels.job) {
    Object.assign(labels, { job, unticked: new Set(), last: null, preview: 0, previewCode: '', previews: new Map() });
  }
  if (!job) {
    return `<section class="panel"><h1>Labels</h1>
      <p class="muted">No job has piece codes or a BOM yet. Add them on a job’s page (Piece codes, or the BOM slot for QR labels), then come back here.</p></section>`;
  }
  const [info, state, all] = await Promise.all([
    api(`/admin/jobs/${enc(job)}/labels/marks`), api('/admin/labels/sheet-state'), api(`/admin/jobs/${enc(job)}/labels`)]);
  labels.info = info;
  labels.all = all;
  labels.used = new Set(state.used);
  labels.used.forEach((p) => labels.skip.delete(p));
  if (!info.codes && labels.mode === 'codes') labels.mode = 'all';
  const style = labelsStyle();
  const styleBtn = (st, text) => `<button type="button" class="seg${style === st ? ' on' : ''}" data-labels-style="${st}" aria-pressed="${style === st}"${st === 'barcode' && !info.codes ? ' disabled title="This job has no piece codes"' : ''}>${text}</button>`;
  const jobOptions = (withCodes.includes(job) ? withCodes : [job, ...withCodes])
    .map((j) => `<option value="${esc(j)}"${j === job ? ' selected' : ''}>${esc(j)}</option>`).join('');
  const modeBtn = (m, text) => `<button type="button" class="seg${labels.mode === m ? ' on' : ''}" data-labels-mode="${m}" aria-pressed="${labels.mode === m}">${text}</button>`;
  const missing = [info.missingDescription ? `${num(info.missingDescription)} without a description` : '', info.missingWeight ? `${num(info.missingWeight)} without a weight` : ''].filter(Boolean);
  return `<section class="panel labels-page">
      <div class="labels-head">
        <h1>Labels</h1>
        <label class="labels-job">Job <select id="labels-job">${jobOptions}</select></label>
        <span class="muted">${info.codes ? `${num(info.total)} piece code${info.total === 1 ? '' : 's'}` : `${num(info.total)} piece${info.total === 1 ? '' : 's'} from the BOM (no piece codes)`}, ${num(info.marks.length)} assembl${info.marks.length === 1 ? 'y' : 'ies'} · Avery 5160 (30 to a sheet)</span>
      </div>
      <div class="segs" role="group" aria-label="Label style"><span class="muted">Label style</span>${styleBtn('barcode', 'Barcode per piece')}${styleBtn('qr', 'QR assembly number')}</div>
      ${missing.length ? `<p class="warn-text">${esc(missing.join(', '))}: import the code list again with Description and Weight columns, or upload the job’s BOM.</p>` : ''}
      <div class="labels-grid">
        <div class="labels-main">
          <h2><span class="step">1</span> What to print</h2>
          <div class="segs" role="group" aria-label="What to print">${modeBtn('all', 'Whole job')}${modeBtn('asm', 'Assemblies')}${modeBtn('qty', 'Quantities')}${info.codes ? modeBtn('codes', 'Barcodes') : ''}</div>
          ${labelsPickHtml()}
          <div id="labels-pick-note"></div>
          <div id="labels-pick-list"></div>
          <h2><span class="step">2</span> The sheet in the printer</h2>
          <p class="muted">Tap the positions already peeled off, or type them. The labels go into the free ones. The server remembers the sheet between prints.</p>
          <div class="pick-fields">
            <div class="field"><label for="labels-used">Used positions</label>
              <input id="labels-used" type="text" inputmode="numeric" autocomplete="off" spellcheck="false" placeholder="none, e.g. 1-12, 15"></div>
            <div class="field narrow"><label for="labels-start">Or start at</label>
              <input id="labels-start" type="number" min="1" max="30" inputmode="numeric" placeholder="1-30"></div>
            <button class="btn" type="button" data-labels-new-sheet>New sheet</button>
          </div>
          <div class="segs small" role="group" aria-label="A tap on a free position">
            <span class="muted">A tap marks a position</span>
            <button type="button" class="seg${labels.tapMeans === 'used' ? ' on' : ''}" data-labels-tap="used">Used</button>
            <button type="button" class="seg${labels.tapMeans === 'skip' ? ' on' : ''}" data-labels-tap="skip">Leave empty this time</button>
          </div>
          <div class="sheet-picker" id="sheet-picker" aria-label="Label positions, row by row"></div>
          <p class="legend muted"><span class="slot-key print"></span> gets a label <span class="slot-key free"></span> free <span class="slot-key used"></span> used <span class="slot-key skip"></span> left empty</p>
        </div>
        <aside class="labels-side">
          <h2><span class="step">3</span> Check and print</h2>
          <div class="label-preview"><iframe id="labels-preview" sandbox="allow-scripts" title="What the label looks like" tabindex="-1"></iframe></div>
          <div class="preview-nav">
            <button class="btn" type="button" data-labels-step="-1" aria-label="Previous label">‹</button>
            <span id="labels-preview-info" class="muted"></span>
            <button class="btn" type="button" data-labels-step="1" aria-label="Next label">›</button>
          </div>
          <p id="labels-summary"></p>
          <button class="btn primary print-btn" type="button" data-labels-print>Print</button>
          <div id="labels-out">${labels.last ? labelsAfterPrintHtml() : ''}</div>
        </aside>
      </div>
    </section>`;
}

function labelsPickHtml() {
  const filters = `<div class="pick-fields">
      <div class="field"><label for="labels-seq">Only sequences</label>
        <input id="labels-seq" type="text" autocomplete="off" spellcheck="false" placeholder="all, e.g. 1012, 1015-1018" value="${esc(labels.seqText)}"></div>
      <div class="field"><label for="labels-pcs">Only pieces (QTY n of N)</label>
        <input id="labels-pcs" type="text" inputmode="numeric" autocomplete="off" spellcheck="false" placeholder="all, e.g. 1-3, 7" value="${esc(labels.pcsText)}"></div>
    </div>`;
  const how = '<p class="hint">Commas between, a dash for a range, <code>*</code> for anything: <code>10121601-10121610, 10121615, 1012*</code>. A number after an assembly is how many stickers of it: <code>52312003-4</code> prints 4.</p>';
  if (labels.mode === 'all') return `<p>Every piece of the job, by assembly and sequence.</p>${filters}`;
  if (labels.mode === 'qty') {
    return `<div class="field"><label for="labels-qty">Assemblies and how many of each (paste or type, one a line)</label>
      <textarea id="labels-qty" rows="6" spellcheck="false" autocomplete="off" placeholder="10121601 4&#10;10121602 x 2&#10;10121615">${esc(labels.qtyText)}</textarea></div>
      <p class="hint"><code>10121601 4</code> prints its first 4 pieces (1 to 4 of N). A mark on its own is 1, and the same mark again takes the next ones, so pasting it 4 times prints 1 to 4. Two columns pasted from a spreadsheet work too.</p>
      <div class="pick-fields"><div class="field"><label for="labels-seq">Only sequences</label>
        <input id="labels-seq" type="text" autocomplete="off" spellcheck="false" placeholder="all, e.g. 1012, 1015-1018" value="${esc(labels.seqText)}"></div></div>`;
  }
  if (labels.mode === 'codes') {
    return `<div class="field"><label for="labels-codes">Barcodes to print (scan, paste or type; ranges work too)</label>
      <textarea id="labels-codes" rows="5" spellcheck="false" autocomplete="off" placeholder="C9227621Q1&#10;C9227630Q1-C9227640Q1">${esc(labels.codesText)}</textarea></div>
      <p class="hint">One per line or commas between. <code>C9227630Q1-C9227640Q1</code> prints every code in between that is on the job.</p>`;
  }
  const chips = labels.info.marks
    .filter((m, i, a) => a.findIndex((x) => x.mark === m.mark) === i)
    .map((m) => `<button type="button" class="chip" data-labels-add="${esc(m.mark)}">${esc(m.mark)}</button>`).join('');
  return `<div class="field"><label for="labels-asm">Assemblies (marks)</label>
      <input id="labels-asm" class="big-input" type="text" autocomplete="off" spellcheck="false" placeholder="10121601-10121610, 10121615" value="${esc(labels.asmText)}"></div>
    ${how}
    <div class="pick-fields"><div class="field narrow"><label for="labels-each">How many each (blank = all pieces)</label>
      <input id="labels-each" type="number" min="0" inputmode="numeric" autocomplete="off" placeholder="all" value="${esc(labels.eachText)}"></div></div>
    <p class="hint">The default for assemblies typed without a number after them.</p>
    <details class="asm-list"><summary>Or tap them: the job’s ${num(labels.info.marks.length)} assembl${labels.info.marks.length === 1 ? 'y' : 'ies'}</summary><div class="chips">${chips}</div></details>
    ${filters}`;
}

// The pieces in the pick, with ticks (the first PICK_ROWS of them; the rest print all the same).
function labelsListHtml(base) {
  if (!base.list.length) return '';
  const shown = base.list.slice(0, PICK_ROWS);
  const rows = shown.map((p) => `<tr${p.key === labels.previewCode ? ' class="on"' : ''}>
      <td><label class="check"><input type="checkbox" data-labels-piece="${esc(p.key)}"${labels.unticked.has(p.key) ? '' : ' checked'}> <code>${esc(p.code || '—')}</code></label></td>
      <td><b>${esc(p.mark)}</b></td><td>${esc(p.sequence || '—')}</td>
      <td class="num">${p.index} of ${p.of}</td>
      <td class="wrap">${esc(p.description ?? '')}</td>
      <td class="num">${p.weight == null ? '' : lbs(p.weight)}</td>
      <td><button class="btn btn-small" type="button" data-labels-show="${esc(p.key)}">Preview</button></td></tr>`).join('');
  return `<p class="codes-actions"><button class="btn btn-small" type="button" data-labels-tick="all">Tick all</button> <button class="btn btn-small" type="button" data-labels-tick="none">Tick none</button>
      <span class="muted">${num(base.list.length)} piece${base.list.length === 1 ? '' : 's'} in the pick${base.list.length > PICK_ROWS ? `, the first ${num(PICK_ROWS)} listed` : ''}</span></p>
    <div class="table-wrap pick-table"><table class="small"><thead><tr><th>Barcode</th><th>Assembly</th><th>Seq</th><th>Qty</th><th>Description</th><th>Weight</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

// Redraws everything that depends on the pick and the sheet, in place (no page redraw).
function labelsRefresh({ list = true } = {}) {
  const grid = $('#sheet-picker');
  if (!grid) return;
  const pick = labelsPick();
  const count = pick.print.length;
  const spots = labelsPlace(count);

  $('#labels-pick-note').innerHTML = pick.missed.map((m) => `<p class="error">${esc(m.what)}: <b>${esc(m.items.slice(0, 12).join(', '))}</b>${m.items.length > 12 ? ` and ${num(m.items.length - 12)} more` : ''}. Not printed; everything else in the pick is.</p>`).join('')
    + (pick.hint ? `<p class="muted">${esc(pick.hint)}</p>` : '');
  if (list) $('#labels-pick-list').innerHTML = labelsListHtml(pick);

  const onFirst = new Map(spots.filter((s) => s.sheet === 0).map((s, i) => [s.pos, i + 1]));
  grid.innerHTML = Array.from({ length: SHEET }, (_, i) => i + 1).map((p) => {
    const cls = labels.used.has(p) ? 'used' : labels.skip.has(p) ? 'skip' : onFirst.has(p) ? 'print' : 'free';
    const text = cls === 'print' ? `#${onFirst.get(p)}` : cls === 'used' ? 'used' : cls === 'skip' ? 'empty' : p;
    return `<button type="button" class="slot ${cls}" data-pos="${p}" title="Position ${p}">${text}</button>`;
  }).join('');
  const usedBox = $('#labels-used');
  if (document.activeElement !== usedBox) usedBox.value = rangesText([...labels.used]);

  const sheets = spots.length ? spots.at(-1).sheet + 1 : 0;
  const free = labelsFree().length;
  const weight = pick.print.reduce((s, l) => s + (l.weight ?? 0), 0);
  $('#labels-summary').innerHTML = count
    ? `<b>${num(count)} label${count === 1 ? '' : 's'}</b>${new Set(pick.print.map((l) => l.mark)).size > 1 ? ` for ${num(new Set(pick.print.map((l) => l.mark)).size)} assemblies` : ''}: ${Math.min(count, free || SHEET)} on the sheet in the printer${sheets > 1 ? `, then ${num(sheets - 1)} new sheet${sheets === 2 ? '' : 's'}` : ''}. ${free} free position${free === 1 ? '' : 's'} now.${weight ? ` <span class="muted">${lbs(weight)} in all.</span>` : ''}`
    : '<span class="muted">Nothing to print yet.</span>';
  const btn = $('[data-labels-print]');
  btn.disabled = !count;
  btn.textContent = count ? `Print ${num(count)} label${count === 1 ? '' : 's'}` : 'Print';
  labelsPreview(pick, spots);
}

// The preview: one label of the pick drawn by the server exactly as it prints.
async function labelsPreview(pick = labelsPick(), spots = labelsPlace(pick.print.length)) {
  const frame = $('#labels-preview');
  if (!frame) return;
  const list = pick.print;
  labels.preview = Math.max(0, Math.min(labels.preview, list.length - 1));
  const l = list[labels.preview] ?? labels.all[0];
  const info = $('#labels-preview-info');
  document.querySelectorAll('[data-labels-step]').forEach((b) => { b.disabled = list.length < 2; });
  if (!l) { info.textContent = 'No labels on this job.'; frame.removeAttribute('srcdoc'); return; }
  const spot = list.length ? spots[labels.preview] : null;
  info.innerHTML = spot
    ? `Label <b>${num(labels.preview + 1)}</b> of ${num(list.length)} · ${spot.sheet ? `new sheet ${spot.sheet}, ` : ''}position ${spot.pos}`
    : 'An example label (nothing picked yet)';
  labels.previewCode = l.key;
  document.querySelectorAll('.pick-table tr.on').forEach((tr) => tr.classList.remove('on'));
  document.querySelector(`[data-labels-show="${CSS.escape(l.key)}"]`)?.closest('tr')?.classList.add('on');
  const want = `${labelsStyle()} ${l.key}`;
  if (frame.dataset.code === want) return;
  frame.dataset.code = want;
  try {
    let html = labels.previews.get(want);
    if (!html) {
      html = await api(`/admin/jobs/${enc(labels.job)}/labels/preview?code=${enc(l.key)}&style=${labelsStyle()}`);
      labels.previews.set(want, html);
    }
    if (frame.dataset.code === want) frame.srcdoc = html;
  } catch (err) {
    delete frame.dataset.code;
    info.textContent = err.message;
  }
}

function labelsAfterPrintHtml() {
  return `<div class="notice"><p>The sheet opened in a new tab. Print it at <b>100 %</b> (no fit to page, margins none).</p>
    <p>Printed OK? Then the positions it used are marked used for next time.</p>
    <p><button class="btn primary" type="button" data-labels-printed>Yes, it printed</button>
    <button class="btn" type="button" data-labels-forget>No</button></p></div>`;
}

async function printLabels(btn) {
  const pick = labelsPick();
  const count = pick.print.length;
  if (!count) return;
  const body = { positions: labelsFree(), style: labelsStyle() };
  // The whole job untouched goes by job; any other pick by its pieces' keys.
  if (pick.print.length !== labels.all.length) body.codes = pick.print.map((l) => l.key);
  const out = $('#labels-out');
  // Opened now, while the tap still counts, so the browser doesn't block it; filled in below.
  const tab = window.open('', '_blank');
  btn.disabled = true;
  out.innerHTML = '<p class="muted">Making the sheet…</p>';
  try {
    const html = await api(`/admin/jobs/${enc(labels.job)}/labels/sheet`, { method: 'POST', body });
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
    if (tab) tab.location.href = url;
    else if (!window.open(url, '_blank')) throw new Error('The browser blocked the new tab. Allow pop-ups for this site, then press Print again.');
    // What the sheet in the printer looks like after this print (the last sheet it used).
    const spots = labelsPlace(count);
    const lastSheet = spots.at(-1).sheet;
    const onLast = spots.filter((s) => s.sheet === lastSheet).map((s) => s.pos);
    labels.last = { used: lastSheet === 0 ? [...labels.used, ...onLast] : onLast };
    out.innerHTML = labelsAfterPrintHtml();
  } catch (err) {
    tab?.close();
    out.innerHTML = `<p class="error">${esc(err.message)}</p>`;
  } finally {
    btn.disabled = false;
  }
}

async function saveLabelSheet(used) {
  const saved = await api('/admin/labels/sheet-state', { method: 'PUT', body: { used } });
  labels.used = new Set(saved.used);
  labels.skip = new Set();
  labels.last = null;
  $('#labels-out').innerHTML = '';
  labelsRefresh({ list: false });
}

// Clicks, changes and typing on the Labels page. True when the event was one of its own.
async function labelsClick(t) {
  if (currentPage !== 'labels') return false;
  const mode = t.closest('[data-labels-mode]');
  if (mode) {
    labels.mode = mode.dataset.labelsMode;
    labels.unticked = new Set();
    labels.preview = 0;
    redrawReason = 'live';
    draw();
    return true;
  }
  const styleBtn = t.closest('[data-labels-style]');
  if (styleBtn && !styleBtn.disabled) {
    labels.style = styleBtn.dataset.labelsStyle;
    localStorage.setItem('terra.labels.style', labels.style);
    document.querySelectorAll('[data-labels-style]').forEach((b) => { b.classList.toggle('on', b === styleBtn); b.setAttribute('aria-pressed', b === styleBtn); });
    labelsPreview();
    return true;
  }
  const tap = t.closest('[data-labels-tap]');
  if (tap) {
    labels.tapMeans = tap.dataset.labelsTap;
    document.querySelectorAll('[data-labels-tap]').forEach((b) => b.classList.toggle('on', b === tap));
    return true;
  }
  const slot = t.closest('#sheet-picker [data-pos]');
  if (slot) {
    const p = Number(slot.dataset.pos);
    if (labels.used.has(p)) {
      labels.used.delete(p);
      await saveLabelSheet([...labels.used]);
    } else if (labels.skip.has(p)) labels.skip.delete(p);
    else if (labels.tapMeans === 'skip') labels.skip.add(p);
    else await saveLabelSheet([...labels.used, p]);
    labelsRefresh({ list: false });
    return true;
  }
  const add = t.closest('[data-labels-add]');
  if (add) {
    const box = $('#labels-asm');
    const have = pickTokens(box.value).map((x) => x.toUpperCase());
    if (!have.includes(add.dataset.labelsAdd.toUpperCase())) box.value = box.value.trim() ? `${box.value.trim().replace(/,$/, '')}, ${add.dataset.labelsAdd}` : add.dataset.labelsAdd;
    labels.asmText = box.value;
    labelsRefresh();
    return true;
  }
  const show = t.closest('[data-labels-show]');
  if (show) {
    const i = labelsPick().print.findIndex((l) => l.key === show.dataset.labelsShow);
    if (i >= 0) { labels.preview = i; labelsPreview(); }
    return true;
  }
  const stepBtn = t.closest('[data-labels-step]');
  if (stepBtn) {
    const n = labelsPick().print.length;
    if (n) { labels.preview = (labels.preview + Number(stepBtn.dataset.labelsStep) + n) % n; labelsPreview(); }
    return true;
  }
  const tick = t.closest('[data-labels-tick]');
  if (tick) {
    const base = labelsBase().list;
    if (tick.dataset.labelsTick === 'all') base.forEach((l) => labels.unticked.delete(l.key));
    else base.forEach((l) => labels.unticked.add(l.key));
    document.querySelectorAll('[data-labels-piece]').forEach((c) => { c.checked = !labels.unticked.has(c.dataset.labelsPiece); });
    labelsRefresh({ list: false });
    return true;
  }
  if (t.closest('[data-labels-print]')) { printLabels(t.closest('[data-labels-print]')); return true; }
  if (t.closest('[data-labels-new-sheet]')) { await saveLabelSheet([]); return true; }
  if (t.closest('[data-labels-printed]')) { await saveLabelSheet(labels.last?.used ?? [...labels.used]); return true; }
  if (t.closest('[data-labels-forget]')) { labels.last = null; $('#labels-out').innerHTML = ''; return true; }
  return false;
}

async function labelsChange(el) {
  if (el.id === 'labels-job') { location.hash = `#/labels?job=${enc(el.value)}`; return true; }
  if (el.matches('[data-labels-piece]')) {
    if (el.checked) labels.unticked.delete(el.dataset.labelsPiece); else labels.unticked.add(el.dataset.labelsPiece);
    labelsRefresh({ list: false });
    return true;
  }
  if (el.id === 'labels-used') {
    const r = pickBy(Array.from({ length: SHEET }, (_, i) => ({ p: i + 1 })), el.value.replace(/\bnone\b/gi, ''), 'p');
    if (r.missed.length) { el.setCustomValidity(`Positions are 1 to ${SHEET}`); el.reportValidity(); return true; }
    el.setCustomValidity('');
    el.blur();
    await saveLabelSheet(r.out.map((x) => x.p));
    return true;
  }
  if (el.id === 'labels-start') {
    const n = Math.round(Number(el.value));
    if (!(n >= 1 && n <= SHEET)) return true;
    el.value = '';
    await saveLabelSheet(Array.from({ length: n - 1 }, (_, i) => i + 1));
    return true;
  }
  return false;
}

function labelsInput(el) {
  const field = { 'labels-asm': 'asmText', 'labels-each': 'eachText', 'labels-seq': 'seqText', 'labels-pcs': 'pcsText', 'labels-codes': 'codesText', 'labels-qty': 'qtyText' }[el.id];
  if (!field) return false;
  labels[field] = el.value;
  labels.preview = 0;
  labelsRefresh();
  return true;
}

// ---- Sortable tables: every table on the board; a click on a heading sorts it ------------------

const sortState = new Map(); // "page:table index" -> { col, dir }

function sortTable(table, col, dir) {
  const tbody = table.tBodies[0];
  if (!tbody) return;
  const text = (r) => r.cells[col]?.dataset.v ?? r.cells[col]?.textContent.trim() ?? '';
  const number = (s) => (/^[-−]?\d[\d,]*(\.\d+)?/.test(s) ? parseFloat(s.replace(/,/g, '').replace('−', '-')) : null);
  const rows = [...tbody.rows].filter((r) => r.cells.length > col);
  const numeric = rows.every((r) => text(r) === '' || number(text(r)) !== null);
  rows.sort((a, b) => {
    const x = text(a);
    const y = text(b);
    if (x === '' || y === '') return x === '' ? (y === '' ? 0 : 1) : -1; // blanks always last
    return dir * (numeric ? number(x) - number(y) : x.localeCompare(y, undefined, { numeric: true, sensitivity: 'base' }));
  });
  rows.forEach((r) => tbody.appendChild(r));
  table.querySelectorAll('thead th').forEach((th, i) => {
    th.setAttribute('aria-sort', i === col ? (dir === 1 ? 'ascending' : 'descending') : 'none');
  });
}

// Marks every table in the page as sortable, and sorts it the way it was last sorted. A long table
// (or one that asks with data-filter-rows) also gets a box above it that hides the rows not matching
// what's typed; the jobs tables have their own box.
const FILTER_ROWS = 10;
const filterState = new Map(); // "page:table index" -> text typed

function enhanceTables(root, page) {
  root.querySelectorAll('table').forEach((table, i) => {
    if (!table.tHead || !table.tBodies[0]?.rows.length) return;
    const key = `${page}:${i}`;
    table.classList.add('sortable');
    table.dataset.tableKey = key;
    const state = sortState.get(key);
    table.querySelectorAll('thead th').forEach((th, c) => {
      th.tabIndex = 0;
      th.title = 'Sort by this column';
      th.setAttribute('aria-sort', state?.col === c ? (state.dir === 1 ? 'ascending' : 'descending') : 'none');
    });
    if (state) sortTable(table, state.col, state.dir);
    const ownFilter = table.id === 'jobs-table' || table.id === 'photo-jobs-table';
    if (ownFilter || (!table.dataset.filterRows && table.tBodies[0].rows.length < FILTER_ROWS)) return;
    let box = root.querySelector(`[data-table-filter="${key}"]`);
    if (!box) {
      const anchor = table.parentElement.matches('.table-wrap, div[style*="overflow"]') ? table.parentElement : table;
      anchor.insertAdjacentHTML('beforebegin', `<input class="filter table-filter" type="search" data-table-filter="${key}" placeholder="Filter these ${num(table.tBodies[0].rows.length)} rows" autocomplete="off" spellcheck="false">`);
      box = root.querySelector(`[data-table-filter="${key}"]`);
      box.value = filterState.get(key) ?? '';
    }
    filterTable(table, box.value);
  });
}

function filterTable(table, text) {
  const words = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  let shown = 0;
  for (const tr of table.tBodies[0].rows) {
    const hay = tr.textContent.toLowerCase();
    tr.hidden = !words.every((w) => hay.includes(w));
    if (!tr.hidden) shown++;
  }
  table.dataset.shown = shown;
}

function sortByHeading(th) {
  const table = th.closest('table');
  const col = [...th.parentElement.children].indexOf(th);
  const prev = sortState.get(table.dataset.tableKey);
  const dir = prev?.col === col ? -prev.dir : 1;
  sortState.set(table.dataset.tableKey, { col, dir });
  sortTable(table, col, dir);
}

async function start() {
  drawLockButton();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  try {
    devices = await api('/devices');
  } catch {
    return; // askKey() is showing
  }
  connect();
  draw();
}

bind();
start();
