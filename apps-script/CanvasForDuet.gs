/**
 * Canvas for Duet: copies your Canvas information into this Google Sheet every hour, so Claude Duet can read it
 * without ever having your Canvas token. It only reads from Canvas.
 *
 * Use a NEW, PRIVATE Google Sheet, not the "Dashboard To-do" one: that script has a public web address, and the
 * Canvas token must not be in the same project. Never deploy this script, and never share this sheet
 * (anyone who can edit it can open the script and its settings).
 *
 * Setup (once):
 *   1. In the new sheet: Extensions -> Apps Script, replace everything with this file, save.
 *   2. Project Settings (gear) -> Script Properties -> Add: CANVAS_TOKEN = your token. Save.
 *   3. Back in the editor choose "setupCanvas", press Run, and allow access.
 * New token: change CANVAS_TOKEN and run "setupCanvas" again. Stop and erase everything: run "disconnectCanvas".
 *
 * Limits, in code: GET requests only, only to ALLOWED paths on CANVAS, and redirects are never followed.
 * All Canvas text is written as plain text, so nothing from Canvas can run as a spreadsheet formula.
 *
 * @OnlyCurrentDoc
 */
var CANVAS = 'https://canvas.wpi.edu';
var ZONE = 'America/New_York';
var DAYS_AHEAD = 14;
var DAYS_OF_GRADES = 30;
var DAYS_OF_NEWS = 14;
var MAX_PAGES = 5;
var DAY_MS = 86400000;
var ALLOWED = [
  /^\/api\/v1\/courses$/,
  /^\/api\/v1\/planner\/items$/,
  /^\/api\/v1\/users\/self\/missing_submissions$/,
  /^\/api\/v1\/courses\/\d+\/assignments$/,
  /^\/api\/v1\/announcements$/,
];
var TABS = {
  status: 'Canvas status',
  due: 'Canvas due',
  courses: 'Canvas courses',
  grades: 'Canvas grades',
  news: 'Canvas announcements',
};
var WORDS = { todo: 'Not submitted', done: 'Marked done', submitted: 'Submitted', late: 'Submitted late', graded: 'Graded', missing: 'MISSING', excused: 'Excused', redo: 'Redo requested' };

/** Run this once (and again after changing the token). */
function setupCanvas() {
  checkSheet_();
  refreshCanvas();
  removeTriggers_(); // only after it worked, so running this twice never makes two
  ScriptApp.newTrigger('refreshCanvas').timeBased().everyHours(1).create();
  Logger.log('Canvas is connected. This sheet will now update every hour.');
}

/** Runs every hour. If anything fails, the old rows stay and the status tab says they are out of date. */
function refreshCanvas() {
  checkSheet_();
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) throw new Error('Canvas is already being updated. Try again in a minute.');
  try {
    var props = PropertiesService.getScriptProperties();
    try {
      var data = readCanvas_(new Date()); // read everything first, so a failure never leaves half an update
      writeTab_(TABS.due, ['Status', 'Due (Eastern time)', 'Course', 'Title', 'Points', 'Link'], data.due);
      writeTab_(TABS.courses, ['Course', 'Code', 'Term', 'Current score (%)', 'Current grade'], data.courses);
      writeTab_(TABS.grades, ['Graded (Eastern time)', 'Course', 'Title', 'Score', 'Out of', 'Grade'], data.grades);
      writeTab_(TABS.news, ['Posted (Eastern time)', 'Course', 'Title', 'Text'], data.news);
      props.setProperty('LAST_SUCCESS', date_(new Date()));
      writeStatus_('OK', props.getProperty('LAST_SUCCESS'), data.notes);
    } catch (err) {
      writeStatus_('PROBLEM: the other tabs may be out of date', props.getProperty('LAST_SUCCESS') || 'never', [err.message]);
      throw err; // Google emails you about failed hourly runs, for example when the token expires
    }
  } finally {
    lock.releaseLock();
  }
}

