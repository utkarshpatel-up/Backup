'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../renderer/schedule-logic');
const { findCells } = require('../electron/schedule-ocr');
const fixtures = require('./fixtures/schedule-ocr.json');

const draft = (name, starts) => {
  const read = S.readRows(fixtures[name].rows);
  const sessions = S.draftSessions(read, {}, { author: 'DD', format: '4K' });
  return { read, sessions, rows: S.sheetRows(sessions, starts) };
};
const byDate = (rows, date) => rows.filter((r) => r[6] === date && r[0]);

test('dates survive OCR superscripts, ranges and month spans', () => {
  assert.deepEqual(S.findDates('15% Oct, Thu', 2026).days, ['2026-10-15']);
  assert.deepEqual(S.findDates('3“ Nov, Tue', 2026).days, ['2026-11-03']);
  assert.deepEqual(S.findDates('17 - 19 August', 2026).days, ['2026-08-17', '2026-08-18', '2026-08-19']);
  assert.deepEqual(S.findDates('28 Oct - 1 Nov', 2026).days,
    ['2026-10-28', '2026-10-29', '2026-10-30', '2026-10-31', '2026-11-01']);
  assert.deepEqual(S.findDates('14 ઓક્ટોબર', 2026).days, ['2026-10-14']);
  assert.deepEqual(S.findDates('05/11/2026', 2025).days, ['2026-11-05']);
  assert.equal(S.findDates('9-10 PM', 2026), null);
});

test('times take the end\'s AM/PM unless that would start after the end', () => {
  assert.deepEqual([S.findTime('9-10PM').start, S.findTime('9-10PM').end], ['21:00', '22:00']);
  assert.equal(S.findTime('6:30 - 8:30 PM').start, '18:30');
  assert.equal(S.findTime('10:30 AM - 12 PM').start, '10:30');
  assert.equal(S.findTime('11 - 1 PM').start, '11:00');
  assert.equal(S.findTime('9 - 10:15 PM').end, '22:15');
});

test('LIVE badges and italic OCR debris leave the title', () => {
  assert.equal(S.cleanTitle('જ્ઞાની સંગે ગરબા [CVE (eon)'), 'જ્ઞાની સંગે ગરબા');
  assert.equal(S.cleanTitle('પારાયણ (આપ્તવાણી-2) [LIVE] (to)'), 'પારાયણ (આપ્તવાણી-2)');
  assert.equal(S.cleanTitle('MBA ભાઈઓ શિબિર'), 'MBA ભાઈઓ શિબિર');
});

test('Oct–Nov poster: every programme found, breaks left out', () => {
  const { read, rows } = draft('oct-14-to-nov-5-2026', { formal: 3048, informal: 2612 });
  assert.equal(read.year, 2026);
  assert.deepEqual(read.skipped.map((s) => s.days[0]),
    ['2026-10-14', '2026-10-16', '2026-10-20', '2026-11-04']);
  // As in the real master: Soneri Satsang on the 15th at Dadanagar Hall …
  const oct15 = byDate(rows, '2026-10-15');
  assert.equal(oct15.length, 1);
  assert.deepEqual([oct15[0][0], oct15[0][9], oct15[0][13]],
    ['DD-F-4K-3048-E', 'Dadanagar Hall', 'Soneri Satsang']);
  // … "with PMHT MHTs" on the 19th, Garba on the 17th.
  assert.equal(byDate(rows, '2026-10-19')[0][10], 'with PMHT MHTs');
  assert.equal(byDate(rows, '2026-10-17')[0][13], 'Navratri');
  // The MBA shibir: Bhadran, one folder a day, M and E, brothers then sisters.
  const shibir = byDate(rows, '2026-10-21');
  assert.deepEqual(shibir.map((r) => r[3]), ['E', 'M']);
  assert.ok(shibir.every((r) => r[8] === 'MBA - Bhaio' && r[9] === 'Trimandir, Bhadran' && r[13] === 'Shibir'));
  assert.equal(byDate(rows, '2026-10-29')[0][8], 'MBA - Behno');
  // Two programmes on 3 Nov: the morning Khatmuhurt (Formal) and Gnanvidhi (Informal).
  const nov3 = byDate(rows, '2026-11-03');
  assert.deepEqual(nov3.map((r) => [r[5], r[3], r[13]]).sort(),
    [['Formal', 'M', 'Ground Breaking Ceremony'], ['Informal', '1', 'Gnanvidhi']]);
});

test('Nov English poster: the title bar\'s place and city, a venue below its row, no made-up sessions', () => {
  const { read, sessions } = draft('nov-6-to-26-2026-english');
  // The header ("6 to 26 November, Adalaj, DCC Hall") has no year, and is not a 21-day session.
  assert.equal(read.headerPlace, 'Adalaj, DCC Hall');
  assert.equal(sessions.length, 14);   // New Year & Darshan is two sessions
  const on = (date) => sessions.filter((s) => s.date === date);
  // Rows above any section take the title bar's place and city, across a misread 'gt" Nov' break.
  for (const date of ['2026-11-06', '2026-11-08', '2026-11-12', '2026-11-14']) {
    const [s] = on(date);
    assert.deepEqual([s.place, s.city, s.flags.place, s.flags.city],
      ['Dadanagar Hall', 'Adalaj', undefined, undefined], date);
  }
  // The section's venue is the line above its row.
  assert.deepEqual([on('2026-11-15')[0].place, on('2026-11-15')[0].city], ['Dadanagar Hall', 'Adalaj']);
  // The stray "(૦)" by the LIVE badge no longer empties the title, so the Mahotsav is kept;
  // its venue is the line below it, and Gujarat is the state, not the city.
  const anand = sessions.filter((s) => s.date >= '2026-11-19');
  assert.equal(anand.length, 7);
  assert.ok(anand.every((s) => s.events[0] === 'Janma Jayanti' && s.city === 'Anand'
    && /Sojitra Road/.test(s.place) && !s.flags.place));
});

test('a title that names several events gets them all, as the master has them', () => {
  const one = (title, subtitle = '') => S.draftSessions(S.readRows([['1 Nov, Sun', subtitle ? `${title}\n${subtitle}` : title, '9-10 PM']]), {}, {})[0];
  const got = (title) => { const s = one(title); return [s.type, s.events.join(','), s.topic]; };
  // Diwali Bhakti in the master, three years running: Formal, Diwali,Bhakti, topic Bhakti.
  assert.deepEqual(got('Diwali Bhakti (LIVE)'), ['Formal', 'Diwali,Bhakti', 'Bhakti']);
  assert.deepEqual(got('દિવાળી ભક્તિ'), ['Formal', 'Diwali,Bhakti', 'Bhakti']);
  assert.deepEqual(got('Janma Jayanti Bhakti'), ['Formal', 'Janma Jayanti,Bhakti', 'Bhakti']);
  assert.deepEqual(got('Guru Purnima Bhakti'), ['Formal', 'Gurupurnima,Bhakti', 'Bhakti']);
  assert.deepEqual(got('Shibir Parayan Aptavani-2'), ['Formal', 'Shibir,Parayan', 'Aptavani-2 Parayan']);
  assert.deepEqual(got('Shibir Bhakti'), ['Formal', 'Shibir,Bhakti', 'Bhakti']);
  assert.deepEqual(got('Shibir Garba').slice(0, 2), ['Formal', 'Shibir,Garba']);
  assert.deepEqual(got('Shibir Drama'), ['Formal', 'Shibir,Drama', 'Drama']);
  assert.deepEqual(got('Soneri Satsang Parayan Aptavani-2'), ['Formal', 'Soneri Satsang,Parayan', 'Aptavani-2 Parayan']);
  assert.deepEqual(got('Janma Jayanti Darshan').slice(0, 2), ['Formal', 'Janma Jayanti,Darshan']);
  // One event stays one event.
  assert.deepEqual(got('Bhakti'), ['Informal', 'Bhakti', 'Bhakti']);
  assert.deepEqual(got('Diwali Lighting').slice(0, 2), ['Informal', 'Diwali']);
  assert.deepEqual(got('Soneri Satsang - Q & A').slice(0, 2), ['Formal', 'Soneri Satsang']);
  assert.deepEqual(got('Hindi Shibir').slice(1, 2), ['Hindi Shibir']);
  // A junk sub-line can't add an event; "General" gives way to a named one.
  assert.deepEqual(one('Soneri Satsang', 'Questions : Bhakti').events, ['Soneri Satsang']);
});

