'use strict';

/**
 * Options helper: Black-Scholes prices and Greeks, and an order-block plan on the underlying turned into
 * option prices. Ported from BlockRadar's options.py (MIT).
 */
const { round } = require('./analysis');
const { underlyingPlan } = require('./plan');
const { hhmm, mcxCloseMinute } = require('./sessions');

const RISK_FREE = 0.065;

function yearsToExpiry(expiry, nowMs, commodity = false) {
  const end = Date.parse(`${expiry}T${commodity ? hhmm(mcxCloseMinute(expiry)) : '15:30'}:00+05:30`);
  return Math.max((end - nowMs) / 1000, 600) / (365 * 86400);
}

const npdf = x => Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
/** Normal distribution (Abramowitz & Stegun 26.2.17, error below 1e-7). */
function ncdf(x) {
  const k = 1 / (1 + 0.2316419 * Math.abs(x));
  const tail = npdf(x) * k * (0.31938153 + k * (-0.356563782 + k * (1.781477937 + k * (-1.821255978 + k * 1.330274429))));
  return x >= 0 ? 1 - tail : tail;
}

function bs(S, K, T, vol, cp, r = RISK_FREE) {
  const iv = Math.max(vol, 0.01);
  const sq = iv * Math.sqrt(T);
  const d1 = (Math.log(S / K) + (r + 0.5 * iv * iv) * T) / sq;
  const d2 = d1 - sq;
  const disc = K * Math.exp(-r * T);
  const decay = (-S * npdf(d1) * iv) / (2 * Math.sqrt(T));
  const call = cp === 'CE';
  return {
    price: Math.max(call ? S * ncdf(d1) - disc * ncdf(d2) : disc * ncdf(-d2) - S * ncdf(-d1), 0.05),
    delta: call ? ncdf(d1) : ncdf(d1) - 1,
    gamma: npdf(d1) / (S * sq),
    theta: (call ? decay - r * disc * ncdf(d2) : decay + r * disc * ncdf(-d2)) / 365,
  };
}

/** Volatility that gives this premium, or null when none does. */
function impliedVol(price, S, K, T, cp, r = RISK_FREE) {
  if (!(price > 0) || !(S > 0) || !(K > 0)) return null;
  if (price < Math.max(0, cp === 'CE' ? S - K : K - S) * 0.999) return null;
  let lo = 0.01;
  let hi = 3;
  if (bs(S, K, T, hi, cp, r).price < price) return null;
  for (let i = 0; i < 50; i++) {
    const mid = (lo + hi) / 2;
    if (bs(S, K, T, mid, cp, r).price > price) hi = mid;
    else lo = mid;
  }
  return (lo + hi) / 2;
}

/** Kite's quotes carry no Greeks: work them out from the premium. Options on futures (MCX) use r = 0. */
function fillGreeks(chain, nowMs, commodity = false) {
  const T = yearsToExpiry(chain.expiry, nowMs, commodity);
  const r = commodity ? 0 : RISK_FREE;
  for (const row of chain.rows) {
    for (const cp of ['CE', 'PE']) {
      const o = row[cp];
      const iv = o ? impliedVol(o.ltp, chain.spot, row.strike, T, cp, r) : null;
      if (iv === null) continue;
      const g = bs(chain.spot, row.strike, T, iv, cp, r);
      Object.assign(o, { iv: iv * 100, delta: g.delta, gamma: g.gamma, theta: g.theta });
    }
  }
  return chain;
}

/** Option price if the underlying moves from s0 to s1 today (delta-gamma estimate). */
const project = (premium, delta, gamma, s0, s1) => Math.max(0.05, premium + delta * (s1 - s0) + 0.5 * gamma * (s1 - s0) ** 2);

