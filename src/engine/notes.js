'use strict';

const bad = msg => Object.assign(new Error(msg), { status: 400 });

const NOTE_KINDS = new Set(['setup', 'feedback']);

function cleanNote(body = {}) {
  const kind = String(body.kind || '');
  if (!NOTE_KINDS.has(kind)) throw bad('Unknown note type');
  const text = String(body.text || '').trim();
  if (!text) throw bad('Write something first');
  if (text.length > 2000) throw bad('Keep it under 2,000 characters');
  const symbol = String(body.symbol || '').trim().toUpperCase();
  if (symbol && !/^[A-Z0-9&-]{1,20}$/.test(symbol)) throw bad('Enter a stock symbol, e.g. RELIANCE');
  return { kind, text, symbol: symbol || null, tag: String(body.tag || '').trim().slice(0, 24) || null };
}

module.exports = { cleanNote, NOTE_KINDS };
