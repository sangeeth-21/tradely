'use strict';

/** Indices and MCX commodities shown beside the F&O stocks. Ported from BlockRadar (MIT). */
const INDICES = {
  NIFTY: { name: 'Nifty 50', key: 'NSE:NIFTY 50', sample: 25300, step: 50, lot: 65 },
  BANKNIFTY: { name: 'Nifty Bank', key: 'NSE:NIFTY BANK', sample: 57500, step: 100, lot: 30 },
};

/**
 * [group, ₹ gained or lost by one lot when the price moves ₹1, sample price, name, main contract, strike step].
 * The ₹ value is the MCX lot size over the price-quotation unit: edit it here if MCX changes a lot size.
 */
const MCX = {
  CRUDEOIL: ['Energy', 100, 5600, 'Crude Oil', true, 50],
  CRUDEOILM: ['Energy', 10, 5600, 'Crude Oil Mini', false, 50],
  NATURALGAS: ['Energy', 1250, 300, 'Natural Gas', true, 5],
  NATGASMINI: ['Energy', 250, 300, 'Natural Gas Mini', false, 5],
  GOLD: ['Bullion', 100, 121000, 'Gold (1 kg, per 10 g)', true, 1000],
  GOLDM: ['Bullion', 10, 121000, 'Gold Mini (100 g)', true, 500],
  GOLDTEN: ['Bullion', 1, 121000, 'Gold Ten (10 g)', false, 0],
  GOLDGUINEA: ['Bullion', 1, 97000, 'Gold Guinea (8 g)', false, 0],
  GOLDPETAL: ['Bullion', 1, 12100, 'Gold Petal (1 g)', false, 0],
  SILVER: ['Bullion', 30, 148000, 'Silver (30 kg, per kg)', true, 1000],
  SILVERM: ['Bullion', 5, 148000, 'Silver Mini (5 kg)', true, 1000],
  SILVERMIC: ['Bullion', 1, 148000, 'Silver Micro (1 kg)', false, 0],
  COPPER: ['Base Metals', 2500, 1000, 'Copper (2.5 MT, per kg)', true, 10],
  COPPERM: ['Base Metals', 250, 1000, 'Copper Mini', false, 0],
  ZINC: ['Base Metals', 5000, 285, 'Zinc (5 MT, per kg)', true, 2.5],
  ZINCMINI: ['Base Metals', 1000, 285, 'Zinc Mini (1 MT)', false, 0],
  ALUMINIUM: ['Base Metals', 5000, 262, 'Aluminium (5 MT, per kg)', true, 0],
  ALUMINI: ['Base Metals', 1000, 262, 'Aluminium Mini (1 MT)', false, 0],
  LEAD: ['Base Metals', 5000, 182, 'Lead (5 MT, per kg)', true, 0],
  LEADMINI: ['Base Metals', 1000, 182, 'Lead Mini (1 MT)', false, 0],
};
const MCX_GROUPS = ['Energy', 'Bullion', 'Base Metals'];
const MCX_ROLL_DAYS = 3; // move to the next month's future this many days before expiry

module.exports = { INDICES, MCX, MCX_GROUPS, MCX_ROLL_DAYS };
