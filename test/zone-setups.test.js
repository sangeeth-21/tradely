'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { findSetups, activeAt } = require('../src/engine/zone-setups');
const { buildOrderBlockRealData } = require('../src/engine/orderblock-ranking');

const OPEN = Date.parse('2026-12-24T09:15:00+05:30');
// [open, high, low, close]: an opening range up to 102, a red candle (4) and the rally that closes above it
const RALLY = [
  [100, 101, 99.5, 100.5], [100.5, 102, 100, 101], [101, 101.5, 100, 100.5], [100.5, 101.2, 100.2, 101],
  [101, 101.1, 100, 100.2], [100.2, 103.5, 100.1, 103.2], [103.2, 105, 103, 104.5], [104.5, 106, 104, 105],
  [105, 105.2, 103.8, 104], [104, 104.6, 103.5, 104.2],
];
const bars = (rows, mirror) =>
  rows.map(([o, h, l, c], i) => ({
    ts: OPEN + i * 300000, v: 1000,
    ...(mirror ? { o: 200 - o, h: 200 - l, l: 200 - h, c: 200 - c } : { o, h, l, c }),
  }));
const build = (rows, over = {}) => {
  const b = bars(rows, over.mirror);
  return buildOrderBlockRealData(b, { isBull: !over.mirror, ltp: b[b.length - 1].c, prevClose: over.mirror ? 101 : 99, nowMs: OPEN + rows.length * 300000, ...over });
};

test('the block is the last opposite candle before a close beyond the first 15 minutes', () => {
  const [s, ...more] = findSetups(bars(RALLY), true);
  assert.deepStrictEqual([s.base, s.breakIdx, s.bot, s.top, s.brokenAt, more.length], [4, 5, 100, 101.1, -1, 0]);
});

test('a wick beyond the level is not a break, and a wick through the block does not end it', () => {
  const wickOnly = RALLY.slice(0, 5).concat([[100.2, 103.5, 100.1, 101.4]]);
  assert.strictEqual(findSetups(bars(wickOnly), true).length, 0);
  const pierced = RALLY.concat([[104.2, 104.3, 99, 101.5]]);
  assert.strictEqual(findSetups(bars(pierced), true)[0].brokenAt, -1);
});

test('a close through the block ends the setup: candles stay, levels go', () => {
  const x = build(RALLY.concat([[104.2, 104.3, 99, 99.4]]));
  assert.strictEqual(x.nz, 1);
  assert.strictEqual(x.k.c.length, 11);
  assert.strictEqual(x.k.hist, undefined);
});

test('the unfinished candle neither makes nor breaks a zone', () => {
  const rows = RALLY.concat([[104.2, 104.3, 99, 99.4]]);
  const x = build(rows, { nowMs: OPEN + rows.length * 300000 - 1000 });
  assert.strictEqual(x.nz, undefined);
  assert.deepStrictEqual(x.z, [100, 101.1]);
});

test('levels: Z is the near edge, S1 beyond the far edge, R1 the untested day high; bearish mirrors it', () => {
  const x = build(RALLY);
  assert.strictEqual(x.e[2], 101.1);
  assert.ok(x.sl < 100);
  assert.strictEqual(x.t[0], 106);
  assert.ok(x.t[1] > 106);
  assert.strictEqual(x.pj, 1, 'nothing above the day high: R2 is projected, and says so');
  const m = build(RALLY, { mirror: true });
  assert.deepStrictEqual(m.z, [98.9, 100]);
  assert.strictEqual(m.e[2], 98.9);
  assert.strictEqual(m.t[0], 94);
  assert.ok(m.sl > 100);
});

test('no lookahead: replaying candle by candle never changes a setup already marked', () => {
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let run = 0; run < 40; run++) {
    let p = 500;
    const rows = Array.from({ length: 75 }, () => {
      const o = p, c = p + (rnd() - 0.49) * 4;
      p = c;
      return [o, Math.max(o, c) + rnd(), Math.min(o, c) - rnd(), c];
    });
    const all = bars(rows);
    for (const bull of [true, false]) {
      const full = findSetups(all, bull);
      for (let n = 8; n <= 75; n += 1) {
        const live = activeAt(findSetups(all.slice(0, n), bull), n - 1);
        assert.strictEqual(live?.base, activeAt(full, n - 1)?.base);
        const x = buildOrderBlockRealData(all.slice(0, n), { isBull: bull, ltp: all[n - 1].c, prevClose: 500, nowMs: OPEN + n * 300000 });
        const d = bull ? 1 : -1;
        if (!x || x.nz) continue;
        const seq = [x.sl, x.e[2], x.t[0], x.t[1]].map(v => v * d);
        assert.deepStrictEqual([...seq].sort((a, b) => a - b), seq, 'levels in order');
        assert.ok(seq[0] <= x.z[bull ? 0 : 1] * d);
      }
    }
  }
});
