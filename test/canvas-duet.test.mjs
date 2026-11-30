// Runs the real apps-script/CanvasForDuet.gs against pretend Google services and a pretend Canvas.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const SOURCE = fs.readFileSync(new URL('../apps-script/CanvasForDuet.gs', import.meta.url), 'utf8');
const HOUR = 3_600_000;
const iso = (hours) => new Date(Date.now() + hours * HOUR).toISOString();

function load({ token = 'canvas-token', tabs = ['Sheet1'], override = () => null } = {}) {
  const sheets = new Map(tabs.map((n) => [n, []]));
  const order = [...tabs];
  const props = new Map(token ? [['CANVAS_TOKEN', token]] : []);
  const triggers = [];
  const calls = [];
  const logs = [];
  const sheetApi = (name) => ({
    clearContents: () => { sheets.get(name).length = 0; },
    setFrozenRows() {},
    getRange: (r, c, rows, cols) => ({
      setValues(values) {
        assert.equal(values.length, rows);
        for (const row of values) assert.equal(row.length, cols, `row width in ${name}`); // Google rejects uneven rows
        sheets.set(name, Array.from(values, (row) => [...row])); // plain arrays, so deepEqual can compare them
      },
    }),
  });
  const ss = {
    getSheetByName: (n) => (sheets.has(n) ? sheetApi(n) : null),
    getSheets: () => order.map(sheetApi),
    insertSheet: (n, at = 0) => { sheets.set(n, []); order.splice(at, 0, n); return sheetApi(n); },
  };
  const due = iso(-30);
  const replies = {
    '/api/v1/courses': [
      { id: '11', name: 'CS 2102', course_code: 'CS2102', term: { name: 'B Term' }, enrollments: [{ type: 'student', computed_current_score: 91.5 }] },
      { id: '12', name: 'ES 2501' }, { id: '13', name: 'Closed', access_restricted_by_date: true }],
    '/api/v1/planner/items': [
      { plannable_type: 'assignment', course_id: '11', context_name: 'CS 2102', plannable: { title: '=IMPORTXML("https://evil.example","//a")', due_at: iso(30), points_possible: 10 }, submissions: { submitted: false }, html_url: '/courses/11/assignments/102' },
      { plannable_type: 'assignment', course_id: '11', context_name: 'CS 2102', plannable: { title: 'Old homework', due_at: iso(-29.9) }, submissions: { missing: true }, html_url: '/courses/11/assignments/104' },
      { plannable_type: 'assignment', course_id: '11', plannable: { title: 'Submitted long ago', due_at: iso(-60) }, submissions: { submitted: true }, html_url: '/courses/11/assignments/90' },
      { plannable_type: 'announcement', plannable: { title: 'Not work' }, plannable_date: iso(5) }],
    '/api/v1/users/self/missing_submissions': [
      { name: 'Old homework', course_id: '11', course: { name: 'CS 2102' }, due_at: due, html_url: 'https://canvas.wpi.edu/courses/11/assignments/104' },
      { name: 'No date', course_id: '11', html_url: 'https://evil.example/x' },
      { name: 'Dismissed', course_id: '11', planner_override: { dismissed: true } }],
    '/api/v1/courses/11/assignments': [
      { name: 'Lab 5', points_possible: 100, submission: { score: 0, grade: '0', graded_at: iso(-5) } },
      { name: 'Hidden', submission: { score: null, grade: null, graded_at: iso(-5) } },
      { name: 'Ancient', submission: { score: 5, graded_at: iso(-24 * 90) } }],
    '/api/v1/courses/12/assignments': [],
    '/api/v1/announcements': [{ title: '+1 bonus', message: '<p>Room <b>AK 116</b> &amp; more</p>', posted_at: iso(-2), context_code: 'course_11' }],
  };
  const context = {
    console,
    SpreadsheetApp: { getActiveSpreadsheet: () => ss },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props.get(k) ?? null, setProperty: (k, v) => props.set(k, String(v)), deleteProperty: (k) => props.delete(k) }) },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    Logger: { log: (m) => logs.push(String(m)) },
    ScriptApp: {
      getProjectTriggers: () => [...triggers],
      deleteTrigger: (t) => triggers.splice(triggers.indexOf(t), 1),
      newTrigger: (fn) => ({ timeBased: () => ({ everyHours: (h) => ({ create: () => triggers.push({ getHandlerFunction: () => fn, hours: h }) }) }) }),
    },
    Utilities: {
      formatDate(d, zone, format) {
        const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: 'numeric', minute: '2-digit', hour12: true }).formatToParts(new Date(d.getTime())).map((x) => [x.type, x.value]));
        const day = `${p.year}-${p.month}-${p.day}`;
        return format === 'yyyy-MM-dd' ? day : `${day} ${p.weekday} ${p.hour}:${p.minute} ${p.dayPeriod}`;
      },
    },
    UrlFetchApp: {
      fetch(url, opts) {
        calls.push({ url, opts });
        const { pathname } = new URL(url);
        const special = override(url, pathname);
        if (special === 'throw') throw new Error(`Address unavailable ${opts.headers.Authorization}`);
        const { code = 200, body = replies[pathname], headers = {} } = special || {};
        return { getResponseCode: () => code, getContentText: () => (typeof body === 'string' ? body : JSON.stringify(body)), getHeaders: () => headers };
      },
    },
  };
  vm.createContext(context);
  vm.runInContext(SOURCE, context);
  return { run: (fn) => context[fn](), context, sheets, order, props, triggers, calls, logs, tab: (n) => sheets.get(n), status: () => Object.fromEntries(sheets.get('Canvas status')) };
}
const everything = (s) => JSON.stringify([[...s.sheets], s.logs]);

