'use strict';

/* Event schedule: the app's first page, where a backup usually starts. The
 * schedule is read offline (OCR for pictures and PDFs, the engine for
 * Word/Excel/CSV), drafted into master rows by schedule-logic.js and corrected
 * by the operator. Each row can start its own backup — the row stands in for a
 * structure zip, giving the job and session folder names and the camera
 * folders — and when that backup finishes, the row's duration, clip and camera
 * counts are read back from the folder it filed. The rows are saved as an .xlsx
 * in the Raw Satsang Master's layout.
 *
 * Every schedule read is an "assignment" kept on disk (schedules.json) until the
 * operator deletes it. One is open at a time; Close puts it with the past ones,
 * from where it can be opened and edited again.
 * Uses app.js's shared state, render(), call(), toast() and the backup steps. */

const SCHEDULE = window.VIngestSchedule;
const SCHEDULE_VOCAB = window.VIngestScheduleVocab || {};
// The four archive columns (Vatsalya, Amba Video, HDD, Disaster Recovery Backup), read once.
const SCHEDULE_BACKUPS = (SCHEDULE && SCHEDULE.BACKUP_COLUMNS) || [];
const SCHEDULE_PICTURES = ['png', 'jpg', 'jpeg'];
const SCHEDULE_TABLES = ['docx', 'xlsx', 'xlsm', 'csv'];
const SCHEDULE_DEFAULTS = { author: 'DD', format: 'HD', camsFormal: 3, camsInformal: 1 };
// Fields that live only while the app runs, never written to disk.
// Keep pixels out of the schedule store, account sync and exports.
const schedulePreviews = new WeakMap();
const SCHEDULE_RUNTIME = ['busy', 'error', 'showSource', 'memory', 'undo'];

/** The city list: an imported one, or the one built into the app. */
function scheduleCities() {
  if (!state.cities) state.cities = SCHEDULE.parseCities(window.VIngestCityRows || []);
  return state.cities;
}

/* ------------------------------------------------------- assignments */

const newScheduleId = () => (typeof syncAccount === 'function' && syncAccount()) ? crypto.randomUUID() : `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** "15/10/2026 – 03/11/2026": the first and last day a schedule holds. */
function scheduleRange(item) {
  const days = (item.sessions || []).map(SCHEDULE.sessionDay).filter(Boolean).sort();
  if (!days.length) return String(item.file || 'Empty schedule').split(/[\\/]/).pop();
  const a = SCHEDULE.toIndian(days[0]), b = SCHEDULE.toIndian(days[days.length - 1]);
  return a === b ? a : `${a} – ${b}`;
}

/** Give a stored assignment the fields the page works with. */
function scheduleHydrate(item, settings = {}) {
  item.busy = null;
  item.error = null;
  item.showSource = false;
  item.memory = settings.scheduleMemory || { titles: [], places: [] };
  item.rows = item.rows || [];
  item.sessions = item.sessions || [];
  item.starts = item.starts || {};
  item.defaults = { ...SCHEDULE_DEFAULTS, ...(settings.scheduleDefaults || {}), ...(item.defaults || {}) };
  return item;
}

/** Load the assignments (and an imported city list) when the app starts. */
async function restoreSchedules(settings) {
  let store = await window.api.getStore('schedules').catch(() => null);
  if (!store || !Array.isArray(store.items)) {
    store = { openId: null, items: [] };
    // The single schedule earlier versions kept in settings becomes the first assignment.
    const d = settings && settings.scheduleDraft;
    if (d && Array.isArray(d.sessions) && d.sessions.length) {
      const item = { id: newScheduleId(), created: new Date().toISOString(), file: d.file || '',
        rows: d.rows || [], read: d.read || null, sessions: d.sessions, starts: d.starts || {},
        defaults: d.defaults || {}, scan: d.scan || null, saved: d.saved || null };
      store = { openId: item.id, items: [item] };
    }
  }
  store.items.forEach((item) => { scheduleHydrate(item, settings); scheduleHoldNumbers(item); });
  state.schedules = store;
  state.schedule = store.items.find((x) => x.id === store.openId) || null;
  if (settings && settings.scheduleSort) state.scheduleSort = settings.scheduleSort;
  if (settings && settings.colWidths) state.colWidths = { schedule: {}, report: {}, ...settings.colWidths };
  const cities = await window.api.getStore('cities').catch(() => null);
  if (cities && Array.isArray(cities.rows)) {
    state.cities = SCHEDULE.parseCities(cities.rows);
    state.citySource = cities.file || 'imported';
  }
  if (settings && settings.scheduleDraft) {
    scheduleRemember();
    window.api.setSettings({ scheduleDraft: null }).catch(() => {});
  }
}

let scheduleRememberTimer = null;
let scheduleSaveChain = Promise.resolve();
/** Write every assignment to disk: a backup day spans many app sessions. */
function scheduleRemember() {
  if (typeof syncAccount === 'function' && syncAccount()) syncUI.dirty = true;
  clearTimeout(scheduleRememberTimer);
  scheduleRememberTimer = setTimeout(() => {
    scheduleFlush().catch(() => {
      if (typeof toast === 'function') toast('Changes could not be saved. Check the disk and try again.', 'err');
    });
  }, 400);
}

/** Await the latest local snapshot on close, including any already-running save. */
function scheduleFlush() {
  clearTimeout(scheduleRememberTimer);
  scheduleRememberTimer = null;
  if (typeof syncAccount === 'function' && syncAccount()) return syncCommit();
  if (!state.schedules) return scheduleSaveChain;
  const items = state.schedules.items.filter((x) => !x.busy).map((x) => {
    const out = { ...x };
    for (const k of SCHEDULE_RUNTIME) delete out[k];
    if (out.read) out.read = { skipped: out.read.skipped || [] };
    return out;
  });
  const snapshot = JSON.parse(JSON.stringify({ openId: state.schedule ? state.schedule.id : null, items }));
  scheduleSaveChain = scheduleSaveChain.catch(() => {}).then(() => window.api.setStore('schedules', snapshot));
  return scheduleSaveChain;
}

async function openSchedule(files) {
  return typeof syncOperation === 'function' ? syncOperation(() => openScheduleInner(files)) : openScheduleInner(files);
}
async function openScheduleInner(given) {
  if (state.schedule && state.schedule.busy) return;
  if (state.schedule && !await window.api.confirm({
    message: `Close the schedule ${scheduleRange(state.schedule)} and read a new one?`,
    detail: 'It is kept under Past schedules, with everything in it, until you delete it.',
    confirmLabel: 'Close and continue', danger: false,
  })) return;
  const picked = given || await window.api.pickSchedule();
  const files = [].concat(picked || []).filter(Boolean);
  if (!files.length) return;
  // A Word, Excel or CSV schedule is a whole table: read it alone. Pictures and
  // PDFs can come several at a time (a poster sent as two photos, PDF pages).
  const tables = files.filter((f) => SCHEDULE_TABLES.includes(scheduleExt(f)));
  if (files.length > 1 && tables.length) {
    toast('Choose a Word, Excel or CSV schedule on its own; only pictures and PDFs can be read together.', 'warn');
    return;
  }
  if (typeof syncAccount === 'function' && syncAccount() && !syncAvailable()) return;
  const settings = typeof syncSettings === 'function' ? syncSettings(await window.api.getSettings().catch(() => ({}))) : await window.api.getSettings().catch(() => ({}));
  const prev = state.schedule;
  const item = scheduleHydrate({
    id: newScheduleId(), created: new Date().toISOString(), file: files[0], files, rows: [], read: null,
    sessions: [], scan: null, saved: null,
    starts: scheduleNextStarts(settings),
    defaults: prev ? { ...prev.defaults } : {},
  }, settings);
  item.busy = 'Reading the schedule…';
  if (!state.schedules) state.schedules = { openId: null, items: [] };
  state.schedules.items.unshift(item);
  state.schedule = item;
  state.view = 'schedule';
  render();
  await readSchedule();
}

/** PDF pages as PNG data URLs, rendered with pdf.js in this window. */
async function schedulePdfPages(path) {
  if (!window.pdfjsLib) {
    await new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = '../node_modules/pdfjs-dist/build/pdf.min.js';
      s.onload = resolve;
      s.onerror = () => reject(new Error('The PDF reader could not be loaded.'));
      document.head.appendChild(s);
    });
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = '../node_modules/pdfjs-dist/build/pdf.worker.min.js';
  }
  const bytes = await window.api.readScheduleFile(path);
  const pdf = await window.pdfjsLib.getDocument({ data: bytes }).promise;
  const pages = [];
  for (let n = 1; n <= Math.min(pdf.numPages, 10); n++) {
    const page = await pdf.getPage(n);
    const base = page.getViewport({ scale: 1 });
    // About 3000 px wide: the size the poster pictures OCR well at (2000 px misread "12:00pm").
    const viewport = page.getViewport({ scale: Math.min(6, Math.max(1, 3000 / base.width)) });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport }).promise;
    pages.push(canvas.toDataURL('image/png'));
  }
  return pages;
}

function scheduleError(e) {
  // ipcRenderer.invoke wraps the message: "Error invoking remote method 'x': Error: …"
  return String((e && e.message) || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

function scheduleExt(file) {
  return String(file).split('.').pop().toLowerCase();
}

/** The cell rows of one schedule file; `label` prefixes the progress note. */
async function scheduleFileRows(s, file, label) {
  const ext = scheduleExt(file);
  if (SCHEDULE_PICTURES.includes(ext)) {
    if (label) { s.busy = `Reading ${label}…`; render(); }
    const result = await window.api.ocrScheduleFile(file);
    if (result.preview) schedulePreviews.get(s).pictures.push({ label: label || 'Original', url: result.preview });
    for (const warning of result.warnings || []) s.importChecks.push([label, warning].filter(Boolean).join(' · '));
    return result.rows;
  }
  if (ext === 'pdf') {
    const rows = [];
    const pages = await schedulePdfPages(file);
    for (let i = 0; i < pages.length; i++) {
      s.busy = `Reading ${label ? `${label}, ` : ''}page ${i + 1} of ${pages.length}…`;
      render();
      rows.push(...(await window.api.ocrScheduleImage(pages[i])).rows);
    }
    return rows;
  }
  if (SCHEDULE_TABLES.includes(ext)) return (await call('schedule_read_table', { path: file })).rows;
  throw new Error(`Can't read .${ext} files — use a JPG/PNG picture, PDF, Word, Excel or CSV schedule.`);
}

async function readSchedule() {
  const s = state.schedule;
  const files = s.files && s.files.length ? s.files : [s.file];
  try {
    const parts = [];
    const rows = [];
    schedulePreviews.set(s, { pictures: [], visible: true, index: 0, zoom: false });
    s.importChecks = [];
    for (let i = 0; i < files.length; i++) {
      const label = files.length > 1 ? `file ${i + 1} of ${files.length}` : '';
      const part = await scheduleFileRows(s, files[i], label);
      parts.push(part);
      rows.push(...part);
    }
    s.rows = rows;
    s.read = SCHEDULE.readImports(parts);
    s.importChecks.push(...s.read.checks);
    s.sessions = SCHEDULE.draftSessions(s.read, s.memory, s.defaults);
    // A city the list knows: remember its record, so Geolocation fills in.
    for (const row of s.sessions) {
      const c = SCHEDULE.cityOf(row, scheduleCities());
      if (c) row.geo = c.name;
    }
    if (!s.sessions.length) {
      s.error = 'No dated sessions were found in this schedule. Check "What was read" below — '
        + 'a photo taken at an angle reads worse than the original picture.';
      s.showSource = true;
    }
  } catch (e) {
    s.error = scheduleError(e);
  } finally {
    s.busy = null;
    scheduleRemember();
    render();
  }
}

/** Close the open schedule; it stays under Past schedules, ready to open again. */
function closeSchedule() {
  state.schedule = null;
  scheduleRemember();
  render();
}

function reopenSchedule(id) {
  const item = state.schedules.items.find((x) => x.id === id);
  if (!item) return;
  state.schedule = item;
  scheduleRemember();
  render();
}

async function deleteSchedule(id) {
  if (typeof syncAccount === 'function' && syncAccount()) {
    try { await syncDelete(id); } catch (_) { toast('Schedule could not be deleted. Review it again.', 'err'); }
    return;
  }
  const item = state.schedules.items.find((x) => x.id === id);
  if (!item) return;
  const done = item.sessions.filter((r) => r.backedUp).length;
  if (!await window.api.confirm({
    message: `Delete the schedule ${scheduleRange(item)}?`,
    detail: `Its ${item.sessions.length} session row${item.sessions.length === 1 ? '' : 's'}`
      + `${done ? ` (${done} backed up)` : ''} are removed from the app for good. `
      + 'Saved .xlsx files and the backed-up folders are not touched.',
    confirmLabel: 'Delete', danger: true,
  })) return;
  state.schedules.items = state.schedules.items.filter((x) => x !== item);
  if (state.schedule === item) state.schedule = null;
  if (state.scheduleRun && state.scheduleRun.scheduleId === id) state.scheduleRun = null;
  scheduleRemember();
  render();
}

/* ------------------------------------------------------------ editing */

const scheduleFind = (key, s = state.schedule) => s.sessions.find((x) => x.key === Number(key));
const listText = (a) => (a || []).join(', ');
const listOf = (t) => String(t || '').split(',').map((x) => x.trim()).filter(Boolean);

// Redraw once the keyboard has moved on: a cell's change fires as Tab leaves it,
// before the focus reaches the next cell, and redrawing then would drop the
// focus (and the page's scroll) back at the top.
let scheduleRenderTimer = null;
const scheduleForced = new Set();   // rows to redraw even if their HTML is the same: a typed value normalised back to what it was
let scheduleChipFocus = null;   // the row and field whose add box takes the focus after a render
function scheduleRerender() {
  clearTimeout(scheduleRenderTimer);
  scheduleRenderTimer = setTimeout(render, 0);
}