test('New Year & Darshan is two sessions on one day, as in the last two years', () => {
  const sessions = S.draftSessions(S.readRows([['10 Nov, Tue', 'New Year & Darshan Program']]), {}, { author: 'DD', format: 'HD' });
  assert.deepEqual(sessions.map((s) => [s.type, s.events.join(','), s.topic]),
    [['Formal', 'New Year', 'New Year Celebration'], ['Informal', 'New Year,Darshan', 'New Year Darshan']]);
  const n = S.assignNumbers(sessions, { formal: 3060, informal: 2621 });
  assert.deepEqual(sessions.map((s) => `${n.get(s.key).folder}-${n.get(s.key).session}`), ['3060-M', '2621-1']);
  // Each event of a row after the first goes on its own sheet row, as the import needs.
  const rows = S.sheetRows(sessions, { formal: 3060, informal: 2621 });
  const darshan = rows.findIndex((r) => r[0] === 'DD-I-HD-2621-1');
  assert.deepEqual([rows[darshan][13], rows[darshan + 1][13], rows[darshan + 1][0]], ['New Year', 'Darshan', '']);
  // New Year alone stays one Formal session.
  assert.equal(S.draftSessions(S.readRows([['10 Nov, Tue', 'New Year Celebration', '9-10 AM']]), {}, {}).length, 1);
});

test('the report tells which events go together', () => {
  const partners = S.eventPartners([{ events: ['Diwali', 'Bhakti'] }, { events: ['Bhakti', 'Diwali'] }, { events: ['Bhakti', 'Shibir'] }, { events: ['Diwali'] }]);
  assert.equal(partners.get('diwali').get('Bhakti'), 2);
  assert.deepEqual([...partners.get('bhakti')].sort(), [['Diwali', 2], ['Shibir', 1]]);
});

test('a place finds its city: address parts, an English heading, the header\'s first part', () => {
  const cityOfRows = (rows) => S.draftSessions(S.readRows(rows), {}, {})[0];
  assert.equal(cityOfRows([['1 Nov, Sun', 'Satsang', '9-10 PM'], ['Venue : Hotel One, Allentown, USA']]).city, 'Allentown');
  assert.equal(cityOfRows([['Surat Satsang Details'], ['Venue : Green Hall'], ['1 Nov, Sun', 'Satsang', '9-10 PM']]).city, 'Surat');
  const header = cityOfRows([['Satsang Schedule\n1 to 5 November, Surat, Green Hall'], ['1 Nov, Sun', 'Satsang', '9-10 PM']]);
  assert.deepEqual([header.place, header.city], ['Surat, Green Hall', 'Surat']);
  // A heading with no city in it does not make one up.
  assert.notEqual(cityOfRows([['Satsang Details'], ['1 Nov, Sun', 'Satsang', '9-10 PM']]).city, 'Satsang');
});

test('a second event type goes on its own row with the other cells blank', () => {
  const { rows } = draft('oct-14-to-nov-5-2026', { formal: 3048, informal: 2612 });
  const i = rows.findIndex((r) => r[6] === '2026-10-17');
  assert.equal(rows[i][13], 'Navratri');
  assert.deepEqual(rows[i + 1].slice(0, 13).filter(Boolean), []);
  assert.equal(rows[i + 1][13], 'Garba');
});

test('Aug poster: Aptavani parayan, and Varanasi sessions in Hindi at Rudraksh', () => {
  const { rows } = draft('aug-24-to-sep-2-2026', { formal: 3019, informal: 2600 });
  // Matches the master's DD-F-4K-3019-E / 3020-E / 3021-E rows.
  assert.deepEqual(byDate(rows, '2026-08-24')[0].slice(0, 4), ['DD-F-4K-3019-E', 3019, '4K', 'E']);
  assert.equal(byDate(rows, '2026-08-25')[0][10], 'Aptavani-2 Parayan');
  const aug29 = byDate(rows, '2026-08-29')[0];
  assert.deepEqual([aug29[0], aug29[9], aug29[10], aug29[14]],
    ['DD-F-4K-3021-E', 'Rudraksh International Cooperation and Convention Centre', 'General Satsang', 'Hindi']);
});

test('two Informal programmes on one day are numbered by time', () => {
  const { rows } = draft('aug-15-to-23-2026', { formal: 3017, informal: 2595 });
  const aug23 = byDate(rows, '2026-08-23');
  // 11 AM darshan is session 1, the 4:30 PM Gnanvidhi session 2, same folder.
  assert.deepEqual(aug23.map((r) => [r[3], r[10]]).sort(),
    [['1', 'Gurupurnima Darshan'], ['2', 'Gnanvidhi Informal Recording']]);
  assert.equal(new Set(aug23.map((r) => r[1])).size, 1);
  assert.equal(byDate(rows, '2026-08-20')[0][10], 'with SMHT MHTs');
});

test('several sessions in one half are M1/M2; a typed number is kept', () => {
  const base = { include: true, type: 'Formal', date: '2026-09-01', author: 'DD', format: 'HD',
    events: [], languages: [], flags: {} };
  const sessions = [
    { ...base, key: 1, start: '10:00' }, { ...base, key: 2, start: '11:30' },
    { ...base, key: 3, start: '21:00' }, { ...base, key: 4, start: '09:00', date: '2026-09-02', folder: '4000' },
  ];
  const n = S.assignNumbers(sessions, { formal: 3100 });
  assert.deepEqual([1, 2, 3].map((k) => n.get(k).session), ['M1', 'M2', 'E']);
  assert.equal(n.get(1).folder, 3100);
  assert.equal(n.get(4).folder, 4000);
  assert.equal(S.masterId(sessions[0], 3100, 'M1'), 'DD-F-HD-3100-M1');
});