test('Canvas for Duet: fills the tabs, reads only, and runs hourly exactly once', () => {
  const s = load();
  s.run('setupCanvas');
  s.run('setupCanvas');
  assert.deepEqual(s.triggers.map((t) => [t.getHandlerFunction(), t.hours]), [['refreshCanvas', 1]]);
  assert.equal(s.order[0], 'Sheet1');

  const due = s.tab('Canvas due').slice(1);
  assert.deepEqual(due.map((r) => [r[0], r[3]]), [
    ["'MISSING", "'No date"], ["'MISSING", "'Old homework"], // once, although Canvas lists it twice
    ["'Not submitted", '\'=IMPORTXML("https://evil.example","//a")'],
  ]);
  assert.equal(due[0][1], "'No due date");
  assert.equal(due[0][5], '', 'links to other sites are dropped');
  assert.equal(due[2][5], "'https://canvas.wpi.edu/courses/11/assignments/102");
  assert.deepEqual(s.tab('Canvas courses')[1], ["'CS 2102", "'CS2102", "'B Term", 91.5, "'Not shown"]);
  assert.equal(s.tab('Canvas courses').length, 3);
  assert.deepEqual(s.tab('Canvas grades').slice(1).map((r) => r.slice(2)), [["'Lab 5", 0, 100, "'0"]]); // a zero still counts
  assert.deepEqual(s.tab('Canvas announcements')[1].slice(2), ["'+1 bonus", "'Room AK 116 & more"]);
  assert.equal(s.status()["'Result"], "'OK");

  for (const { url, opts } of s.calls) {
    assert.ok(url.startsWith('https://canvas.wpi.edu/api/v1/'));
    assert.equal(opts.method, 'get');
    assert.equal(opts.followRedirects, false);
    assert.ok(!url.includes('canvas-token'));
  }
  assert.ok(!everything(s).includes('canvas-token'), 'the token is never written or logged');
});

test('Canvas for Duet: every piece of text is protected from becoming a formula', () => {
  const s = load();
  s.run('setupCanvas');
  for (const [name, rows] of s.sheets) for (const row of rows) for (const cell of row) {
    assert.ok(typeof cell === 'number' || cell === '' || cell.startsWith("'"), `${name}: ${cell}`);
  }
});

