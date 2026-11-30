// A pretend Canvas for tests and local preview. Records every request, so tests can check only allowed GETs are made.
//   node test/fake-canvas.mjs   -> http://127.0.0.1:5199, token "fake-token"
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const HOUR = 3_600_000;

export async function startFakeCanvas({ port = 0, token = 'fake-token' } = {}) {
  const requests = [];
  const mode = { fail: 0, redirect: '', badCourse: false };
  let base = '';
  const at = (hours) => new Date(Date.now() + hours * HOUR).toISOString();
  const endOfDay = (days) => { const d = new Date(); d.setDate(d.getDate() + days); d.setHours(23, 59, 0, 0); return d.toISOString(); };
  const item = (type, id, title, due, submissions, extra = {}) => ({
    context_name: 'CS 2102 Object-Oriented Design', course_id: '11', plannable_type: type, plannable_id: id, plannable_date: due,
    plannable: { id, title, due_at: due, points_possible: 100 }, submissions, html_url: `/courses/11/assignments/${id}`, ...extra,
  });

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, base);
    requests.push({ method: req.method, path: u.pathname, query: u.searchParams, auth: req.headers.authorization });
    const send = (status, data, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(data)); };
    if (mode.redirect) { res.writeHead(302, { location: mode.redirect }); return res.end(); }
    if (mode.fail) return send(mode.fail, { errors: [{ message: 'nope' }] });
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { errors: [{ message: 'Invalid access token.' }] });

    const p = u.pathname;
    if (p === '/api/v1/users/self') return send(200, { id: '7', name: 'Test Student' });
    if (p === '/api/v1/courses') {
      return send(200, [
        { id: '11', name: 'CS 2102 Object-Oriented Design', course_code: 'CS2102', term: { name: 'B Term' }, enrollments: [{ type: 'student', computed_current_score: 91.5, computed_current_grade: null }] },
        { id: '12', name: 'ES 2501 Statics', course_code: 'ES2501', term: { name: 'B Term' }, enrollments: [{ type: 'student' }] },
        { id: '13', access_restricted_by_date: true },
      ]);
    }
    if (p === '/api/v1/planner/items') {
      if (u.searchParams.get('page') === '2') {
        return send(200, [item('quiz', '103', 'Quiz 4: Trusses', endOfDay(2), { submitted: false }, { course_id: '12', context_name: 'ES 2501 Statics' })]);
      }
      return send(200, [
        item('assignment', '101', 'Homework 5: Interfaces', endOfDay(0), { submitted: true, graded: false }),
        item('assignment', '102', 'Lab 6 report', endOfDay(1), { submitted: false }),
        item('assignment', '104', 'Homework 4: Recursion', at(-30), { submitted: false, missing: true }), // also in missing_submissions
        item('announcement', '900', 'Class is cancelled', at(5), false),
        item('discussion_topic', '901', 'A chat with no due date', '', false, { plannable: { title: 'A chat with no due date' } }),
      ], { link: `<${base}/api/v1/planner/items?page=2>; rel="next"` });
    }
    if (p === '/api/v1/users/self/missing_submissions') {
      const due = at(-30.1); // not exactly what the planner says
      return send(200, [
        { id: '104', name: 'Homework 4: Recursion', course_id: '11', course: { name: 'CS 2102 Object-Oriented Design' }, due_at: due, html_url: `${base}/courses/11/assignments/104` },
        { id: '105', name: 'Dismissed one', course_id: '11', due_at: due, planner_override: { dismissed: true }, html_url: 'https://evil.example/x' },
      ]);
    }
    if (p === '/api/v1/announcements') {
      return send(200, [{ title: 'Exam room', message: '<p>The exam is in <b>AK 116</b>.</p>', posted_at: at(-5), context_code: 'course_11' }]);
    }
    if (p === '/api/v1/courses/12/assignments' && mode.badCourse) return send(403, { status: 'unauthorized' });
    if (/^\/api\/v1\/courses\/1[12]\/assignments$/.test(p)) {
      const n = p.includes('/11/') ? '1' : '2';
      return send(200, [
        { id: `${n}01`, name: `Graded ${n}`, points_possible: 100, due_at: at(-72), submission: { score: 90 + Number(n), grade: '9', graded_at: at(-10 * Number(n)), submitted_at: at(-80) } },
        { id: `${n}02`, name: 'Hidden score', submission: { score: null, grade: null, graded_at: at(-1) } },
        { id: `${n}03`, name: 'Graded long ago', submission: { score: 50, grade: '50', graded_at: at(-24 * 300) } },
      ]);
    }
    if (p === '/api/v1/courses/11/assignments/101') {
      return send(200, { id: '101', name: 'Homework 5: Interfaces', due_at: endOfDay(0), points_possible: 100, submission_types: ['online_upload'],
        description: '<p>Build a <em>Shape</em> interface &amp; two classes.</p><ul><li>Circle</li><li>Square</li></ul><script>bad()</script>', html_url: `${base}/courses/11/assignments/101` });
    }
    return send(404, { errors: [{ message: 'not found' }] });
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  return { url: base, token, requests, mode, close: () => { server.closeAllConnections?.(); return new Promise((r) => server.close(r)); } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const c = await startFakeCanvas({ port: Number(process.env.PORT) || 5199 });
  console.log(`Fake Canvas: ${c.url}   token: ${c.token}`);
}
