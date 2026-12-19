'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const crypto = require('node:crypto');
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
function fixture() {
  const calls = [], state = { schedules: { openId: null, items: [] } };
  let rev = 10;
  const account = { mode: 'account', phase: 'online', signedIn: true, locked: false, user: { role: 'operator' } };
  const api = { getSettings: async () => ({}), setSettings: async (...args) => calls.push(['settings', ...args]),
    getStore: async () => ({ items: [] }), setStore: async (...args) => calls.push(['store', ...args]),
    confirm: async () => false,
    sync: { status: async () => account, onStatus: () => {},
      view: async () => ({ signedIn: true, rev: ++rev, data: { schedules: { items: [], openId: null }, team: {}, cities: [], report: [] } }),
      commit: async (c) => { calls.push(['commit', c]); return { ok: true, rev: ++rev }; },
      protect: async (p) => calls.push(['protect', p]),
      importLocal: async (...args) => { calls.push(['import', ...args]); return { ok: true, counts: { schedules: 1, rows: 2 }, warnings: [] }; },
    } };
  const c = vm.createContext({ window: { api, VIngestSchedule: require('../renderer/schedule-logic') }, state, crypto,
    setTimeout, clearTimeout, console, document: { activeElement: null, addEventListener() {}, querySelectorAll: () => [] },
    render() {}, toast() {}, fmtTime: (x) => `at ${x}`, esc: (x) => String(x ?? '').replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
    call: async () => ({ rows: [] }), $: () => null });
  for (const file of ['schedule-ui.js', 'report-ui.js', 'sync-ui.js']) vm.runInContext(fs.readFileSync(`renderer/${file}`, 'utf8'), c);
  const run = (s) => vm.runInContext(s, c);
  c.account = account;
  run('syncUI.status = account; syncUI.rev = 10;');
  return { c, state, api, calls, run };
}
test('local-mode save still writes only local schedules', async () => {
  const f = fixture(); f.run("syncUI.status = {mode:'local'}");
  await f.run('scheduleFlush()');
  assert.equal(f.calls[0][0], 'store'); assert.equal(f.calls.some((c) => c[0] === 'commit'), false);
});
test('remote views wait for dirty edits, focused input, debounce and busy backup', async () => {
  const f = fixture(); let views = 0;
  f.api.sync.view = async () => { views++; return { signedIn: false }; };
  for (const setup of ['syncUI.dirty=true', 'document.activeElement={tagName:"INPUT"}', 'state.busy={}', 'state.scheduleRun={}', 'syncUI.preparing=true', 'state.schedules.items=[{busy:true}]']) {
    f.run('syncUI.dirty=false; document.activeElement=null; state.busy=null; state.scheduleRun=null; syncUI.preparing=false; state.schedules.items=[]');
    f.run(setup); await f.run('syncRefresh()'); assert.equal(views, 0);
  }
  f.run('state.schedules.items=[]; scheduleRemember()');
  await f.run('syncRefresh()'); assert.equal(views, 0);
  await f.run('scheduleFlush()');
});
test('a view requested while clean is rejected if an edit arrives during IPC', async () => {
  const f = fixture(), d = deferred(); f.api.sync.view = () => d.promise;
  const pending = f.run('syncRefresh()'); f.run('syncUI.dirty=true');
  d.resolve({ signedIn: true, rev: 99, data: { schedules: {items: []} } });
  await pending; assert.equal(f.run('syncUI.rev'), 10);
});
test('commits serialize snapshots and use own returned revision, never a remote status base', async () => {
  const f = fixture(), d = deferred(); let count = 0;
  f.api.sync.commit = async (c) => { f.calls.push(c); if (++count === 1) await d.promise; return { ok: true, rev: 10 + count }; };
  f.state.schedules.items = [{ id: crypto.randomUUID(), sessions: [{ key: 1, title: 'first' }] }];
  const first = f.run('scheduleFlush()');
  f.state.schedules.items[0].sessions[0].title = 'latest';
  const second = f.run('scheduleFlush()'); await Promise.resolve();
  d.resolve(); await first; await second;
  assert.equal(f.calls[0].baseRev, 10); assert.equal(f.calls[1].baseRev, 11);
  assert.equal(f.calls[0].snapshot.schedules.items[0].sessions[0].title, 'first');
  assert.equal(f.calls[1].snapshot.schedules.items[0].sessions[0].title, 'latest');
  assert.match(f.calls[0].snapshot.schedules.items[0].sessions[0].uid, /^[\da-f-]{36}$/);
});
test('shutdown flush drains debounce and failed commit keeps dirty state', async () => {
  const f = fixture(); f.api.sync.commit = async () => { throw new Error('disk'); };
  f.run('scheduleRemember()'); await assert.rejects(f.run('scheduleFlush()'));
  assert.equal(f.run('scheduleRememberTimer'), null); assert.equal(f.run('syncUI.dirty'), true);
  assert.equal(f.calls.some((c) => c[0] === 'store'), false);
});
test('signed-out or locked account never falls back to local stores or report preload', async () => {
  const f = fixture(); f.run('syncUI.status.signedIn=false; syncUI.rev=null');
  let reads = 0; f.api.getSettings = async () => { reads++; return { reportSource: '/private.xlsx' }; };
  await f.run('reportPreload()'); await f.run('scheduleFlush()');
  assert.equal(reads, 0); assert.equal(f.calls.length, 0);
  f.state.report = { existing: [{ id: 'private' }] }; f.state.cities = [{ city: 'private' }];
  await f.run('syncStatus({mode:"account",signedIn:true,locked:true})');
  assert.equal(f.state.report, null);
  assert.equal(JSON.stringify(f.state.cities || []).includes('private'), false, 'the cached list is gone');
});
test('account transitions flush before clearing and block during prepared backup', async () => {
  const f = fixture(); let switched = false;
  f.c.change = async () => { switched = true; assert.equal(f.calls[0][0], 'commit'); };
  f.run('state.scheduleRun={}'); await assert.rejects(f.run('syncTransition(change)')); assert.equal(switched, false);
  f.run('state.scheduleRun=null'); await f.run('syncTransition(change)'); assert.equal(switched, true);
});
test('backup protection is durable before protect and captures the displayed base', async () => {
  const f = fixture(); f.state.schedules.items = [{id:crypto.randomUUID(),sessions:[{key:1}]}];
  await f.run('syncProtect(state.schedules.items[0],state.schedules.items[0].sessions[0])');
  assert.equal(f.calls[0][0], 'commit'); assert.equal(f.calls[1][0], 'protect');
  assert.equal(f.run('syncUI.backupBase'), 11);
  f.run('syncUI.rev=12'); await f.run('syncCommit(syncUI.backupBase)');
  assert.equal(f.calls[2][1].baseRev, 11);
});
test('operators cannot delete whole schedules; an admin can when online and idle', () => {
  const f = fixture(); assert.equal(f.run('syncCanDelete()'), false);
  f.run('syncUI.status.user={role:"admin"}'); assert.equal(f.run('syncCanDelete()'), true);
  f.run('syncUI.status.phase="offline"'); assert.equal(f.run('syncCanDelete()'), false, 'never from a cached role offline');
  f.run('syncUI.status.phase="online"; state.busy={}'); assert.equal(f.run('syncCanDelete()'), false);
  f.run('state.scheduleRun={}'); assert.equal(f.run('syncCanDelete()'), false);
});
test('local import previews and never confirms without explicit approval', async () => {
  const f = fixture(); await f.run('syncImport()');
  assert.deepEqual(f.calls.filter((c) => c[0] === 'import').map((c) => c[1]), [false]);
  f.calls.length = 0; f.api.confirm = async () => true;
  await f.run('syncImport()');
  assert.deepEqual(f.calls.filter((c) => c[0] === 'import').map((c) => c[1]), [false, true]);
});
test('conflict alternatives are escaped text rather than remote HTML', () => {
  const f = fixture(); f.run('syncUI.conflicts=[{schedule:"<img src=x>",current:{payload:{title:"<script>bad</script>"}}}]');
  const html = f.run('renderSyncPage()');
  assert.equal(html.includes('<script>bad'), false); assert.equal(html.includes('<img src=x>'), false);
  assert.equal(html.includes('Keep current'), true); assert.equal(html.includes('Accept incoming'), true);
});
test('conflict kinds read as plain words and only differing live fields are flagged', () => {
  const f = fixture();
  assert.equal(f.run('syncKindLabel("stale_edit")'), 'Edited on another computer at the same time');
  assert.equal(f.run('syncKindLabel("delete_vs_edit")').startsWith('Deleted on another computer'), true);
  assert.equal(f.run('syncKindLabel("new_kind")'), 'Changed on two computers');
  const cols = f.run('syncColumns("session", ["date","start","topic","place","events"], [{date:"2026-10-17",start:"09:00",topic:"A",place:"Hall",events:["x"]}, {date:"2026-10-18",start:"10:00",topic:"A",place:"Hall",events:["x"]}, null])');
  // Schedule column order; Start is off the grid but differs, so it is added at the end.
  assert.deepEqual([...cols].map((c) => c.k), ['y', 'm', 'd', 'place', 'events', 'topic', 'start']);
  const diff = f.run('(c) => [...syncDiffers(c, [{date:"2026-10-17",start:"09:00",topic:"A",place:"Hall",events:["x"]}, {date:"2026-10-18",start:"10:00",topic:"A",place:"Hall",events:["x"]}, null])]')(cols);
  assert.deepEqual([...diff].sort(), ['d', 'start']);
  assert.deepEqual([...f.run('syncColumns("city", ["name","city","state"], [{name:"a"}])')].map((c) => c.k), ['name', 'city', 'state']);
});
test('conflicts and saved drafts render as tables with a Deleted row and the same buttons', () => {
  const f = fixture();
  f.run(`syncUI.conflicts=[{conflictId:"c1",kind:"delete_vs_edit",targetType:"session",fields:["date","start","topic"],schedule:"Camp",
    current:{payload:{date:"2026-10-17",start:"09:00",topic:"Old"},by:"Asha",at:"T1"},incoming:{payload:null,by:"Ravi",at:"T2"},draft:{value:{date:"2026-10-17",start:"09:00",topic:"New"}}}];
    syncUI.reviews=[{id:"r1",type:"city",fields:["name","city"],current:{name:"Pune",city:"Pune"},value:{name:"Pune",city:"Poona"},expectedHead:"h",reason:"Refused"}]`);
  const html = f.run('renderSyncPage()');
  assert.equal(html.includes('<pre>'), false);
  assert.match(html, /Conflict: Camp · 17\/10\/2026 · 09:00 · Old/);
  assert.match(html, /Deleted on another computer/);
  assert.match(html, /<th scope="row">Incoming<div class="hint">Ravi · at T2<\/div><\/th><td class="sync-deleted" colspan="4">Deleted<\/td>/);
  assert.match(html, /<td class="sync-changed">New<\/td>/);
  assert.match(html, /<td class="sync-changed">Poona<\/td>/);
  for (const b of ['data-conflict="0" data-choice="keep_current"', 'data-choice="accept_incoming"', 'data-choice="mine"', 'data-discard="0"', 'data-retry="0"']) assert.equal(html.includes(b), true, b);
});
test('revocation flushes unsaved edits into the locked cache before clearing visible data', async () => {
  const f = fixture(); f.state.schedules.items = [{ id: crypto.randomUUID(), sessions: [{ key: 1, topic: 'unsaved' }] }];
  f.run('scheduleRemember()');
  await f.run('syncStatus({mode:"account",signedIn:true,locked:true})');
  assert.equal(f.calls[0][0], 'commit');
  assert.equal(f.calls[0][1].snapshot.schedules.items[0].sessions[0].topic, 'unsaved');
  assert.equal(f.state.schedules.items.length, 0);
});
test('busy snapshots explicitly exclude busy schedules and copied rows get new identities', async () => {
  const f = fixture(); const uid = crypto.randomUUID();
  const item = {id:crypto.randomUUID(), busy:'reading', sessions: [{key:1,uid,startedAt:'2026-01-01T00:00:00Z',flags:{}}]};
  f.state.schedules.items=[item]; f.state.schedule=item;
  f.run('scheduleFocusRow=()=>{}');
  f.run('scheduleAddRow(1)');
  assert.notEqual(item.sessions[1].uid, uid); assert.equal(item.sessions[1].startedAt, undefined);
  await f.run('scheduleFlush()'); assert.equal(f.calls[0][1].busy[0],item.id);
});
test('prepared backup blocks remote replacements and row deletion', async () => {
  const f = fixture(); const s={id:crypto.randomUUID(),sessions:[{key:1,uid:crypto.randomUUID(),flags:{}}]};
  f.state.schedules.items=[s];f.state.schedule=s;f.state.scheduleRun={scheduleId:s.id,key:1};
  await f.run('scheduleDeleteRows([1])'); await f.run('syncRefresh()');
  assert.equal(s.sessions.length,1);assert.equal(f.state.schedule,s);
});
test('import preview carries renderer-parsed local XLSX records through confirmation', async () => {
  const f = fixture();
  f.api.getSettings=async()=>({reportSource:'/local/report.xlsx'});
  f.c.call=async(name,params)=>{assert.equal(name,'schedule_read_table');assert.equal(params.path,'/local/report.xlsx');return {rows:[['Raw Video Id','Date'],['DD-F-HD-2400-M','01/10/2026']]};};
  f.api.confirm=async()=>true; await f.run('syncImport()');
  const imports=f.calls.filter(c=>c[0]==='import');
  assert.equal(imports.length,2);assert.equal(imports[0][2][0].id,'DD-F-HD-2400-M');
  assert.deepEqual(imports[0][2],imports[1][2]);
});
test('async import/edit operations block view replacement and account switching until settled', async () => {
  const f=fixture(),d=deferred();f.c.operation=()=>d.promise;
  const pending=f.run('syncOperation(operation)');
  assert.equal(f.run('syncBusy()'),true);
  await f.run('syncRefresh()'); assert.equal(f.run('syncUI.rev'),10);
  f.c.change=async()=>{}; await assert.rejects(f.run('syncTransition(change)'));
  d.resolve();await pending;assert.equal(f.run('syncUI.operations'),0);
});
test('snapshots retain source lines, skip details, geo and historical start timestamps', async () => {
  const f=fixture(); const s={id:crypto.randomUUID(),rows:[['original'],['changed line']],read:{skipped:[{days:['2026-11-07'],reason:'travel',rowText:'Travel'}]},sessions:[{key:1,uid:crypto.randomUUID(),geo:'Pune city record',startedAt:'2020-01-01T00:00:00Z'}],starts:{}};
  f.state.schedules.items=[s];await f.run('scheduleFlush()');
  const saved=f.calls[0][1].snapshot.schedules.items[0];
  assert.deepEqual(JSON.parse(JSON.stringify(saved.rows)),s.rows);assert.deepEqual(JSON.parse(JSON.stringify(saved.read)),s.read);
  await f.run('syncProtect(state.schedules.items[0],state.schedules.items[0].sessions[0])');
  assert.equal(s.sessions[0].startedAt,'2020-01-01T00:00:00Z');assert.equal(s.sessions[0].geo,'Pune city record');
});