test('a session added between planned ones moves the numbers around it', () => {
  const base = { include: true, type: 'Formal', author: 'DD', format: 'HD', start: '21:00', events: [], languages: [], flags: {} };
  const days = ['2026-11-06', '2026-11-12', '2026-11-14'];
  const rows = () => days.map((date, i) => ({ ...base, key: i + 1, date }));
  const numbers = (list, starts = { formal: 3059 }) => {
    const n = S.assignNumbers(list, starts);
    return list.map((s) => `${n.get(s.key).folder}-${n.get(s.key).session}`);
  };
  // Same day: its folder, E1 and E2; the later days don't move.
  const same = rows();
  same.splice(1, 0, { ...base, key: 9, date: days[0] });
  assert.deepEqual(numbers(same), ['3059-E1', '3059-E2', '3060-E', '3061-E']);
  // Another day: the next folder, and every later day moves up one.
  const other = rows();
  other.splice(1, 0, { ...base, key: 9, date: '2026-11-07' });
  assert.deepEqual(numbers(other), ['3059-E', '3060-E', '3061-E', '3062-E']);
  // A folder typed on the added row: the rest follow on from it, none repeats it.
  const typed = rows();
  typed.splice(1, 0, { ...base, key: 9, date: days[0], folder: '3060' });
  assert.deepEqual(numbers(typed), ['3059-E', '3060-E', '3061-E', '3062-E']);
  // A typed M leaves the evening alone; a typed E1 pushes the planned row to E2.
  const morning = rows();
  morning.splice(1, 0, { ...base, key: 9, date: days[0], session: 'M' });
  assert.deepEqual(numbers(morning).slice(0, 2), ['3059-E', '3059-M']);
  const first = rows();
  first.splice(1, 0, { ...base, key: 9, date: days[0], session: 'E1' });
  assert.deepEqual(numbers(first).slice(0, 2), ['3059-E2', '3059-E1']);
  // Added below the first of two rows at the same time: it goes between them.
  const between = [{ ...base, key: 1, date: days[0] }, { ...base, key: 9, date: days[0] }, { ...base, key: 2, date: days[0] }];
  assert.deepEqual(numbers(between), ['3059-E1', '3059-E2', '3059-E3']);
  // With no first number yet, a typed folder starts the series for later days.
  const started = rows();
  started[0].folder = '3059';
  assert.deepEqual(numbers(started, {}), ['3059-E', '3060-E', '3061-E']);
});

test('a session already on a drive keeps its number when one is added before it', () => {
  const base = { include: true, type: 'Formal', author: 'DD', format: 'HD', start: '21:00', events: [], languages: [], flags: {} };
  const list = [
    { ...base, key: 1, date: '2026-11-06' },
    { ...base, key: 9, date: '2026-11-07' },
    { ...base, key: 2, date: '2026-11-12', folder: 3060, session: 'E', backedUp: '2026-11-12T20:00:00Z' },
    { ...base, key: 3, date: '2026-11-14' },
    // Moved onto the backed-up day: it joins that day's folder.
    { ...base, key: 4, date: '2026-11-12', start: '22:00' },
  ];
  const n = S.assignNumbers(list, { formal: 3059 });
  assert.deepEqual([1, 9, 2, 3].map((k) => n.get(k).folder), [3059, 3061, 3060, 3062]);
  assert.equal(n.get(4).folder, 3060);
  assert.equal(n.get(4).session, 'E2');
});

test('report entries export under headers that read back as the same entries', () => {
  const records = S.parseReport([
    ['Raw Video Id', 'Folder', 'Full Date', 'Satsang Type', 'Event Type', 'Language', 'City', 'No of clips'],
    ['DD-F-HD-3059-E', '3059', '2026-11-06', 'Formal', 'Soneri Satsang', 'Gujarati', 'Adalaj', '12'],
    ['', '', '', '', 'General', 'Hindi', '', ''],
  ], []);
  const sheet = S.reportSheet(records);
  assert.equal(sheet.rows[0][sheet.columns.indexOf('Folder')], 3059);
  assert.equal(sheet.rows[0][sheet.columns.indexOf('Event Type')], 'Soneri Satsang, General');
  const again = S.parseReport([sheet.columns, ...sheet.rows.map((r) => r.map(String))], []);
  assert.equal(again.length, 1);
  for (const f of ['id', 'folder', 'date', 'type', 'city', 'clips']) assert.equal(String(again[0][f]), String(records[0][f]), f);
  assert.deepEqual(again[0].events, ['Soneri Satsang', 'General']);
  assert.deepEqual(again[0].languages, ['Gujarati', 'Hindi']);
});

test('a schedule row the existing data already holds unchanged shows as existing data', () => {
  const sched = [{ id: 'DD-F-4K-3065-E', folder: 3065, format: '4K', session: 'E', author: 'DD', type: 'Formal',
    date: '2026-11-14', duration: '59m 36s', activity: 'General', place: 'Trimandir', topic: 'General Satsang',
    clips: 1, cameras: 2, remarks: '', events: ['Soneri Satsang', 'Bhakti'], languages: ['Gujarati'],
    city: 'Adalaj', state: 'Gujarat', country: 'India', source: 'schedule', schedule: 'Nov', uid: 'u1' }];
  // Uploaded to Frappe and downloaded again: text cells, Frappe's hh:mm:ss duration, lists in another order.
  const sheet = S.reportSheet(sched);
  const row = sheet.rows[0].map(String);
  row[sheet.columns.indexOf('Duration')] = '00:59:36';
  row[sheet.columns.indexOf('Event Type')] = 'Bhakti, Soneri Satsang';
  const existing = S.parseReport([sheet.columns, row], []);

  const same = S.mergeReport(existing, sched);
  assert.equal(same.length, 1);
  assert.equal(same[0].source, 'existing', 'identical: shown as normal existing data');
  assert.equal(same[0].alsoSchedule, true, 'still found by the "In both" filter');
  assert.equal(existing[0].alsoSchedule, undefined, 'the existing record itself is not changed');

  const changed = S.mergeReport(existing, [{ ...sched[0], topic: 'Satsang with Sector-4 MHTs' }]);
  assert.equal(changed[0].source, 'schedule', 'different: the schedule version replaces it');
  assert.equal(changed[0].alsoExisting, true);
});

test('No of cameras is never compared: Frappe\'s import has no such column, so it reads back empty', () => {
  const sched = [{ id: 'DD-I-4K-2632-3', folder: 2632, format: '4K', session: '3', author: 'DD', type: 'Informal',
    date: '2026-11-24', duration: '1h 50m 47s', activity: 'General', place: 'JJ Ground', topic: 'Pujyashree\'s Visit to Anoopam Mission',
    clips: 34, cameras: 3, remarks: '', events: ['Janma Jayanti', 'Visit'], languages: ['Gujarati'],
    city: 'Anand', state: 'Gujarat', country: 'India', source: 'schedule', schedule: 'Nov', uid: 'u2' }];
  for (const readBack of ['', '0']) {
    const sheet = S.reportSheet(sched);
    const row = sheet.rows[0].map(String);
    row[sheet.columns.indexOf('No of cameras')] = readBack;
    const existing = S.parseReport([sheet.columns, row], []);
    const [merged] = S.mergeReport(existing, sched);
    assert.equal(merged.source, 'existing', `cameras "${readBack}" vs 3: still the same entry (white, not purple)`);
    assert.deepEqual(S.reportDiff(sched[0], existing[0]), []);
  }
  // Any other difference still makes it purple, and cameras is not listed among the differences.
  const sheet = S.reportSheet(sched);
  const row = sheet.rows[0].map(String);
  row[sheet.columns.indexOf('No of cameras')] = '';
  row[sheet.columns.indexOf('No of clips')] = '30';
  const [merged] = S.mergeReport(S.parseReport([sheet.columns, row], []), sched);
  assert.equal(merged.source, 'schedule');
  assert.deepEqual(S.reportDiff(merged, merged.existing), ['clips']);
});