/** A new year, month or day typed into one part of a row's date. */
function scheduleDatePart(row, part, value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(row.date || '') || [null, '', '', ''];
  const parts = { y: m[1], m: m[2], d: m[3] };
  const v = String(value).trim();
  parts[part] = part === 'y' ? v : v.padStart(2, '0');
  return `${parts.y}-${parts.m}-${parts.d}`;
}

/** Put the rows in Raw number order; the saved order follows the array order. */
function scheduleSortRows() {
  const s = state.schedule;
  if (s && s.sessions) s.sessions = SCHEDULE.sortByRaw(s.sessions, state.scheduleSort);
}

function scheduleSet(key, field, value) {
  if (typeof syncAccount === 'function' && syncAccount() && (state.scheduleRun || syncUI.preparing)) return;
  const row = scheduleFind(key);
  if (!row) return;
  scheduleForced.add(row.key);
  if (field === 'reportPair') {
    [row.events, row.topic] = JSON.parse(value);
    delete row.flags.events;
    delete row.flags.topic;
  }
  else if (field === 'include') row.include = !!value;
  else if (field === 'events' || field === 'languages') row[field] = listOf(value);
  else if (field === 'folder' || field === 'session') {
    row[field] = String(value).trim().toUpperCase() || null;
    if (field === 'folder') row.sharedFolder = false;
  }
  else if (field === 'camPlan') row.camPlan = String(value).trim() === '' ? null : Number(value);
  else if (field === 'y' || field === 'm' || field === 'd') {
    row.date = scheduleDatePart(row, field, value);
    // Moved to another day, an added row takes that day's number, not the one it was copied with.
    if (row.sharedFolder) { row.folder = null; row.sharedFolder = false; }
  }
  else if (field === 'city') {
    // The city list offers the record ID where several cities share a name.
    const c = SCHEDULE.findCity(value, scheduleCities());
    row.city = c ? c.city : String(value).trim();
    row.geo = c ? c.name : null;
  } else row[field] = typeof value === 'string' ? value.trim() : value;
  const flagged = ['y', 'm', 'd'].includes(field) ? 'date' : field;
  if (flagged === 'session' || flagged === 'date') delete row.flags.session;
  delete row.flags[flagged];
  if (field === 'folder') scheduleSortRows();
  state.schedule.saved = null;
  scheduleRemember();
  scheduleRerender();
}

/** Add a value to a row's list, spelt as the lists spell it; `stay` keeps typing in that box. */
function scheduleChipAdd(key, field, text, stay) {
  const row = scheduleFind(key);
  if (!row) return;
  const known = field === 'events' ? pickValues(SCHEDULE_VOCAB.events, knownValues('events'))
    : pickValues(SCHEDULE_VOCAB.languages, knownValues('languages'));
  const next = (row[field] || []).slice();
  for (const part of listOf(text)) {
    const value = known.find((v) => v.toLowerCase() === part.toLowerCase()) || part;
    if (!next.some((v) => v.toLowerCase() === value.toLowerCase())) next.push(value);
  }
  if (next.length === (row[field] || []).length) return;
  if (stay) scheduleChipFocus = { key: String(key), field };
  scheduleSet(key, field, next.join(','));
}

function scheduleChipRemove(key, field, index, stay) {
  const row = scheduleFind(key);
  if (!row) return;
  if (stay) scheduleChipFocus = { key: String(key), field };
  scheduleSet(key, field, (row[field] || []).filter((_, i) => i !== Number(index)).join(','));
}

/** A report suggestion replaces both fields in one edit, only on selection. */
function schedulePairPicker(row) {
  const records = reportState().existing;
  if (!records?.length) return '<small class="sch-pair">No report loaded</small>';
  if (schedulePairPicker.records !== records) {
    schedulePairPicker.records = records;
    schedulePairPicker.lookup = SCHEDULE.reportPairs(records);
  }
  const { count, latest, options } = schedulePairPicker.lookup(row);
  const label = count ? 'Seen × ' + count + ' · ' + latest.slice(0, 4) : 'New to HD history';
  const title = 'HD and 4K from March 2013. Matches from 2017 onward come first. Year shows last use. Choosing one replaces both fields.';
  if (!options.length) return `<small class="sch-pair" title="${title}">${label}</small>`;
  return `<select class="sch-pair" data-pair="${row.key}" title="${title}" aria-label="Use report event and topic">
    <option value="">${label} · Compare pairs</option>
    ${options.map(p => `<option value="${esc(JSON.stringify([p.events, p.topic]))}">${esc(p.events.join(' + '))} — ${esc(p.topic)} (×${p.count} · ${p.latest.slice(0, 4)})</option>`).join('')}
  </select>`;
}

/** The event list for one row: what's usually held with its events first, the ones it has left out. */
function scheduleEventPick(key) {
  const row = scheduleFind(key);
  if (!row) return;
  const existing = reportState().existing;
  if (scheduleEventPick.from !== existing) {
    scheduleEventPick.from = existing;
    scheduleEventPick.partners = SCHEDULE.eventPartners((existing || []).filter(SCHEDULE.isRecordingHistory));
  }
  const have = (row.events || []).map((v) => String(v).toLowerCase());
  const often = new Map();
  for (const e of row.events || []) {
    for (const [v, n] of scheduleEventPick.partners.get(String(e).toLowerCase()) || []) {
      if (!have.includes(v.toLowerCase())) often.set(v, { n: (often.get(v)?.n || 0) + n, withEvent: e });
    }
  }
  const first = [...often].sort((a, b) => b[1].n - a[1].n);
  const taken = new Set([...have, ...first.map(([v]) => v.toLowerCase())]);
  const rest = pickValues(SCHEDULE_VOCAB.events, knownValues('events')).filter((v) => !taken.has(v.toLowerCase()));
  setDatalist('schEventPick', [...first.map(([v, o]) => [v, `Often with ${o.withEvent} (${o.n})`]), ...rest]);
}

/**
 * A new schedule's first folder numbers: the team's saved ones, raised past every folder the
 * schedules and the report already use, so a row added after the last Save .xlsx is not reused.
 */
function scheduleNextStarts(settings) {
  return SCHEDULE.nextStarts(settings.scheduleStarts, (state.schedules && state.schedules.items) || [],
    (state.report && state.report.existing) || []);
}

/**
 * A session with folders on a drive keeps its number: type its current number
 * into any such row, so adding a session before it moves only the rows not yet
 * started. Their folder names on the drive would no longer match otherwise.
 */
function scheduleHoldNumbers(s) {
  const nums = SCHEDULE.assignNumbers(s.sessions, s.starts);
  for (const row of s.sessions) {
    if (!(row.backedUp || row.startedAt)) continue;
    const n = nums.get(row.key);
    if (!n) continue;
    if (row.folder == null && n.folder != null) row.folder = n.folder;
    if (!row.session && n.session) row.session = n.session;
  }
}

/**
 * An unplanned session, not on the schedule, added by hand below row `key` (or
 * at the end): it keeps that row's day, type, place and event, since an extra
 * session is usually held where the planned one was; its topic is left blank.
 */
function scheduleAddRow(key) {
  const s = state.schedule;
  scheduleHoldNumbers(s);
  const i = key == null ? s.sessions.length - 1 : s.sessions.findIndex((x) => x.key === Number(key));
  const like = s.sessions[i];
  const copy = like ? JSON.parse(JSON.stringify(like)) : {
    include: true, date: new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10),
    start: null, end: null, hint: null, type: 'Formal', activity: '', place: '', city: '',
    events: [], languages: [], author: s.defaults.author || 'DD', format: s.defaults.format || 'HD',
    folder: null, camPlan: null,
  };
  if (typeof syncAccount === 'function' && syncAccount()) { copy.uid = crypto.randomUUID(); delete copy.orderKey; }
  delete copy.startedAt;
  copy.key = s.sessions.reduce((m, x) => Math.max(m, x.key), 0) + 1;
  copy.include = true;
  copy.session = null;
  copy.topic = '';
  copy.title = ''; copy.subtitle = ''; copy.placeText = ''; copy.source = 'Unplanned — added by hand';
  copy.duration = ''; copy.clips = ''; copy.cameras = ''; delete copy.remarks; copy.backedUp = null;
  for (const [k] of SCHEDULE_BACKUPS) delete copy[k];   // a new session is not archived yet
  copy.sharedFolder = copy.folder != null;  // its folder only holds while it stays on this day
  copy.flags = {
    session: 'Unplanned session — numbered in order for you; type M/E only if this is wrong.',
    topic: 'Unplanned session — fill in what it was about.',
  };
  s.sessions.splice(i + 1, 0, copy);
  s.saved = null;
  scheduleRemember();
  render();
  scheduleFocusRow(copy.key);
}

/**
 * Copy a report entry into the event schedule as a new session — into the open
 * schedule, or a new one when none is open. The date, folder number, duration
 * and clip count are not copied: the row is dated like the schedule (today on a
 * new one) and flagged so the date is set before its backup.
 */
async function scheduleCopyRecord(rec) {
  return typeof syncOperation === 'function' ? syncOperation(() => scheduleCopyRecordInner(rec)) : scheduleCopyRecordInner(rec);
}
async function scheduleCopyRecordInner(rec) {
  if (state.schedule && state.schedule.busy) return;
  if (typeof syncAccount === 'function' && syncAccount() && !syncAvailable()) return;
  const today = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  let s = state.schedule;
  if (!s) {
    const settings = typeof syncSettings === 'function' ? syncSettings(await window.api.getSettings().catch(() => ({}))) : await window.api.getSettings().catch(() => ({}));
    s = scheduleHydrate({
      id: newScheduleId(), created: new Date().toISOString(), file: '', rows: [], read: null,
      sessions: [], scan: null, saved: null, starts: scheduleNextStarts(settings), defaults: {},
    }, settings);
    if (!state.schedules) state.schedules = { openId: null, items: [] };
    state.schedules.items.unshift(s);
    state.schedule = s;
  }
  scheduleHoldNumbers(s);
  const days = s.sessions.map((x) => x.date).filter(Boolean).sort();
  const key = s.sessions.reduce((m, x) => Math.max(m, x.key), 0) + 1;
  const row = SCHEDULE.sessionFromRecord(rec, key, days.length ? days[days.length - 1] : today);
  if (!row.author) row.author = s.defaults.author || 'DD';
  if (!row.format) row.format = s.defaults.format || 'HD';
  if (typeof syncAccount === 'function' && syncAccount()) row.uid = crypto.randomUUID();
  s.sessions.push(row);
  s.saved = null;
  scheduleRemember();
  state.view = 'schedule';
  render();
  scheduleFocusRow(row.key);
  toast(`${rec.id || 'The entry'} copied to the event schedule — set its date.`, 'ok');
}

/**
 * Remove rows from the open schedule. The last removal can be undone (until the
 * next one), so a slip costs nothing; a row that was already backed up asks first.
 */
async function scheduleDeleteRows(keys) {
  return typeof syncOperation === 'function' ? syncOperation(() => scheduleDeleteRowsInner(keys)) : scheduleDeleteRowsInner(keys);
}
async function scheduleDeleteRowsInner(keys) {
  if (typeof syncAccount === 'function' && syncAccount() && (state.scheduleRun || syncUI.preparing)) return;
  const s = state.schedule;
  const want = new Set(keys.map(Number));
  const rows = s.sessions.filter((r) => want.has(r.key));
  if (!rows.length) return;
  const done = rows.filter((r) => r.backedUp).length;
  if (done && !await window.api.confirm({
    message: `Delete ${rows.length === 1 ? 'a session that was' : `${rows.length} rows, ${done} of them`} backed up already?`,
    detail: 'The row leaves the schedule; the backed-up folder on the drive is not touched.',
    confirmLabel: 'Delete', danger: true,
  })) return;
  const at = rows.map((r) => ({ row: r, index: s.sessions.indexOf(r) }));
  s.sessions = s.sessions.filter((r) => !want.has(r.key));
  if (state.scheduleRun && state.scheduleRun.scheduleId === s.id && want.has(state.scheduleRun.key)) state.scheduleRun = null;
  s.undo = { at, label: rows.length === 1 ? `Deleted the ${SCHEDULE.toIndian(rows[0].date)} row.` : `Deleted ${rows.length} rows.` };
  s.saved = null;
  scheduleRemember();
  render();
}

function scheduleUndoDelete() {
  const s = state.schedule;
  if (!s.undo) return;
  for (const { row, index } of s.undo.at.sort((a, b) => a.index - b.index)) {
    s.sessions.splice(Math.min(index, s.sessions.length), 0, row);
  }
  s.undo = null;
  scheduleRemember();
  render();
}

function scheduleTickAll(on) {
  // With the column filters on, only the rows shown are ticked or unticked.
  const shown = new Set(scheduleShownKeys);
  for (const row of state.schedule.sessions) if (shown.has(row.key)) row.include = on;
  state.schedule.saved = null;
  scheduleRemember();
  render();
}

/** Put the keyboard on a row's tick box: ↑/↓ then move between rows, Space ticks. */
function scheduleFocusRow(key) {
  const box = $('content').querySelector(`.sch-table input[type=checkbox][data-k="${key}"]`);
  if (!box) return;
  box.focus({ preventScroll: true });
  box.closest('tr').scrollIntoView({ block: 'nearest' });
}

/** The page's and table's scroll and the focused field, kept across a redraw. */
function scheduleSnapshot() {
  const el = document.activeElement;
  const field = el && el.dataset && el.id ? { id: el.id }
    : el && el.dataset && el.dataset.k && el.dataset.f ? { k: el.dataset.k, f: el.dataset.f }
      : el && el.dataset && el.dataset.col ? { col: el.dataset.col }
        : el && el.dataset && el.dataset.filter ? { filter: el.dataset.filter } : null;
  let caret = null;
  try { caret = el && typeof el.selectionStart === 'number' ? [el.selectionStart, el.selectionEnd] : null; } catch (_) { /* not text */ }
  const table = document.querySelector('.sch-scroll');
  const c = $('content');
  return { field, caret, top: table ? table.scrollTop : 0, left: table ? table.scrollLeft : 0,
    page: c.scrollTop, pageLeft: c.scrollLeft };
}