test('an unloaded report or the built-in city list never reads as deleting the team copy', async () => {
  const f = fixture();
  f.state.report = null; f.state.cities = null; f.state.citySource = null;
  f.state.schedules.items = [{ id: crypto.randomUUID(), sessions: [] }];
  vm.runInContext(fs.readFileSync('renderer/schedule-cities.js', 'utf8'), f.c);
  f.c.window.VIngestCityRows = f.c.VIngestCityRows;   // in the app, window is the global object
  f.run('scheduleCities()');   // fills the built-in list, as any city lookup does
  assert.ok(f.state.cities.length > 10);
  await f.run('scheduleFlush()');
  const snap = f.calls.find((c) => c[0] === 'commit')[1].snapshot;
  assert.equal('report' in snap, false, 'no report list: nothing in scope to delete');
  assert.equal('cities' in snap, false, 'built-in cities are not uploaded or used to delete');
  // A view that carries the team's lists makes them part of the snapshot again.
  f.api.sync.view = async () => ({ signedIn: true, rev: 50, data: { schedules: { items: [], openId: null }, team: {},
    cities: [{ name: 'Pune', city: 'Pune', state: 'MH', country: 'India' }], report: [{ id: 'DD-F-HD-1-1' }] } });
  await f.run('syncRefresh()');
  f.calls.length = 0; await f.run('scheduleFlush()');
  const snap2 = f.calls.find((c) => c[0] === 'commit')[1].snapshot;
  assert.equal(snap2.cities.length, 1); assert.equal(snap2.report.length, 1);
  // With no team list, lookups still get the built-in one.
  f.api.sync.view = async () => ({ signedIn: true, rev: 51, data: { schedules: { items: [], openId: null }, team: {}, cities: null, report: null } });
  await f.run('syncRefresh()');
  assert.ok(f.run('scheduleCities().length') > 10);
});
test('a backup start that fails puts the row back as it was, for the team too', async () => {
  const f = fixture();
  const s = { id: crypto.randomUUID(), starts: { formal: 100 }, defaults: {}, sessions: [{ key: 1, uid: crypto.randomUUID(), include: true,
    date: '2026-11-08', type: 'Formal', folder: null, session: null }] };
  f.state.schedules.items = [s];
  const row = s.sessions[0];
  f.c.row = row; f.c.s = s;
  await f.run('syncProtect(s, row, true)');
  assert.ok(row.startedAt); assert.notEqual(row.folder, null);
  f.calls.length = 0;
  await f.run('syncUnprepare()');
  assert.deepEqual(f.calls.map((c) => c[0]), ['protect', 'commit'], 'unprotected first, then saved');
  assert.equal('startedAt' in row, false); assert.equal(row.folder, null); assert.equal(row.session, null);
  const saved = f.calls[1][1].snapshot.schedules.items[0].sessions[0];
  assert.equal(saved.folder, null); assert.equal('startedAt' in saved, false);
  // A start that did set up keeps everything (prepUndo cleared), and an old start time survives an undo.
  row.startedAt = '2020-01-01T00:00:00Z';
  await f.run('syncProtect(s, row, true)');
  f.calls.length = 0; await f.run('syncUnprepare()');
  assert.equal(row.startedAt, '2020-01-01T00:00:00Z');
  await f.run('syncProtect(s, row, false)');
  f.calls.length = 0; await f.run('syncUnprepare()');
  assert.equal(f.calls.length, 0, 'nothing to undo for a Clips-only start');
});

