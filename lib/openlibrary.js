// Thin client for the Open Library Search API (https://openlibrary.org/dev/docs/api/search).
// Supplies book metadata (subjects, authors, ratings) for lookup and for the recommender.

const BASE = 'https://openlibrary.org';
const UA = 'momsbookshelf/1.0 (personal reading app)';
const FIELDS = [
  'key', 'title', 'subtitle', 'author_name', 'author_key', 'subject',
  'first_publish_year', 'ratings_average', 'ratings_count', 'cover_i',
  'isbn', 'number_of_pages_median', 'language',
].join(',');

const cache = new Map(); // url -> { at, data }
const TTL = 6 * 60 * 60 * 1000;

async function getJSON(url) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < TTL) return hit.data;
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`Open Library ${res.status} for ${url}`);
  const data = await res.json();
  cache.set(url, { at: Date.now(), data });
  return data;
}

export function toBook(doc) {
  return {
    workKey: doc.key || null,
    title: doc.title || '',
    subtitle: doc.subtitle || '',
    authors: doc.author_name || [],
    authorKeys: doc.author_key || [],
    subjects: (doc.subject || []).slice(0, 80),
    year: doc.first_publish_year || null,
    ratingAvg: doc.ratings_average || null,
    ratingCount: doc.ratings_count || 0,
    coverId: doc.cover_i || null,
    isbn: (doc.isbn || []).find((i) => i.length === 13) || (doc.isbn || [])[0] || null,
    pages: doc.number_of_pages_median || null,
    languages: doc.language || [],
  };
}

export async function searchBooks(query, limit = 8) {
  const url = `${BASE}/search.json?q=${encodeURIComponent(query)}&limit=${limit}&fields=${FIELDS}`;
  const data = await getJSON(url);
  return (data.docs || []).map(toBook);
}

export async function booksBySubject(subject, limit = 40) {
  const q = `subject:"${subject.replace(/"/g, '')}" language:eng`;
  const url = `${BASE}/search.json?q=${encodeURIComponent(q)}&sort=rating&limit=${limit}&fields=${FIELDS}`;
  const data = await getJSON(url);
  return (data.docs || []).map(toBook);
}

export async function booksByAuthor(authorKey, limit = 20) {
  const q = `author_key:${authorKey} language:eng`;
  const url = `${BASE}/search.json?q=${encodeURIComponent(q)}&sort=rating&limit=${limit}&fields=${FIELDS}`;
  const data = await getJSON(url);
  return (data.docs || []).map(toBook);
}

export function coverUrl(coverId, size = 'M') {
  return coverId ? `https://covers.openlibrary.org/b/id/${coverId}-${size}.jpg` : null;
}

export async function searchByIsbn(isbn) {
  const url = `${BASE}/search.json?q=${encodeURIComponent(`isbn:${isbn}`)}&limit=1&fields=${FIELDS}`;
  const data = await getJSON(url);
  return (data.docs || []).map(toBook);
}

export async function searchByTitleAuthor(title, author, limit = 5) {
  const params = new URLSearchParams({ title, limit: String(limit), fields: FIELDS });
  if (author) params.set('author', author);
  const data = await getJSON(`${BASE}/search.json?${params}`);
  return (data.docs || []).map(toBook);
}