/** Stops the hourly updates, removes the token from this script, and empties the Canvas tabs. */
function disconnectCanvas() {
  checkSheet_();
  removeTriggers_();
  PropertiesService.getScriptProperties().deleteProperty('CANVAS_TOKEN');
  PropertiesService.getScriptProperties().deleteProperty('LAST_SUCCESS');
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  Object.keys(TABS).forEach(function (k) {
    var sheet = ss.getSheetByName(TABS[k]);
    if (sheet) sheet.clearContents();
  });
  writeStatus_('DISCONNECTED', 'never', []);
  Logger.log('Disconnected. To cancel the token completely, delete it in Canvas. Old data stays in this sheet\'s version history until you delete the sheet.');
}

function removeTriggers_() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'refreshCanvas') ScriptApp.deleteTrigger(t);
  });
}

function checkSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (ss.getSheetByName('Questions') || ss.getSheetByName('To-do')) {
    throw new Error('This looks like your to-do sheet. Make a new, private Google Sheet for Canvas instead, and remove CANVAS_TOKEN from this project.');
  }
}

// ---------- talking to Canvas ----------

/** The only place that contacts Canvas. */
function get_(url) {
  var m = /^(https:\/\/[^\/?#]+)(\/[^?#]*)(?:\?[^#]*)?$/.exec(url);
  var ok = m && m[1] === CANVAS && ALLOWED.some(function (re) { return re.test(m[2]); });
  if (!ok) throw new Error('That Canvas request isn\'t allowed.');
  var token = (PropertiesService.getScriptProperties().getProperty('CANVAS_TOKEN') || '').trim();
  if (!token) throw new Error('Add CANVAS_TOKEN in Project Settings -> Script Properties first.');
  var res;
  try {
    res = UrlFetchApp.fetch(url, {
      method: 'get',
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/json+canvas-string-ids' },
      followRedirects: false,
      muteHttpExceptions: true,
    });
  } catch (err) {
    throw new Error('Couldn\'t reach Canvas.'); // never repeat the original error: it could include request details
  }
  var code = res.getResponseCode();
  if (code === 401) throw new Error('Canvas didn\'t accept the token. It may have expired, or not be activated yet.');
  if (code === 403 && /rate limit/i.test(res.getContentText())) throw new Error('Canvas is busy.');
  if (code === 403) throw new Error('Canvas doesn\'t allow access to that.');
  if (code !== 200) throw new Error('Canvas had a problem (' + code + ').');
  var data;
  try { data = JSON.parse(res.getContentText()); } catch (err) { data = null; }
  if (!Array.isArray(data)) throw new Error('Canvas sent something unexpected.');
  var headers = res.getHeaders();
  return { data: data, link: String(headers.Link || headers.link || '') };
}

/** params: [[name, value], ...]. Reads every page, up to MAX_PAGES, and adds a note if there was more. */
function list_(path, params, notes, what) {
  var url = CANVAS + path + '?' + [['per_page', '100']].concat(params).map(function (p) {
    return encodeURIComponent(p[0]) + '=' + encodeURIComponent(p[1]);
  }).join('&');
  var items = [];
  for (var page = 0; url && page < MAX_PAGES; page++) {
    var r = get_(url);
    items = items.concat(r.data);
    var next = /<([^>]+)>\s*;\s*rel="next"/.exec(r.link);
    url = next ? next[1] : '';
  }
  if (url) notes.push('There were more ' + what + ' than could be read, so that list is incomplete.');
  return items.filter(function (x) { return x && typeof x === 'object'; });
}

function readCanvas_(now) {
  var notes = [];
  var courses = list_('/api/v1/courses', [['enrollment_state', 'active'], ['enrollment_type', 'student'], ['include[]', 'total_scores'], ['include[]', 'term']], notes, 'courses')
    .filter(function (c) { return /^\d+$/.test(String(c.id)) && c.name && !c.access_restricted_by_date; });
  return {
    due: readDue_(now, notes),
    courses: courses.map(function (c) {
      var e = (c.enrollments || []).filter(function (x) { return x.type === 'student' || x.type === 'StudentEnrollment'; })[0] || {};
      return [c.name, c.course_code, c.term && c.term.name, value_(e.computed_current_score, 'Not shown'), value_(e.computed_current_grade, 'Not shown')];
    }),
    grades: readGrades_(courses, now, notes),
    news: readNews_(courses, now, notes),
    notes: notes,
  };
}

function status_(item) {
  var s = item.submissions || {};
  if (s.excused) return 'excused';
  if (s.redo_request) return 'redo';
  if (s.missing && !s.submitted) return 'missing';
  if (s.graded) return 'graded';
  if (s.submitted) return s.late ? 'late' : 'submitted';
  return item.planner_override && item.planner_override.marked_complete ? 'done' : 'todo';
}

function readDue_(now, notes) {
  // Start a day early so everything due today (Eastern time) is included, then drop the rest below.
  var planner = list_('/api/v1/planner/items', [
    ['start_date', new Date(now.getTime() - DAY_MS).toISOString()],
    ['end_date', new Date(now.getTime() + DAYS_AHEAD * DAY_MS).toISOString()],
  ], notes, 'planner items');
  var missing = list_('/api/v1/users/self/missing_submissions', [['include[]', 'course'], ['include[]', 'planner_overrides'], ['filter[]', 'submittable']], notes, 'missing assignments')
    .filter(function (a) { return !(a.planner_override && (a.planner_override.dismissed || a.planner_override.marked_complete)); })
    .map(function (a) {
      return { status: 'missing', due: a.due_at, courseId: a.course_id, course: a.course && a.course.name, title: a.name, points: a.points_possible, link: link_(a.html_url) };
    });

  var types = ['assignment', 'quiz', 'discussion_topic', 'sub_assignment', 'wiki_page'];
  var today = day_(now);
  var upcoming = planner.filter(function (i) { return types.indexOf(i.plannable_type) >= 0; }).map(function (i) {
    var p = i.plannable || {};
    var dated = ['assignment', 'quiz', 'sub_assignment'].indexOf(i.plannable_type) >= 0 || i.submissions;
    return { status: status_(i), due: p.due_at || p.todo_date || (dated ? i.plannable_date : ''), courseId: i.course_id, course: i.context_name, title: p.title || p.name, points: p.points_possible, link: link_(i.html_url) };
  }).filter(function (i) { return i.due && !isNaN(Date.parse(i.due)) && (i.status === 'missing' || day_(new Date(i.due)) >= today); });

  var seen = {};
  missing.forEach(function (i) { keys_(i).forEach(function (k) { seen[k] = true; }); });
  upcoming = upcoming.filter(function (i) { return !keys_(i).some(function (k) { return seen[k]; }); });
  var time = function (i) { return Date.parse(i.due) || 0; };
  var all = missing.concat(upcoming).sort(function (a, b) {
    return (b.status === 'missing') - (a.status === 'missing') || time(a) - time(b);
  });
  return all.map(function (i) { return [WORDS[i.status], date_(i.due) || 'No due date', i.course, i.title, value_(i.points, ''), i.link]; });
}

/** Ways to tell that two entries are the same work: assignment number, or course + title + due minute. */
function keys_(i) {
  var n = /\/courses\/(\d+)\/assignments\/(\d+)/.exec(i.link);
  var out = [i.courseId + '|' + i.title + '|' + Math.floor(Date.parse(i.due) / 60000)];
  if (n) out.push(n[1] + '/' + n[2]);
  return out;
}

function readGrades_(courses, now, notes) {
  var since = now.getTime() - DAYS_OF_GRADES * DAY_MS;
  var found = [];
  courses.forEach(function (c) {
    var work;
    try {
      work = list_('/api/v1/courses/' + c.id + '/assignments', [['include[]', 'submission']], notes, 'assignments in ' + c.name);
    } catch (err) {
      notes.push('Couldn\'t read grades for ' + c.name + ': ' + err.message); // say so instead of hiding the gap
      return;
    }
    work.forEach(function (a) {
      var s = a.submission || {};
      var at = Date.parse(s.graded_at || '');
      if (!(at >= since) || (value_(s.score, '') === '' && value_(s.grade, '') === '')) return;
      found.push({ at: at, row: [date_(s.graded_at), c.name, a.name, value_(s.score, ''), value_(a.points_possible, ''), value_(s.grade, '')] });
    });
  });
  return found.sort(function (a, b) { return b.at - a.at; }).map(function (g) { return g.row; });
}

function readNews_(courses, now, notes) {
  if (!courses.length) return [];
  var names = {};
  courses.forEach(function (c) { names['course_' + c.id] = c.name; });
  try {
    return list_('/api/v1/announcements', Object.keys(names).map(function (code) { return ['context_codes[]', code]; }).concat([
      ['start_date', new Date(now.getTime() - DAYS_OF_NEWS * DAY_MS).toISOString()],
      ['end_date', new Date(now.getTime() + DAY_MS).toISOString()],
    ]), notes, 'announcements').map(function (a) { return [date_(a.posted_at), names[a.context_code], a.title, text_(a.message)]; });
  } catch (err) {
    notes.push('Couldn\'t read announcements: ' + err.message);
    return [];
  }
}

// ---------- small helpers ----------

function value_(v, fallback) { return v === null || v === undefined ? fallback : v; }
function day_(d) { return Utilities.formatDate(d, ZONE, 'yyyy-MM-dd'); }
function date_(v) {
  var t = v instanceof Date ? v.getTime() : Date.parse(v || '');
  return isNaN(t) ? '' : Utilities.formatDate(new Date(t), ZONE, 'yyyy-MM-dd EEE h:mm a');
}
function link_(href) {
  var s = String(href || '');
  if (/^\/[^\/\\]/.test(s)) return CANVAS + s;
  return s.indexOf(CANVAS + '/') === 0 ? s : '';
}
function text_(html) {
  var names = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ' };
  var t = String(html || '')
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<br\s*\/?>|<\/(?:p|div|h[1-6]|tr)>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&#39;|&apos;/g, '\'')
    .replace(/&(amp|lt|gt|quot|nbsp);/g, function (m, n) { return names[n]; })
    .replace(/[ \t]+/g, ' ').replace(/ ?\n\s*/g, '\n').trim();
  return t.length > 1500 ? t.slice(0, 1500) + '…' : t;
}

/** Numbers stay numbers. Everything else gets a leading ', which Sheets hides and which stops formulas and auto-dates. */
function cell_(v) {
  if (typeof v === 'number' && isFinite(v)) return v;
  var s = String(value_(v, '')).slice(0, 5000);
  return s ? '\'' + s : '';
}

function writeTab_(name, header, rows) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(name) || ss.insertSheet(name, ss.getSheets().length);
  var values = [header].concat(rows).map(function (row) { return row.map(cell_); });
  sheet.clearContents();
  sheet.getRange(1, 1, values.length, header.length).setValues(values);
  sheet.setFrozenRows(1);
}

function writeStatus_(result, lastSuccess, notes) {
  writeTab_(TABS.status, ['Item', 'Value'], [
    ['Result', result],
    ['Last successful update (Eastern time)', lastSuccess],
    ['Last tried (Eastern time)', date_(new Date())],
    ['Notes', notes.join(' ') || 'None'],
    ['Covers', 'Missing work, work due today through the next ' + DAYS_AHEAD + ' days, work graded in the last ' + DAYS_OF_GRADES + ' days, and announcements from the last ' + DAYS_OF_NEWS + ' days.'],
  ]);
}