test('an unchanged view still advances the base revision but leaves the screen alone', async () => {
  const f = fixture(); let renders = 0; f.c.render = () => { renders++; };
  const data = { schedules: { items: [{ id: crypto.randomUUID(), sessions: [] }], openId: null }, team: {}, cities: null, report: [{ id: 'A' }] };
  f.api.sync.view = async () => ({ signedIn: true, rev: f.run('syncUI.rev') + 1, data: JSON.parse(JSON.stringify(data)) });
  await f.run('syncRefresh()');
  const shown = f.state.schedules, report = f.state.report;
  report.filters.city = 'Pune'; renders = 0;
  await f.run('syncRefresh()');
  assert.equal(f.run('syncUI.rev'), 12, 'a clean view always moves the base');
  assert.equal(f.state.schedules, shown); assert.equal(f.state.report, report); assert.equal(renders, 0);
  // New data replaces the screen, keeping the operator's filters.
  data.report.push({ id: 'B' }); await f.run('syncRefresh()');
  assert.notEqual(f.state.schedules, shown); assert.equal(f.state.report.existing.length, 2); assert.equal(f.state.report.filters.city, 'Pune'); assert.equal(renders, 1);
  // Clearing forgets the comparison: the same data must load again for the next account.
  f.run('syncClear()'); await f.run('syncRefresh()');
  assert.equal(f.state.report.existing.length, 2);
});
test('a dirty edit still blocks an unchanged view from moving the base', async () => {
  const f = fixture(); f.run('syncUI.dirty = true'); const rev = f.run('syncUI.rev');
  await f.run('syncRefresh()'); assert.equal(f.run('syncUI.rev'), rev);
});
test('snapshots keep the report list by reference and still copy schedules', () => {
  const f = fixture(); f.state.report = { existing: [{ id: 'A' }] };
  f.state.schedules.items = [{ id: crypto.randomUUID(), sessions: [{ key: 1, title: 'x' }] }];
  const snap = f.run('syncSnapshot()');
  assert.equal(snap.report, f.state.report.existing);
  assert.notEqual(snap.schedules.items[0], f.state.schedules.items[0]);
});
test('report records are memoized but follow in-place schedule edits', () => {
  const f = fixture(); f.state.schedules.items = [{ id: crypto.randomUUID(), starts: { formal: 10 }, sessions: [{ key: 1, include: true, date: '2026-01-02', type: 'Formal', format: 'HD', author: 'DD', flags: {} }] }];
  const a = f.run('reportRecords()');
  assert.equal(f.run('reportRecords()'), a, 'same inputs: same result');
  f.state.schedules.items[0].sessions[0].date = '2026-03-04';
  const b = f.run('reportRecords()');
  assert.notEqual(b, a); assert.equal(b.all[0].date, '2026-03-04');
  f.state.schedules.items[0].busy = 'reading';
  assert.equal(f.run('reportRecords()').scheduled, 0, 'a schedule being read drops out');
  f.state.schedules.items[0].busy = null; f.state.report.existing = [{ id: 'X', folder: 1, date: '2020-01-01' }];
  assert.equal(f.run('reportRecords()').all.length, 2, 'a new existing list counts');
});
test('the account page holds forms apart from busy state and typed values', () => {
  const f = fixture(); f.run("syncUI.status = {mode:'account',signedIn:false,phase:'signed_out'}");
  const idle = f.run('syncRegions().auth');
  f.run('state.busy = {}; syncUI.changing = true');
  assert.equal(f.run('syncRegions().auth'), idle, 'a backup starting must not redraw the form');
  assert.equal(idle.includes('disabled'), false);
  assert.match(idle, /<label for="syncEmail">/); assert.match(idle, /<label for="syncPassword">/);
  assert.match(idle, /type="submit"/);
});
test('the account page offers only the forms that can work', () => {
  const f = fixture();
  f.run("syncUI.status = {mode:'account',signedIn:true,locked:true,phase:'revoked'}");
  assert.equal(f.run('syncAuthForm(syncUI.status)'), '', 'a locked account cannot sign in without signing out');
  f.run("syncUI.status = {mode:'account',signedIn:true,locked:false,phase:'expired'}");
  assert.match(f.run('syncAuthForm(syncUI.status)'), /Sign in again/);
  f.run("syncUI.status = {mode:'account',signedIn:true,locked:false,phase:'online'}");
  assert.equal(f.run('syncAuthForm(syncUI.status)'), '');
});
test('form checks match what the engine accepts', () => {
  const f = fixture(); f.c.v = {};
  const check = (mode, values) => { f.c.v = values; return f.run(`syncCheckForm(${JSON.stringify(mode)}, v)`); };
  assert.equal(check('signin', { name: '', email: 'a@b', password: 'x' }), null);
  assert.deepEqual(Object.keys(check('signin', { name: '', email: 'nope', password: '' })), ['syncEmail', 'syncPassword']);
  assert.deepEqual(Object.keys(check('signup', { name: ' ', email: 'a@b', password: '1234567' })), ['syncName', 'syncPassword']);
  assert.equal(check('signup', { name: 'A', email: ' a@b ', password: '12345678' }), null);
});
test('account errors never echo an unknown error as written', () => {
  const html = fixture(); html.run("syncUI.status = {mode:'account',signedIn:false,error:'<b>raw server text</b>'}");
  assert.equal(html.run('renderSyncPage()').includes('raw server text'), false);
});
test('a team-mode report edit goes into the committed team report, with its orange cell listed', async () => {
  const f = fixture();
  f.state.report = { existing: [{ id: 'DD-F-4K-3049-E', topic: 'Old', remarks: '', events: [], languages: [], source: 'existing' }], edits: {} };
  f.run("reportEdit('DD-F-4K-3049-E', 'remarks', ' with Sevarthi ')");
  await f.run('scheduleFlush()');
  const commit = f.calls.find((c) => c[0] === 'commit')[1];
  const rec = commit.snapshot.report.find((r) => r.id === 'DD-F-4K-3049-E');
  assert.equal(rec.remarks, 'with Sevarthi');
  assert.equal(JSON.stringify(rec.edited), '{"remarks":""}');
  assert.equal(f.run('reportRecords().all[0].edited.has("remarks")'), true, 'shown orange');
});
test('history lines name each change and survive deletes, creates, missing names and Mark as uploaded', () => {
  const f = fixture();
  f.c.h = { by: 'Nita', action: 'update', payload: { topic: 'New', events: ['A', 'B'], edited: { topic: 'Old' } }, previous: { topic: 'Old', events: ['A'] } };
  assert.deepEqual([...f.run("historyLines(h, 'report_record')")], ['Nita changed value of Topic/Description from "Old" to "New"',
    'Nita changed value of Event Type from "A" to "A, B"']);
  f.c.h = { action: 'delete', payload: null, previous: { id: 'X-1' } };
  assert.deepEqual([...f.run("historyLines(h, 'session')")], ['A team member deleted it']);
  f.c.h = { by: 'Nita', mine: true, action: 'create', payload: { id: 'X-2' }, previous: null };
  assert.deepEqual([...f.run("historyLines(h, 'report_record')")], ['You imported it from Excel']);
  f.c.h = { by: 'Nita', action: 'update', payload: { topic: 'New' }, previous: { topic: 'New', edited: { topic: 'Old' } } };
  assert.deepEqual([...f.run("historyLines(h, 'report_record')")], ['Nita marked it as uploaded to Frappe']);
});
test('Mark as uploaded takes every orange mark off the team report and keeps the corrected values', async () => {
  const f = fixture();
  f.api.confirm = async () => true;
  f.state.report = { existing: [{ id: 'X-1', topic: 'New', edited: { topic: 'Old' }, events: [], languages: [], source: 'existing' },
    { id: 'X-2', topic: 'Same', events: [], languages: [], source: 'existing' }], edits: {} };
  await f.run('reportMarkUploaded()');
  await f.run('scheduleFlush()');
  const sent = f.calls.find((c) => c[0] === 'commit')[1].snapshot.report;
  assert.equal(sent[0].topic, 'New');
  assert.equal('edited' in sent[0], false);
  assert.equal(f.run('reportRecords().all.some((r) => r.edited)'), false);
});
test('a corrected row shows an orange Raw Video ID that opens its history; plain existing rows do not', () => {
  const f = fixture();
  f.state.report = { existing: [{ id: 'X-1', topic: 'New', edited: { topic: 'Old' }, events: [], languages: [], source: 'existing' },
    { id: 'X-2', topic: 'Same', events: [], languages: [], source: 'existing' }], edits: {}, filters: {}, columns: {}, limit: 300 };
  const rows = f.run('reportRegions().rows').join('');
  assert.match(rows, /rep-edit-id[^>]*>.*data-hist-type="report_record" data-hist-key="X-1"/s);
  assert.equal((rows.match(/rep-hist/g) || []).length, 1, 'only the corrected row links to a history');
});
test('local-mode report corrections on this computer do not overlay the team report', () => {
  const f = fixture();
  f.c.localStorage = { getItem: () => JSON.stringify({ 'X-1': { topic: 'Local fix' } }), setItem() {} };
  f.state.report = { existing: [{ id: 'X-1', topic: 'Team', events: [], languages: [], source: 'existing' }] };
  assert.equal(f.run('reportRecords().all[0].topic'), 'Team');
  assert.equal(f.run('reportRecords().all[0].edited'), undefined);
});
test('editing a team report cell back to its original text takes the orange off, even for a list cell', async () => {
  const f = fixture();
  f.state.report = { existing: [{ id: 'X-1', topic: 'Old', events: ['Bhakti'], languages: [], source: 'existing' }], edits: {} };
  const rec = () => f.state.report.existing[0];
  f.run("reportEdit('X-1', 'topic', 'New')"); f.run("reportEdit('X-1', 'events', 'Bhakti, Darshan')");
  assert.equal(JSON.stringify(rec().edited), '{"topic":"Old","events":"Bhakti"}');
  assert.equal(f.run("reportRecords().all[0].edited.has('topic')"), true);
  f.run("reportEdit('X-1', 'topic', 'Old')");   // back to the original
  assert.equal(rec().topic, 'Old');
  assert.equal(JSON.stringify(rec().edited), '{"events":"Bhakti"}');
  f.run("reportEdit('X-1', 'events', 'Bhakti')");
  assert.equal(JSON.stringify(rec().events), '["Bhakti"]');
  assert.equal('edited' in rec(), false, 'nothing left edited');
  assert.equal(f.run('reportRecords().all[0].edited'), undefined, 'plain again');
});

