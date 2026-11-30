#!/usr/bin/env node
// Gives Claude Code read-only Canvas tools (a tiny MCP server over stdio). Started by Claude Code, not by you.
// Every limit on what can be read is in canvas.mjs. The token stays in this process: Claude only sees the results.
import readline from 'node:readline';
import { createCanvas, dueForClaude, loadCanvasConfig } from './canvas.mjs';

const num = (description) => ({ type: 'integer', description });
const str = (description) => ({ type: 'string', description });
const TOOLS = {
  due: {
    description: 'Upcoming and missing Canvas work across all current courses, with due dates and whether it is submitted.',
    props: { days: num('How many days ahead to look, 1-60. Default 7.') },
    run: async (c, a) => dueForClaude(await c.due(a)),
  },
  courses: { description: 'Current Canvas courses with their ids and current overall scores.', props: {}, run: (c) => c.courses() },
  assignments: {
    description: 'Assignments in one course, with ids, due dates, points and your submission and score.',
    props: { course_id: str('Course id, from the courses tool.'), search: str('Only names containing this (2+ characters).') },
    required: ['course_id'],
    run: (c, a) => c.assignments(a),
  },
  assignment: {
    description: 'One assignment in full: instructions, dates, points, and your submission and score.',
    props: { course_id: str('Course id.'), assignment_id: str('Assignment id, from the assignments tool.') },
    required: ['course_id', 'assignment_id'],
    run: (c, a) => c.assignment(a),
  },
  recent_grades: {
    description: 'Recently graded work, newest first.',
    props: { days: num('How many days back, 1-180. Default 30.'), course_id: str('Only this course.') },
    run: (c, a) => c.recentGrades(a),
  },
  announcements: {
    description: 'Recent announcements from current courses.',
    props: { days: num('How many days back, 1-60. Default 14.') },
    run: (c, a) => c.announcements(a),
  },
};

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);

async function call(name, args) {
  const tool = Object.hasOwn(TOOLS, name) ? TOOLS[name] : null;
  if (!tool) return { isError: true, content: [{ type: 'text', text: 'Unknown tool.' }] };
  try {
    const cfg = loadCanvasConfig();
    const result = await tool.run(createCanvas({ token: cfg?.token }), args && typeof args === 'object' ? args : {});
    return { content: [{ type: 'text', text: JSON.stringify(result) }] };
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: err.name === 'TypeError' ? 'Canvas sent something unexpected.' : err.message }] };
  }
}

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (id === undefined) return; // notifications
  const reply = (result) => send({ jsonrpc: '2.0', id, result });
  if (method === 'initialize') return reply({ protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'canvas-readonly', version: '1.0.0' } });
  if (method === 'ping') return reply({});
  if (method === 'tools/list') {
    return reply({ tools: Object.entries(TOOLS).map(([name, t]) => ({
      name, description: t.description, annotations: { readOnlyHint: true },
      inputSchema: { type: 'object', properties: t.props, ...(t.required ? { required: t.required } : {}) },
    })) });
  }
  if (method === 'tools/call') return reply(await call(params?.name, params?.arguments));
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
});
