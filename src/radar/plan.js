'use strict';

const { round } = require('./analysis');

/** Entry / stop / target on the underlying from an analysis result: the zone's edge if there is a zone, else the last price. */
function underlyingPlan(r) {
  const bull = r.bias !== 'bearish';
  const z = r.zone;
  const entry = z ? (bull ? z.top : z.bottom) : r.ltp;
  const pad = 0.25 * (r.atr || 0);
  const stop = z ? (bull ? z.bottom - pad : z.top + pad) : bull ? r.support : r.resistance;
  const ahead = p => p !== null && p !== undefined && (bull ? p > entry : p < entry);
  let target = r.target_liquidity;
  if (!ahead(target)) target = bull ? r.resistance : r.support;
  if (!ahead(target)) target = entry + (entry - stop) * 2;
  const risk = Math.abs(entry - stop) || 1e-9;
  return { direction: bull ? 'bull' : 'bear', entry: round(entry), stop: round(stop), target: round(target), from_zone: Boolean(z), rr: round(Math.abs(target - entry) / risk) };
}

module.exports = { underlyingPlan };