function scheduleRestore(snap) {
  const table = document.querySelector('.sch-scroll');
  if (table) { table.scrollTop = snap.top; table.scrollLeft = snap.left; }
  const c = $('content');
  c.scrollTop = snap.page;
  c.scrollLeft = snap.pageLeft;
  const f = snap.field;
  if (!f) return;
  const el = f.id ? $(f.id)
    : f.col ? c.querySelector(`[data-col="${f.col}"]`)
      : f.filter ? c.querySelector(`[data-filter="${f.filter}"]`)
      : c.querySelector(`[data-k="${f.k}"][data-f="${f.f}"]`);
  if (!el) return;
  el.focus({ preventScroll: true });
  if (snap.caret && typeof el.setSelectionRange === 'function') {
    try { el.setSelectionRange(snap.caret[0], snap.caret[1]); } catch (_) { /* not text */ }
  }
}

function scheduleApplyDefaults() {
  const s = state.schedule;
  s.defaults.author = $('schAuthor').value.trim() || 'DD';
  s.defaults.format = $('schFormat').value;
  for (const row of s.sessions) { row.author = s.defaults.author; row.format = s.defaults.format; }
  syncTeamSettings({ scheduleDefaults: s.defaults }).catch(() => {});
  scheduleRemember();
  render();
}

/** Problems that would make Frappe refuse a row, plus the drafting notes, per row and field. */
function scheduleProblems() {
  const s = state.schedule;
  const found = SCHEDULE.check(s.sessions, s.starts, SCHEDULE_VOCAB, scheduleCities());
  for (const row of s.sessions) {
    if (!row.include) continue;
    const mine = found.get(row.key) || {};
    for (const [field, msg] of Object.entries(row.flags || {})) {
      if (!mine[field]) mine[field] = { msg, hard: false };
    }
    if (Object.keys(mine).length) found.set(row.key, mine);
  }
  return found;
}

const hardOf = (problems) => Object.values(problems || {}).filter((p) => p.hard);
/** Red problems that stop a backup starting — all but the duration, which the backup supplies. */
const blocksStart = (problems) => hardOf(problems).filter((p) => !p.after);

/** Fill durations from drive…: a drive chip reads that whole drive; Choose folder… asks for one. */
async function scheduleFillFromDrive(drive) {
  state.schFillPicking = false;
  return typeof syncOperation === 'function' ? syncOperation(() => scheduleFillFromDriveInner(drive)) : scheduleFillFromDriveInner(drive);
}
async function scheduleFillFromDriveInner(drive) {
  const s = state.schedule;
  const root = drive || await window.api.pickFolder('Choose the drive or folder holding this event\'s filed sessions');
  if (!root) { render(); return; }
  try {
    const res = await call('schedule_scan', { root }, { label: 'Reading session durations' });
    const r = SCHEDULE.applyScan(s.sessions, s.starts, res.sessions);
    for (const row of r.missing) {
      if (row.include) row.flags.duration = 'No folder for this session on the drive.';
    }
    s.scan = { root: res.root, filled: r.filled, missing: r.missing.filter((x) => x.include).length };
    toast(`Filled ${r.filled} session${r.filled === 1 ? '' : 's'} from the drive`
      + (s.scan.missing ? `; ${s.scan.missing} not found` : '') + '.', s.scan.missing ? 'warn' : 'ok');
  } catch (e) {
    toast(scheduleError(e), 'err');
  }
  scheduleRemember();
  render();
}

/** Replace the built-in city list with a newer export of Frappe's City doctype. */
async function scheduleImportCities() {
  return typeof syncOperation === 'function' ? syncOperation(() => scheduleImportCitiesInner()) : scheduleImportCitiesInner();
}
async function scheduleImportCitiesInner() {
  const file = await window.api.pickTable('Choose the city list exported from Frappe (ID, City Name, State, Country)');
  if (!file) return;
  try {
    const rows = (await call('schedule_read_table', { path: file })).rows;
    const cities = SCHEDULE.parseCities(rows);
    if (!cities.length) throw new Error('No City column was found in that file.');
    if (!syncAccount()) await window.api.setStore('cities', { file, rows });
    state.cities = cities;
    scheduleRemember();
    state.citySource = file;
    // Rows whose city the new list knows get its record.
    for (const item of (state.schedules || { items: [] }).items) {
      for (const row of item.sessions) {
        const c = SCHEDULE.cityOf(row, cities);
        row.geo = c ? c.name : null;
      }
    }
    scheduleRemember();
    toast(`City list updated: ${cities.length} cities.`, 'ok');
  } catch (e) {
    toast(scheduleError(e), 'err');
  }
  render();
}

async function scheduleSave() {
  return typeof syncOperation === 'function' ? syncOperation(() => scheduleSaveInner()) : scheduleSaveInner();
}
async function scheduleSaveInner() {
  const s = state.schedule;
  const rows = SCHEDULE.sheetRows(s.sessions, s.starts, scheduleCities());
  if (!rows.length) { toast('Tick at least one session to save.', 'warn'); return; }
  // Red cells are what Frappe's import would refuse. They warn, they don't
  // block: a working copy with gaps is often exactly what is wanted.
  const problems = scheduleProblems();
  const red = s.sessions.filter((r) => r.include && blocksStart(problems.get(r.key)).length);
  const noDuration = s.sessions.filter((r) => r.include && !blocksStart(problems.get(r.key)).length
    && hardOf(problems.get(r.key)).length).length;
  if (red.length || noDuration) {
    const reasons = [...new Set(red.flatMap((r) => blocksStart(problems.get(r.key)).map((p) => p.msg)))];
    const lines = [];
    if (red.length) {
      lines.push(`${red.length} row${red.length === 1 ? ' has' : 's have'} a red cell:`,
        ...reasons.slice(0, 4).map((m) => `  • ${m}`),
        ...(reasons.length > 4 ? [`  • …and ${reasons.length - 4} more`] : []));
    }
    if (noDuration) lines.push(`${noDuration} session${noDuration === 1 ? ' has' : 's have'} no duration yet.`);
    if (!await window.api.confirm({
      message: 'Some rows would be refused by the Frappe import.',
      detail: `${lines.join('\n')}\n\nFix them first, or save this as a working copy anyway.`,
      confirmLabel: 'Save anyway', cancelLabel: 'Go back and fix', danger: false,
    })) return;
  }
  // Named after the schedule's dates, so each event gets a file of its own.
  const days = s.sessions.filter((x) => x.include).map(SCHEDULE.sessionDay).sort();
  const dmy = (d) => SCHEDULE.toIndian(d).replace(/\//g, '-');
  const span = days.length ? (days[0] === days[days.length - 1] ? dmy(days[0])
    : `${dmy(days[0])}_to_${dmy(days[days.length - 1])}`) : 'event';
  const target = await window.api.saveXlsx(`Event_Schedule_${span}.xlsx`);
  if (!target) return;
  try {
    const res = await call('schedule_write', { path: target, rows });
    s.saved = res.path;
    // Learn the operator's corrections and suggest the next folder numbers.
    s.memory = SCHEDULE.learn(s.memory, s.sessions);
    const nums = SCHEDULE.assignNumbers(s.sessions, s.starts);
    const next = {};
    for (const type of ['Formal', 'Informal']) {
      const used = s.sessions.filter((x) => x.include && x.type === type)
        .map((x) => Number((nums.get(x.key) || {}).folder)).filter(Number.isFinite);
      if (used.length) next[type === 'Formal' ? 'formal' : 'informal'] = Math.max(...used) + 1;
    }
    // The next schedule starts after this one; this one keeps its own numbers.
    await syncTeamSettings({ scheduleMemory: s.memory, scheduleStarts: { ...s.starts, ...next } });
    toast(`Saved ${rows.filter((r) => r[0]).length} sessions.`, 'ok');
  } catch (e) {
    toast(scheduleError(e), 'err');
  }
  scheduleRemember();
  render();
}

/* ------------------------------------------------------- backups */

/**
 * Start a backup from one row, in place of a structure zip: the row's job and
 * session folders (with its camera folders) are made as an empty structure and
 * loaded as the template, then the backup carries on from Sources as usual.
 */
async function scheduleStartBackup(key) {
  return typeof syncPreparation === 'function' ? syncPreparation(() => scheduleStartBackupInner(key)) : scheduleStartBackupInner(key);
}
async function scheduleStartBackupInner(key) {
  const s = state.schedule;
  const row = scheduleFind(key);
  if (!row || state.busy) return;
  const hard = blocksStart(scheduleProblems().get(row.key));
  if (hard.length) { toast(`Fix this row first: ${hard[0].msg}`, 'warn'); return; }
  const plan = SCHEDULE.folderPlan(s.sessions, s.starts, s.defaults).get(row.key);
  if (!plan) return;
  const busyWithOther = state.scheduleRun && state.scheduleRun.key !== row.key && state.template;
  if ((busyWithOther || row.backedUp) && !await window.api.confirm({
    message: row.backedUp ? `${plan.id} was backed up already. Start it again?` : `Start a backup for ${plan.id}?`,
    detail: `${plan.jobName}\n  ${plan.sessionName}\n\n`
      + (busyWithOther ? `The backup for ${state.scheduleRun.id} that is set up now is put aside.` : ''),
    confirmLabel: 'Start backup', danger: false,
  })) return;
  try {
    if (typeof syncProtect === 'function') await syncProtect(s, row, true);
    const r = await call('schedule_structure',
      { job: plan.jobName, session: plan.sessionName, cams: plan.cams },
      { label: `Preparing ${plan.id}` });
    setBackupType(plan.type === 'Informal' ? 'informal' : 'formal', true);
    state.sources = state.sources.filter((x) => x.role !== 'template');
    state.template = null;
    state.templates = [];
    addSource(r.path, `Schedule · ${plan.id}`, 'zip');
    const added = state.sources.find((x) => x.path === r.path);
    if (!added) return;
    added.role = 'template';
    await loadTemplate(added);
    if (!state.template) return;
    state.scheduleRun = { key: row.key, uid: row.uid, id: plan.id, scheduleId: s.id };
    if (typeof syncUI !== 'undefined') syncUI.prepUndo = null;   // set up now: keep its numbers, as local mode does
    // Started but not yet finished: if this backup is interrupted, the row
    // offers "Clips only" to complete the session already on the drive.
    row.startedAt = row.startedAt || new Date().toISOString();
    scheduleHoldNumbers(s);
    scheduleRemember();
    toast(`${plan.id}: add the ${plan.type === 'Informal' ? 'output folder' : 'drives'} and carry on as usual.`, 'ok');
    goStep(0);
  } catch (e) {
    toast(scheduleError(e), 'err');
  } finally {
    // Not set up (an error, or no template came of it): the row is put back as it was.
    if (!state.scheduleRun && typeof syncUnprepare === 'function') {
      try { await syncUnprepare(); } catch (_) { toast('The row could not be put back as it was; check its folder number.', 'err'); }
    }
    if (typeof syncRelease === 'function' && !state.scheduleRun) await syncRelease();
    if (typeof syncUI !== 'undefined') syncUI.preparing = false;
  }
}

/**
 * Finish a row whose session is already on the drive — a backup that stopped
 * part way (an error, a pulled cable) or camera clips that arrived late. The
 * row's session folder is found on each connected SSD, its duration, clip and
 * camera counts are read from the folder as it stands, and the backup goes
 * straight to the Cameras page in clips-only mode: the master and the folder
 * name are left as they are.
 */
async function scheduleClipsOnly(key) {
  return typeof syncPreparation === 'function' ? syncPreparation(() => scheduleClipsOnlyInner(key)) : scheduleClipsOnlyInner(key);
}
async function scheduleClipsOnlyInner(key) {
  const s = state.schedule;
  const row = scheduleFind(key);
  if (!row || state.busy) return;
  const hard = blocksStart(scheduleProblems().get(row.key));
  if (hard.length) { toast(`Fix this row first: ${hard[0].msg}`, 'warn'); return; }
  const plan = SCHEDULE.folderPlan(s.sessions, s.starts, s.defaults).get(row.key);
  if (!plan) return;
  try {
    const vols = await call('list_volumes', {});
    state.volumes = vols.volumes || state.volumes;
  } catch (_) { /* use the drives listed already */ }
  let found = [];
  try {
    const r = await call('schedule_find_sessions',
      { roots: (state.volumes || []).map((v) => v.path), job: plan.jobName, session: plan.sessionName, strict: plan.type === 'Formal' },
      { label: `Looking for ${plan.id} on the drives` });
    found = r.found || [];
  } catch (_) { /* offer the manual folder picker below */ }
  const informal = plan.type === 'Informal';
  // SSD-named drives first: they take the clips and give the row its duration.
  found = found.map((f, i) => ({ f, i, r: SSD_NAME.test(scheduleDriveLabel(f.session_path)) ? 0 : 1 }))
    .sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.f);
  let paths = found.map((f) => f.session_path).slice(0, informal ? 1 : 2);
  if (paths.length === 2) {
    paths = await chooseClipCopies(...paths);
  } else if (paths.length) {
    const ok = await window.api.confirm({
      message: `Add camera clips to ${plan.id}'s existing session?`,
      detail: `${paths.join('\n')}\n\nThe master and the folder name are left as they are; `
        + 'the duration and clip count are read from the folder.'
        + (found.length > paths.length ? `\n(Also found on ${found.length - paths.length} more drive(s), not used.)` : ''),
      confirmLabel: 'Add camera clips', danger: false,
    });
    if (!ok) return;
  } else {
    try {
      paths = await pickClipSession(
        `${plan.id} wasn't found on the connected drives — choose its session folder`, informal);
    } catch (e) { toast(scheduleError(e), 'err'); return; }
    if (!paths.length) return;
  }
  if (typeof syncProtect === 'function') await syncProtect(s, row);
  // The row takes its duration, clips and cameras from the folder as it is now.
  const read = await scheduleReadStats(row, paths.map(session_path => ({ session_path })));
  if (read.stats) scheduleApplyStats(row, read);
  row.startedAt = row.startedAt || new Date().toISOString();
  scheduleHoldNumbers(s);
  scheduleRemember();
  setBackupType(informal ? 'informal' : 'formal', true);
  state.scheduleRun = { key: row.key, uid: row.uid, id: plan.id, scheduleId: s.id, clipsOnly: true };
  try { await clipsOnlyInto(paths); } finally { if (typeof syncUI !== 'undefined') syncUI.preparing = false; }
  toast(`${plan.id}: ${row.duration ? `${row.duration}, ${row.clips} clip${Number(row.clips) === 1 ? '' : 's'} so far. ` : ''}`
    + 'Bring in the camera clips (Import camera cards, or Add files).', 'ok');
}