/** r: analysis result. chain: { expiry, spot, rows: [{ strike, CE, PE }] }, each side { key, ltp, oi, volume, iv, delta, gamma, theta }. */
function buildHelper(r, chain, lot, nowMs = Date.now()) {
  const rows = [...(chain.rows || [])].sort((a, b) => a.strike - b.strike);
  const spot = chain.spot || r.ltp;
  const out = { expiry: chain.expiry, spot, lot_size: lot, bias: r.bias, side: null, plan: null, candidates: [], warnings: [], pcr: null, oi_support: null, oi_resistance: null, days_left: null };
  if (!rows.length) {
    out.warnings.push('No option prices for this expiry.');
    return out;
  }
  const oi = (x, cp) => x[cp]?.oi || 0;
  const total = cp => rows.reduce((a, x) => a + oi(x, cp), 0);
  if (total('CE')) out.pcr = round(total('PE') / total('CE'));
  const near = rows.filter(x => Math.abs(x.strike - spot) / spot < 0.08);
  const most = cp => (near.length ? near : rows).reduce((m, x) => (oi(x, cp) > oi(m, cp) ? x : m));
  if (total('CE')) out.oi_resistance = most('CE').strike; // most calls written: a ceiling
  if (total('PE')) out.oi_support = most('PE').strike; // most puts written: a floor

  const today = new Date(nowMs + 19800000).toISOString().slice(0, 10);
  out.days_left = Math.round((Date.parse(chain.expiry) - Date.parse(today)) / 86400000);
  if (out.days_left <= 1) out.warnings.push('Expiry is today or tomorrow, so the premium decays very fast. Consider the next expiry.');
  if (r.bias === 'choppy') {
    out.warnings.push('No clear direction (choppy). Bought options usually lose to time decay in a choppy market.');
    return out;
  }
  const side = r.bias === 'bullish' ? 'CE' : 'PE';
  const plan = underlyingPlan(r);
  Object.assign(out, { side, plan });
  const atm = rows.reduce((m, x, i) => (Math.abs(x.strike - spot) < Math.abs(rows[m].strike - spot) ? i : m), 0);
  const step = side === 'CE' ? 1 : -1; // in the money is below spot for calls, above for puts
  for (const [tag, i] of [['ITM', atm - step], ['ATM', atm], ['OTM', atm + step]]) {
    const o = rows[i]?.[side];
    if (!o || !(o.ltp > 0)) continue;
    let { delta, gamma } = o;
    if (!delta || !gamma) ({ delta, gamma } = bs(spot, rows[i].strike, yearsToExpiry(chain.expiry, nowMs, r.kind === 'commodity'), (o.iv || 20) / 100, side));
    const at = p => project(o.ltp, delta, gamma, spot, p);
    const entry = at(plan.entry);
    const stop = at(plan.stop);
    const target = at(plan.target);
    const risk = Math.max(entry - stop, 0.05);
    out.candidates.push({
      tag, strike: rows[i].strike, key: o.key, label: `${r.symbol} ${chain.expiry} ${rows[i].strike} ${side}`,
      ltp: round(o.ltp), oi: o.oi || 0, volume: o.volume || 0, iv: o.iv ? round(o.iv, 1) : null, delta: round(delta),
      entry: round(entry), stop: round(stop), target: round(target), rr: round((target - entry) / risk),
      cost_per_lot: Math.round(entry * lot), risk_per_lot: Math.round(risk * lot), theta_per_lot: Math.round((o.theta || 0) * lot),
    });
  }
  if (out.candidates.length) {
    const best = out.candidates.reduce((m, c) => (Math.abs(Math.abs(c.delta) - 0.55) < Math.abs(Math.abs(m.delta) - 0.55) ? c : m));
    best.recommended = true;
    if (best.rr < 1.5) out.warnings.push(`The reward is only ${best.rr}× the risk at these levels. It is better to wait for a pullback${plan.from_zone ? ' into the zone' : ''} than to buy now.`);
  }
  if (!plan.from_zone) out.warnings.push('There is no order-block zone, so the plan uses the current price and the nearest support or resistance.');
  return out;
}

module.exports = { bs, impliedVol, fillGreeks, buildHelper, yearsToExpiry };