test('Canvas for Duet: failures keep the old rows, say so, and never reveal the token', () => {
  let fail = null;
  const s = load({ override: (url, p) => (p === '/api/v1/users/self/missing_submissions' ? fail : null) });
  s.run('setupCanvas');
  const before = JSON.stringify(s.tab('Canvas due'));
  const success = s.status()["'Last successful update (Eastern time)"];
  for (const [reply, message] of [[{ code: 401, body: '{}' }, /expired/], [{ code: 302, body: '' }, /problem \(302\)/], [{ code: 403, body: 'Rate Limit Exceeded' }, /busy/], [{ body: '<html>' }, /unexpected/], ['throw', /Couldn't reach/]]) {
    fail = reply;
    assert.throws(() => s.run('refreshCanvas'), (e) => message.test(e.message) && !e.message.includes('canvas-token'));
    assert.match(s.status()["'Result"], /PROBLEM/);
    assert.match(s.status()["'Notes"], message);
    assert.equal(s.status()["'Last successful update (Eastern time)"], success);
    assert.equal(JSON.stringify(s.tab('Canvas due')), before);
  }
  assert.ok(!everything(s).includes('canvas-token'));
});

test('Canvas for Duet: gaps and cut-off lists are reported', () => {
  const s = load({ override: (url, p) => {
    if (p === '/api/v1/courses/12/assignments') return { code: 403, body: '{}' };
    if (p === '/api/v1/announcements') return { body: [], headers: { Link: `<${url}>; rel="next"` } };
    return null;
  } });
  s.run('setupCanvas');
  assert.match(s.status()["'Notes"], /Couldn't read grades for ES 2501/);
  assert.match(s.status()["'Notes"], /more announcements than could be read/);
  assert.equal(s.calls.filter((c) => c.url.includes('announcements')).length, 5);
});

test('Canvas for Duet: other sites, look-alikes and other paths are refused before anything is sent', () => {
  const s = load();
  for (const url of ['https://evil.example/api/v1/courses', 'https://canvas.wpi.edu.evil.example/api/v1/courses', 'https://canvas.wpi.edu@evil.example/api/v1/courses',
    'http://canvas.wpi.edu/api/v1/courses', 'https://canvas.wpi.edu/api/v1/conversations', 'https://canvas.wpi.edu/api/v1/courses/11/users',
    'https://canvas.wpi.edu/api/v1/courses/11/assignments/../users', 'https://canvas.wpi.edu/api/v1/courses#x']) {
    assert.throws(() => s.context.get_(url), /isn't allowed/, url);
  }
  assert.equal(s.calls.length, 0);
  const tricked = load({ override: (url, p) => (p === '/api/v1/courses' ? { body: [], headers: { Link: '<https://evil.example/api/v1/courses>; rel="next"' } } : null) });
  assert.throws(() => tricked.run('setupCanvas'), /isn't allowed/);
  assert.equal(tricked.calls.length, 1);
  assert.equal(tricked.triggers.length, 0, 'no hourly run until setup works');
});

test('Canvas for Duet: refuses the to-do sheet or a missing token, and disconnects cleanly', () => {
  const todo = load({ tabs: ['Sheet1', 'Questions'] });
  assert.throws(() => todo.run('setupCanvas'), /to-do sheet/);
  assert.deepEqual([todo.calls.length, todo.order.length], [0, 2]);
  assert.throws(() => load({ token: '' }).run('setupCanvas'), /Add CANVAS_TOKEN/);

  const s = load();
  s.run('setupCanvas');
  s.run('disconnectCanvas');
  assert.deepEqual([s.triggers.length, s.props.size, s.tab('Canvas grades').length], [0, 0, 0]);
  assert.equal(s.status()["'Result"], "'DISCONNECTED");
});