function readbackFixture(changed = false) {
  const f = fixture();
  const row = { key: 1, uid: crypto.randomUUID(), date: '2026-12-17', include: true, type: 'Informal',
    folder: 2643, session: '1', author: 'DD', format: 'HD', city: 'Adalaj', place: 'Hall',
    topic: 'Test', activity: 'General', events: ['General'], languages: ['Gujarati'], flags: {},
    duration: '1h 0m 0s', clips: 99, cameras: 4 };
  f.state.schedule = { id: 'event', sessions: [row, { ...row, key: 2, uid: crypto.randomUUID(), session: '2' }],
    starts: { formal: 3082, informal: 2643 }, defaults: {} };
  f.state.schedules.items.push(f.state.schedule);
  f.c.pathKey = x => x.toLowerCase();
  f.c.findSessionCopies = async () => null;
  f.api.pickFolder = async () => changed ? '/job/old' : '/job/final';
  f.api.confirm = async () => true;
  f.c.toast = (...args) => f.calls.push(['toast', ...args]);
  f.c.call = async (method, p) => {
    f.calls.push([method, p]);
    if (method === 'list_volumes') return { volumes: [] };
    if (method === 'plan_session_rename') return { root: p.session_path, final_path: '/job/final',
      files: [], folders: changed ? [{ rel_old: 'old', rel_new: 'final' }] : [], notes: [] };
    if (method === 'apply_session_rename') return { errors: [] };
    if (method === 'schedule_session_stats' && p.root === '/job/final') return { seconds: 120, clips: 2, cams: 1 };
    throw new Error('Cannot read ' + p.root);
  };
  return f;
}