test('a purple row carries the existing entry it replaces, and which cells differ', () => {
  const base = { id: 'DD-I-HD-2625-2', folder: 2625, format: 'HD', session: '2', author: 'DD', type: 'Informal',
    date: '2026-11-11', duration: '1h 8m 40s', activity: 'General', place: 'Vatsalya', topic: 'Bhai Beej',
    clips: 10, cameras: 1, remarks: '', events: ['Bhai Beej'], languages: ['Gujarati'],
    city: 'Adalaj', state: 'Gujarat', country: 'India' };
  const existing = { ...base, clips: '10', cameras: '1', source: 'existing' };
  const sched = { ...base, activity: 'Sankul - Bhaio Behno', topic: 'Bhai Beej Satsang', source: 'schedule', key: 7 };
  const [row] = S.mergeReport([existing], [sched]);
  assert.equal(row.source, 'schedule');
  assert.equal(row.existing, existing, 'the Excel entry stays reachable from the purple row');
  assert.deepEqual(S.reportDiff(row, row.existing), ['activity', 'topic']);
  assert.deepEqual(S.reportDiff(row, { ...row.existing, date: '2026-11-12' }), ['day', 'activity', 'topic']);
});

test('keeping the Excel entry copies its values into the schedule session, never its date', () => {
  const existing = { id: 'X', date: '2026-11-11', activity: 'General', topic: 'Bhai Beej', place: 'Vatsalya',
    events: ['Bhai Beej', 'Visit'], languages: ['Gujarati'], city: 'Adalaj', state: 'Gujarat', country: 'India',
    duration: '01:08:40', clips: '10', cameras: '', remarks: 'ok' };
  const keep = S.keepExisting(existing, ['activity', 'topic', 'events', 'duration', 'clips', 'cameras', 'remarks', 'state']);
  assert.deepEqual(keep.blocked, []);
  assert.deepEqual(keep.patch, { activity: 'General', topic: 'Bhai Beej', events: ['Bhai Beej', 'Visit'],
    duration: '1h 8m 40s', clips: 10, cameras: '', remarks: 'ok' });
  assert.notEqual(keep.patch.events, existing.events, 'lists are copied, not shared');
  // State and country follow the city; a date is the operator's to change (it can renumber the schedule).
  assert.deepEqual(S.keepExisting(existing, ['day', 'topic']).blocked, ['day']);
});

test('a new schedule starts past every folder already numbered, not only the saved team numbers', () => {
  const item = { starts: { formal: 3066, informal: 2626 }, sessions: [
    { key: 1, include: true, date: '2026-11-19', type: 'Formal', hint: 'E' },
    { key: 2, include: true, date: '2026-11-20', type: 'Formal', hint: 'M' },
    // Added later with "Add unplanned session", after the last Save .xlsx.
    { key: 3, include: true, date: '2026-11-24', type: 'Formal', hint: 'E' },
    { key: 4, include: true, date: '2026-11-17', type: 'Informal' },
    { key: 5, include: false, date: '2026-11-25', type: 'Informal' },
  ] };
  const used = S.assignNumbers(item.sessions, item.starts);
  const maxFormal = Math.max(...[1, 2, 3].map((k) => used.get(k).folder));
  assert.deepEqual(S.nextStarts({ formal: 3066, informal: 2626 }, [item], []),
    { formal: maxFormal + 1, informal: 2627 });
  // Higher saved numbers win; the report's own DD HD/4K folders count too, other series do not.
  const report = [{ author: 'DD', type: 'Informal', format: 'HD', folder: 2700 },
    { author: 'DD', type: 'Formal', format: 'DV', folder: 9000 }, { author: 'NM', type: 'Formal', format: 'HD', folder: 9100 }];
  assert.deepEqual(S.nextStarts({ formal: 5000 }, [item], report), { formal: 5000, informal: 2701 });
  assert.deepEqual(S.nextStarts(undefined, [], []), {});
  // An entry with no folder number raises nothing (an empty box stays empty).
  assert.deepEqual(S.nextStarts({}, [], [{ author: 'DD', type: 'Formal', format: 'HD', folder: null }]), {});
});

test('the operator\'s corrections are remembered for the next schedule', () => {
  const { sessions } = draft('oct-14-to-nov-5-2026', {});
  const ap = sessions.find((s) => /આપ્તપુત્ર/.test(s.title));
  ap.activity = 'Sankul - Old Aptaputra Bhaio';
  const valsad = sessions.find((s) => /ઓધવ/.test(s.placeText));
  valsad.place = 'Shree Odhav Bhavan, Valsad';
  const memory = S.learn({}, sessions);
  const again = S.draftSessions(S.readRows(fixtures['oct-14-to-nov-5-2026'].rows), memory, {});
  const ap2 = again.find((s) => /આપ્તપુત્ર/.test(s.title));
  assert.equal(ap2.activity, 'Sankul - Old Aptaputra Bhaio');
  assert.ok(ap2.flags.activity, 'a remembered value is still flagged for a look');
  assert.equal(again.find((s) => /ઓધવ/.test(s.placeText)).place, 'Shree Odhav Bhavan, Valsad');
});

test('durations from the drive fill the matching sessions only', () => {
  const { sessions } = draft('aug-15-to-23-2026', {});
  const starts = { formal: 3017, informal: 2595 };
  const res = S.applyScan(sessions, starts, [
    { project: '3017', tag: 'E', number: 1, seconds: 3241.9, clips: 1, cams: 3 },
    { project: '2600', tag: null, number: 2, seconds: 61, clips: 4, cams: 0 },
  ]);
  assert.equal(res.filled, 2);
  const aug16 = sessions.find((s) => s.date === '2026-08-16');
  assert.deepEqual([aug16.duration, aug16.clips, aug16.cameras], ['54m 1s', 1, 3]);
  assert.equal(sessions.find((s) => /Gnanvidhi/.test(s.topic) && s.date === '2026-08-23').duration, '1m 1s');
  assert.equal(S.fmtDuration(5609), '1h 33m 29s');
});

test('one line per session (Word paragraphs, a CSV, a photo with no table)', () => {
  const read = S.readRows([
    ['Pujya Deepakbhai Satsang Schedule 5 to 7 December 2026, Surat'],
    ['5th Dec, Sat  General Satsang  6 - 8:30 PM'],
    ['6th Dec, Sun  Gnanvidhi  4:30 - 8 PM'],
    ['7th Dec, Mon  Break'],
  ]);
  assert.deepEqual(read.entries.map((e) => [e.days[0], e.start, e.title]), [
    ['2026-12-05', '18:00', 'General Satsang'],
    ['2026-12-06', '16:30', 'Gnanvidhi'],
  ]);
  assert.deepEqual(read.skipped.map((s) => s.days[0]), ['2026-12-07']);
});

