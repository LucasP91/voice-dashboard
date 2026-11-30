import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startFakeCanvas } from './fake-canvas.mjs';
import { ALLOWED_PATHS, canvasConfigFile, createCanvas, dueForClaude, htmlToText, loadCanvasConfig, plannerStatus } from '../bridge/canvas.mjs';
import { CANVAS_TOOLS, claudeArgs, createHandler, makeCanvasReader, touchesPrivate } from '../bridge/claude-bridge.mjs';
import { applyActions, bridgeClient, groupDue, localParse, normalizeCanvas } from '../logic.js';

const BRIDGE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bridge');
const tempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const fake = async (t) => { const c = await startFakeCanvas(); t.after(() => c.close()); return c; };

test('canvas: due work is merged, filtered, paged and never counted twice', async (t) => {
  const c = await fake(t);
  const d = await createCanvas(c).due({ days: 7 });
  assert.deepEqual(d.missing.map((i) => i.title), ['Homework 4: Recursion']); // the dismissed one is left out
  const titles = d.upcoming.map((i) => i.title);
  assert.ok(!titles.includes('Homework 4: Recursion'), 'same assignment number, even if the due times differ slightly');
  assert.ok(titles.includes('Quiz 4: Trusses'), 'second page is read');
  assert.ok(!titles.includes('Class is cancelled') && !titles.includes('A chat with no due date'));
  assert.equal(d.upcoming.find((i) => i.title.startsWith('Homework 5')).status, 'submitted');
  assert.equal(d.upcoming[0].url, `${c.url}/courses/11/assignments/101`);
  assert.deepEqual(d.notes, []);
  // Claude gets local times, not UTC, so 11:59 PM stays on its own day
  assert.match(dueForClaude(d).upcoming.find((i) => i.title === 'Lab 6 report').due, /11:59/);
});

test('canvas: the same missing item in both lists appears once', async () => {
  const due = '2026-11-28T04:59:00Z';
  const canvas = createCanvas({ token: 't', url: 'https://canvas.example', now: () => Date.parse('2026-11-28T12:00:00Z'), fetchImpl: async (url) => new Response(JSON.stringify(url.includes('missing')
    ? [{ id: '1', name: 'HW', course_id: '5', course: { name: 'C' }, due_at: due, html_url: 'https://evil.example/' }]
    : [{ plannable_type: 'assignment', course_id: '5', context_name: 'C', plannable_date: due, plannable: { title: 'HW', due_at: due }, submissions: { missing: true } }])) });
  const d = await canvas.due();
  assert.deepEqual([d.missing.length, d.upcoming.length], [1, 0]);
  assert.equal(d.missing[0].url, '', 'links to other sites are dropped');
});

test('canvas: courses, assignments, details, grades and announcements', async (t) => {
  const c = await fake(t);
  const canvas = createCanvas(c);
  assert.equal(await canvas.whoAmI(), 'Test Student');
  const { courses } = await canvas.courses();
  assert.deepEqual(courses.map((x) => [x.id, x.currentScore]), [['11', 91.5], ['12', null]]);
  assert.equal((await canvas.assignments({ course_id: 11, search: 'x' })).assignments.length, 3);
  const one = await canvas.assignment({ course_id: '11', assignment_id: '101' });
  assert.equal(one.instructions, 'Build a Shape interface & two classes.\n\n- Circle\n- Square');
  const grades = await canvas.recentGrades({});
  assert.deepEqual(grades.grades.map((g) => g.name), ['Graded 1', 'Graded 2']); // newest first; hidden and old ones left out
  assert.deepEqual((await canvas.recentGrades({ course_id: '12' })).grades.map((g) => g.name), ['Graded 2']);
  await assert.rejects(canvas.recentGrades({ course_id: '99' }), /current courses/);
  assert.equal((await canvas.announcements()).announcements[0].text, 'The exam is in AK 116.');
  c.mode.badCourse = true; // one unreadable course is reported, not hidden
  const partial = await canvas.recentGrades({});
  assert.deepEqual(partial.grades.map((g) => g.name), ['Graded 1']);
  assert.match(partial.notes.join(' '), /Couldn’t read ES 2501 Statics/);
  // everything above was a GET to an allowed path, with the token in the header and never in the address
  assert.ok(c.requests.length > 10);
  for (const r of c.requests) {
    assert.equal(r.method, 'GET');
    assert.ok(ALLOWED_PATHS.some((re) => re.test(r.path)), r.path);
    assert.ok(!r.query.toString().includes('fake-token'));
  }
});