for (const changed of [false, true]) test('refresh only selected row when rename changes folder = ' + changed, async () => {
  const f = readbackFixture(changed);
  await f.run('scheduleRenameFolderInner(1)');
  const commit = f.calls.filter(c => c[0] === 'commit').at(-1);
  assert.ok(commit, JSON.stringify(f.calls));
  const [row, other] = commit[1].snapshot.schedules.items[0].sessions;
  assert.equal(row.duration, f.c.window.VIngestSchedule.fmtDuration(120));
  assert.equal(row.clips, 2);
  assert.equal(row.cameras, 1);
  assert.ok(row.backedUp);
  assert.equal(other.clips, 99);
  assert.equal(f.calls.filter(c => c[0] === 'apply_session_rename').length, Number(changed));
});

test('first backup retries another destination despite stale duration and follows stable row id', async () => {
  const f = readbackFixture();
  f.run("syncUI.status = {mode:'local'}");
  f.state.scheduleRun = { scheduleId: 'event', key: 2, uid: f.state.schedule.sessions[0].uid };
  await f.run("scheduleAfterRun({targets:[{session_path:'/job/final'}, {role:'prores', session_path:'/missing'}]})");
  assert.deepEqual(f.calls.filter(c => c[0] === 'schedule_session_stats').map(c => c[1].root), ['/missing', '/job/final']);
  const [row, other] = f.calls.find(c => c[0] === 'store')[2].items[0].sessions;
  assert.equal(row.clips, 2);
  assert.equal(other.clips, 99);
});