/** A drive named like SSD-1, SSD-09 or SSD 15 — the ProRes backup drives. */
const SSD_NAME = /^SSD[\s_-]*\d+$/i;

/** The name of the drive a path sits on: the label of the drive or source holding it, else the path's own folder names. */
function scheduleDriveLabel(p) {
  const norm = (x) => pathKey(String(x || '').replace(/[\\/]+$/, '')).replace(/\\/g, '/');
  const target = norm(p);
  let best = null;
  for (const v of [...(state.volumes || []), ...(state.sources || [])]) {
    const root = v.path && norm(v.path);
    if (root && v.label && (target === root || target.startsWith(`${root}/`))
      && (!best || root.length > best.root.length)) best = { root, label: v.label };
  }
  if (best) return String(best.label).trim();
  // Unlisted: a macOS/Linux mount point names the drive (/Volumes/SSD-01/…).
  return String(p || '').split(/[\\/]/).find((part) => SSD_NAME.test(part.trim())) || '';
}

/**
 * Destinations in the order a row should take its duration from: a ProRes
 * drive first, then one named like SSD-01, then the rest as they were.
 */
function scheduleDurationOrder(targets) {
  const rank = (t) => (t.role === 'prores' ? 0 : 2) + (SSD_NAME.test(scheduleDriveLabel(t.session_path || t.source_root)) ? 0 : 1);
  return targets.map((t, i) => ({ t, i, r: rank(t) })).sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.t);
}

/**
 * After a copy not started from a row — a camera added on the Cameras page
 * after the first copy, or Clips only from the Sources page on another day:
 * the rows of the sessions it filed take their duration, clips and cameras
 * from the drive again. A ProRes or SSD-named drive is read first; the same
 * session on the second drive is not read twice. Only rows numbered into the
 * job folders this copy wrote to can change.
 */
async function scheduleRefreshFiled(plan) {
  const lists = ((state.schedules && state.schedules.items) || []).filter((s) => s && Array.isArray(s.sessions) && !s.busy);
  if (state.schedule && Array.isArray(state.schedule.sessions) && !lists.includes(state.schedule)) lists.push(state.schedule);
  if (!lists.length) return 0;
  if (state.clipsOnly && !isInformal()) {
    // A Sources run has no row key. Use the actual filed session and match
    // its job, date and M/E marker without scanning other sessions.
    const read = await scheduleReadStats({ type: 'Formal' }, plan.targets || []);
    const hit = read.stats;
    if (!hit?.project || !hit.tag) return 0;
    let updated = 0;
    for (const s of lists) {
      const nums = SCHEDULE.assignNumbers(s.sessions, s.starts);
      const matches = s.sessions.filter(row => {
        const n = nums.get(row.key);
        return row.type === 'Formal' && String(n?.folder) === hit.project
          && String(n.session).toUpperCase() === hit.tag
          && (!hit.date || SCHEDULE.sessionDay(row) === hit.date);
      });
      if (matches.length !== 1) continue;
      scheduleApplyStats(matches[0], read);
      matches[0].backedUp ||= new Date().toISOString();
      s.saved = null;
      updated++;
    }
    if (updated) scheduleRemember();
    return updated;
  }
  const jobs = [...new Set(scheduleDurationOrder(plan.targets || []).map((t) => parentDir(t.session_path)).filter(Boolean))];
  const seen = new Set();
  let filled = 0;
  for (const job of jobs) {
    let res;
    try { res = await call('schedule_scan', { root: job }); } catch (_) { continue; }
    const id = (x) => `${x.project}|${x.tag || ''}|${x.number}`;
    const fresh = (res.sessions || []).filter((x) => !seen.has(id(x)));
    fresh.forEach((x) => seen.add(id(x)));
    if (!fresh.length) continue;
    for (const s of lists) {
      for (const row of s.sessions) if (!row.flags) row.flags = {};
      const n = SCHEDULE.applyScan(s.sessions, s.starts, fresh).filled;
      if (n) { filled += n; s.saved = null; }
    }
  }
  if (filled) { scheduleRemember(); if (state.view === 'schedule') render(); }
  return filled;
}

// For a known session use its final path, never a sibling selected by job number.
// A stale duration on the row says nothing about whether this read succeeded.
async function scheduleReadStats(row, targets) {
  let partial, error;
  for (const target of scheduleDurationOrder(targets)) {
    try {
      const stats = await call('schedule_session_stats', { root: target.session_path, kind: row.type },
        { label: 'Reading backed-up session' });
      if (!stats.clips) continue;
      if (stats.seconds > 0 && !stats.unknown) return { stats };
      partial ||= stats;
    } catch (e) { error = scheduleError(e); }
  }
  if (partial) return { stats: partial, warning: 'Could not read every clip duration. Check the duration before saving.' };
  return { warning: error || 'No readable session folder found.' };
}

function scheduleApplyStats(row, { stats, warning }) {
  row.flags ||= {};
  if (stats) {
    row.clips = stats.clips;
    row.cameras = stats.cams;
    delete row.flags.clips;
    delete row.flags.cameras;
    if (!warning) row.duration = SCHEDULE.fmtDuration(stats.seconds);
  }
  if (warning) row.flags.duration = warning;
  else delete row.flags.duration;
}

async function scheduleAfterRun(plan) {
  const run = state.scheduleRun;
  if (!run) return;
  const s = (state.schedules?.items || []).find(x => x.id === run.scheduleId)
    || (state.schedule?.id === run.scheduleId ? state.schedule : null);
  const row = s && (run.uid ? s.sessions.find(x => x.uid === run.uid) : scheduleFind(run.key, s));
  if (!row) {
    state.scheduleRun = null;
    if (typeof syncRelease === 'function') await syncRelease();
    return `${run.id}: the original schedule row was not found.`;
  }
  const read = await scheduleReadStats(row, plan.targets || []);
  scheduleApplyStats(row, read);
  row.backedUp = new Date().toISOString();
  s.saved = null;
  scheduleRemember();
  try {
    if (typeof syncAccount === 'function' && syncAccount()) {
      clearTimeout(scheduleRememberTimer); scheduleRememberTimer = null;
      await syncCommit(syncUI.backupBase);
    } else await scheduleFlush();
  } catch (e) {
    return `${run.id}: could not save the schedule. ${scheduleError(e)}`;
  } finally {
    state.scheduleRun = null;
    if (typeof syncRelease === 'function') await syncRelease();
  }
  if (read.warning) return `${run.id}: ${read.warning}`;
}

/* ------------------------------------------------------------ page */

/* -------------------------------------------------- pick-lists */

// The dropdown lists live outside the page in one hidden holder, built once and
// rewritten only when their values change: thousands of topics are too many to
// rebuild on every keystroke's redraw.
const datalistSigs = new Map();

/** Fill <datalist id> with `options` ([value] or [[value, label]]) if they changed. */
// Lists still drawn by the browser's own <datalist>: short ones, where its
// popup is fine. Every other list is offered by suggest.js instead.
const NATIVE_DATALISTS = new Set(['schEventPick', 'schEvents', 'schLanguages', 'schAuthors']);

function setDatalist(id, options) {
  if (typeof suggestSetList === 'function') suggestSetList(id, options);
  if (!NATIVE_DATALISTS.has(id)) return;
  let host = $('datalists');
  if (!host) {
    host = document.createElement('div');
    host.id = 'datalists';
    host.hidden = true;
    document.body.appendChild(host);
  }
  const sig = `${options.length}|${JSON.stringify(options[0] || '')}|${JSON.stringify(options[options.length - 1] || '')}`;
  let list = document.getElementById(id);
  if (list && datalistSigs.get(id) === sig) return;
  if (!list) {
    list = document.createElement('datalist');
    list.id = id;
    host.appendChild(list);
  }
  datalistSigs.set(id, sig);
  list.innerHTML = options.map((o) => (Array.isArray(o)
    ? `<option value="${esc(o[0])}" label="${esc(o[1])}">` : `<option value="${esc(o)}">`)).join('');
}

/** Distinct values, most used first; the first spelling of each wins. */
function pickValues(...lists) {
  const count = new Map();
  const shown = new Map();
  for (const list of lists) {
    for (const raw of list || []) {
      for (const v of Array.isArray(raw) ? raw : [raw]) {
        const t = String(v ?? '').replace(/\s+/g, ' ').trim();
        if (!t || !/[a-z0-9]/i.test(t)) continue;
        const k = t.toLowerCase();
        if (!shown.has(k)) shown.set(k, t);
        count.set(k, (count.get(k) || 0) + 1);
      }
    }
  }
  return [...shown.keys()].sort((a, b) => count.get(b) - count.get(a)).map((k) => shown.get(k));
}

/** Every value the schedules and the Report's existing data hold for `field`. */
function knownValues(field) {
  const out = [];
  for (const item of ((state.schedules && state.schedules.items) || [])) {
    for (const row of item.sessions || []) out.push(row[field]);
  }
  for (const rec of ((state.report && state.report.existing) || [])) {
    if ((field === 'events' || field === 'topic') && !SCHEDULE.isRecordingHistory(rec)) continue;
    out.push(rec[field]);
  }
  return out;
}

/** The schedule grid's lists: the master's values, plus the existing data and schedules. */
function scheduleDatalists() {
  setDatalist('schActivities', pickValues(SCHEDULE_VOCAB.activities, knownValues('activity')));
  setDatalist('schPlaces', pickValues(SCHEDULE_VOCAB.places, knownValues('place')));
  setDatalist('schTopics', pickValues(SCHEDULE_VOCAB.topics, knownValues('topic')));
  setDatalist('schEvents', pickValues(SCHEDULE_VOCAB.events, knownValues('events')));
  if (!document.getElementById('schEventPick')) setDatalist('schEventPick', pickValues(SCHEDULE_VOCAB.events, knownValues('events')));
  setDatalist('schLanguages', pickValues(SCHEDULE_VOCAB.languages, knownValues('languages')));
  setDatalist('schSessions', ['M', 'E', 'M1', 'M2', 'M3', 'E1', 'E2', 'E3', '1', '2', '3', '4', '5', '6']);
  setDatalist('schAuthors', ['DD', 'DJM', 'NM']);
  // Backup drives: every name the schedules and the report already use, most used first.
  for (const [k] of SCHEDULE_BACKUPS) setDatalist(`schList_${k}`, pickValues(knownValues(k)));
  // Cities by name; where a name is shared, by record ID ("Springfield-Illinois-United States").
  const cities = scheduleCities();
  const count = new Map();
  for (const c of cities) count.set(c.city.toLowerCase(), (count.get(c.city.toLowerCase()) || 0) + 1);
  setDatalist('schCityList', cities.map((c) => (count.get(c.city.toLowerCase()) > 1
    ? [c.name, `${c.state}, ${c.country}`] : [c.city, `${c.state}, ${c.country}`])));
}

/** Open a field's pick-list on click, not only from its small arrow. */
function openPickerOnClick(el) {
  if (!el.list) return;
  el.addEventListener('mousedown', () => {
    if (typeof el.showPicker !== 'function') return;
    try { el.showPicker(); } catch (_) { /* not allowed right now */ }
  });
}

// The grid's columns, in the order of Frappe's Raw Video Data Report. The tick
// box, row buttons, ID and Folder stay put while the rest scrolls sideways.
const SCHEDULE_HEAD = [['y', 'Year'], ['m', 'M'], ['d', 'D'], ['activity', 'Activity'], ['author', 'Author'],
  ['format', 'Format'], ['type', 'Satsang Type'], ['city', 'City'], ['state', 'State'], ['country', 'Country'],
  ['place', 'Place Detail'], ['session', 'Session'], ['events', 'Event Type'], ['topic', 'Topic/Description'],
  ['languages', 'Language'], ['duration', 'Duration'], ['clips', 'No of clips'], ['cameras', 'No of cameras'],
  ['remarks', 'Remarks'], ...SCHEDULE_BACKUPS];

/* ---------------------------------------------------- column widths */

// Each column can be dragged wider or narrower from the grip at the right of
// its header (double-click the grip for the default). The widths are kept in
// settings, one set for the schedule and one for the report.
function colWidths(scope) {
  if (!state.colWidths) state.colWidths = { schedule: {}, report: {} };
  if (!state.colWidths[scope]) state.colWidths[scope] = {};
  return state.colWidths[scope];
}

/** One <style> holding every dragged width, so a redraw keeps them. */
function applyColWidths() {
  let tag = $('colWidthStyle');
  if (!tag) {
    tag = document.createElement('style');
    tag.id = 'colWidthStyle';
    document.head.appendChild(tag);
  }
  const rules = [];
  const fixed = (sel, w) => `${sel} { width: ${w}px; min-width: ${w}px; max-width: ${w}px; }`;
  const sched = colWidths('schedule');
  for (const [k, w] of Object.entries(sched)) {
    if (k === 'id' || k === 'folder') continue;
    rules.push(`.sch-table:not(.rep-table) .c-${k} .sch-in { width: ${w}px; }`,
      `.sch-table:not(.rep-table) td.c-${k}.sch-ro { width: ${w}px; max-width: ${w}px; overflow: hidden; text-overflow: ellipsis; }`);
  }
  // The frozen ID and Folder columns: a wider ID moves the Folder column along,
  // since both stay pinned at the left while the rest scrolls.
  const FZ3_LEFT = 212;   // styles.css: .fz1 (34px) + .fz2 (178px)
  if (sched.id) {
    rules.push(fixed('.sch-table:not(.rep-table) .fz3', sched.id),
      `.sch-table:not(.rep-table) .fz3 { overflow: hidden; text-overflow: ellipsis; }`,
      `.sch-table:not(.rep-table) .fz4 { left: ${FZ3_LEFT + sched.id}px; }`);
  }
  if (sched.folder) {
    rules.push(fixed('.sch-table:not(.rep-table) .fz4', sched.folder),
      `.sch-table:not(.rep-table) .fz4 .sch-in { width: ${Math.max(30, sched.folder - 12)}px; }`);
  }
  const rep = colWidths('report');
  for (const [k, w] of Object.entries(rep)) {
    if (k === 'id' || k === 'folder') continue;
    rules.push(fixed(`.rep-table th.c-${k}, .rep-table td.c-${k}`, w));
  }
  if (rep.id) rules.push(fixed('.rep-table .rz1', rep.id), `.rep-table .rz2 { left: ${rep.id}px; }`);
  if (rep.folder) rules.push(fixed('.rep-table .rz2', rep.folder));
  tag.textContent = rules.join('\n');
}