test('table cells are found from ruled lines, including a merged cell', () => {
  // 300x200 white picture: a 3-column table of two rows whose last column is merged.
  const W = 300, H = 200;
  const data = new Uint8Array(W * H * 4).fill(255);
  const ink = (x, y) => { const i = (y * W + x) * 4; data[i] = data[i + 1] = data[i + 2] = 0; };
  for (const y of [10, 190]) for (let x = 10; x < 290; x++) ink(x, y);
  for (let x = 10; x < 200; x++) ink(x, 100);                   // middle line stops at column 3
  for (const x of [10, 100, 200, 289]) for (let y = 10; y <= 190; y++) ink(x, y);
  const rows = findCells({ width: W, height: H, data, order: 'rgba' });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].length, 3);
  assert.equal(rows[0][2], rows[1][2], 'the merged cell is shared by both rows');
  assert.notEqual(rows[0][1], rows[1][1]);
});

test('a dark filled column is a cell, merged until a black line divides it', () => {
  // 300x260 white picture: a navy date column (x 11-99) beside two light columns,
  // three rows. The first two rows share one navy cell (navy under the row line);
  // a black line in the navy column starts the third row's own navy cell. A navy
  // title band sits across the top.
  const W = 300, H = 260;
  const data = new Uint8Array(W * H * 4).fill(255);
  const paint = (x, y, v) => { const i = (y * W + x) * 4; data[i] = data[i + 1] = data[i + 2] = v; };
  for (let y = 10; y <= 40; y++) for (let x = 10; x < 290; x++) paint(x, y, 53);   // title band
  for (let y = 41; y <= 250; y++) for (let x = 11; x < 100; x++) paint(x, y, 53);  // date column
  for (let x = 30; x < 80; x++) for (let y = 70; y < 80; y++) paint(x, y, 250);    // light lettering
  for (const y of [10, 40, 250]) for (let x = 10; x < 290; x++) paint(x, y, 0);
  for (let x = 100; x < 290; x++) paint(x, 110, 0);                                 // row line, light columns only
  for (let x = 10; x < 290; x++) paint(x, 180, 0);                                  // black line across all
  for (const x of [10, 100, 200, 289]) for (let y = 40; y <= 250; y++) paint(x, y, 0);
  const rows = findCells({ width: W, height: H, data, order: 'rgba' });
  assert.equal(rows.length, 4, 'title band plus three rows');
  assert.ok(rows[0].some((c) => c.dark && c.x1 - c.x0 > 200), 'the title band is one dark cell');
  const date = (r) => rows[r].find((c) => c.dark);
  assert.ok(date(1) && date(2) && date(3), 'every row has its navy date cell');
  assert.equal(date(1), date(2), 'navy under the row line keeps one date cell');
  assert.notEqual(date(2), date(3), 'the black line divides the navy column');
  assert.equal(rows[1].filter((c) => !c.dark).length, 2, 'the two light columns stay cells');
});

const row = (key, over = {}) => ({ key, include: true, type: 'Formal', date: '2026-10-17', start: '21:00',
  author: 'DD', format: 'HD', activity: 'General', place: 'Dadanagar Hall', city: 'Adalaj', duration: '1h 2m 3s',
  topic: 'General Satsang', events: ['Soneri Satsang'], languages: ['Gujarati'], flags: {}, ...over });

test('dates are shown and typed the Indian way, dd/mm/yyyy', () => {
  assert.equal(S.toIndian('2026-10-17'), '17/10/2026');
  assert.equal(S.fromIndian('17/10/2026'), '2026-10-17');
  assert.equal(S.fromIndian('1-2-26'), '2026-02-01');
  assert.equal(S.fromIndian('31/02/2026'), null);
});

test('M before noon, E from noon till next morning; numbered only when a half has several', () => {
  const one = [row(1, { start: '10:00' }), row(2, { start: '15:00' })];
  let n = S.assignNumbers(one, { formal: 3000 });
  assert.deepEqual([1, 2].map((k) => n.get(k).session), ['M', 'E']);
  // A 1:30 AM session belongs to the night before: that day's folder, the next E.
  const late = [row(1, { start: '21:00' }), row(2, { date: '2026-10-18', start: '01:30' })];
  n = S.assignNumbers(late, { formal: 3000 });
  assert.deepEqual([1, 2].map((k) => [n.get(k).folder, n.get(k).session]), [[3000, 'E1'], [3000, 'E2']]);
  assert.equal(S.sheetRows(late, { formal: 3000 })[0][6], '2026-10-17');
});

test('a row gives the folders a structure zip would carry', () => {
  const shibir = [
    row(1, { start: null, hint: 'M', city: 'Bhadran', activity: 'MBA - Bhaio', events: ['Shibir'] }),
    row(2, { start: null, hint: 'E', city: 'Bhadran', activity: 'MBA - Bhaio', events: ['Shibir'] }),
  ];
  const plan = S.folderPlan(shibir, { formal: 3062 });
  assert.equal(plan.get(1).jobName, '3062 Dt-17 Oct 2026');
  assert.equal(plan.get(1).sessionName, '01 Bhadran MBA - Bhaio Shibir General Satsang M. Dt-17-Oct-26');
  assert.equal(plan.get(2).sessionName, '02 Bhadran MBA - Bhaio Shibir General Satsang E. Dt-17-Oct-26');
  assert.equal(plan.get(1).cams, 3);
  // One session alone in its folder carries no number; Informal has no M/E.
  const informal = [row(3, { type: 'Informal', topic: 'Gurupurnima Darshan', events: ['Darshan'] })];
  const p = S.folderPlan(informal, { informal: 2620 }).get(3);
  assert.equal(p.sessionName, 'Adalaj GP Darshan Dt-17-Oct-26');
  assert.equal(p.id, 'DD-I-HD-2620-1');
  assert.equal(p.cams, 1);
});

test('rows Frappe would refuse are caught before saving or backing up', () => {
  const vocab = { activities: ['General'], events: ['Soneri Satsang', 'Darshan'], languages: ['Gujarati'] };
  const hard = (sessions, starts) => {
    const out = {};
    for (const [k, v] of S.check(sessions, starts, vocab)) {
      out[k] = Object.keys(v).filter((f) => v[f].hard);
    }
    return out;
  };
  assert.deepEqual(hard([row(1), row(2, { start: '09:00' })], { formal: 3000 }), {});
  // No folder number yet.
  assert.deepEqual(hard([row(1)], {}), { 1: ['folder'] });
  // A lone evening typed as E1, and an informal session typed as M.
  assert.deepEqual(hard([row(1, { session: 'E1' })], { formal: 3000 }), { 1: ['session'] });
  assert.deepEqual(hard([row(1, { type: 'Informal', session: 'M' })], { informal: 2600 }), { 1: ['session'] });
  // Two rows with the same ID, and one folder on two days.
  assert.deepEqual(hard([row(1, { session: 'E' }), row(2, { session: 'E' })], { formal: 3000 }), { 1: ['session'], 2: ['session'] });
  const twoDays = hard([row(1, { folder: '3000' }), row(2, { folder: '3000', date: '2026-10-18' })], {});
  assert.ok(twoDays[1].includes('folder') && twoDays[2].includes('folder'));
  // An event type not in the master list is a warning, not a block.
  const warn = S.check([row(1, { events: ['Made Up'] })], { formal: 3000 }, vocab).get(1);
  assert.equal(warn.events.hard, false);
});