test('partial duration updates counts without replacing duration with a partial sum', async () => {
  const f = readbackFixture();
  const row = f.state.schedule.sessions[0];
  f.c.call = async () => ({ seconds: null, unknown: 1, clips: 3, cams: 1 });
  f.run("syncUI.status = {mode:'local'}");
  f.state.scheduleRun = { scheduleId: 'event', key: 1 };
  const warning = await f.run("scheduleAfterRun({targets:[{session_path:'/job/final'}]})");
  assert.match(warning, /duration/);
  assert.match(row.flags.duration, /duration/);
  assert.equal(row.duration, '1h 0m 0s');
  assert.equal(row.clips, 3);
});

test('unreadable unchanged folder does not mark a pending session as backed up', async () => {
  const f = readbackFixture();
  const call = f.c.call;
  f.c.call = async (method, p) => {
    if (method === 'schedule_session_stats') throw new Error('No clips');
    return call(method, p);
  };
  await f.run('scheduleRenameFolderInner(1)');
  assert.equal(f.state.schedule.sessions[0].backedUp, undefined);
  assert.equal(f.calls.some(c => c[0] === 'commit'), false);
  assert.equal(f.calls.at(-1)[2], 'warn');
});

test('formal Clips only uses the same destination choice after automatic or manual discovery', async () => {
  for (const automatic of [true, false]) {
    const f = readbackFixture();
    const row = f.state.schedule.sessions[0];
    Object.assign(row, {type:'Formal', session:'E', folder:3082});
    const call = f.c.call;
    f.c.call = async (method, p) => {
      if (method === 'schedule_find_sessions') {
        assert.equal(p.strict, true);
        return { found: automatic ? [{session_path:'/job/final'}, {session_path:'/other/copy'}] : [] };
      }
      return call(method, p);
    };
    let picked = 0, chosen;
    f.c.pickClipSession = async (title, informal) => {
      assert.equal(informal, false);
      picked++;
      return ['/job/final'];
    };
    f.c.chooseClipCopies = async (a, b) => {
      assert.equal(b, '/other/copy');
      return [a];
    };
    f.c.setBackupType = () => {};
    f.c.clipsOnlyInto = async paths => { chosen = [...paths]; };
    await f.run('scheduleClipsOnlyInner(1)');
    assert.equal(picked, automatic ? 0 : 1);
    assert.deepEqual(chosen, ['/job/final']);
    assert.equal(row.clips, 2);
    await f.run('scheduleFlush()');
  }
});

test('formal clips from Sources refresh only the matching dated session', async () => {
  const f = readbackFixture();
  f.state.clipsOnly = true;
  f.c.isInformal = () => false;
  const [row, other] = f.state.schedule.sessions;
  Object.assign(row, {type:'Formal', session:'E', folder:3082});
  Object.assign(other, {type:'Formal', session:'M', folder:3082});
  f.c.call = async () => ({project:'3082', tag:'E', date:row.date, seconds:60, clips:1, cams:3});
  assert.equal(await f.run("scheduleRefreshFiled({targets:[{session_path:'/job/final'}]})"), 1);
  assert.equal(row.cameras, 3);
  assert.equal(other.cameras, 4);
  await f.run('scheduleFlush()');
});