/** A header cell with a width grip. */
const resizableTh = (key, label, cls = '') =>
  `<th class="c-${key} ${cls}">${label}<span class="col-grip" data-grip="${key}" title="Drag to widen or narrow · double-click for the default"></span></th>`;

let colWidthSaveTimer = null;
function wireColumnResize(table, scope) {
  if (!table) return;
  applyColWidths();
  table.querySelectorAll('[data-grip]').forEach((grip) => {
    const key = grip.dataset.grip;
    grip.addEventListener('dblclick', (e) => {
      e.preventDefault();
      delete colWidths(scope)[key];
      applyColWidths();
      window.api.setSettings({ colWidths: state.colWidths }).catch(() => {});
    });
    grip.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const th = grip.parentElement;
      // Start from what the column's box (or cell) is now.
      const frozen = th.classList.contains('fz');
      const box = scope === 'schedule' && !frozen
        ? table.querySelector(`tbody .c-${key} .sch-in`) || table.querySelector(`tbody td.c-${key}`) : th;
      const start = box ? box.getBoundingClientRect().width : th.getBoundingClientRect().width;
      const x0 = e.clientX;
      document.body.classList.add('col-resizing');
      const move = (ev) => {
        colWidths(scope)[key] = Math.round(Math.max(36, Math.min(900, start + ev.clientX - x0)));
        applyColWidths();
      };
      const up = () => {
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        document.body.classList.remove('col-resizing');
        clearTimeout(colWidthSaveTimer);
        colWidthSaveTimer = setTimeout(() => window.api.setSettings({ colWidths: state.colWidths }).catch(() => {}), 300);
      };
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
  });
}

/* ----------------------------------------------- column filters and sort */

// What the grid shows, separately from the schedule itself: a filter box under
// each header and a sorted column. Only the view changes — the rows keep their
// order in the schedule, their numbers and their Raw Video IDs. Kept per
// schedule for this session; a schedule opens sorted by date, oldest first.
function scheduleView() {
  const s = state.schedule;
  if (!state.scheduleView || state.scheduleView.id !== (s && s.id)) state.scheduleView = { id: s && s.id, filters: {}, sort: { col: 'd', dir: 'asc' } };
  return state.scheduleView;
}
const SCHEDULE_FILTER_COLS = ['id', 'folder', ...SCHEDULE_HEAD.map(([k]) => k)];

/** A row's text in column `k`, as the cell shows it (the worked-out number where none is typed). */
function scheduleColumnText(row, k, n, cities) {
  const [y, m, d] = /^\d{4}-\d{2}-\d{2}$/.test(row.date || '') ? row.date.split('-') : ['', '', ''];
  switch (k) {
    case 'id': return row.include ? SCHEDULE.masterId(row, n.folder, n.session) : '';
    case 'folder': return String(row.folder ?? n.folder ?? '');
    case 'session': return String(row.session || n.session || '');
    case 'y': return y;
    case 'm': return m;
    case 'd': return d;
    case 'state': case 'country': { const c = SCHEDULE.cityOf(row, cities); return c ? c[k] : ''; }
    case 'events': case 'languages': return (row[k] || []).join(', ');
    case 'camPlan': return String(row.camPlan ?? SCHEDULE.camsFor(row, state.schedule.defaults));
    default: return String(row[k] ?? '');
  }
}

/** The rows the filters leave, in the sorted column's order (else the schedule's). */
function scheduleShownRows(nums, cities) {
  const v = scheduleView();
  const s = state.schedule;
  const want = Object.entries(v.filters).map(([k, t]) => [k, String(t || '').trim().toLowerCase()]).filter(([, t]) => t);
  let rows = want.length ? s.sessions.filter((row) => {
    const n = nums.get(row.key) || {};
    return want.every(([k, t]) => scheduleColumnText(row, k, n, cities).toLowerCase().includes(t));
  }) : s.sessions.slice();
  if (v.sort) {
    const { col, dir } = v.sort;
    // Y, M and D all sort by the whole date, so D runs across month ends.
    const byDate = col === 'y' || col === 'm' || col === 'd';
    const text = new Map(rows.map((row) => [row.key, byDate
      ? (/^\d{4}-\d{2}-\d{2}$/.test(row.date || '') ? row.date : '')
      : scheduleColumnText(row, col, nums.get(row.key) || {}, cities)]));
    const order = new Map(s.sessions.map((row, i) => [row.key, i]));
    // On one date, the sessions of one folder stay together in M, E (1, 2 …)
    // order, each folder where its first row is in the schedule. Otherwise a
    // folder's M and E would show in whatever order they were read or added.
    const group = (row) => { const n = nums.get(row.key) || {}; return `${row.type}|${n.folder ?? row.key}`; };
    const groupAt = new Map();
    for (const row of s.sessions) if (!groupAt.has(group(row))) groupAt.set(group(row), order.get(row.key));
    const rank = (row) => SCHEDULE.sessionRank((nums.get(row.key) || {}).session);
    rows.sort((a, b) => {
      const x = text.get(a.key), y = text.get(b.key);
      // Empty cells go last either way; ties keep the schedule's order.
      if (!x !== !y) return x ? -1 : 1;
      const c = x.localeCompare(y, undefined, { numeric: true, sensitivity: 'base' });
      if (c) return dir === 'desc' ? -c : c;
      if (byDate) {
        const g = groupAt.get(group(a)) - groupAt.get(group(b));
        if (g) return g;
        const r = rank(a) - rank(b);
        if (r) return r;
      }
      return order.get(a.key) - order.get(b.key);
    });
  }
  return rows;
}
// The keys of the rows on screen, in their order (for redrawing just the changed ones).
let scheduleShownKeys = [];

// What a header means, where its name alone does not say (shown on hover).
const SCHEDULE_HEAD_HINTS = {
  cameras: 'No of cameras: how many camera folders on the drive hold clips. Read from the drive after each copy, so a camera added later counts too. Goes to Frappe.',
  clips: 'No of clips: Formal — the masters; Informal — every clip. Read from the drive after each copy.',
};

/** A header that sorts its column when clicked: ▲ ascending, ▼ descending, then off. */
function scheduleTh(key, label, cls = '') {
  const v = scheduleView();
  const mark = v.sort && v.sort.col === key ? (v.sort.dir === 'desc' ? ' ▼' : ' ▲') : '';
  const hint = SCHEDULE_HEAD_HINTS[key] ? `${SCHEDULE_HEAD_HINTS[key]}\n\n` : '';
  return `<th class="c-${key} ${cls} sch-sortable" data-sort="${key}" title="${esc(hint)}Click to sort by ${esc(label)}">${label}${mark}<span
    class="col-grip" data-grip="${key}" title="Drag to widen or narrow · double-click for the default"></span></th>`;
}

