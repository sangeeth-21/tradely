'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { gunzipSync } = require('node:zlib');
const { analyze } = require('../src/radar/analysis');
const { bs, impliedVol, buildHelper, fillGreeks } = require('../src/radar/options');
const { aggregate, isOpen, squareOffMinute, mcxCloseMinute } = require('../src/radar/sessions');

const golden = JSON.parse(gunzipSync(fs.readFileSync(path.join(__dirname, 'fixtures', 'radar-golden.json.gz'))));
const input = x => ({ ...x.in, symbol: x.out.symbol, name: '', sector: 'Other', lot_size: 50, candles: x.in.candles.map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v })) });

/** Equal within one rounding step (Python rounds halves to even). */
function same(want, got, at) {
  if (want === null || want === undefined) return assert.equal(got ?? null, null, at);
  if (typeof want === 'number') return assert.ok(Math.abs(want - got) <= (/score|strength/.test(at) ? 1 : 0.0101), `${at}: ${got}, the original gives ${want}`);
  if (typeof want !== 'object') return assert.equal(got, want, at);
  if (Array.isArray(want)) assert.equal(got.length, want.length, at);
  for (const k of Object.keys(want)) if (k !== 'text' && k !== 'updated') same(want[k], got[k], `${at}.${k}`);
}

test('the ported engine reads candles exactly like the original BlockRadar', () => {
  assert.equal(golden.length, 5);
  for (const x of golden) same(x.out, analyze(input(x)), x.out.symbol);
});

test('options: prices obey put-call parity, and implied volatility comes back', () => {
  const [S, K, T, r] = [1000, 1020, 0.1, 0.065];
  const c = bs(S, K, T, 0.3, 'CE', r);
  const p = bs(S, K, T, 0.3, 'PE', r);
  assert.ok(Math.abs(c.price - p.price - (S - K * Math.exp(-r * T))) < 1e-3);
  assert.ok(Math.abs(c.delta - p.delta - 1) < 1e-9);
  assert.ok(Math.abs(impliedVol(c.price, S, K, T, 'CE', r) - 0.3) < 1e-4);
  assert.equal(impliedVol(1, 1000, 900, T, 'CE', r), null, 'below intrinsic value');
});

test('options helper: calls for a bullish read, a stop below entry below target, one pick', () => {
  const x = golden.find(g => g.out.bias === 'bullish' && g.out.zone);
  const r = analyze(input(x));
  const now = Date.parse('2026-12-01T11:00:00+05:30');
  const step = r.ltp * 0.01;
  const rows = [-3, -2, -1, 0, 1, 2, 3].map(i => {
    const strike = r.ltp + i * step;
    const leg = cp => ({ key: `${i}${cp}`, ltp: bs(r.ltp, strike, 27 / 365, 0.25, cp).price, oi: 100 + i * (cp === 'CE' ? 10 : -10), volume: 1 });
    return { strike, CE: leg('CE'), PE: leg('PE') };
  });
  const h = buildHelper(r, fillGreeks({ expiry: '2026-12-29', spot: r.ltp, rows }, now), 50, now);
  assert.equal(h.side, 'CE');
  assert.equal(h.candidates.length, 3);
  assert.equal(h.candidates.filter(c => c.recommended).length, 1);
  for (const c of h.candidates) assert.ok(c.stop < c.entry && c.entry < c.target && c.delta > 0, c.label);
  assert.equal(buildHelper({ ...r, bias: 'choppy' }, { expiry: '2026-12-29', spot: r.ltp, rows }, 50, now).candidates.length, 0);
});

test('sessions: exchange hours, the later winter MCX close, and larger candles', () => {
  const at = s => new Date(`${s}+05:30`);
  assert.equal(isOpen('stock', at('2026-12-24T10:00:00')), true);
  assert.equal(isOpen('stock', at('2026-12-24T16:00:00')), false);
  assert.equal(isOpen('stock', at('2026-12-27T10:00:00')), false, 'Sunday');
  assert.equal(isOpen('commodity', at('2026-12-24T20:00:00')), true);
  assert.notEqual(mcxCloseMinute('2026-07-01'), mcxCloseMinute('2026-12-24'));
  assert.equal(squareOffMinute('stock', '2026-12-24'), 15 * 60 + 20);
  const t = at('2026-12-24T09:15:00') / 1000;
  const bars = [0, 1, 2, 3].map(i => ({ t: t + i * 300, o: 10 + i, h: 20 + i, l: 5 - i, c: 11 + i, v: 10 }));
  assert.deepEqual(aggregate(bars, 15, 555).map(b => [b.t, b.o, b.h, b.l, b.c, b.v]), [[t, 10, 22, 3, 13, 30], [t + 900, 13, 23, 2, 14, 10]]);
});
