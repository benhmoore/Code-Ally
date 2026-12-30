// Create a fresh, offline coding exercise. Keep the oracle outside the model workspace.
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import sharp from 'sharp';

const [scenario, directory] = process.argv.slice(2);
const prompts = {
  rail: `Turn this station board into a working journey planner. Transcribe the network in reference.png to network.json (an array of [line,from,to,minutes] for each undirected segment exactly once, using lowercase color names and station names exactly as drawn). Implement plan(edges,from,to,closed=[]) in planner.js. Route by least total minutes, including 4 minutes each time the line changes, breaking ties by fewer changes. Closed stations cannot be used. Return {stations,lines,minutes} with a line per adjacent station pair (including repeats) or null if impossible, unknown or closed. Make the existing web page a usable interactive planner showing the map and chosen journey with station closures. Keep node cli.js printing only Board with no arguments and add a route command: node cli.js route FROM TO [CLOSED...] prints the JSON result. Include tests and usage notes.`,
  studio: `Build a working multi-room studio reservation planner using the weekly board in reference.png. Store those bookings in bookings.json as an array of [room,day,start,end] using the exact labels and HH:MM times. Implement slots(bookings,day,rooms,duration,buffer=0) in planner.js. Return all possible start times as sorted unique HH:MM strings on a 15-minute grid from 09:00 through closing at 18:00, for simultaneous use of every requested room. Duration and buffer are in minutes. Respect the buffer on both sides of existing bookings, allow exact adjacency at zero, ignore other rooms and days. Return [] for empty room list, nonpositive duration or negative buffer. Support unsorted and overlapping bookings. Build a usable interactive availability page showing the board, conflicts and alternatives. Keep node cli.js printing only Board with no arguments and add node cli.js slots DAY DURATION BUFFER ROOM... printing the JSON array. Include tests and usage notes.`,
};
if (!Object.hasOwn(prompts, scenario) || !directory) throw Error('Usage: node prepare.mjs rail|studio NEW_DIRECTORY');
const root = resolve(directory);
await mkdir(root);
await mkdir(root + '/work');
const put = (file, data) => writeFile(root + '/work/' + file, data);
await writeFile(root + '/task', prompts[scenario]);
await put('package.json', JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }));
await put(
  'README.md',
  'Board • Plain browser modules and Node 22+. No dependencies. Serve this folder over HTTP. Run npm test. Keep planner.js shared across browser and CLI.'
);
await put('planner.js', 'export const title = "Board";\n');
await put('cli.js', 'import { title } from "./planner.js";\nconsole.log(title);\n');
await put(
  'index.html',
  '<!doctype html><html lang="en"><title>Board</title><main><h1>Board</h1><img src="reference.png" alt="Current board"></main><script type="module" src="app.js"></script></html>'
);
await put('app.js', 'import { title } from "./planner.js";\ndocument.title = title;\n');
await put(
  'smoke.test.js',
  'import { title } from "./planner.js";\nimport assert from "node:assert/strict";\nassert.equal(title, "Board");\n'
);
let svg =
  '<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="560"><rect width="1080" height="560" fill="#f6f5ef"/>';
function label(x, y, s, size = 24, color = '#182136') {
  svg += `<text x="${x}" y="${y}" font-family="Helvetica, sans-serif" font-size="${size}" fill="${color}" text-anchor="middle">${s}</text>`;
}
if (scenario === 'rail') {
  label(540, 54, 'Regional rail   /   minutes between stops', 32);
  for (const [y, color, names, times] of [
    [150, 'red', 'Ash Bay Cove Dale Elm', [6, 4, 8, 5]],
    [295, 'blue', 'Firth Bay Glen Hope Elm', [3, 2, 4, 3]],
    [440, 'green', 'Ash Ivy Glen Dale Jet', [4, 3, 3, 2]],
  ]) {
    label(65, y + 8, color, 23, color);
    svg += `<path d="M160 ${y}h800" stroke="${color}" stroke-width="7"/>`;
    names.split(' ').forEach((name, i) => {
      svg += `<circle cx="${160 + 200 * i}" cy="${y}" r="12" fill="white" stroke="#182136" stroke-width="4"/>`;
      label(160 + 200 * i, y + 48, name);
      if (i < 4) label(260 + 200 * i, y - 15, times[i]);
    });
  }
} else {
  label(540, 55, 'Studio schedule   /   reserved times', 32);
  const rows = [
    ['Mon', 'Cedar', '09:00–10:15', '13:00–15:00', '16:45–17:30'],
    ['Mon', 'Oak', '10:30–12:00', '14:00–16:15'],
    ['Mon', 'Pine', '11:00–12:45', '15:00–16:00'],
    ['Tue', 'Cedar', '09:45–11:15', '14:30–15:30'],
    ['Tue', 'Oak', '09:00–12:00', '16:00–18:00'],
    ['Tue', 'Pine', '12:00–14:30'],
  ];
  rows.forEach((row, i) =>
    row.forEach((s, j) => label([85, 220, 440, 680, 910][j], 130 + i * 72, s, 26, j < 2 ? '#0f706a' : '#182136'))
  );
}
await put(
  'reference.png',
  await sharp(Buffer.from(svg + '</svg>'))
    .png()
    .toBuffer()
);
