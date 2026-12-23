// Content-based recommender.
//
// 1. Each book becomes a sparse feature vector: cleaned subjects, authors and
//    publication era, weighted by TF-IDF across every book in play, so rare,
//    specific subjects ("generation ships") count more than common ones
//    ("adventure").
// 2. Each book you read gets a preference weight from its star rating plus the
//    sentiment of your review, in [-1, 1]. A 5-star rave pulls the profile
//    toward its features; a 1-star pan pushes it away.
// 3. Profile = sum of (weight x normalized book vector).
// 4. Candidates come from Open Library: top-rated books in your strongest
//    subjects and by your favorite authors.
// 5. Score = cosine(profile, candidate), blended with a Bayesian-averaged
//    community rating and a small popularity prior.
// 6. Maximal Marginal Relevance re-ranking keeps the list varied, so it is
//    not ten books by one author.

import { cleanSubjects, sentiment, normalizeTitle } from './text.js';
import { booksBySubject, booksByAuthor } from './openlibrary.js';

const W_SUBJECT = 1.0;
const W_AUTHOR = 1.6;
const W_ERA = 0.35;

export function features(book) {
  const f = new Map();
  for (const s of cleanSubjects(book.subjects)) f.set(`s:${s}`, W_SUBJECT);
  (book.authorKeys || []).slice(0, 3).forEach((k, i) => {
    f.set(`a:${k}`, W_AUTHOR * (i === 0 ? 1 : 0.5));
  });
  if (book.year) f.set(`e:${Math.floor(book.year / 10) * 10}`, W_ERA);
  return f;
}

// A dismissed recommendation ("Not interested") is weaker evidence than a book
// you read and rated 1 star (-1): you judged it by its title and cover.
export const DISMISSED_WEIGHT = -0.4;

/** Preference in [-1, 1] from a 1-5 star rating and review text. */
export function preference(rating, review) {
  const s = sentiment(review || '');
  if (!rating) return s ? s * 0.8 : 0.25; // unrated, no opinion: mild interest
  const r = (rating - 3) / 2; // 1★ -> -1, 3★ -> 0, 5★ -> 1
  return Math.max(-1, Math.min(1, r * 0.8 + s * 0.3));
}

function tfidf(featureMap, idf) {
  const v = new Map();
  let norm = 0;
  for (const [k, w] of featureMap) {
    const x = w * (idf.get(k) ?? 1);
    if (!x) continue;
    v.set(k, x);
    norm += x * x;
  }
  norm = Math.sqrt(norm) || 1;
  for (const [k, x] of v) v.set(k, x / norm);
  return v;
}

function dot(a, b) {
  const [small, big] = a.size < b.size ? [a, b] : [b, a];
  let s = 0;
  for (const [k, x] of small) {
    const y = big.get(k);
    if (y) s += x * y;
  }
  return s;
}
const magnitude = (v) => Math.sqrt([...v.values()].reduce((s, x) => s + x * x, 0)) || 1;

/** Bayesian average: pulls ratings from few votes toward the global mean. */
function quality(avg, count, prior = 3.8, m = 15) {
  if (!avg) return (prior - 1) / 4;
  return (((count * avg) + (m * prior)) / (count + m) - 1) / 4;
}

function label(feature) {
  const [type, val] = [feature.slice(0, 1), feature.slice(2)];
  if (type === 's') return val;
  if (type === 'e') return `${val}s`;
  return null; // authors are labeled by name elsewhere
}

