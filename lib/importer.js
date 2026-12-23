// Background import of a Goodreads export.
//
// For each book on the "read" shelf, find the matching Open Library work
// (ISBN-13, then ISBN-10, then title + author) to get the subject tags and
// author IDs the recommender needs, then save it with your Goodreads rating,
// review and dates. Books Open Library can't match are still saved, but
// without subjects they don't influence recommendations.
//
// Jobs live in memory; the client polls GET /api/import/:id for progress.

import { randomUUID } from 'node:crypto';
import { searchByIsbn, searchByTitleAuthor } from './openlibrary.js';
import { titleSimilarity, normalizeTitle } from './text.js';
import { DuplicateBookError } from './db.js';

const jobs = new Map();
const CONCURRENCY = 3; // Open Library asks clients to keep request rates modest

const surname = (name = '') => name.trim().split(/\s+/).pop().toLowerCase();

/** "The Hobbit, or There and Back Again" / "Dune (Dune, #1)" / "Sapiens: A Brief History" -> core title */
export function coreTitle(title) {
  return title.split(/\s*[(:]/)[0].split(/,\s+or[,:]?\s+/i)[0].trim() || title;
}

/**
 * Open Library often has several work records for one book; the canonical one
 * has the most ratings and subject tags. Score candidates on title match,
 * then prefer well-rated, well-tagged records.
 */
function bestMatch(title, author, hits) {
  return hits
    .map((h) => ({ h, sim: titleSimilarity(title, coreTitle(h.title)) }))
    .filter(({ h, sim }) => sim >= 0.6 && (!author || h.authors.some((a) => surname(a) === surname(author))))
    .map((x) => ({
      ...x,
      score: Math.min(x.sim, 1) + Math.log10(1 + x.h.ratingCount) / 8 + Math.min(x.h.subjects.length, 20) / 40,
    }))
    .sort((x, y) => y.score - x.score)[0]?.h || null;
}

async function findOnOpenLibrary(b) {
  const title = coreTitle(b.title);
  const author = b.authors[0] || '';
  const hits = [];
  for (const isbn of [b.isbn13, b.isbn10].filter(Boolean)) {
    const found = await searchByIsbn(isbn).catch(() => []);
    hits.push(...found);
    if (found.length) break;
  }
  // An ISBN hit with a full set of subjects is good enough; otherwise also search by title.
  if (!hits.some((h) => h.subjects.length >= 10)) {
    hits.push(...await searchByTitleAuthor(title, author, 8).catch(() => []));
  }
  return bestMatch(title, author, hits);
}

export function startGoodreadsImport(store, entries) {
  const read = entries.filter((e) => e.shelf === 'read');
  const job = {
    id: randomUUID(),
    status: 'running',
    total: read.length,
    processed: 0,
    imported: 0,
    unmatched: 0,
    alreadyHere: 0,
    skippedOtherShelves: entries.length - read.length,
    unmatchedTitles: [],
    error: null,
    startedAt: new Date().toISOString(),
  };
  jobs.set(job.id, job);

  // Books already on the shelf without an Open Library match: avoid duplicating by title.
  const existingTitles = new Set(store.list('read').map((b) => `${normalizeTitle(b.title)}|${surname(b.authors[0])}`));

  const queue = read.filter((e) => {
    if (store.hasGoodreadsId(e.goodreadsId)) { job.alreadyHere++; job.processed++; return false; }
    return true;
  });

  async function worker() {
    for (let e = queue.shift(); e; e = queue.shift()) {
      try {
        const match = await findOnOpenLibrary(e);
        const book = {
          ...(match || {}),
          title: e.title.split(/\s*\(/)[0].trim() || e.title, // drop the "(Series, #1)" suffix
          authors: match?.authors?.length ? match.authors : e.authors,
          authorKeys: match?.authorKeys || [],
          subjects: match?.subjects || [],
          year: e.year ?? match?.year ?? null,
          isbn: e.isbn13 || e.isbn10 || match?.isbn || null,
          rating: e.rating,
          review: e.review,
          dateRead: e.dateRead,
          shelf: 'read',
          goodreadsId: e.goodreadsId,
          createdAt: e.dateAdded || undefined,
        };
        const key = `${normalizeTitle(book.title)}|${surname(book.authors[0])}`;
        if (!match && existingTitles.has(key)) { job.alreadyHere++; continue; }
        try {
          store.create(book);
          existingTitles.add(key);
          job.imported++;
          if (!match) { job.unmatched++; job.unmatchedTitles.push(e.title); }
        } catch (err) {
          if (err instanceof DuplicateBookError) job.alreadyHere++;
          else throw err;
        }
      } catch (err) {
        job.unmatched++;
        job.unmatchedTitles.push(`${e.title} (error: ${err.message})`);
      } finally {
        job.processed++;
      }
    }
  }

  Promise.all(Array.from({ length: CONCURRENCY }, worker))
    .then(() => { job.status = 'done'; })
    .catch((err) => { job.status = 'failed'; job.error = err.message; })
    .finally(() => { job.finishedAt = new Date().toISOString(); });

  return job;
}

export function getImportJob(id) {
  return jobs.get(id) || null;
}