test('canvas: ids can’t change the path, and the token never goes to another address', async (t) => {
  const c = await fake(t);
  const canvas = createCanvas(c);
  for (const bad of ['11/../../users/1', '11?x=1', '', undefined, 'self', '11/users']) {
    await assert.rejects(canvas.assignments({ course_id: bad }), /isn’t valid/, String(bad));
  }
  assert.equal(c.requests.length, 0);

  const other = await startFakeCanvas();
  t.after(() => other.close());
  c.mode.redirect = `${other.url}/api/v1/users/self`;
  await assert.rejects(canvas.whoAmI(), /Couldn’t reach Canvas/);
  assert.equal(other.requests.length, 0, 'redirects are not followed');

  // a "next page" link to another site, or to a path that isn't allowed, is refused
  for (const next of ['https://evil.example/api/v1/planner/items', 'https://canvas.example/api/v1/conversations']) {
    const calls = [];
    const tricked = createCanvas({ token: 't', url: 'https://canvas.example', fetchImpl: async (u) => { calls.push(u); return new Response('[]', { headers: { link: `<${next}>; rel="next"` } }); } });
    await assert.rejects(tricked.courses(), /isn’t allowed/);
    assert.equal(calls.length, 1);
  }
  assert.throws(() => createCanvas({ token: 't', url: 'http://canvas.example' }), /https/);
  for (const p of ['/api/v1/conversations', '/api/v1/courses/11/users', '/api/v1/courses/11/assignments/1/submissions', '/api/v1/users/8']) {
    assert.ok(!ALLOWED_PATHS.some((re) => re.test(p)), p);
  }
});

test('canvas: errors are clear, lists that are too long say so', async (t) => {
  const c = await fake(t);
  await assert.rejects(createCanvas({ ...c, token: 'wrong' }).whoAmI(), /expired, or not be activated/);
  for (const [status, message] of [[403, /doesn’t allow/], [404, /couldn’t find/], [429, /busy/], [500, /problem \(500\)/]]) {
    c.mode.fail = status;
    await assert.rejects(createCanvas(c).whoAmI(), message);
  }
  let pages = 0;
  const endless = createCanvas({ token: 't', url: 'https://canvas.example', fetchImpl: async (u) => { pages++; return new Response('[]', { headers: { link: `<${u}>; rel="next"` } }); } });
  assert.match((await endless.courses()).notes[0], /incomplete/);
  assert.equal(pages, 5);
});

test('canvas: status words and HTML clean-up', () => {
  const s = (submissions, planner_override) => plannerStatus({ submissions, planner_override });
  assert.deepEqual([s(false), s({ submitted: true }), s({ submitted: true, late: true }), s({ graded: true, missing: true }), s({ excused: true }), s(false, { marked_complete: true }), s({ submitted: true, redo_request: true })],
    ['todo', 'submitted', 'late', 'missing', 'excused', 'done', 'redo']);
  assert.equal(htmlToText('a&#39;b &#x41; &lt;i&gt; &unknown; &#99999999;'), "a'b A <i> &unknown;");
});