test('only Frappe\'s required fields are red; the rest are yellow', () => {
  const vocab = { activities: ['General'], events: ['Soneri Satsang'], languages: ['Gujarati'] };
  const got = (over) => S.check([row(1, over)], { formal: 3000 }, vocab).get(1) || {};
  // Optional in Frappe: topic, language, city — yellow.
  const optional = got({ topic: '', languages: [], city: '' });
  assert.deepEqual(Object.keys(optional).sort(), ['city', 'languages', 'topic']);
  assert.ok(Object.values(optional).every((p) => !p.hard));
  // Required: format, author and an event type — red.
  assert.equal(got({ format: '' }).format.hard, true);
  assert.equal(got({ author: '' }).author.hard, true);
  assert.equal(got({ events: [] }).events.hard, true);
  // Duration is required too, but only known after the backup: red, yet it
  // does not stop the backup that fills it in.
  const dur = got({ duration: '' }).duration;
  assert.deepEqual([dur.hard, dur.after], [true, true]);
  assert.equal(got({ duration: 'about an hour' }).duration.after, false);
});

test('the city list gives Geolocation the city record ID; an unknown city leaves it blank', () => {
  const cities = S.parseCities(require('../renderer/schedule-cities'));
  assert.ok(cities.length > 1000);
  const bhadran = S.findCity('Bhadran', cities);
  assert.deepEqual(bhadran, { name: 'Bhadran-Gujarat-India', city: 'Bhadran', state: 'Gujarat', country: 'India' });
  const base = { include: true, type: 'Formal', date: '2026-10-21', author: 'DD', format: 'HD',
    events: ['Shibir'], languages: ['Gujarati'], flags: {}, key: 1, start: '10:00' };
  const rows = S.sheetRows([{ ...base, city: 'Bhadran' }, { ...base, key: 2, start: '21:00', city: 'Nowhere' }],
    { formal: 3053 }, cities);
  assert.equal(S.COLUMNS[15], 'Geolocation');
  assert.deepEqual(rows.map((r) => r[15]), ['', 'Bhadran-Gujarat-India']);   // newest (E) first
  const named = cities.filter((c) => c.city === 'Springfield');
  if (named.length > 1) assert.equal(S.findCity('Springfield', cities), null, 'a shared name needs its ID');
});

test('existing data folds continuation rows and reads Excel dates', () => {
  const recs = S.parseReport([
    ['ID', 'Folder/DVCAM No.', 'Format', 'Session Time/No.', 'Author', 'Satsang Type', 'Full Date',
      'Duration', 'Activity', 'Place Details', 'Topic/Description', 'No of clips', 'No of cameras',
      'Event Type (Event/Category)', 'Language Type (Language)'],
    ['DD-F-HD-3057-M', '3057', 'HD', 'M', 'DD', 'Formal', '46320', '1h 33m 29s', 'MBA - Bhaio',
      'Trimandir, Bhadran', 'Brahmacharya Purvardh Parayan', '2', '0', 'Shibir', 'Gujarati'],
    ['', '', '', '', '', '', '', '', '', '', '', '', '', 'Parayan', 'Hindi'],
    ['NM-F-DV-0329-E2', '329', 'DV', 'E2', 'NM', 'Formal', '', '', '', '', '', '', '', 'General', ''],
  ]);
  assert.equal(recs.length, 2);
  assert.deepEqual([recs[0].date, recs[0].events, recs[0].languages],
    ['2026-10-25', ['Shibir', 'Parayan'], ['Gujarati', 'Hindi']]);
  assert.equal(S.seriesOf(recs[1]), 'NM Formal DV');
});

test('gaps: a missing folder per series, and a missing Informal session', () => {
  const r = (id, folder, session, type = 'Formal', format = 'HD', author = 'DD') =>
    ({ id, folder, session, type, format, author, date: '2026-10-01' });
  const gaps = S.findGaps([
    r('a', 3055, 'E'), r('b', 3057, 'M'), r('c', 3058, 'E'),
    r('d', 3056, 'E', 'Formal', 'DV'),                         // DV counts on its own
    r('e', 2619, '1', 'Informal'), r('f', 2619, '3', 'Informal'), r('g', 2618, '1', 'Informal', 'HD', 'DJM'),
  ]);
  assert.deepEqual(gaps.map((g) => g.text), [
    'DD Formal HD/4K: folder 3056 missing',
    'DD Informal HD/4K: folder 2619 has no session 2',
  ]);
});

test('report filters work like Frappe\'s: text anywhere, exact menus, folder and date ranges', () => {
  const recs = [
    { id: 'A', folder: 3050, type: 'Formal', format: 'HD', date: '2026-10-17', city: 'Adalaj', events: ['Navratri', 'Garba'] },
    { id: 'B', folder: 3052, type: 'Formal', format: '4K', date: '2026-10-19', city: 'Adalaj', events: ['Soneri Satsang'] },
    { id: 'C', folder: 2617, type: 'Informal', format: 'HD', date: '2026-10-18', city: 'Bhadran', events: ['General'] },
  ];
  const ids = (f) => S.filterReport(recs, f).map((x) => x.id);
  assert.deepEqual(ids({ events: 'garba' }), ['A']);
  assert.deepEqual(ids({ format: 'HD', type: 'Formal' }), ['A']);
  assert.deepEqual(ids({ folderFrom: '3051' }), ['B']);
  assert.deepEqual(ids({ dateFrom: '2026-10-18', dateTo: '2026-10-18' }), ['C']);
  assert.deepEqual(ids({ year: '2026', city: 'adal' }), ['A', 'B']);
});

test('Remarks is read from an imported report and written back out', () => {
  const recs = S.parseReport([['Raw Video Id', 'Remarks'], ['DD-F-4K-3049-E', 'with Event Sevarthi MHTs']], []);
  assert.equal(recs[0].remarks, 'with Event Sevarthi MHTs');
  const sheet = S.reportSheet(recs);
  assert.equal(sheet.rows[0][sheet.columns.indexOf('Remarks')], 'with Event Sevarthi MHTs');
});

test('sortByRaw orders by folder number, numberless rows last and stable', () => {
  const rows = [{ k: 'a', folder: '3060' }, { k: 'b' }, { k: 'c', folder: '3057' }, { k: 'd', folder: null },
    { k: 'e', folder: '3060' }];
  const keys = (d) => S.sortByRaw(rows, d).map((r) => r.k).join('');
  assert.equal(keys('asc'), 'caebd');
  assert.equal(keys('desc'), 'aecbd');
  assert.equal(rows[0].k, 'a');
});

test('an informal session folder names its event before the topic', () => {
  const informal = (over) => row(1, { type: 'Informal', date: '2026-11-09', city: 'Adalaj', ...over });
  assert.equal(S.sessionFolderName(informal({ topic: "Pujyashree's Informal Satsang with Sankul", events: ['Diwali'] }), '1', 0),
    "Adalaj Diwali Pujyashree's Informal Satsang with Sankul Dt-09-Nov-26");
  // Left out when General, or already in the topic.
  assert.equal(S.sessionFolderName(informal({ topic: 'New Year Darshan', events: ['General'] }), '1', 0),
    'Adalaj New Year Darshan Dt-09-Nov-26');
  assert.equal(S.sessionFolderName(informal({ topic: 'Diwali Informal Recording', events: ['Diwali'] }), '1', 0),
    'Adalaj Diwali Informal Recording Dt-09-Nov-26');
  // No topic: the event alone names it, as before.
  assert.equal(S.sessionFolderName(informal({ topic: '', events: ['Bhai Beej'] }), '2', 2),
    '02 Adalaj Bhai Beej Dt-09-Nov-26');
});

