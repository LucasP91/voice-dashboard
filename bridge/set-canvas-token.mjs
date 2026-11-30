#!/usr/bin/env node
// Saves your Canvas token for the bridge, after checking that it works. Run set-canvas-token.cmd, or:
//   node bridge/set-canvas-token.mjs            add or replace the token
//   node bridge/set-canvas-token.mjs --remove   remove it from this computer
// The token is typed here (hidden), sent only to Canvas, and saved in your user folder, outside this project.
import fs from 'node:fs';
import path from 'node:path';
import { canvasConfigFile, createCanvas, DEFAULT_CANVAS_URL } from './canvas.mjs';

const file = canvasConfigFile();

if (process.argv.includes('--remove')) {
  fs.rmSync(file, { force: true });
  console.log('The Canvas token was removed from this computer. To cancel it completely, delete it in Canvas too.');
  process.exit(0);
}
if (!process.stdin.isTTY) {
  console.error('Run this in a terminal window (double-click set-canvas-token.cmd).');
  process.exit(1);
}

/** Reads a line without showing it. Ctrl+C cancels. */
function askHidden(question) {
  return new Promise((resolve) => {
    process.stdout.write(question);
    let value = '';
    process.stdin.setRawMode(true);
    process.stdin.setEncoding('utf8');
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\u0003') { process.stdin.setRawMode(false); console.log('\nCancelled. Nothing was changed.'); process.exit(1); }
        if (ch === '\r' || ch === '\n') {
          process.stdin.off('data', onData);
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdout.write('\n');
          resolve(value.trim());
          return;
        }
        if (ch === '\u0008' || ch === '\u007f') value = value.slice(0, -1);
        else if (ch > ' ' && ch !== '\u007f') value += ch;
      }
    };
    process.stdin.on('data', onData);
    process.stdin.resume();
  });
}

console.log(`Canvas: ${process.env.CANVAS_URL || DEFAULT_CANVAS_URL}`);
const token = await askHidden('Paste your Canvas token and press Enter (it stays hidden): ');
if (!token) {
  console.log('Nothing was pasted, so nothing was changed.');
  process.exitCode = 1;
} else {
  try {
    const name = await createCanvas({ token }).whoAmI();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({ token }), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
    console.log(`It works. Connected to Canvas as ${name}.`);
    console.log('You can close this window. The dashboard can use Canvas as soon as the bridge is running.');
  } catch (err) {
    console.log(`That didn't work, so nothing was saved: ${err.message}`);
    process.exitCode = 1;
  }
}