function scheduleTableParts(problems) {
  const s = state.schedule;
  const cities = scheduleCities();
  const nums = SCHEDULE.assignNumbers(s.sessions, s.starts);
  const plans = SCHEDULE.folderPlan(s.sessions, s.starts, s.defaults);
  const prob = (row, field) => (problems.get(row.key) || {})[field];
  // Default widths; a column dragged wider or narrower overrides them.
  const WIDTH = { city: 'w-city', place: 'w-wide', events: 'w-mid', topic: 'w-wide', languages: 'w-lang', remarks: 'w-wide',
    ...Object.fromEntries(SCHEDULE_BACKUPS.map(([k]) => [k, 'w-mid'])) };
  const LONG = new Set(['city', 'place', 'events', 'topic', 'languages', 'remarks']);
  const cell = (row, field, value, opts = {}) => {
    const p = prob(row, opts.flag || field);
    const text = String(value ?? '');
    // Hovering a text box shows its whole text, however narrow the column.
    const hint = [p ? p.msg : '', opts.title || '', LONG.has(field) && text ? text : ''].filter(Boolean).join('\n');
    return `<td class="c-${field} ${opts.td || ''}"><input class="sch-in ${opts.cls || WIDTH[field] || ''} ${p ? `flag${p.hard ? ' err' : ''}` : ''}" data-k="${row.key}"
      data-f="${field}" value="${esc(text)}" ${opts.list ? `data-suggest="${opts.list}" autocomplete="off"` : ''}
      ${opts.placeholder ? `placeholder="${esc(opts.placeholder)}"` : ''}
      title="${esc(hint)}">${field === 'topic' ? schedulePairPicker(row) : ''}</td>`;
  };
  // Several values on one row: a chip each with its ✕, and a box to add another.
  const chips = (row, field, list, title) => {
    const p = prob(row, field);
    const values = row[field] || [];
    return `<td class="c-${field}"><div class="sch-chips ${p ? `flag${p.hard ? ' err' : ''}` : ''}" title="${esc(p ? p.msg : title)}">
      ${values.map((v, i) => `<span class="sch-chip">${esc(v)}<button type="button" data-chip-del="${row.key}"
        data-chip-f="${field}" data-chip-i="${i}" title="Remove ${esc(v)}" aria-label="Remove ${esc(v)}">✕</button></span>`).join('')}
      <input class="sch-chip-in" data-chip-add="${row.key}" data-chip-f="${field}" list="${list}"
        placeholder="${values.length ? '＋ add' : 'Pick…'}" aria-label="Add ${field === 'events' ? 'an event type' : 'a language'}"></div></td>`;
  };
  // A menu always lists every option; a value not on it (from an older sheet) is kept.
  const select = (row, field, options, cls) => {
    const p = prob(row, field);
    const value = row[field] ?? '';
    const all = value && !options.includes(value) ? [value, ...options] : options;
    return `<td class="c-${field}"><select class="sch-in ${cls || (field === 'type' ? 'w-type' : 'w-fmt')} ${p ? `flag${p.hard ? ' err' : ''}` : ''}"
      data-k="${row.key}" data-f="${field}" title="${esc(p ? p.msg : '')}">
      ${value ? '' : '<option selected value="">—</option>'}
      ${all.map((t) => `<option ${value === t ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select></td>`;
  };
  const activities = pickValues(SCHEDULE_VOCAB.activities);
  const authors = pickValues(['DD', 'DJM', 'NM'], knownValues('author'));
  const shown = scheduleShownRows(nums, cities);
  scheduleShownKeys = shown.map((row) => row.key);
  const rows = shown.map((row) => {
    const n = nums.get(row.key) || {};
    const plan = plans.get(row.key);
    const id = row.include ? SCHEDULE.masterId(row, n.folder, n.session) : '—';
    const blocked = row.include && blocksStart(problems.get(row.key)).length;
    const running = state.scheduleRun && state.scheduleRun.key === row.key && state.scheduleRun.scheduleId === s.id;
    // Started but not finished: Clips only (on the row's right-click menu) completes it.
    const unfinished = row.startedAt && !row.backedUp && !running;
    const startTitle = plan ? `${plan.jobName}\n  ${plan.sessionName}\n  ${plan.cams} camera folder${plan.cams === 1 ? '' : 's'}` : '';
    const [y, m, d] = /^\d{4}-\d{2}-\d{2}$/.test(row.date || '') ? row.date.split('-') : ['', '', ''];
    const c = SCHEDULE.cityOf(row, cities);
    const idProblem = prob(row, 'folder') || prob(row, 'session');
    return `<tr class="${row.include ? '' : 'sch-off'} ${running ? 'sch-running' : ''}" data-row="${row.key}">
      <td class="fz fz1"><input type="checkbox" data-k="${row.key}" data-f="include" ${row.include ? 'checked' : ''}
        title="Include this session in the sheet (Space ticks, ↑/↓ moves between rows)"></td>
      <td class="fz fz2"><div class="sch-acts">${row.include ? `<button class="sm ${row.backedUp ? '' : 'primary'} ${unfinished ? 'sch-unfinished' : ''}" data-start="${row.key}"
        ${blocked || state.busy ? 'disabled' : ''} title="${esc((blocked
          ? `Fix the red cells first: ${blocksStart(problems.get(row.key))[0].msg}` : startTitle)
          + (unfinished ? '\n\nThis backup did not finish: right-click the row → Clips only.' : '')
          + '\n\nRight-click the row for Clips only and the H264 MM Backup.')}">
        ${row.backedUp ? 'Backed up ✓' : running ? 'In progress…' : 'Start backup'}</button>` : ''}
        <button class="sm ghost" data-add="${row.key}" title="Add an unplanned session below this one (same day, place and event)">＋</button>
        <button class="sm ghost sch-del" data-del="${row.key}" title="Delete this row (Undo brings it back)">✕</button></div></td>
      <td class="fz fz3 mono sch-id ${idProblem && idProblem.hard ? 'sch-id-err' : ''}"
        title="${esc(idProblem ? idProblem.msg : row.source || '')}">${esc(id)}</td>
      ${cell(row, 'folder', row.folder, { cls: 'w-num', td: 'fz fz4', placeholder: n.folder != null ? String(n.folder) : '' })}
      ${cell(row, 'y', y, { cls: 'w-year', flag: 'date', placeholder: 'yyyy' })}
      ${cell(row, 'm', m, { cls: 'w-small', flag: 'date', placeholder: 'mm' })}
      ${cell(row, 'd', d, { cls: 'w-small', flag: 'date', placeholder: 'dd',
        title: row.start ? `Starts ${row.start}` : '' })}
      ${select(row, 'activity', activities, 'w-act')}
      ${select(row, 'author', authors, 'w-auth')}
      ${select(row, 'format', ['HD', '4K', 'DV'])}
      ${select(row, 'type', ['Formal', 'Informal'])}
      ${cell(row, 'city', row.city, { list: 'schCityList', title: 'Starts the session folder name and fills Geolocation' })}
      <td class="sch-ro c-state" title="${esc(c ? c.state : '')}">${esc(c ? c.state : '')}</td>
      <td class="sch-ro c-country" title="${esc(c ? c.country : '')}">${esc(c ? c.country : '')}</td>
      ${cell(row, 'place', row.place, { list: 'schPlaces',
        title: row.placeText ? `On the schedule: ${row.placeText}` : '' })}
      ${cell(row, 'session', row.session, { list: 'schSessions', cls: 'w-num', placeholder: n.session || '',
        title: row.type === 'Formal' ? 'M before noon, E from noon till next morning; M1, M2 / E1, E2 when there are several'
          : 'Informal sessions are 1, 2, 3 in the day' })}
      ${chips(row, 'events', 'schEventPick', 'Pick as many as apply — each extra one gets its own row in the sheet.')}
      ${cell(row, 'topic', row.topic, { list: 'schTopics',
        title: `On the schedule: ${row.title || ''}${row.subtitle ? ` — ${row.subtitle}` : ''}` })}
      ${chips(row, 'languages', 'schLanguages', 'Pick as many as apply.')}
      ${cell(row, 'duration', row.duration, { cls: 'w-dur', title: 'Filled in after the backup — or like 1h 2m 3s' })}
      ${cell(row, 'clips', row.clips, { cls: 'w-small' })}
      ${cell(row, 'cameras', row.cameras, { cls: 'w-small' })}
      ${cell(row, 'remarks', row.remarks ?? '', { title: 'Frappe\'s Remark field' })}
      ${SCHEDULE_BACKUPS.map(([k, h]) => cell(row, k, row[k] ?? '', { list: `schList_${k}`,
        title: `${h}: the team's name for the drive this session is archived on — typed in at archive time` })).join('')}
    </tr>`;
  });
  const ticked = s.sessions.filter((x) => x.include).length;
  return { rows, thead: `<tr><th class="fz fz1"><input type="checkbox" id="schTickAll" ${ticked && ticked === s.sessions.length ? 'checked' : ''}
      ${ticked && ticked < s.sessions.length ? 'data-some="1"' : ''} title="Tick all / untick all"></th>
      <th class="fz fz2"></th>${scheduleTh('id', 'Raw Video Id', 'fz fz3')}${scheduleTh('folder', 'Folder', 'fz fz4')}
      ${SCHEDULE_HEAD.map(([k, h]) => scheduleTh(k, h)).join('')}</tr>
    <tr class="sch-colf"><th class="fz fz1"></th><th class="fz fz2"><button class="sm ghost" id="schFiltersClear"
      title="Empty every filter box and show every row again">Clear filters</button></th>
      ${SCHEDULE_FILTER_COLS.map((k) => `<th class="c-${k}${k === 'id' ? ' fz fz3' : k === 'folder' ? ' fz fz4' : ''}"><input class="sch-in"
        data-sch-filter="${k}" aria-label="Filter ${esc(k === 'id' ? 'Raw Video Id' : k === 'folder' ? 'Folder' : (SCHEDULE_HEAD.find(([x]) => x === k) || [k, k])[1])}"
        placeholder="Filter"></th>`).join('')}</tr>` };
}

function scheduleSourceHtml() {
  const s = state.schedule;
  const rows = (s.rows || []).map((r) => `<tr><td>${r.map((c) => esc(c).replace(/\n/g, '<br>'))
    .join('</td><td>')}</td></tr>`).join('');
  const skipped = s.read && s.read.skipped && s.read.skipped.length
    ? `<p class="hint">Breaks left out: ${s.read.skipped.map((x) => esc(x.days.map(SCHEDULE.toIndian).join(' – '))).join(', ')}</p>` : '';
  return `<details class="sch-source" ${s.showSource ? 'open' : ''}>
    <summary>What was read from the schedule (${(s.rows || []).length} lines)</summary>
    ${skipped}
    <div class="sch-src-scroll"><table class="rename-table">${rows}</table></div>
  </details>`;
}

/** The box to type a schedule's title in; empty, it shows (and keeps) the file's name. */
function scheduleTitleInput(item) {
  const file = String(item.file || '').split(/[\\/]/).pop();
  const own = String(item.label || '').trim();
  const value = own && own !== file ? own : '';
  return `<input class="sch-in sch-title" data-title="${esc(item.id)}" value="${esc(value)}" maxlength="200"
    placeholder="${esc(file ? `${file} — type a title` : 'Type a title, e.g. JJ 119 Anand')}"
    title="The schedule's title, shown here and to the team. Leave it empty to use the file's name." aria-label="Schedule title">`;
}

/** Save a schedule's typed title (empty: back to the file's name). */
function scheduleSetTitle(id, text) {
  const item = ((state.schedules && state.schedules.items) || []).find((x) => x.id === id);
  if (!item) return;
  if (typeof syncAccount === 'function' && syncAccount() && (state.scheduleRun || syncUI.preparing)) return;
  const t = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (t === String(item.label || '').trim()) return;
  if (t) item.label = t; else delete item.label;
  scheduleRemember();
  render();
}

/** The kept assignments, newest first, each by the dates it holds. */
function schedulePastHtml() {
  const items = ((state.schedules && state.schedules.items) || []).filter((x) => x !== state.schedule && !x.busy);
  if (!items.length) return '';
  const firstDay = (x) => (x.sessions || []).map(SCHEDULE.sessionDay).filter(Boolean).sort()[0] || '';
  items.sort((a, b) => (firstDay(b) || b.created || '').localeCompare(firstDay(a) || a.created || ''));
  return `<div class="card" style="margin-top:14px">
    <h3>Past schedules</h3>
    <p class="hint">Kept with everything in them until you delete them. Open one to edit it again.</p>
    <table class="sch-past">
      <thead><tr><th>Dates</th><th>Title</th><th>Sessions</th><th>Backed up</th><th>Schedule file</th><th></th></tr></thead>
      <tbody>${items.map((x) => {
        const ticked = x.sessions.filter((r) => r.include).length;
        const done = x.sessions.filter((r) => r.include && r.backedUp).length;
        return `<tr>
          <td><b>${esc(scheduleRange(x))}</b></td>
          <td>${scheduleTitleInput(x)}</td>
          <td>${ticked}</td>
          <td>${done}${ticked ? ` of ${ticked}` : ''}</td>
          <td class="mono sch-past-file" title="${esc(x.file || '')}">${esc(String(x.file || '').split(/[\\/]/).pop())}</td>
          <td class="sch-past-acts"><button class="sm primary" data-reopen="${x.id}">Open</button>
            <button class="sm ghost" data-delete="${x.id}" ${typeof syncAccount === 'function' && syncAccount() && !syncCanDelete() ? 'disabled' : ''}>Delete</button></td></tr>`;
      }).join('')}</tbody>
    </table>
  </div>`;
}

/** The open schedule as paint regions; null when there is nothing to paint in parts. */
function scheduleRegions() {
  const s = state.schedule;
  if (!s || s.busy) return null;
  const problems = scheduleProblems();
  const included = s.sessions.filter((r) => r.include);
  const errors = included.filter((r) => blocksStart(problems.get(r.key)).length).length;
  const waiting = included.filter((r) => !blocksStart(problems.get(r.key)).length
    && hardOf(problems.get(r.key)).length).length;
  const warned = included.filter((r) => !hardOf(problems.get(r.key)).length
    && Object.keys(problems.get(r.key) || {}).length).length;
  const done = included.filter((r) => r.backedUp).length;
  const run = state.scheduleRun && state.scheduleRun.scheduleId === s.id && scheduleFind(state.scheduleRun.key);
  const cities = scheduleCities();
  const table = s.sessions.length ? scheduleTableParts(problems) : { rows: [], thead: '' };
  return {
    card: `<div class="card">
      <div class="row" style="align-items:flex-start">
        <div style="flex:1;min-width:0"><h3 style="margin:0">Event schedule · ${esc(scheduleRange(s))}</h3>
          <div style="margin-top:6px">${scheduleTitleInput(s)}</div>
          <div class="path" style="margin-top:4px">${esc(s.file || '')}${(s.files || []).length > 1
            ? ` <span class="hint">+ ${s.files.length - 1} more file${s.files.length > 2 ? 's' : ''}</span>` : ''}</div></div>
        <button class="sm" id="schAnother">Read another schedule…</button>
        <button class="sm ${state.schFillPicking ? 'primary' : ''}" id="schDrive" ${s.sessions.length ? '' : 'disabled'} aria-expanded="${!!state.schFillPicking}"
          title="Read durations, clip and camera counts from the filed session folders">Fill durations from drive… ${state.schFillPicking ? '▴' : '▾'}</button>
        <button class="sm" id="schCities" title="${esc(`${cities.length} cities · ${state.citySource || 'built in'}\nReplace it with a newer export of Frappe's City list`)}">City list (${cities.length})…</button>
        ${s.saved ? '<button class="sm ghost" id="schReveal">Show saved file</button>' : ''}
        <button class="sm" id="schClose" title="Put this schedule with the past ones (nothing is lost) and get ready for the next">Close schedule</button>
      </div>
      ${state.schFillPicking ? `<div class="row dest-chips fill-chips" id="schFillRow" style="margin-top:10px;justify-content:flex-end"
        title="Click a drive, or anywhere else here to choose a folder">
        <span class="hint" style="margin:0">Read the filed sessions on</span>
        ${(state.volumes || []).map((v) => `<button class="sm" data-fill-drive="${esc(v.path)}" title="${esc(v.path)}">💾 ${esc(v.label)}</button>`).join('')}
        <span class="hint" style="margin:0">or</span>
        <button class="sm" id="schFillFolder">Choose folder…</button>
      </div>` : ''}
      ${s.error ? `<div class="note err" style="margin-top:10px">${esc(s.error)}</div>` : ''}
      <div class="row sch-settings" style="margin-top:12px">
        <label class="field"><span>First Formal folder no.</span>
          <input id="schFormal" class="sch-in w-num" value="${esc(s.starts.formal ?? '')}" placeholder="e.g. 3058"></label>
        <label class="field"><span>First Informal folder no.</span>
          <input id="schInformal" class="sch-in w-num" value="${esc(s.starts.informal ?? '')}" placeholder="e.g. 2620"></label>
        <label class="field"><span>Author</span>
          <input id="schAuthor" class="sch-in w-num" value="${esc(s.defaults.author)}" list="schAuthors"></label>
        <label class="field"><span>Format</span>
          <select id="schFormat" class="sch-in w-fmt">${['HD', '4K', 'DV'].map((t) =>
            `<option ${s.defaults.format === t ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
        <label class="field"><span>Sort by Raw number</span>
          <select id="schSort" class="sch-in">${[['asc', 'Ascending'], ['desc', 'Descending']].map(([v, l]) =>
            `<option value="${v}" ${(state.scheduleSort || 'asc') === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        <button class="sm" id="schApply" title="Set this author and format on every row">Apply to all rows</button>
        <label class="field"><span>Cam folders · Formal</span>
          <input id="schCamsFormal" class="sch-in w-small" value="${esc(s.defaults.camsFormal ?? 3)}"></label>
        <label class="field"><span>Informal</span>
          <input id="schCamsInformal" class="sch-in w-small" value="${esc(s.defaults.camsInformal ?? 1)}"></label>
      </div>
    </div>`,
    note: s.sessions.length ? `<div class="note ${errors ? 'err' : warned ? 'warn' : 'ok'}" style="margin:12px 0">
      <b>${included.length}</b> session${included.length === 1 ? '' : 's'} ticked${done ? ` · <b>${done}</b> backed up` : ''}${waiting
        ? ` · <b>${waiting}</b> waiting for a backup to fill the duration` : ''}${errors
        ? ` · <b>${errors}</b> with a <b>red</b> required field to fix` : ''}${warned
        ? ` · <b>${warned}</b> with a yellow cell to check` : ''}
      ${run && !run.backedUp ? `<br>Backup in progress: <b>${esc(state.scheduleRun.id)}</b>` : ''}
      ${s.scan ? `<br>Durations read from <span class="mono">${esc(s.scan.root)}</span>:
        ${s.scan.filled} filled${s.scan.missing ? `, ${s.scan.missing} not on the drive` : ''}.` : ''}
      ${s.saved ? `<br>Saved to <span class="mono">${esc(s.saved)}</span>.` : ''}
      ${scheduleShownKeys.length < s.sessions.length ? `<br>Showing <b>${scheduleShownKeys.length}</b> of ${s.sessions.length} rows — the column filters hide the rest.` : ''}</div>` : '',
    thead: table.thead,
    rows: table.rows,
    after: `<div class="row" style="margin-top:8px">
      <button class="sm" id="schAddRow" title="A session that was not on the schedule — or use ＋ on a row to add it below that row">＋ Add unplanned session</button>
      ${s.sessions.some((r) => !r.include) ? `<button class="sm ghost" id="schDelUnticked"
        title="Remove every row that is not ticked">✕ Delete unticked rows (${s.sessions.filter((r) => !r.include).length})</button>` : ''}
      ${s.undo ? `<span class="hint" style="margin:0">${esc(s.undo.label)}</span>
        <button class="sm" id="schUndo">Undo</button>` : ''}
    </div>
    ${scheduleSourceHtml()}`,
  };
}

function renderSchedulePage(regions = scheduleRegions()) {
  const s = state.schedule;
  if (!s) {
    return `<div class="card" id="scheduleDrop">
      <h3>Start from the event schedule</h3>
      <p class="hint">Read the event's schedule — a WhatsApp poster, a photo, a PDF, or a Word, Excel or
        CSV file — into rows laid out like the <b>Raw Satsang Master</b>. Pictures and PDFs are read on this
        computer (no internet, no AI); choose several of them at once to read them as one schedule. Check
        every row, then press <b>Start backup</b> on a row: it sets up that session's folders, so no
        structure zip is needed. Right-click a row for <b>Clips only</b> and the <b>H264 MM Backup</b>.</p>
      <div class="row">
        <button class="sm primary" id="btnSchedule">Choose schedule…</button>
        <span class="hint" style="margin:0">or drop the schedule files on this card.</span>
      </div>
    </div>
    ${schedulePastHtml()}
    <div class="note" style="margin-top:12px">No schedule for this backup? Go to <b>Sources</b> and import a
      structure zip as before.</div>`;
  }
  if (s.busy) {
    return `<div class="card"><div class="empty"><div class="big">🔎</div><div>${esc(s.busy)}</div>
      <div class="hint">Pictures are read on this computer; the first one takes a few seconds longer.</div></div></div>`;
  }
  const { pictures = [], visible, index, zoom } = schedulePreviews.get(s) || {};
  return `<div data-region="card">${regions.card}</div>
    <div data-region="note">${regions.note}</div>
    ${s.importChecks?.length ? `<details open class="note warn sch-checks">
      <summary>Review ${s.importChecks.length} import warning(s) · Untick unwanted duplicates before saving</summary>
      ${s.importChecks.map(item => `<div>${esc(item)}</div>`).join('')}</details>` : ''}
    ${pictures.length ? `<label><input type="checkbox" id="schCompare" ${visible ? 'checked' : ''}> Show original beside schedule</label>
      <select id="schPoster" aria-label="Original schedule" ${visible ? '' : 'disabled'}>${pictures.map((p, i) =>
        `<option value="${i}" ${index === i ? 'selected' : ''}>${esc(p.label)}</option>`).join('')}</select>` : ''}
    <div class="sch-review">
    ${pictures.length ? `<div class="sch-poster" ${visible ? '' : 'hidden'}>
      <img id="schImage" class="${zoom ? 'zoom' : ''}" alt="Original schedule" src="${pictures[index].url}"></div>` : ''}
    ${regions.rows.length ? `<div class="sch-scroll"><table class="sch-table">
      <thead data-region="thead">${regions.thead}</thead>
      <tbody data-region="rows">${regions.rows.join('')}</tbody></table></div>` : ''}
    </div><div data-region="after">${regions.after}</div>`;
}

let scheduleListsTimer = null;
/** Draw the page; after an ordinary edit only the rows that came out different are replaced. */
function schedulePaint() {
  const host = $('content');
  const s = state.schedule;
  // A prepared backup disables every control after drawing: always start from a full draw.
  const locked = typeof syncAccount === 'function' && syncAccount() && (state.scheduleRun || syncUI.preparing);
  const regions = locked ? null : scheduleRegions();
  const forced = regions ? [...scheduleForced].map((key) => scheduleShownKeys.indexOf(key)).filter((i) => i >= 0) : [];
  scheduleForced.clear();
  if (!regions) { host.innerHTML = renderSchedulePage(); wireSchedulePage(); return; }
  PAINT.paint(host, s, regions, {
    full: () => renderSchedulePage(regions), wire: wireSchedulePage, forced,
    structural: ['card', 'thead', 'after'],
    rewire: (fresh) => {
      fresh.forEach(wireScheduleRows);
      scheduleApplyChipFocus(host);
      // The pick-lists may have gained a value; not worth holding up the keystroke for.
      clearTimeout(scheduleListsTimer);
      scheduleListsTimer = setTimeout(() => { if (state.view === 'schedule' && state.schedule && !state.schedule.busy) scheduleDatalists(); }, 400);
    },
  });
}

/** Title boxes: saved on Enter or on leaving the box; Esc puts the saved one back. */
function wireScheduleTitles(host) {
  host.querySelectorAll('[data-title]').forEach((el) => {
    if (el.dataset.wired) return;
    el.dataset.wired = '1';
    el.addEventListener('change', () => scheduleSetTitle(el.dataset.title, el.value));
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') el.blur();
      else if (e.key === 'Escape') { el.value = el.defaultValue; el.blur(); }
    });
  });
}

let scheduleFilterTimer = null;
/** The filter boxes (typed values are the boxes' own: redraws leave them) and the sorting headers. */
function wireScheduleFilters(host) {
  const v = scheduleView();
  host.querySelectorAll('[data-sch-filter]').forEach((el) => {
    el.value = v.filters[el.dataset.schFilter] || '';
    el.addEventListener('input', () => {
      v.filters[el.dataset.schFilter] = el.value;
      clearTimeout(scheduleFilterTimer);
      scheduleFilterTimer = setTimeout(render, 150);
    });
    el.addEventListener('keydown', (e) => { if (e.key === 'Escape' && el.value) { el.value = ''; el.dispatchEvent(new Event('input')); } });
  });
  host.querySelectorAll('th[data-sort]').forEach((th) => th.addEventListener('click', (e) => {
    if (e.target.closest('.col-grip') || document.body.classList.contains('col-resizing')) return;
    const col = th.dataset.sort;
    v.sort = !v.sort || v.sort.col !== col ? { col, dir: 'asc' } : v.sort.dir === 'asc' ? { col, dir: 'desc' } : null;
    render();
  }));
  $('schFiltersClear')?.addEventListener('click', () => {
    v.filters = {};
    host.querySelectorAll('[data-sch-filter]').forEach((el) => { el.value = ''; });
    render();
  });
}

/** The listeners on the grid's rows, for a whole table or one redrawn row. */
function wireScheduleRows(root) {
  root.querySelectorAll('[data-pair]').forEach(el => el.addEventListener('change', () => {
    if (el.value) scheduleSet(el.dataset.pair, 'reportPair', el.value);
  }));
  root.querySelectorAll('[data-k][data-f]').forEach((el) => {
    el.addEventListener('change', () => scheduleSet(el.dataset.k, el.dataset.f, el.type === 'checkbox' ? el.checked : el.value));
    el.addEventListener('keydown', (e) => { if (isFillDown(e)) { e.preventDefault(); scheduleFillDown(el.dataset.k, el.dataset.f); } });
    openPickerOnClick(el);
  });
  root.querySelectorAll('[data-chip-del]').forEach((b) => b.addEventListener('click', () =>
    scheduleChipRemove(b.dataset.chipDel, b.dataset.chipF, b.dataset.chipI, true)));
  root.querySelectorAll('[data-chip-add]').forEach((el) => {
    const key = el.dataset.chipAdd;
    const field = el.dataset.chipF;
    const commit = (stay) => { const v = el.value; el.value = ''; if (v.trim()) scheduleChipAdd(key, field, v, stay); };
    el.addEventListener('focus', () => { if (field === 'events') scheduleEventPick(key); });
    openPickerOnClick(el);
    // Picked from the list: added at once, ready for another. Typed: Enter or a comma adds it.
    el.addEventListener('input', (e) => {
      if (!e.inputType || e.inputType === 'insertReplacementText' || el.value.endsWith(',')) commit(true);
    });
    el.addEventListener('change', () => commit(false));
    el.addEventListener('keydown', (e) => {
      if (isFillDown(e)) { e.preventDefault(); el.value = ''; scheduleFillDown(key, field); }
      else if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); commit(true); }
      else if (e.key === 'Backspace' && !el.value) {
        const row = scheduleFind(key);
        if ((row[field] || []).length) scheduleChipRemove(key, field, row[field].length - 1, true);
      }
    });
  });
  root.querySelectorAll('[data-add]').forEach((b) => b.addEventListener('click', () => scheduleAddRow(b.dataset.add)));
  root.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', () => scheduleDeleteRows([b.dataset.del])));
  root.querySelectorAll('[data-start]').forEach((b) => b.addEventListener('click', () => scheduleStartBackup(b.dataset.start)));
  const trs = root.matches && root.matches('tr[data-row]') ? [root] : root.querySelectorAll('tr[data-row]');
  trs.forEach((tr) => tr.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    scheduleRowMenu(tr.dataset.row, e);
  }));
}

/* ------------------------------------------------------- row menu (right-click) */

/** Why the schedule is locked while a backup is set up for the team. */
function scheduleLockedNote() {
  const run = state.scheduleRun;
  toast(`${run ? `The backup for ${run.id} is set up` : 'A backup is being set up'}, so the schedule is locked. `
    + 'Finish it, or use Put aside prepared backup under Account.', 'warn');
}

/** Close the row menu, if one is open. */
function scheduleMenuClose() {
  const menu = document.getElementById('schRowMenu');
  if (menu) menu.remove();
  document.removeEventListener('mousedown', scheduleMenuOutside, true);
  document.removeEventListener('keydown', scheduleMenuKey, true);
  window.removeEventListener('blur', scheduleMenuClose);
  window.removeEventListener('resize', scheduleMenuClose);
  document.removeEventListener('scroll', scheduleMenuClose, true);
}
function scheduleMenuOutside(e) {
  const menu = document.getElementById('schRowMenu');
  if (menu && !menu.contains(e.target)) scheduleMenuClose();
}
function scheduleMenuKey(e) {
  const menu = document.getElementById('schRowMenu');
  if (!menu) return;
  const items = [...menu.querySelectorAll('button:not([disabled])')];
  const at = items.indexOf(document.activeElement);
  if (e.key === 'Escape') { e.preventDefault(); scheduleMenuClose(); }
  else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (!items.length) return;
    const step = e.key === 'ArrowDown' ? 1 : -1;
    items[(at + step + items.length) % items.length].focus();
  }
}

/**
 * The row's own actions that would crowd it as buttons: Clips only (finish a
 * backup that stopped, or add late clips) and the H264 MM Backup.
 */
function scheduleRowMenu(key, e) {
  scheduleMenuClose();
  const s = state.schedule;
  const row = scheduleFind(key);
  if (!row) return;
  if (typeof syncAccount === 'function' && syncAccount() && (state.scheduleRun || syncUI.preparing)) { scheduleLockedNote(); return; }
  if (!row.include) { toast('Tick this row first: its menu is for sessions on the schedule.', 'warn'); return; }
  const hard = blocksStart(scheduleProblems().get(row.key));
  const block = state.busy ? 'Busy with another job.' : hard.length ? `Fix the red cells first: ${hard[0].msg}` : '';
  const unfinished = row.startedAt && !row.backedUp;
  const informal = row.type === 'Informal';
  contextMenu([
    ['clips', `Clips only${unfinished ? ' <i>· did not finish</i>' : ''}`,
      unfinished ? 'Add the camera clips to the session already on the drive'
        : 'Add camera clips to the session on the drive (late clips, or a backup that stopped)', block],
    ['h264', 'H264 MM Backup…', 'HyperDeck Studio Mini SD card, named like the masters with the folder number in front',
      block || (informal ? 'Formal sessions only: the HyperDeck records the formal master.' : '')],
    ['rename', 'Rename backed-up folder to this row…',
      'Refresh duration, clips and cameras from the session folder, even if its name already matches.', block],
  ], e, (act) => (act === 'clips' ? scheduleClipsOnly(key)
    : act === 'rename' ? scheduleRenameFolder(key) : scheduleEditCopy(key)));
}

/**
 * A right-click menu at the pointer (from the keyboard's Menu key or Shift+F10, under the
 * focused element). `items` are [action, label html, explanation, why disabled]; `pick(action)`
 * runs the chosen one. Shared by the event schedule and the report.
 */
function contextMenu(items, e, pick) {
  scheduleMenuClose();
  const menu = document.createElement('div');
  menu.id = 'schRowMenu';
  menu.className = 'ctx-menu';
  menu.tabIndex = -1;
  menu.setAttribute('role', 'menu');
  menu.innerHTML = items.map(([act, label, sub, why]) => `<button type="button" role="menuitem" data-menu="${act}"
      ${why ? `disabled title="${esc(why)}"` : ''}><b>${label}</b><span>${esc(sub)}</span></button>`).join('');
  document.body.appendChild(menu);
  let x = e.clientX, y = e.clientY;
  if (!x && !y) {
    const r = (e.target && e.target.getBoundingClientRect) ? e.target.getBoundingClientRect() : { left: 40, bottom: 40 };
    x = r.left; y = r.bottom;
  }
  const w = menu.offsetWidth, h = menu.offsetHeight;
  menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - w - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - h - 4))}px`;
  menu.querySelectorAll('[data-menu]').forEach((b) => b.addEventListener('click', () => {
    scheduleMenuClose();
    pick(b.dataset.menu);
  }));
  (menu.querySelector('button:not([disabled])') || menu).focus();
  document.addEventListener('mousedown', scheduleMenuOutside, true);
  document.addEventListener('keydown', scheduleMenuKey, true);
  window.addEventListener('blur', scheduleMenuClose);
  window.addEventListener('resize', scheduleMenuClose);
  document.addEventListener('scroll', scheduleMenuClose, true);
}

/**
 * The H264 MM Backup for one Formal row: its folder number and session name
 * name the HyperDeck files. The row itself is left as it is; this copy adds
 * nothing to its duration or clip count.
 */
function scheduleEditCopy(key) {
  const row = scheduleFind(key);
  if (!row || state.busy) return;
  const preset = scheduleEditCopyPreset(row, state.schedule);
  if (preset) openEditCopy(preset);
}

/**
 * What a schedule row puts in the H264 MM Backup window: its folder number and
 * session name, its label, and a warning while the folder number is only the
 * schedule's suggestion. null for an Informal row (the HyperDeck records the
 * Formal master: the window then opens without it); false when the row has red
 * cells to fix first (the reason is shown). Both doors use it (#H264).
 */
function scheduleEditCopyPreset(row, s) {
  if (row.type === 'Informal') {
    toast('This session is Informal: the HyperDeck records Formal sessions. Choose the name in the window.', 'warn');
    return null;
  }
  const problems = s === state.schedule ? scheduleProblems().get(row.key) : null;
  const hard = blocksStart(problems);
  if (hard.length) { toast(`Fix this row first: ${hard[0].msg}`, 'warn'); return false; }
  const plan = SCHEDULE.folderPlan(s.sessions, s.starts, s.defaults).get(row.key);
  if (!plan) return null;
  const number = editCopyJobNumber(plan.jobName);
  const fixed = row.folder != null && String(row.folder).trim() !== '';
  return ({
    from: 'schedule',
    fromLabel: `Event schedule · ${plan.id}`,
    sessions: [{ job_name: plan.jobName, session_name: plan.sessionName }],
    jobNumber: number,
    sessionName: editCopyCleanName(plan.sessionName),
    note: fixed ? '' : `Folder number ${number} is the schedule's suggestion and is not fixed on the row yet. `
      + 'Check it matches the folder the masters go into.',
  });
}

/**
 * Rename a session folder that is already backed up to this row's names: the
 * session folder (keeping its Dur-/Clips-), the files named after it, and the
 * job folder when the session is alone in it. The operator picks the folder;
 * its copy on another drive is found by name and offered too. The row then
 * takes its duration and clip count from the renamed folder.
 */
async function scheduleRenameFolder(key) {
  return typeof syncPreparation === 'function' ? syncPreparation(() => scheduleRenameFolderInner(key)) : scheduleRenameFolderInner(key);
}
async function scheduleRenameFolderInner(key) {
  const s = state.schedule;
  const row = scheduleFind(key);
  if (!row || state.busy) return;
  const hard = blocksStart(scheduleProblems().get(row.key));
  if (hard.length) { toast(`Fix this row first: ${hard[0].msg}`, 'warn'); return; }
  const plan = SCHEDULE.folderPlan(s.sessions, s.starts, s.defaults).get(row.key);
  if (!plan) return;
  try {
    const vols = await call('list_volumes', {});
    state.volumes = vols.volumes || state.volumes;
  } catch (_) { /* use the drives listed already */ }
  const first = await window.api.pickFolder(`Choose the backed-up session folder to rename to ${plan.id}`);
  if (!first) return;
  const paths = [first];
  const twin = await findSessionCopies(first);
  if (twin && await window.api.confirm({
    message: 'Rename the copy on the other drive too?',
    detail: `The same session is also on another drive:\n${twin}\n\nChoose "Only this one" to rename ${first} alone.`,
    confirmLabel: 'Both drives', cancelLabel: 'Only this one', danger: false,
  })) paths.push(twin);

  const plans = [];
  try {
    for (const p of paths) {
      plans.push(await call('plan_session_rename',
        { session_path: p, session_name: plan.sessionName, job_name: plan.jobName, kind: plan.type }));
    }
  } catch (e) { toast(scheduleError(e), 'err'); return; }
  const changes = plans.filter((p) => p.folders.length || p.files.length);
  if (changes.length) {
    const lines = plans.map((p) => [
      p.root,
      ...p.folders.map((f) => `  ${f.rel_old}\n    → ${f.rel_new}`),
      `  ${p.files.length} clip${p.files.length === 1 ? '' : 's'} renamed`,
      ...p.notes.map((n) => `  ${n}`),
    ].join('\n'));
    const ok = await window.api.confirm({
      message: `Rename ${plans.length === 1 ? 'this folder' : `these ${plans.length} folders`} to ${plan.id}?`,
      detail: `${lines.join('\n\n')}\n\nClose any Explorer/Finder window or player showing these files first.`,
      confirmLabel: 'Rename', danger: false,
    });
    if (!ok) return;
  }
  const targets = plans.map(p => ({ session_path: p.final_path }));
  // With no filesystem work, verify the selected folder before locking row numbers.
  let read;
  if (!changes.length) {
    read = await scheduleReadStats(row, targets);
    if (!read.stats) { toast(`${plan.id}: ${read.warning}`, 'warn'); return; }
  }
  try { if (typeof syncProtect === 'function') await syncProtect(s, row); }
  catch (e) { toast(scheduleError(e), 'err'); return; }
  const errors = [];
  const removed = [];
  for (const p of changes) {
    try {
      const r = await call('apply_session_rename', { plan: p }, { label: `Renaming ${p.old_name}` });
      errors.push(...r.errors);
      removed.push(...(r.removed || []));
    } catch (e) { errors.push(scheduleError(e)); }
  }
  if (!errors.length) {
    read ||= await scheduleReadStats(row, targets);
    if (!read.stats) { toast(`${plan.id}: renamed, but the row could not be refreshed. ${read.warning}`, 'warn'); return; }
    scheduleApplyStats(row, read);
    row.startedAt = row.startedAt || new Date().toISOString();
    row.backedUp = row.backedUp || new Date().toISOString();
  }
  scheduleHoldNumbers(s);
  s.saved = null;
  scheduleRemember();
  if (typeof syncAccount === 'function' && syncAccount()) {
    clearTimeout(scheduleRememberTimer); scheduleRememberTimer = null;
    try { await syncCommit(syncUI.backupBase); }
    catch (e) { render(); toast(scheduleError(e), 'err'); return; }
  } else await scheduleFlush();
  render();
  if (errors.length) {
    await window.api.confirm({ message: `${plan.id}: not everything could be renamed`,
      detail: `${errors.slice(0, 12).join('\n')}\n\nIf a folder is "in use", close the window or program `
        + 'showing it and run the rename again: what is already renamed is left as it is.',
      confirmLabel: 'OK', danger: true });
  } else {
    const action = changes.length ? `Renamed on ${changes.length} drive${changes.length === 1 ? '' : 's'}. ` : '';
    toast(`${plan.id}: ${action}Schedule updated from disk · ${row.clips} clip${row.clips === 1 ? '' : 's'} · ${read.warning || row.duration}`
      + `${removed.length ? ` Removed the empty ${removed.join(', ')}.` : ''}`, read.warning ? 'warn' : 'ok');
  }
}

/** Ctrl+D (Cmd+D on the Mac), as in Excel: fill this cell from the one above. */
function isFillDown(e) {
  return (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && String(e.key).toLowerCase() === 'd';
}

/**
 * Ctrl+D in the event schedule: the cell takes the value of the same column in
 * the row shown above it — every chip of an Event Type or Language cell — and
 * keeps the focus, so it can be pressed down a column row after row.
 */
function scheduleFillDown(key, field) {
  const tr = document.querySelector(`tr[data-row="${CSS.escape(String(key))}"]`);
  let above = tr && tr.previousElementSibling;
  while (above && !above.dataset.row) above = above.previousElementSibling;
  if (!above) { toast('There is no row above to copy from.', 'warn'); return; }
  let value;
  if (field === 'events' || field === 'languages') {
    const row = scheduleFind(above.dataset.row);
    value = ((row && row[field]) || []).join(',');
  } else {
    const src = above.querySelector(`[data-f="${CSS.escape(field)}"]`);
    if (!src) return;
    value = src.type === 'checkbox' ? src.checked : src.value;
  }
  const chip = field === 'events' || field === 'languages';
  if (chip) scheduleChipFocus = { key: String(key), field };
  scheduleSet(key, field, value);
  if (!chip) {
    setTimeout(() => {
      const el = document.querySelector(`[data-k="${CSS.escape(String(key))}"][data-f="${CSS.escape(field)}"]`);
      if (el) el.focus();
    }, 20);
  }
}

function scheduleApplyChipFocus(host) {
  if (!scheduleChipFocus) return;
  const { key, field } = scheduleChipFocus;
  scheduleChipFocus = null;
  host.querySelector(`[data-chip-add="${key}"][data-chip-f="${field}"]`)?.focus();
}

function wireSchedulePage() {
  if (typeof syncAccount === 'function' && syncAccount() && (state.scheduleRun || syncUI.preparing)) {
    document.querySelectorAll('#content input, #content select, #content button, #content textarea').forEach((el) => { el.disabled = true; });
    // Everything is disabled, so a right-click would otherwise do nothing at all: say why.
    document.querySelectorAll('#content tr[data-row]').forEach((tr) => tr.addEventListener('contextmenu', (e) => { e.preventDefault(); scheduleLockedNote(); }));
    return;
  }
  if (state.schedule && !state.schedule.busy) scheduleDatalists();
  $('btnSchedule')?.addEventListener('click', () => openSchedule());
  const host = $('content');
  host.querySelectorAll('[data-reopen]').forEach((b) => b.addEventListener('click', () => reopenSchedule(b.dataset.reopen)));
  wireScheduleTitles(host);
  host.querySelectorAll('[data-delete]').forEach((b) => b.addEventListener('click', () => deleteSchedule(b.dataset.delete)));
  const drop = $('scheduleDrop');
  if (drop) {
    const hasFiles = (e) => [...((e.dataTransfer && e.dataTransfer.types) || [])].includes('Files');
    drop.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); drop.classList.add('dropping'); } });
    drop.addEventListener('dragleave', (e) => { if (!drop.contains(e.relatedTarget)) drop.classList.remove('dropping'); });
    drop.addEventListener('drop', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      drop.classList.remove('dropping');
      const paths = [...e.dataTransfer.files]
        .map((f) => (window.api.pathForFile ? window.api.pathForFile(f) : null)).filter(Boolean);
      if (paths.length) openSchedule(paths);
    });
  }
  const s = state.schedule;
  if (!s || s.busy) return;
  $('schClose')?.addEventListener('click', closeSchedule);
  const preview = schedulePreviews.get(s);
  $('schCompare')?.addEventListener('change', e => {
    preview.visible = e.target.checked;
    $('schImage').parentElement.hidden = !e.target.checked;
    $('schPoster').disabled = !e.target.checked;
  });
  $('schPoster')?.addEventListener('change', e => {
    preview.index = Number(e.target.value);
    $('schImage').src = preview.pictures[preview.index].url;
  });
  $('schImage')?.addEventListener('click', e => {
    preview.zoom = e.target.classList.toggle('zoom');
  });
  $('schAnother')?.addEventListener('click', () => openSchedule());
  $('schDrive')?.addEventListener('click', async () => {
    state.schFillPicking = !state.schFillPicking;
    if (state.schFillPicking) {
      try { const v = await call('list_volumes', {}); state.volumes = v.volumes || state.volumes; } catch (_) { /* the drives listed already */ }
    }
    render();
  });
  document.querySelectorAll('[data-fill-drive]').forEach((b) => b.addEventListener('click', () => scheduleFillFromDrive(b.dataset.fillDrive)));
  $('schFillFolder')?.addEventListener('click', () => scheduleFillFromDrive(null));
  // The row's empty space (not a drive chip) chooses a folder, as Choose folder… does.
  $('schFillRow')?.addEventListener('click', (e) => { if (!e.target.closest('button')) scheduleFillFromDrive(null); });
  $('schCities')?.addEventListener('click', scheduleImportCities);
  $('schReveal')?.addEventListener('click', () => window.api.reveal(s.saved));
  $('schApply')?.addEventListener('click', scheduleApplyDefaults);
  $('schSort')?.addEventListener('change', (e) => {
    state.scheduleSort = e.target.value;
    window.api.setSettings({ scheduleSort: state.scheduleSort }).catch(() => {});
    scheduleSortRows();
    s.saved = null;
    scheduleRemember();
    scheduleRerender();
  });
  for (const [id, key] of [['schFormal', 'formal'], ['schInformal', 'informal']]) {
    $(id)?.addEventListener('change', (e) => {
      const v = e.target.value.trim();
      s.starts[key] = v === '' ? undefined : Number(v);
      s.saved = null;
      scheduleRemember();
      scheduleRerender();
    });
  }
  for (const [id, key] of [['schCamsFormal', 'camsFormal'], ['schCamsInformal', 'camsInformal']]) {
    $(id)?.addEventListener('change', (e) => {
      const v = Number(e.target.value.trim());
      s.defaults[key] = Number.isFinite(v) && v >= 0 ? v : undefined;
      syncTeamSettings({ scheduleDefaults: s.defaults }).catch(() => {});
      scheduleRemember();
      scheduleRerender();
    });
  }
  wireScheduleRows(host);
  scheduleApplyChipFocus(host);
  $('schAddRow')?.addEventListener('click', () => scheduleAddRow(null));
  $('schDelUnticked')?.addEventListener('click', () => scheduleDeleteRows(s.sessions.filter((r) => !r.include).map((r) => r.key)));
  $('schUndo')?.addEventListener('click', scheduleUndoDelete);
  const all = $('schTickAll');
  if (all) {
    all.indeterminate = !!all.dataset.some;
    all.addEventListener('change', () => scheduleTickAll(all.checked));
  }
  wireScheduleKeys(host.querySelector('.sch-table'));
  wireColumnResize(host.querySelector('.sch-table'), 'schedule');
  wireScheduleFilters(host);
  host.querySelector('details.sch-source')?.addEventListener('toggle', (e) => { s.showSource = e.target.open; });
}

/**
 * Row by row from the keyboard: clicking a row (outside its fields) puts the
 * focus on its tick box; ↑/↓ move to the row above/below and Space ticks it.
 * Text fields and menus keep their own arrow keys.
 */
function wireScheduleKeys(table) {
  if (!table) return;
  table.addEventListener('mousedown', (e) => {
    const tr = e.target.closest('tbody tr');
    if (!tr || e.target.closest('input, select, button, textarea')) return;
    e.preventDefault();
    scheduleFocusRow(tr.dataset.row);
  });
  table.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const box = e.target;
    if (!box.matches('tbody input[type=checkbox][data-k]')) return;
    const tr = box.closest('tr');
    const next = e.key === 'ArrowDown' ? tr.nextElementSibling : tr.previousElementSibling;
    e.preventDefault();
    if (next) scheduleFocusRow(next.dataset.row);
  });
}

function scheduleFooterHtml() {
  const s = state.schedule;
  const included = s && !s.busy ? s.sessions.filter((r) => r.include).length : 0;
  return `<div class="spacer"></div>
    <span class="hint" style="margin:0">${s ? (s.busy ? '' : `${included} session${included === 1 ? '' : 's'} in the sheet`)
      : 'Choose a schedule, or go to Sources to import a structure zip'}</span>
    ${s ? `<button class="primary" id="schSave" ${s.busy || !included ? 'disabled' : ''}>Save .xlsx…</button>` : ''}
    <button id="schToSources">Sources →</button>`;
}

function wireScheduleFooter() {
  $('schSave')?.addEventListener('click', scheduleSave);
  $('schToSources')?.addEventListener('click', () => goStep(0));
}