test('canvas tools: Claude Code gets six read-only tools, and the token stays out of everything it sees', async (t) => {
  const c = await fake(t);
  const dir = tempDir(t);
  fs.writeFileSync(canvasConfigFile(dir), JSON.stringify({ token: c.token }));
  const child = spawn(process.execPath, [path.join(BRIDGE, 'canvas-mcp.mjs')], { env: { ...process.env, BRIDGE_DIR: dir, CANVAS_URL: c.url } });
  t.after(() => child.kill());
  const waiting = new Map();
  let output = '';
  readline.createInterface({ input: child.stdout }).on('line', (l) => { output += l; const m = JSON.parse(l); waiting.get(m.id)?.(m.result || m.error); });
  let n = 0;
  const rpc = (method, params) => new Promise((resolve) => { const id = ++n; waiting.set(id, resolve); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
  assert.equal((await rpc('initialize', {})).serverInfo.name, 'canvas-readonly');
  const { tools } = await rpc('tools/list');
  assert.deepEqual(tools.map((x) => `mcp__canvas_readonly__${x.name}`), CANVAS_TOOLS);
  const due = await rpc('tools/call', { name: 'due', arguments: { days: 7 } });
  assert.match(due.content[0].text, /Lab 6 report/);
  assert.equal((await rpc('tools/call', { name: 'constructor', arguments: {} })).isError, true);
  assert.equal((await rpc('tools/call', { name: 'assignments', arguments: { course_id: '../x' } })).isError, true);
  assert.ok(!output.includes(c.token));
});

test('bridge: Canvas tools are added only when asked, and never in "web"', () => {
  const val = (args, flag) => args[args.indexOf(flag) + 1];
  for (const access of ['ask', 'read']) {
    const on = claudeArgs({ model: 'm', promptFile: 'p', mcpFile: 'm.json', access, canvas: true });
    assert.equal(val(on, '--mcp-config'), 'm.json');
    for (const tool of CANVAS_TOOLS) assert.ok(val(on, '--allowedTools').split(',').includes(tool));
    assert.ok(!val(claudeArgs({ model: 'm', promptFile: 'p', mcpFile: 'm.json', access }), '--allowedTools').includes('canvas_readonly'));
  }
  assert.ok(!claudeArgs({ model: 'm', promptFile: 'p', mcpFile: 'm.json', access: 'web', canvas: true }).join(' ').includes('canvas_readonly'));
});

test('bridge: the private folder is refused however it is written', (t) => {
  const root = tempDir(t);
  const secret = path.join(root, '.voice-dashboard-bridge');
  fs.mkdirSync(path.join(secret, 'work'), { recursive: true });
  fs.mkdirSync(path.join(root, 'docs'));
  fs.writeFileSync(path.join(secret, 'canvas.json'), '{}');
  const hit = (tool, input) => touchesPrivate(tool, input, secret);
  const file = path.join(secret, 'canvas.json');
  for (const p of [file, file.replace(/\\/g, '/'), path.join(root, 'docs', '..', '.voice-dashboard-bridge', 'config.json'), '../canvas.json', secret]) {
    for (const tool of ['Read', 'Write', 'Edit']) assert.ok(hit(tool, { file_path: p }), `${tool} ${p}`);
  }
  if (process.platform === 'win32') {
    assert.ok(hit('Read', { file_path: file.toUpperCase() }));
    assert.ok(hit('Read', { file_path: file.replace(/^([A-Z]):/i, (m, d) => `/${d.toLowerCase()}`).replace(/\\/g, '/') }));
    fs.symlinkSync(secret, path.join(root, 'docs', 'link'), 'junction');
    assert.ok(hit('Read', { file_path: path.join(root, 'docs', 'link', 'canvas.json') }), 'through a link');
  }
  assert.ok(hit('Read', { file_path: '\\\\localhost\\C$\\x' }));
  // searching from a folder above it would look inside it
  assert.ok(hit('Grep', { pattern: 'token', path: root }));
  assert.ok(hit('Grep', { pattern: 'token', path: '..' }));
  assert.ok(hit('Glob', { pattern: `${root.replace(/\\/g, '/')}/**/*.json` }));
  assert.ok(hit('Glob', { pattern: '../*.json' }));
  // other places are still up to the user
  assert.ok(!hit('Read', { file_path: path.join(root, 'docs', 'a.txt') }));
  assert.ok(!hit('Grep', { pattern: 'x', path: path.join(root, 'docs') }));
  assert.ok(!hit('Read', { file_path: path.join(root, '.voice-dashboard-bridge-notes', 'a.txt') }));
  assert.ok(!hit('mcp__claude_ai_Gmail__send_message', { to: ['a@b.c'], body: secret }));
});

async function withBridge(t, opts) {
  const server = http.createServer(createHandler({ token: 'tok', runClaude: async () => 'x', ...opts }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

test('bridge: private-folder and too-long requests are refused without showing an Allow box', async (t) => {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, 'work'));
  let base;
  const answers = [];
  const runClaude = async (prompt, job) => {
    for (const [tool, input] of [['Read', { file_path: path.join(dir, 'canvas.json') }], ['Write', { file_path: path.join(os.tmpdir(), 'a.txt'), content: 'x'.repeat(30_000) }]]) {
      const r = await fetch(`${base}/internal/approval`, { method: 'POST', body: JSON.stringify({ secret: 's', job, tool, input }) });
      answers.push(await r.json());
    }
    return 'done';
  };
  base = await withBridge(t, { runClaude, internalSecret: 's', privateDir: dir, approvalTimeoutMs: 60_000 });
  const r = await fetch(`${base}/ask`, { method: 'POST', body: JSON.stringify({ token: 'tok', op: 'ask', text: 'hi' }) });
  assert.equal((await r.json()).answer, 'done'); // straight away: nothing waited for a tap
  assert.deepEqual(answers.map((a) => a.allow), [false, false]);
  assert.match(answers[0].message, /private folder/);
  assert.match(answers[1].message, /too long/);
});

test('bridge + dashboard: the Due soon card gets its data, and only with the bridge token', async (t) => {
  const c = await fake(t);
  const dir = tempDir(t);
  const file = canvasConfigFile(dir);
  const base = await withBridge(t, { readCanvas: makeCanvasReader({ file, create: ({ token }) => createCanvas({ token, url: c.url }) }) });
  const client = bridgeClient({ url: base, token: 'tok' });
  assert.equal((await client.canvas()).configured, false);
  assert.equal(loadCanvasConfig(file), null);
  fs.writeFileSync(file, JSON.stringify({ token: c.token })); // picked up without a restart
  const data = await client.canvas();
  assert.equal(data.configured, true);
  assert.equal(data.missing[0].title, 'Homework 4: Recursion');
  const count = c.requests.length;
  await Promise.all([client.canvas(), client.canvas()]);
  assert.equal(c.requests.length, count, 'recent results are reused');
  fs.writeFileSync(file, JSON.stringify({ token: 'expired' }));
  await assert.rejects(client.canvas(), /expired, or not be activated/);
  await assert.rejects(bridgeClient({ url: base, token: 'wrong' }).canvas(), /rejected the token/);
  const old = bridgeClient({ url: base, token: 't', fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({ error: 'Bad request' }) }) });
  await assert.rejects(old.canvas(), /Restart the bridge/);
});

test('dashboard: Due soon groups by day, with missing work first', () => {
  const now = new Date(2026, 10, 30, 15, 0);
  const due = (day, h = 23, m = 59) => new Date(2026, 10, day, h, m).toISOString();
  const data = normalizeCanvas({ configured: true,
    missing: [{ title: 'Old', due: due(28), status: 'missing', url: 'javascript:alert(1)' }],
    upcoming: [
      { title: 'Later', due: due(32), status: 'todo' }, { title: 'Tonight', due: due(30), status: 'todo', url: 'https://canvas.wpi.edu/x' },
      { title: 'Noon', due: due(30, 12, 0), status: 'submitted' }, { title: 'Tomorrow one', due: due(31), status: 'weird' },
      { title: 'Missed today', due: due(30, 9, 0), status: 'missing' }, { title: 'Bad date', due: 'soon' },
    ] });
  assert.equal(data.missing[0].url, '', 'only https links');
  assert.equal(data.upcoming.find((i) => i.title === 'Tomorrow one').status, 'todo');
  const groups = groupDue(data, now);
  assert.deepEqual(groups.map((g) => g.items.map((i) => i.title)), [['Old', 'Missed today'], ['Noon', 'Tonight'], ['Tomorrow one'], ['Later']]);
  assert.deepEqual(groups.slice(0, 3).map((g) => g.label), ['Missing', 'Today', 'Tomorrow']);
  assert.deepEqual(groupDue(normalizeCanvas({ configured: true }), now), []);
});

test('dashboard: "show my assignments" adds one Due soon card', () => {
  for (const said of ['Show my assignments', 'add canvas', 'Add the due soon card.']) {
    assert.deepEqual(localParse(said, []).actions, [{ op: 'add', widget: { type: 'canvas' } }], said);
  }
  assert.equal(localParse('add homework to my to-do list', []).actions[0].op, 'todo_add');
  assert.equal(localParse('Claude, show my assignments', []).actions[0].op, 'claude_ask');
  const add = { op: 'add', widget: { type: 'canvas' } };
  const w = applyActions([], [add, add]);
  assert.deepEqual(w.map((x) => [x.type, x.title]), [['canvas', 'Due soon']]);
  assert.equal(localParse('remove due soon', w).actions[0].op, 'remove');
});
