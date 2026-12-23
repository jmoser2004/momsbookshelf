import { readFileSync } from 'node:fs';

// Small text utilities: title matching, subject cleanup, review sentiment.

export function normalizeTitle(s = '') {
  return s.toLowerCase()
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/^(the|a|an) /, '')
    .replace(/\s+/g, ' ').trim();
}

function tokens(s) {
  return new Set(normalizeTitle(s).split(' ').filter(Boolean));
}

/** Overlap of title words relative to the shorter title (0..1). */
export function titleSimilarity(a, b) {
  const A = tokens(a.split(/[:;(]/)[0]);
  const B = tokens(b.split(/[:;(]/)[0]);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  // Penalize length mismatch a little so "Dune" doesn't fully match "Dune Messiah".
  const containment = inter / Math.min(A.size, B.size);
  const jaccard = inter / (A.size + B.size - inter);
  return 0.5 * containment + 0.5 * jaccard + (normalizeTitle(a) === normalizeTitle(b) ? 0.2 : 0);
}

// Subjects that say nothing about a book's content.
const NOISE = [
  /^nyt:/, /new york times/, /accessible book/, /protected daisy/, /in library/,
  /lending library/, /^overdrive/, /large type/, /^reading level/, /award/,
  /^open library/, /^long now/, /^readers?$/, /^juvenile literature$/,
  /^(fiction|general|literature|novel|novels|english fiction|american fiction|roman|romans)$/,
  /^fiction,? general$/, /^textbooks?$/, /^translations/, /^\d/,
  /language materials/, /englisch/, /^(english|american|british) (language|literature)/,
  /^(american|english|british) literature$/, /^large print/, /^ebooks?$/, /^audiobooks?$/,
  /^(children's|young adult) (literature|fiction)$/, /^comics & graphic novels$/,
  /\bidioma\b/, /\b(spanish|french|german|chinese) language\b/, /^translation/, /\bxiao shuo\b/,
  /^reading materials$/,
];
// English vocabulary (SCOWL word list, via Debian's wamerican package).
// Open Library merges subjects from every edition of a work, translations
// included, so "Families" arrives alongside "Familias" and "Familles".
// Keeping only English-vocabulary subjects removes those duplicates.
const ENGLISH = new Set(
  readFileSync(new URL('./english-words.txt', import.meta.url), 'utf8').split('\n').filter(Boolean),
);
const SHORT_OK = new Set(['of', 'in', 'on', 'to', 'by', 'and', 'the', 'for', 'war', 'art', 'sex', 'spy', 'ai']);

function isEnglishWord(w) {
  if (w.length <= 3 && !SHORT_OK.has(w)) return w.length <= 2 ? null : ENGLISH.has(w);
  if (ENGLISH.has(w) || SHORT_OK.has(w)) return true;
  // Simple plural/possessive stemming: "velociraptors", "children's".
  const stems = [w.replace(/'s$/, ''), w.replace(/([^s])s$/, '$1'), w.replace(/(s|x|z|ch|sh)es$/, '$1'), w.replace(/ies$/, 'y')];
  return stems.some((x) => x !== w && ENGLISH.has(x));
}

/**
 * A subject counts as English when every word is in the dictionary. Open
 * Library's named-entity subjects ("greg heffley fictitious character",
 * "middle earth imaginary place") may contain unknown names.
 */
export function isEnglishSubject(p) {
  let known = 0, unknown = 0;
  for (const w of p.split(/\s+/)) {
    if (!/[a-z]/.test(w)) continue; // "&", numbers
    const e = isEnglishWord(w.replace(/[.']+$/, ''));
    if (e === null) continue; // 1-2 letter words ("de", "en") decide nothing
    e ? known++ : unknown++;
  }
  if (/(fictitious character|imaginary place|imaginary organization)$/.test(p)) return known >= 2;
  return known > 0 && unknown === 0;
}

/** Clean a raw Open Library subject list into canonical tags. */
export function cleanSubjects(raw = []) {
  const out = new Set();
  for (const s of raw) {
    // "FICTION / Science Fiction / Hard Science Fiction" and
    // "Fiction, science fiction, hard science fiction" -> parts
    const parts = s.split(/\s*(?:\/|--|,)\s*/);
    for (let p of parts) {
      p = p.toLowerCase().replace(/[()"]/g, '').replace(/\s+/g, ' ').trim();
      p = p.replace(/-/g, ' ').replace(/^fiction /, '');
      if (p.length < 3 || p.length > 40) continue;
      p = p.replace(/\bsci fi\b/, 'science fiction');
      if (!/^[a-z0-9 '&.]+$/.test(p)) continue; // accented / non-Latin script
      if (NOISE.some((re) => re.test(p)) || !isEnglishSubject(p)) continue;
      out.add(p);
    }
  }
  return [...out].slice(0, 40);
}

// Compact sentiment lexicon for short book reviews.
const POS = new Set(('love loved loving amazing awesome beautiful beautifully brilliant captivating charming ' +
  'compelling delightful engaging enjoyed enjoy enjoyable excellent fantastic favorite favourite fun ' +
  'gripping great gorgeous hilarious incredible insightful masterpiece moving perfect phenomenal ' +
  'powerful riveting satisfying stunning superb thoughtful thrilling unputdownable wonderful wow ' +
  'recommend recommended page-turner fascinating clever heartwarming best good like liked').split(' '));
const NEG = new Set(('awful bad boring confusing disappointing disappointed dull hate hated meh ' +
  'mediocre pointless predictable slow tedious terrible weak worst waste annoying flat forgettable ' +
  'overrated pretentious shallow dragged drag repetitive unlikable unbearable dnf stupid dislike disliked').split(' '));
const NEGATORS = new Set(['not', "didn't", 'didnt', 'never', 'no', "wasn't", 'wasnt', "isn't", 'isnt', 'hardly']);
const BOOST = new Set(['very', 'really', 'so', 'extremely', 'absolutely', 'incredibly', 'truly']);

/** Review sentiment in [-1, 1]; 0 when no opinion words are found. */
export function sentiment(text = '') {
  const words = text.toLowerCase().match(/[a-z'-]+/g) || [];
  let score = 0, hits = 0;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    let v = POS.has(w) ? 1 : NEG.has(w) ? -1 : 0;
    if (!v) continue;
    const prev = words.slice(Math.max(0, i - 3), i);
    if (prev.some((p) => NEGATORS.has(p))) v = -v * 0.8;
    if (BOOST.has(words[i - 1])) v *= 1.5;
    score += v; hits++;
  }
  if (!hits) return 0;
  return Math.max(-1, Math.min(1, score / Math.sqrt(hits * 2)));
}