test('a report entry copies to a new schedule row without its date, folder, duration or clips', () => {
  const rec = { id: 'DD-F-HD-3061-E', folder: 3061, session: 'E', type: 'Formal', author: 'DD', format: 'HD',
    date: '2026-11-10', duration: '2h 9m 33s', clips: '1', cameras: '2', activity: 'Hall', place: 'Dadanagar Hall',
    city: 'Adalaj', topic: 'General Satsang', events: ['Diwali', 'Bhakti'], languages: 'Gujarati, Hindi', remarks: 'Note' };
  const row = S.sessionFromRecord(rec, 9, '2026-11-14');
  assert.equal(row.key, 9);
  assert.equal(row.date, '2026-11-14');
  assert.equal(row.folder, null);
  assert.equal(row.session, null, 'numbered on the schedule');
  assert.equal(row.hint, 'E', 'the evening stays the evening');
  assert.equal(row.duration, '');
  assert.equal(row.clips, '');
  assert.equal(row.camPlan, 2, 'its cameras become the camera folders');
  assert.deepEqual(row.events, ['Diwali', 'Bhakti']);
  assert.deepEqual(row.languages, ['Gujarati', 'Hindi']);
  assert.deepEqual([row.type, row.topic, row.place, row.city, row.remarks],
    ['Formal', 'General Satsang', 'Dadanagar Hall', 'Adalaj', 'Note']);
  assert.ok(row.flags.date, 'the date is flagged to be set');
  assert.equal(S.sessionFromRecord({ ...rec, type: 'Informal', session: '2' }, 1, '2026-11-14').hint, null);
});

test('Gurupurnima, Janma Jayanti and Pranpratishtha are written short in folder names', () => {
  const formal = (over) => row(1, { date: '2026-07-21', city: 'Adalaj', activity: 'General', ...over });
  assert.equal(S.sessionFolderName(formal({ events: ['Gurupurnima'], topic: 'General Satsang' }), 'E', 0),
    'Adalaj GP General Satsang E. Dt-21-Jul-26');
  assert.equal(S.sessionFolderName(formal({ events: ['Janma Jayanti'], topic: 'Janmajayanti Day Darshan' }), 'M', 0),
    'Adalaj JJ Day Darshan M. Dt-21-Jul-26');
  assert.equal(S.sessionFolderName(formal({ events: ['Pranpratishtha'], topic: 'Pran Pratishtha of Simandhar Swami' }), 'M', 0),
    'Adalaj PP of Simandhar Swami M. Dt-21-Jul-26');
  assert.equal(S.sessionFolderName(row(1, { type: 'Informal', date: '2026-07-21', city: 'Adalaj',
    events: ['Gurupurnima'], topic: 'Guru Purnima Day Pujan' }), '1', 0), 'Adalaj GP Day Pujan Dt-21-Jul-26');
  // Other events, and the topic text in the sheet itself, are left as they are.
  assert.equal(S.sessionFolderName(formal({ events: ['Diwali'], topic: 'General Satsang' }), 'E', 0),
    'Adalaj Diwali General Satsang E. Dt-21-Jul-26');
});

test('the four backup columns are read from Frappe, saved in both sheets, and compared only once the schedule fills them', () => {
  const head = ['Raw Video Id', 'Folder', 'Satsang Type', 'Session', 'Full Date', 'Duration', 'Remarks',
    'Vatsalya Bkp Device', 'Amba Video Bkp Device', 'HDD Bkp Device', 'Off-Site Bkp Device'];
  const [rec] = S.parseReport([head, ['DD-F-HD-3040-M', '3040', 'Formal', 'M', '2026-11-10', '01:30:20', '',
    'DD MASTER SSD - 123', 'DD MASTER - 113', 'DD MASTER HDD - 057', '']], []);
  assert.deepEqual([rec.backupVatsalya, rec.backupAmba, rec.backupHdd, rec.backupDr],
    ['DD MASTER SSD - 123', 'DD MASTER - 113', 'DD MASTER HDD - 057', undefined]);

  // Sheets saved by 2.1.3–2.1.4, under the earlier names, still read the same.
  const [old] = S.parseReport([['Raw Video Id', 'Folder', 'Satsang Type', 'Session', 'Full Date',
    'Vatsalya Backup', 'Amba Video Backup', 'HDD Backup', 'Disaster Recovery Backup'],
  ['DD-F-HD-3040-M', '3040', 'Formal', 'M', '2026-11-10', 'V-1', 'A-2', 'H-3', 'D-4']], []);
  assert.deepEqual([old.backupVatsalya, old.backupAmba, old.backupHdd, old.backupDr], ['V-1', 'A-2', 'H-3', 'D-4']);

  // Saved under Frappe's import template names; the app's own order and names are unchanged.
  const frappe = ['Vatsalya Bkp Device', 'Amba Video Bkp Device', 'HDD Bkp Device', 'Off-Site Bkp Device'];
  assert.deepEqual(S.BACKUP_COLUMNS.map(([, h]) => h), ['Vatsalya Backup', 'Amba Video Backup', 'HDD Backup', 'Disaster Recovery Backup']);
  const sheet = S.reportSheet([rec]);
  assert.deepEqual(sheet.columns.slice(-4), frappe);
  assert.deepEqual(sheet.rows[0].slice(-4), ['DD MASTER SSD - 123', 'DD MASTER - 113', 'DD MASTER HDD - 057', '']);
  assert.deepEqual(S.COLUMNS.slice(-4), frappe);

  // A schedule row not archived yet: its empty backup cells are not a difference from Frappe.
  const sched = { ...rec, source: 'schedule', backupVatsalya: '', backupAmba: '', backupHdd: '', backupDr: '' };
  assert.deepEqual(S.reportDiff(sched, rec), []);
  // Typed in at archive time, a different drive is a difference to upload.
  assert.deepEqual(S.reportDiff({ ...sched, backupHdd: 'Sankul-7' }, rec), ['backupHdd']);
  assert.deepEqual(S.reportDiff({ ...sched, backupDr: 'LTO-12' }, rec), ['backupDr']);
});

test('the schedule sheet writes a row\'s backup drives at the end of its first line', () => {
  const s = { key: 1, include: true, type: 'Formal', date: '2026-11-21', session: 'E', folder: 3068, format: 'HD', author: 'DD',
    topic: 'General Satsang', city: 'Anand', events: ['Janma Jayanti'], languages: ['Gujarati', 'Hindi'], flags: {},
    backupVatsalya: 'DD MASTER SSD - 123', backupHdd: 'DD MASTER HDD - 057' };
  const rows = S.sheetRows([s], { formal: 3068 }, []);
  assert.equal(rows[0].length, S.COLUMNS.length);
  assert.deepEqual(rows[0].slice(-4), ['DD MASTER SSD - 123', '', 'DD MASTER HDD - 057', '']);
  assert.ok(rows[1].slice(-4).every((v) => v === ''), 'a continuation line carries only its event/language');
});

