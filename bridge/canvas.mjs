// Read-only Canvas client for the bridge.
//
// A Canvas token can usually do anything your account can, so the limits are enforced here, in code:
//   - GET requests only, and only to the paths in ALLOWED_PATHS (your courses, assignments, due dates, grades and
//     announcements; no classmates, no inbox, nothing that submits or posts);
//   - only to one Canvas address, and redirects are refused, so the token is never sent anywhere else.
// The token is read from a private file on this computer (see set-canvas-token.mjs) and never leaves it except to Canvas.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_CANVAS_URL = 'https://canvas.wpi.edu';
export const ALLOWED_PATHS = [
  /^\/api\/v1\/users\/self$/,
  /^\/api\/v1\/users\/self\/missing_submissions$/,
  /^\/api\/v1\/planner\/items$/,
  /^\/api\/v1\/announcements$/,
  /^\/api\/v1\/courses$/,
  /^\/api\/v1\/courses\/\d+\/assignments(?:\/\d+)?$/,
];
const MAX_PAGES = 5;
const TIMEOUT_MS = 20_000;
const DAY = 86_400_000;

export class CanvasError extends Error {}

export const canvasConfigFile = (dir = process.env.BRIDGE_DIR || path.join(os.homedir(), '.voice-dashboard-bridge')) => path.join(dir, 'canvas.json');

/** { token } from the private file, or null if Canvas isn't set up. */
export function loadCanvasConfig(file = canvasConfigFile()) {
  try {
    const token = JSON.parse(fs.readFileSync(file, 'utf8')).token;
    return typeof token === 'string' && token.trim() ? { token: token.trim() } : null;
  } catch { return null; }
}

