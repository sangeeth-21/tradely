'use strict';

/**
 * Zerodha's charges on one round trip, in rupees. Rates and rounding ported from india-trader-skill
 * (india.py, MIT), which checked them against Zerodha's own calculator on 2026-11-04.
 * When a rate changes, add a dated entry on top: old trades keep the rates of their day.
 */
const SCHEDULES = [
  {
    from: '2026-04-01',
    checked: '2026-11-04',
    stock: { brokeragePct: 0.0003, sttSell: 0.00025, exchange: 0.0000297, ipft: 0.000001, stampBuy: 0.00003 },
    option: { brokeragePct: null, sttSell: 0.0015, exchange: 0.0003503, ipft: 0.000005, stampBuy: 0.00003 },
  },
];
const BROKERAGE_CAP = 20; // per order
const SEBI = 0.000001;
const GST = 0.18;

const r2 = v => Math.round((v + Number.EPSILON) * 100) / 100;

function charges(kind, buyValue, sellValue, day) {
  const s = SCHEDULES.find(x => day >= x.from) || SCHEDULES[SCHEDULES.length - 1];
  const r = s[kind];
  const order = v => (!v ? 0 : r.brokeragePct === null ? BROKERAGE_CAP : Math.min(BROKERAGE_CAP, v * r.brokeragePct));
  const turnover = r2(buyValue + sellValue);
  const brokerage = r2(order(buyValue) + order(sellValue));
  const stt = Math.round(sellValue * r.sttSell);
  const exchange = r2(r2(turnover * r.exchange) + r2(turnover * r.ipft));
  const sebi = r2(turnover * SEBI);
  const stamp = Math.round(buyValue * r.stampBuy);
  const gst = r2(GST * (brokerage + exchange + sebi));
  return { brokerage, stt, exchange, sebi, stamp, gst, total: r2(brokerage + stt + exchange + sebi + stamp + gst), schedule: s.from };
}

module.exports = { charges, r2 };