test('two poster languages preserve both conflicting times and isolate city headings', () => {
  const a = [['Satsang Schedule 2026, Adalaj'], ['Dwarka Satsang Details'],
    ['13 Dec, Sun', 'Gnan Vidhi', '3:30-7 PM']];
  const b = [['સત્સંગ કાર્યક્રમ 2026, Adalaj'], ['દ્વારકા સત્સંગ કાર્યક્રમ'],
    ['13 Dec, Sun', 'જ્ઞાનવિધિ', '4:30-8 PM']];
  const read = S.readImports([a, b]);
  assert.deepEqual(read.entries.map(e => [e.city, e.start]), [['Dwarka', '15:30'], ['Dwarka', '16:30']]);
  assert.match(read.checks[0], /conflicting.*15:30.*16:30/);
  assert.match(S.readImports([a, a]).checks[0], /duplicate/);
});

test('split poster retains venue, new zonal camp changes it, same-day sessions survive', () => {
  const result = S.readImports([[['Schedule 2026, Adalaj'], ['Rajkot Satsang Details']],
    [['9 Dec', 'Gnan Vidhi', '5:30-9 PM'], ['11 to 13 Dec', 'Dwarka Zonal Shibir'],
      ['Dwarka Satsang Details'], ['13 Dec', 'Gnan Vidhi', '4:30-8 PM']]]);
  assert.deepEqual(result.entries.map(e => e.place), ['Rajkot', 'Dwarka', 'Dwarka']);
  assert.equal(result.entries[1].days.length, 3);
  assert.deepEqual(result.checks, []);
});

test('low contrast dividers keep independent date, event and time cells', () => {
  const width = 480, height = 160;
  const data = Buffer.alloc(width * height * 4, 255);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if ([4, 80, 155].includes(y) || [120, 350].includes(x)) {
      const i = (y * width + x) * 4;
      data.fill(218, i, i + 3);
    }
  }
  const grid = findCells({ width, height, data });
  assert.deepEqual(grid.map(row => row.length), [3, 3]);
  assert.notEqual(grid[0][1], grid[1][1]);
});

test('report pairs count complete event sets, preserve spelling and keep book numbers separate', () => {
  const records = [
    { events: ['Shibir', 'Parayan'], topic: 'Aptavani-2 Parayan' },
    { events: ['Parayan', 'Shibir'], topic: 'Aptavani-2 Parayan' },
    { events: ['Parayan'], topic: 'Aptavani-2 Parayan' },
    { events: ['Parayan'], topic: 'Aptavani-12 Parayan' },
    { events: ['Parayan'], topic: '' },
  ];
  const lookup = S.reportPairs(records.map(r => ({ ...r, date: '2026-02-01', format: 'HD' })));
  assert.equal(lookup(records[0]).count, 2);
  assert.equal(lookup(records[2]).count, 1);
  const review = lookup({ events: ['Parayan'], topic: 'aptavani 2 parayan' });
  assert.equal(review.count, 0);
  assert.deepEqual(review.options.map(p => [p.events, p.topic, p.count]), [
    [['Parayan'], 'Aptavani-2 Parayan', 1],
    [['Shibir', 'Parayan'], 'Aptavani-2 Parayan', 2],
  ]);
  assert.deepEqual(S.reportPairs([])(records[0]), { count: 0, latest: '', options: [] });
});

test('learned report wording stays with its subtitle and book number', () => {
  const draftOne = (title, subtitle, memory) => S.draftSessions({
    entries: [{ title, subtitle, days: ['2026-01-02'], start: '18:00' }],
  }, memory)[0];
  const title = 'Soneri Satsang';
  const row = draftOne(title, 'Questions: Aptavani 2');
  row.topic = 'Aptavani-2 Parayan';
  row.events = ['Soneri Satsang', 'Parayan'];
  const memory = S.learn({}, [row]);
  const same = draftOne(title, row.subtitle, memory);
  assert.equal(same.topic, row.topic);
  assert.deepEqual(same.events, row.events);
  for (const other of ['Questions: Aptavani 12', 'Questions: General', '']) {
    assert.deepEqual(draftOne(title, other, memory).events, ['Soneri Satsang']);
  }
  const book = draftOne('Parayan Aptavani-2', '');
  book.topic = 'My custom topic';
  assert.equal(draftOne('Parayan Aptavani-12', '', S.learn({}, [book])).topic, 'Aptavani-12 Parayan');
  const mixed = S.learn(memory, [row, { ...row, topic: 'Different session' }]);
  assert.equal(draftOne(title, row.subtitle, mixed).topic, 'General Satsang');
});

test('Soneri subtitle can suggest the matching joint event without changing the draft', () => {
  const row = { title: 'Soneri Satsang', subtitle: 'પ્રશ્ન - આપ્તવાણી 2', events: ['Soneri Satsang'], topic: 'General Satsang' };
  const match = S.reportPairs([
    { events: ['Soneri Satsang', 'Parayan'], topic: 'Aptavani-2 Parayan' },
    { events: ['Soneri Satsang'], topic: 'Aptavani-12 Parayan' },
  ].map(r => ({ ...r, date: '2026-02-01', format: '4K' })))(row);
  assert.deepEqual(match.options.map(p => p.topic), ['Aptavani-2 Parayan']);
  assert.equal(row.topic, 'General Satsang');
});

test('schedule history respects recording dates and formats regardless of export order', () => {
  const record = (date, format, topic) => ({ events: ['Shibir'], date, format, topic });
  const old = record('2013-03-01', 'HD', 'Old');
  const latest = record('2026-01-01', '4K', 'Current');
  const history = [latest, ...Array(20).fill(old), record('2017-01-01', 'hd', 'Earlier'),
    record('2013-02-28', 'HD', 'Excluded'), record('2025-02-29', 'HD', 'Invalid'),
    record('2026-12-01', 'DV', 'Tape'), record('', 'HD', 'No date')];
  for (const list of [history, [...history].reverse()]) {
    const lookup = S.reportPairs(list);
    assert.equal(lookup(old).count, 20);
    assert.equal(lookup(latest).latest, latest.date);
    assert.deepEqual(lookup(record('', '', 'Draft')).options.map(p => p.topic), ['Current', 'Earlier', 'Old']);
  }
});

test('Soneri questions prefer the Q&A topic and general wording does not suggest unrelated events', () => {
  const record = (events, topic) => ({ date: '2025-05-01', format: 'HD', events, topic });
  const events = ['Soneri Satsang', 'Parayan'];
  const lookup = S.reportPairs([record(events, 'Aptavani-2 Parayan'), record(events, 'Aptavani-2 Q&A'),
    record(['General'], 'General Satsang')]);
  const row = { events: ['Soneri Satsang'], topic: 'General Satsang', title: 'Soneri Satsang' };
  assert.equal(lookup(row).options.length, 0);
  assert.equal(lookup({ ...row, subtitle: 'Questions: Aptavani 2' }).options[0].topic, 'Aptavani-2 Q&A');
  assert.equal(S.classify({ ...row, subtitle: 'BMHT & LMHT' }).topic, 'with BMHT, LMHT MHTs');
});

test('English book numbers survive title cleanup next to LIVE badges', () => {
  const title = S.cleanTitle('Parayan (Aptavani - 2) [LIVE](n)');
  assert.equal(title, 'Parayan (Aptavani - 2)');
  assert.equal(S.classify({ title }).topic, 'Aptavani-2 Parayan');
});

test('a damaged Soneri question line asks for review even when the topic already exists', () => {
  const row = S.classify({ title: 'સોનેરી સત્સંગ', subtitle: 'અ/બ/1/3/4' });
  assert.match(row.flags.topic, /original image/);
});