const int = (v, fallback, lo, hi) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && v !== null && v !== '' && v !== undefined ? Math.min(hi, Math.max(lo, n)) : fallback;
};
const id = (v, what) => {
  if (!/^\d{1,20}$/.test(String(v ?? ''))) throw new CanvasError(`That ${what} id isn’t valid.`);
  return String(v);
};
const local = (iso) => (iso && !Number.isNaN(Date.parse(iso))
  ? new Date(iso).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : null);

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
/** Canvas descriptions are HTML; this gives plain text. */
export function htmlToText(html, max = 6000) {
  const text = String(html || '')
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<br\s*\/?>|<\/(?:p|div|h[1-6]|tr|ul|ol)>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (m, dec, hex, name) => {
      if (name) return ENTITIES[name.toLowerCase()] ?? m;
      const code = dec ? Number(dec) : parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/[ \t ]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** One word for where an item stands, from the planner's "submissions" flags. */
export function plannerStatus(item) {
  const s = item.submissions || {};
  if (s.excused) return 'excused';
  if (s.redo_request) return 'redo';
  if (s.missing && !s.submitted) return 'missing';
  if (s.graded) return 'graded';
  if (s.submitted) return s.late ? 'late' : 'submitted';
  if (item.planner_override?.marked_complete) return 'done';
  return 'todo';
}

const PLANNED = new Set(['assignment', 'quiz', 'discussion_topic', 'sub_assignment', 'wiki_page']);

export function createCanvas({ token, url = process.env.CANVAS_URL || DEFAULT_CANVAS_URL, fetchImpl = (...a) => fetch(...a), now = () => Date.now() }) {
  const base = new URL(url);
  const loopback = base.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(base.hostname); // tests
  if (base.protocol !== 'https:' && !loopback) throw new CanvasError('The Canvas address must start with https://');
  if (!token) throw new CanvasError('Canvas isn’t set up on the computer.');

  /** The only place that talks to Canvas. */
  async function request(target) {
    const u = new URL(target, base.origin);
    if (u.origin !== base.origin || !ALLOWED_PATHS.some((re) => re.test(u.pathname))) throw new CanvasError('That Canvas request isn’t allowed.');
    let res;
    try {
      res = await fetchImpl(u.href, {
        method: 'GET',
        redirect: 'error',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json+canvas-string-ids' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new CanvasError('Couldn’t reach Canvas.');
    }
    if (res.status === 401) throw new CanvasError('Canvas didn’t accept the token. It may have expired, or not be activated yet.');
    if (res.status === 429) throw new CanvasError('Canvas is busy. Try again in a minute.');
    if (res.status === 403) {
      const body = await res.text().catch(() => '');
      throw new CanvasError(/rate limit/i.test(body) ? 'Canvas is busy. Try again in a minute.' : 'Canvas doesn’t allow access to that.');
    }
    if (res.status === 404) throw new CanvasError('Canvas couldn’t find that.');
    if (!res.ok) throw new CanvasError(`Canvas had a problem (${res.status}).`);
    try { return { data: await res.json(), link: res.headers.get('link') || '' }; } catch { throw new CanvasError('Canvas sent something unexpected.'); }
  }

  function withParams(pathname, params = {}) {
    const u = new URL(pathname, base.origin);
    for (const [k, v] of Object.entries(params)) for (const one of [].concat(v)) u.searchParams.append(k, one);
    return u.href;
  }

  /** Every page of a list, up to MAX_PAGES. more = there was even more. */
  async function list(pathname, params = {}) {
    let next = withParams(pathname, { per_page: '100', ...params });
    const items = [];
    for (let page = 0; next && page < MAX_PAGES; page++) {
      const { data, link } = await request(next);
      if (!Array.isArray(data)) throw new CanvasError('Canvas sent something unexpected.');
      items.push(...data);
      next = link.split(',').map((l) => l.match(/<([^>]+)>\s*;\s*rel="next"/)).find(Boolean)?.[1] || '';
    }
    return { items, more: !!next };
  }

  const cut = (more) => (more ? ['There was more than could be read, so this list is incomplete.'] : []);
  const link = (href) => {
    try { const u = new URL(href, base.origin); return u.origin === base.origin ? u.href : ''; } catch { return ''; }
  };

  async function rawCourses() {
    const r = await list('/api/v1/courses', { enrollment_state: 'active', enrollment_type: 'student', 'include[]': ['total_scores', 'term'] });
    return { more: r.more, items: r.items.filter((c) => c && c.id && c.name && !c.access_restricted_by_date) };
  }

  const submissionView = (s) => (s ? {
    submitted: local(s.submitted_at), score: s.score ?? null, grade: s.grade ?? null, graded: local(s.graded_at),
    late: !!s.late, missing: !!s.missing, excused: !!s.excused,
  } : null);

  async function upcoming(days) {
    const start = new Date(now());
    start.setHours(0, 0, 0, 0);
    const r = await list('/api/v1/planner/items', { start_date: start.toISOString(), end_date: new Date(now() + days * DAY).toISOString() });
    const items = r.items.filter((i) => PLANNED.has(i?.plannable_type)).map((i) => {
      const p = i.plannable || {};
      const dated = ['assignment', 'quiz', 'sub_assignment'].includes(i.plannable_type) || i.submissions ? i.plannable_date : '';
      return {
        title: String(p.title || p.name || 'Untitled'), course: String(i.context_name || ''), courseId: String(i.course_id || ''),
        due: p.due_at || p.todo_date || dated || '', points: p.points_possible ?? null, status: plannerStatus(i), url: link(i.html_url || ''),
      };
    }).filter((i) => i.due && !Number.isNaN(Date.parse(i.due)));
    items.sort((a, b) => Date.parse(a.due) - Date.parse(b.due));
    return { items, more: r.more };
  }

  async function missing() {
    const r = await list('/api/v1/users/self/missing_submissions', { 'include[]': ['course', 'planner_overrides'], 'filter[]': 'submittable' });
    return {
      more: r.more,
      items: r.items.filter((a) => a && !a.planner_override?.dismissed && !a.planner_override?.marked_complete).map((a) => ({
        title: String(a.name || 'Untitled'), course: String(a.course?.name || ''), courseId: String(a.course_id || ''),
        due: a.due_at || '', points: a.points_possible ?? null, status: 'missing', url: link(a.html_url || ''),
      })),
    };
  }

  // How to tell that two entries are the same work: its assignment number, or (a quiz or discussion link has
  // a different number) its course, title and due minute.
  const keys = (i) => {
    const number = i.url.match(/\/courses\/(\d+)\/assignments\/(\d+)/);
    return [...(number ? [`${number[1]}/${number[2]}`] : []), `${i.courseId}|${i.title}|${Math.floor(Date.parse(i.due) / 60_000)}`];
  };

  return {
    /** Who the token belongs to (used once, when it's set up). */
    async whoAmI() { return String((await request('/api/v1/users/self')).data?.name || 'your account'); },

    /** Upcoming work plus missing work, for the Due soon card and the "due" tool. */
    async due({ days } = {}) {
      const ahead = int(days, 7, 1, 60);
      const [soon, late] = await Promise.all([upcoming(ahead), missing()]);
      const lateKeys = new Set(late.items.flatMap(keys));
      return { days: ahead, missing: late.items, upcoming: soon.items.filter((i) => !keys(i).some((k) => lateKeys.has(k))), notes: cut(soon.more || late.more) };
    },

    async courses() {
      const r = await rawCourses();
      return {
        courses: r.items.map((c) => {
          const e = (c.enrollments || []).find((x) => x.type === 'student' || x.type === 'StudentEnrollment') || {};
          return { id: String(c.id), name: c.name, code: c.course_code || '', term: c.term?.name || '', currentScore: e.computed_current_score ?? null, currentGrade: e.computed_current_grade ?? null };
        }),
        notes: [...cut(r.more), 'A null score means Canvas isn’t showing one: nothing is graded yet, or the instructor hides totals. Current scores leave out ungraded work.'],
      };
    },

    async assignments({ course_id, search } = {}) {
      const q = String(search || '').trim().slice(0, 100);
      const r = await list(`/api/v1/courses/${id(course_id, 'course')}/assignments`, { 'include[]': 'submission', order_by: 'due_at', ...(q.length >= 2 ? { search_term: q } : {}) });
      return {
        assignments: r.items.map((a) => ({ id: String(a.id), name: a.name, due: local(a.due_at), points: a.points_possible ?? null, submission: submissionView(a.submission) })),
        notes: cut(r.more),
      };
    },

    async assignment({ course_id, assignment_id } = {}) {
      const { data: a } = await request(withParams(`/api/v1/courses/${id(course_id, 'course')}/assignments/${id(assignment_id, 'assignment')}`, { 'include[]': 'submission' }));
      return {
        name: a.name, due: local(a.due_at), opens: local(a.unlock_at), closes: local(a.lock_at), points: a.points_possible ?? null,
        submitAs: a.submission_types || [], instructions: htmlToText(a.description), submission: submissionView(a.submission), url: link(a.html_url || ''),
      };
    },

    /** Work graded recently, newest first, across courses (or in one course). */
    async recentGrades({ days, course_id } = {}) {
      const since = now() - int(days, 30, 1, 180) * DAY;
      const all = await rawCourses();
      const wanted = course_id === undefined || course_id === null || course_id === '' ? all.items : all.items.filter((c) => String(c.id) === id(course_id, 'course'));
      if (!wanted.length && all.items.length) throw new CanvasError('That isn’t one of your current courses.');
      const notes = cut(all.more);
      const graded = [];
      for (let i = 0; i < wanted.length; i += 3) { // a few courses at a time, to be gentle on Canvas
        const batch = wanted.slice(i, i + 3);
        const results = await Promise.allSettled(batch.map((c) => list(`/api/v1/courses/${c.id}/assignments`, { 'include[]': 'submission' })));
        results.forEach((r, n) => {
          if (r.status === 'rejected') { notes.push(`Couldn’t read ${batch[n].name}: ${r.reason.message}`); return; }
          if (r.value.more) notes.push(`${batch[n].name} has more assignments than could be read.`);
          for (const a of r.value.items) {
            const s = a.submission;
            const at = Date.parse(s?.graded_at || '');
            if (!(at >= since) || ((s.score ?? null) === null && (s.grade ?? null) === null)) continue;
            graded.push({ at, course: batch[n].name, name: a.name, score: s.score ?? null, outOf: a.points_possible ?? null, grade: s.grade ?? null, graded: local(s.graded_at) });
          }
        });
      }
      graded.sort((a, b) => b.at - a.at);
      return { grades: graded.slice(0, 50).map(({ at, ...g }) => g), notes };
    },

    async announcements({ days } = {}) {
      const all = await rawCourses();
      if (!all.items.length) return { announcements: [], notes: cut(all.more) };
      const names = new Map(all.items.map((c) => [`course_${c.id}`, c.name]));
      const r = await list('/api/v1/announcements', {
        'context_codes[]': [...names.keys()],
        start_date: new Date(now() - int(days, 14, 1, 60) * DAY).toISOString(),
        end_date: new Date(now() + DAY).toISOString(),
      });
      return {
        announcements: r.items.slice(0, 20).map((a) => ({ course: names.get(a.context_code) || '', title: a.title, posted: local(a.posted_at), text: htmlToText(a.message, 1500) })),
        notes: cut(all.more || r.more || r.items.length > 20),
      };
    },
  };
}

/** For Claude: due dates in this computer's time zone, so an 11:59 PM deadline never reads as the next day. */
export function dueForClaude(d) {
  const view = (i) => ({ title: i.title, course: i.course, due: local(i.due), points: i.points, status: i.status });
  return { days: d.days, missing: d.missing.map(view), upcoming: d.upcoming.map(view), notes: d.notes };
}
