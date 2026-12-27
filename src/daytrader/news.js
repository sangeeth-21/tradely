'use strict';

/**
 * News Watcher: recent headlines for one stock from Google News, one entry per story, tagged by topic.
 * The idea and the tags come from day-trader-skill (MIT, see LICENSE-day-trader-skill.txt); its own feeds are US only.
 * The feed is free for personal, non-commercial use only.
 */
const KEEP_MS = 15 * 60000;
const TAGS = [
  ['Results', /\bearnings\b|\bresults?\b|\bprofit\b|\brevenue\b|\bEPS\b|\bguidance\b|\bQ[1-4]\b/i],
  ['Analyst', /\bupgrade[sd]?\b|\bdowngrade[sd]?\b|\btarget price\b|\bprice target\b|\bbrokerages?\b|\boutperform\b/i],
  ['Legal', /\blawsuit\b|\bprobe\b|\binvestigat|\bSEBI\b|\bcourt\b|\bNCLT\b|\bpenalty\b|\btax (?:demand|notice)\b|\braids?\b/i],
  ['Deal', /\bacqui(?:re|res|red|sition)\b|\bmerger\b|\btakeover\b|\bstake\b|\bblock deal\b|\bwins?\b.*\border\b|\border win/i],
  ['Capital', /\bdividend\b|\bbuyback\b|\bbonus\b|\bstock split\b|\brights issue\b|\bQIP\b|\bIPO\b/i],
  ['People', /\bCEO\b|\bCFO\b|\bresign|\bsteps down\b|\bappoint/i],
  ['Risk', /\brecall\b|\bbankrupt|\binsolvency\b|\bdefault\b|\bfraud\b|\bbreach\b|\bban(?:ned|s)?\b/i],
];

const decode = s => s.replace(/^<!\[CDATA\[|\]\]>$/g, '').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Math.min(Number(n), 0x10ffff)))
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').trim();
const field = (xml, tag) => decode(xml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`))?.[1] || '');

function parseFeed(xml) {
  const seen = new Set();
  const out = [];
  for (const [, item] of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const source = field(item, 'source');
    let title = field(item, 'title');
    if (source && title.endsWith(` - ${source}`)) title = title.slice(0, -source.length - 3);
    const link = field(item, 'link');
    const time = Date.parse(field(item, 'pubDate'));
    const key = title.toLowerCase().replace(/\W+/g, ' ').trim();
    if (!key || !link.startsWith('https://') || !Number.isFinite(time) || seen.has(key)) continue;
    seen.add(key);
    out.push({ title, link, source, time, tags: TAGS.filter(([, rx]) => rx.test(title)).map(([t]) => t) });
  }
  return out.sort((a, b) => b.time - a.time);
}

class News {
  constructor(fetchImpl = fetch) {
    this.fetch = fetchImpl;
    this.cache = new Map();
  }

  async get(symbol, name) {
    const have = this.cache.get(symbol);
    if (have && Date.now() - have.at < KEEP_MS) return have.items;
    const company = String(name || symbol).replace(/\b(limited|ltd\.?)\s*$/i, '').trim();
    const q = encodeURIComponent(`"${company}" when:7d`);
    let res;
    try {
      res = await this.fetch(`https://news.google.com/rss/search?q=${q}&hl=en-IN&gl=IN&ceid=IN:en`, { signal: AbortSignal.timeout(8000) });
    } catch {
      throw Object.assign(new Error('Google News did not answer. Try again in a minute.'), { status: 502 });
    }
    if (!res.ok) throw Object.assign(new Error(`Google News did not send headlines (error ${res.status}).`), { status: 502 });
    // headlines that name the company come before stories that only mention it
    const first = company.split(/\s+/).slice(0, company.length > 12 ? 2 : 1).join(' ').toLowerCase();
    const names = i => i.title.toLowerCase().includes(first) || i.title.toUpperCase().split(/\W+/).includes(symbol);
    const all = parseFeed(await res.text());
    const items = [...all.filter(names), ...all.filter(i => !names(i))].slice(0, 10);
    this.cache.set(symbol, { at: Date.now(), items });
    return items;
  }
}

module.exports = { News, parseFeed };
