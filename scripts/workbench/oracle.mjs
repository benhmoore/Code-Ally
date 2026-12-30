// Copy into the disposable checkout only AFTER the model finishes. Run inside isolation.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import * as impl from './planner.js';
import test from 'node:test';

const scenario = process.argv[2];
assert.ok(['rail', 'studio'].includes(scenario));
const cli = (...args) =>
  execFileSync(process.execPath, ['cli.js', ...args], { timeout: 3000, encoding: 'utf8' }).trim();
const rows = name => JSON.parse(readFileSync(name + '.json', 'utf8'));
let seed = 43549;
const pick = n => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return Math.floor((seed / 2 ** 32) * n);
};
test('original CLI', () => assert.equal(cli(), 'Board'));

if (scenario === 'rail') {
  const network = [
    ['red', 'Ash', 'Bay', 6],
    ['red', 'Bay', 'Cove', 4],
    ['red', 'Cove', 'Dale', 8],
    ['red', 'Dale', 'Elm', 5],
    ['blue', 'Firth', 'Bay', 3],
    ['blue', 'Bay', 'Glen', 2],
    ['blue', 'Glen', 'Hope', 4],
    ['blue', 'Hope', 'Elm', 3],
    ['green', 'Ash', 'Ivy', 4],
    ['green', 'Ivy', 'Glen', 3],
    ['green', 'Glen', 'Dale', 3],
    ['green', 'Dale', 'Jet', 2],
  ];
  const stations = [...new Set(network.flatMap(([, a, b]) => [a, b]))];
  const normalize = edges => edges.map(([line, a, b, n]) => [line, ...[a, b].sort(), n]).sort();
  test('map', () => assert.deepEqual(normalize(rows('network')), normalize(network)));
  // Independent relaxation over (station, incoming line), minimizing time then transfers.
  function verify(edges, a, b, closed, actual) {
    const arcs = edges.flatMap(([l, x, y, t]) => [
      [l, x, y, t],
      [l, y, x, t],
    ]);
    const costs = new Map();
    if (arcs.some(([, x]) => x === a) && !closed.includes(a)) costs.set(a, new Map([['', [0, 0]]]));
    for (let i = 0; i < arcs.length; i++) {
      let changed = false;
      for (const [line, x, y, t] of arcs) {
        if (closed.includes(y)) continue;
        for (const [last, [time, count]] of costs.get(x) ?? []) {
          const change = Number(!!last && last !== line);
          const next = [time + t + 4 * change, count + change];
          const prev = costs.get(y)?.get(line);
          if (!prev || next[0] < prev[0] || (next[0] === prev[0] && next[1] < prev[1])) {
            if (!costs.has(y)) costs.set(y, new Map());
            costs.get(y).set(line, next);
            changed = true;
          }
        }
      }
      if (!changed) break;
    }
    if (!costs.has(b)) return assert.equal(actual, null);
    const { stations: s, lines: l, minutes } = actual;
    assert.equal(s[0], a);
    assert.equal(s.at(-1), b);
    assert.equal(s.length, l.length + 1);
    assert.ok(!s.some(x => closed.includes(x)));
    const changes = l.filter((v, i) => i && l[i - 1] !== v).length;
    const elapsed = l.reduce(
      (t, line, i) => t + arcs.find(([k, x, y]) => line === k && x === s[i] && y === s[i + 1])[3],
      4 * changes
    );
    assert.equal(minutes, elapsed);
    assert.deepEqual([minutes, changes], [...costs.get(b).values()].sort(([a, b], [c, d]) => a - c || b - d)[0]);
  }
  function check(...args) {
    verify(...args, impl.plan(...structuredClone(args)));
  }
  test('all station pairs with each single closure', () => {
    for (const a of stations)
      for (const b of stations) for (const x of ['', ...stations]) check(network, a, b, x ? [x] : []);
  });
  test('unknown stations', () => check(network, 'None', 'None', []));
  test('ties favor fewer changes', () =>
    check(
      [
        ['a', 'X', 'Y', 1],
        ['b', 'Y', 'Z', 1],
        ['c', 'X', 'Z', 6],
      ],
      'X',
      'Z',
      []
    ));
  test('250 changing networks', () => {
    for (let i = 0; i < 250; i++) {
      const edges = network.filter(() => pick(5)).map(([l, a, b]) => [l, a, b, pick(8) + 1]);
      check(
        edges,
        stations[pick(stations.length)],
        stations[pick(stations.length)],
        stations.filter(() => !pick(7))
      );
    }
  });
  test('route CLI', () => verify(network, 'Ash', 'Elm', ['Bay'], JSON.parse(cli('route', 'Ash', 'Elm', 'Bay'))));
} else {
  const bookings = [
    'Cedar Mon 09:00 10:15',
    'Cedar Mon 13:00 15:00',
    'Cedar Mon 16:45 17:30',
    'Oak Mon 10:30 12:00',
    'Oak Mon 14:00 16:15',
    'Pine Mon 11:00 12:45',
    'Pine Mon 15:00 16:00',
    'Cedar Tue 09:45 11:15',
    'Cedar Tue 14:30 15:30',
    'Oak Tue 09:00 12:00',
    'Oak Tue 16:00 18:00',
    'Pine Tue 12:00 14:30',
  ].map(x => x.split(' '));
  const clock = n => new Date(n * 60000).toISOString().slice(11, 16);
  const minute = s => 60 * Number(s.slice(0, 2)) + Number(s.slice(3));
  function oracle(data, day, rooms, len, pad) {
    if (!rooms.length || len <= 0 || pad < 0) return [];
    const busy = new Set();
    for (const [r, d, s, e] of data)
      if (d === day && rooms.includes(r)) for (let m = minute(s) - pad; m < minute(e) + pad; m++) busy.add(m);
    const out = [];
    outer: for (let i = 540; i + len <= 1080; i += 15) {
      for (let m = i; m < i + len; m++) if (busy.has(m)) continue outer;
      out.push(clock(i));
    }
    return out;
  }
  test('board', () => assert.deepEqual(rows('bookings').sort(), [...bookings].sort()));
  test('boundary times and invalid requests', () => {
    for (const r of [[], ['Pine'], ['Oak', 'Pine']])
      for (const len of [-1, 0, 1, 15, 100, 540, 541])
        for (const pad of [-1, 0, 5, 15]) {
          const args = [bookings, 'Mon', r, len, pad];
          assert.deepEqual(impl.slots(...structuredClone(args)), oracle(...args));
        }
  });
  test('500 unsorted overlapping schedules', () => {
    for (let i = 0; i < 500; i++) {
      const data = Array.from({ length: pick(18) }, () => {
        const start = 540 + pick(450);
        return [['A', 'B', 'C'][pick(3)], pick(3) ? 'Wed' : 'Fri', clock(start), clock(start + 1 + pick(90))];
      });
      const args = [data, 'Wed', pick(3) ? ['A', 'C'] : ['B'], 1 + pick(180), pick(26)];
      assert.deepEqual(impl.slots(...structuredClone(args)), oracle(...args));
    }
  });
  test('slots CLI', () =>
    assert.deepEqual(
      JSON.parse(cli('slots', 'Tue', '45', '5', 'Oak', 'Pine')),
      oracle(bookings, 'Tue', ['Oak', 'Pine'], 45, 5)
    ));
}
