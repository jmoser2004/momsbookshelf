// Availability lookups against the Hellertown Area Library catalog.
//
// Hellertown's catalog is the Evergreen OPAC hosted by SPARK (PA's shared
// Evergreen consortium) at https://hal.sparkpa.org. Org unit 1172 is
// "Hellertown Area Library". Evergreen has no public JSON API for this,
// so we parse the HTML results page, which for each record shows e.g.:
//   <div class="result_count"> 1 of 1 copy available at Hellertown Area Library. </div>
//
// The site answers a first visit with a "nb_bounce" page that sets an
// eg_nb cookie and redirects with JavaScript; we fetch the bounce page
// ourselves, keep the cookie, and retry.

import { titleSimilarity, normalizeTitle } from './text.js';

const HOST = 'https://hal.sparkpa.org';
const ORG_ID = 1172;
const BRANCH = 'Hellertown Area Library';
// Identify honestly as a non-browser client. (The catalog sits behind Anubis, which
// challenges browser-like user agents but lets plainly named clients through.)
const UA = 'momsbookshelf/1.0 (personal reading app)';

const jar = new Map(); // cookie name -> value
const cache = new Map(); // key -> { at, data }
const TTL = 30 * 60 * 1000;

// Be polite: at most 2 catalog requests at a time.
let active = 0;
const waiting = [];
async function withSlot(fn) {
  if (active >= 2) await new Promise((r) => waiting.push(r));
  active++;
  try { return await fn(); } finally {
    active--;
    waiting.shift()?.();
  }
}

function absorbCookies(res) {
  for (const c of res.headers.getSetCookie?.() || []) {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    const name = pair.slice(0, i).trim(), value = pair.slice(i + 1).trim();
    if (!name) continue;
    if (value) jar.set(name, value); else jar.delete(name);
  }
}
const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');

async function get(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Cookie: cookieHeader() },
    redirect: 'manual',
    signal: AbortSignal.timeout(45000),
  });
  absorbCookies(res);
  return { res, body: await res.text() };
}

async function fetchPage(path) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const { res, body } = await get(HOST + path);
    // A real results page (with or without hits) has this header block.
    if (/results_header_wrap|results_row row/.test(body)) return body;
    if (/anubis/i.test(body.slice(0, 5000))) {
      throw new Error('Catalog presented a bot-check page; try again later');
    }
    // Otherwise we were bounced: visit the bounce page so it sets its cookie, then retry.
    const loc = res.headers.get('location');
    const bounce = loc ? new URL(loc, HOST).href
      : `${HOST}/eg/opac/nb_bounce?redirect_to=${encodeURIComponent(path)}`;
    await get(bounce);
  }
  throw new Error('Catalog did not return a results page');
}

const decode = (s) => s
  .replace(/<[^>]+>/g, ' ')
  .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
  .replace(/\s+/g, ' ').trim();

export function parseResults(html) {
  const blocks = html.split(/class="results_row row"/).slice(1);
  return blocks.map((b) => {
    const t = b.match(/id='record_(\d+)'[^>]*>([\s\S]*?)<\/a>/);
    const author = b.match(/class="record_author"[^>]*>([\s\S]*?)<\/a>/);
    const format = b.match(/class="record_format[^"]*">([\s\S]*?)<\/span>/);
    const call = b.match(/class="result_call_number">([\s\S]*?)<\/div>/);
    const counts = [...b.matchAll(/class="result_count">\s*([\s\S]*?)<\/div>/g)].map((m) => decode(m[1]));
    const branchLine = counts.find((c) => c.endsWith(`at ${BRANCH}.`)) || null;
    let available = null, total = null;
    const m = branchLine && branchLine.match(/(\d+) of (\d+) cop/);
    if (m) { available = +m[1]; total = +m[2]; }
    return {
      recordId: t ? t[1] : null,
      title: t ? decode(t[2]) : '',
      author: author ? decode(author[1]) : '',
      format: format ? decode(format[1]) : '',
      callNumber: call ? decode(call[1]).replace(/^Call Number:\s*/i, '') : '',
      available, total,
    };
  }).filter((r) => r.recordId);
}

function surname(author = '') {
  // "Andy Weir" -> "Weir"; "Tolkien, J. R. R." -> "Tolkien"
  if (author.includes(',')) return author.split(',')[0].trim();
  const parts = author.trim().split(/\s+/);
  return parts[parts.length - 1] || '';
}

/**
 * Look up whether a title is in Hellertown's collection and on the shelf.
 * Returns { status: 'available'|'checked_out'|'not_owned', ... }.
 */
export async function checkAvailability(title, author = '') {
  const shortTitle = title.split(/[:;(]/)[0].trim();
  const key = `${normalizeTitle(shortTitle)}|${normalizeTitle(author)}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.data;

  // Field-qualified search first (precise), then a plain keyword search.
  const bareTitle = shortTitle.replace(/^(the|a|an)\s+/i, '').replace(/[^\p{L}\p{N}' ]+/gu, ' ').trim();
  let last = surname(author).replace(/[^\p{L}\p{N}' -]+/gu, '');
  if (!/[a-z]/i.test(last)) last = ''; // e.g. a name in Chinese script won't match the catalog's romanized form
  const queries = [
    last ? `ti:${bareTitle} au:${last}` : `ti:${bareTitle}`,
    `${bareTitle} ${last}`.trim(),
  ];
  let matches = [], path;
  for (const q of queries) {
    path = `/eg/opac/results?query=${encodeURIComponent(q)}&qtype=keyword&fi%3Asearch_format=book&locg=${ORG_ID}`;
    const html = await withSlot(() => fetchPage(path));
    // Keep results whose title matches and that Hellertown owns.
    matches = parseResults(html)
      .map((r) => ({ ...r, sim: titleSimilarity(shortTitle, r.title) }))
      .filter((r) => r.sim >= 0.6 && r.total != null)
      .sort((a, b) => b.sim - a.sim);
    if (matches.length) break;
  }

  const catalogUrl = `${HOST}${path}`;
  let data;
  if (!matches.length) {
    data = { status: 'not_owned', catalogUrl };
  } else {
    const best = matches.find((r) => r.available > 0) || matches[0];
    const available = matches.reduce((s, r) => s + r.available, 0);
    const total = matches.reduce((s, r) => s + r.total, 0);
    data = {
      status: available > 0 ? 'available' : 'checked_out',
      available, total,
      callNumber: best.callNumber,
      format: best.format,
      recordUrl: `${HOST}/eg/opac/record/${best.recordId}?locg=${ORG_ID}`,
      catalogUrl,
    };
  }
  cache.set(key, { at: Date.now(), data });
  return data;
}