export async function recommend(readBooks, { limit = 20 } = {}) {
  // Read books and dismissed recommendations both shape the profile, and both
  // are excluded from the results.
  const read = readBooks.filter((b) => b.title);
  if (!read.some((b) => b.shelf !== 'dismissed')) return { recommendations: [], profile: [] };

  const weighted = read.map((b) => ({
    book: b,
    w: b.shelf === 'dismissed' ? DISMISSED_WEIGHT : preference(b.rating, b.review),
    f: features(b),
  }));

  // --- Candidate generation -------------------------------------------------
  const raw = new Map(); // feature -> raw profile weight (before IDF), for seeding
  for (const { w, f } of weighted) for (const [k, x] of f) raw.set(k, (raw.get(k) || 0) + w * x);

  const topSubjects = [...raw].filter(([k, v]) => k.startsWith('s:') && v > 0)
    .sort((a, b) => b[1] - a[1]).slice(0, 7).map(([k]) => k.slice(2));
  const topAuthors = [...raw].filter(([k, v]) => k.startsWith('a:') && v > 0)
    .sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k]) => k.slice(2));

  const settled = await Promise.allSettled([
    ...topSubjects.map((s) => booksBySubject(s, 40)),
    ...topAuthors.map((a) => booksByAuthor(a, 15)),
  ]);
  const readKeys = new Set(read.map((b) => b.workKey).filter(Boolean));
  const shortTitle = (t) => normalizeTitle(t.split(/[:(]/)[0]);
  const readTitles = new Set(read.map((b) => shortTitle(b.title)));

  const pool = new Map();
  const seenTitles = new Set();
  for (const r of settled) {
    if (r.status !== 'fulfilled') continue;
    for (const c of r.value) {
      if (!c.workKey || pool.has(c.workKey) || readKeys.has(c.workKey)) continue;
      if (readTitles.has(shortTitle(c.title))) continue; // another edition of a book you've read
      if (c.languages.length && !c.languages.includes('eng')) continue;
      if (!c.subjects.length) continue;
      // Skip box sets and omnibus editions; recommend individual books.
      if (/box(ed)? set|collection|omnibus|trilogy|books? \d+\s*[-–&]\s*\d+|\bset\b/i.test(c.title)) continue;
      if ((c.title.match(/,/g) || []).length >= 2) continue; // "Dune, Dune Messiah, Children of Dune"
      if (/\//.test(c.title) || /^(novels|works|selected works)\b/i.test(c.title)) continue; // "Novels (Congo / Jurassic Park)"
      // Open Library sometimes has several work records for one book.
      const dupKey = `${normalizeTitle(c.title.split(/[:(]/)[0])}|${(c.authors[0] || '').toLowerCase()}`;
      if (seenTitles.has(dupKey)) continue;
      seenTitles.add(dupKey);
      pool.set(c.workKey, c);
    }
  }
  const candidates = [...pool.values()];

  // --- IDF over everything in play ------------------------------------------
  const docs = [...weighted.map((x) => x.f), ...candidates.map(features)];
  const df = new Map();
  for (const f of docs) for (const k of f.keys()) df.set(k, (df.get(k) || 0) + 1);
  const N = docs.length;
  // min_df = 2: a feature found in only one book can't link two books, and its
  // high IDF would let one-off tags (foreign-language edition subjects, trivia
  // like "lysine") dominate. Weight 0 removes it from every vector.
  const idf = new Map([...df].map(([k, n]) => [k, n < 2 ? 0 : Math.log((N + 1) / (n + 1)) + 1]));

  // --- User profile ---------------------------------------------------------
  const profile = new Map();
  const readVecs = weighted.map((x) => ({ ...x, v: tfidf(x.f, idf) }));
  for (const { w, v } of readVecs) for (const [k, x] of v) profile.set(k, (profile.get(k) || 0) + w * x);
  const pMag = magnitude(profile);

  // --- Score candidates -----------------------------------------------------
  const scored = candidates.map((c) => {
    const v = tfidf(features(c), idf);
    const content = dot(profile, v) / pMag; // cosine; v is unit-length
    const q = quality(c.ratingAvg, c.ratingCount);
    const pop = Math.min(1, Math.log10(1 + c.ratingCount) / 4);
    const score = 0.78 * content + 0.14 * q + 0.08 * pop;

    // Explanation: shared features that contributed most.
    const contrib = [...v].map(([k, x]) => [k, x * (profile.get(k) || 0)])
      .filter(([, x]) => x > 0).sort((a, b) => b[1] - a[1]);
    const because = contrib.map(([k]) => label(k)).filter(Boolean).slice(0, 4);
    const sharedAuthor = contrib.some(([k]) => k.startsWith('a:'));
    const liked = readVecs.filter((r) => r.w > 0)
      .map((r) => ({ title: r.book.title, s: dot(r.v, v) }))
      .sort((a, b) => b.s - a.s)[0];

    return { book: c, v, score, content, because, sharedAuthor, similarTo: liked && liked.s > 0.05 ? liked.title : null };
  }).filter((x) => x.content > 0);

  // --- MMR re-ranking for diversity -------------------------------------------
  const LAMBDA = 0.72;
  const picked = [];
  const rest = scored.sort((a, b) => b.score - a.score).slice(0, 150);
  const MAX_PER_AUTHOR = 3;
  const perAuthor = new Map();
  while (picked.length < limit && rest.length) {
    let bestI = -1, bestVal = -Infinity;
    for (let i = 0; i < rest.length; i++) {
      if ((perAuthor.get(rest[i].book.authors[0]) || 0) >= MAX_PER_AUTHOR) continue;
      const redundancy = picked.length ? Math.max(...picked.map((p) => dot(p.v, rest[i].v))) : 0;
      const val = LAMBDA * rest[i].score - (1 - LAMBDA) * redundancy;
      if (val > bestVal) { bestVal = val; bestI = i; }
    }
    if (bestI < 0) break;
    const pick = rest.splice(bestI, 1)[0];
    perAuthor.set(pick.book.authors[0], (perAuthor.get(pick.book.authors[0]) || 0) + 1);
    picked.push(pick);
  }

  const maxScore = picked[0]?.score || 1;
  const recommendations = picked.map(({ book, score, because, sharedAuthor, similarTo }) => ({
    ...book,
    subjects: book.subjects, // kept so "Add to My Books" / "Not interested" can store them
    match: Math.round(100 * Math.min(1, score / maxScore) * 0.97),
    because,
    sharedAuthor,
    similarTo,
  }));

  // "Your taste" = the subjects that actually drove these recommendations:
  // summed contribution (profile weight x candidate weight) across the picks.
  const support = new Map();
  for (const { v } of picked) {
    for (const [k, x] of v) {
      const c = x * (profile.get(k) || 0);
      if (c > 0 && k.startsWith('s:')) support.set(k, (support.get(k) || 0) + c);
    }
  }
  const profileSummary = [...support].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k]) => k.slice(2));

  return { recommendations, profile: profileSummary, candidates: candidates.length };
}
