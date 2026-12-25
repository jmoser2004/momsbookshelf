import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

import { searchBooks } from './lib/openlibrary.js';
import { checkAvailability } from './lib/catalog.js';
import { recommend } from './lib/recommender.js';
import { openDb, DuplicateBookError } from './lib/db.js';
import { parseGoodreadsExport, GoodreadsFormatError } from './lib/goodreads.js';
import { startGoodreadsImport, getImportJob } from './lib/importer.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const DB_FILE = process.env.DB_FILE || path.join(DATA_DIR, 'shelf.db');
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';

// ---------- storage (SQLite; see lib/db.js) ----------
const store = openDb(DB_FILE);

let recCache = null; // { stamp, data }
const stamp = (books) => JSON.stringify(books.map((b) => [b.id, b.updatedAt]));

// ---------- helpers ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png',
};

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function rawBody(req, limit) {
  let s = '';
  for await (const chunk of req) {
    s += chunk;
    if (s.length > limit) throw new HttpError(413, 'Upload is too large');
  }
  return s;
}

async function body(req) {
  const s = await rawBody(req, 1e6);
  try {
    return s ? JSON.parse(s) : {};
  } catch {
    throw new HttpError(400, 'Request body is not valid JSON');
  }
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
function sanitizeBook(input) {
  const rating = Number(input.rating);
  return {
    title: str(input.title, 300).trim(),
    subtitle: str(input.subtitle, 300),
    authors: Array.isArray(input.authors) ? input.authors.map((a) => str(a, 200)).slice(0, 10) : [],
    authorKeys: Array.isArray(input.authorKeys) ? input.authorKeys.map((a) => str(a, 40)).slice(0, 10) : [],
    subjects: Array.isArray(input.subjects) ? input.subjects.map((a) => str(a, 200)).slice(0, 80) : [],
    workKey: str(input.workKey, 60) || null,
    year: Number.isInteger(input.year) ? input.year : null,
    coverId: Number.isInteger(input.coverId) ? input.coverId : null,
    isbn: str(input.isbn, 20) || null,
    rating: rating >= 1 && rating <= 5 ? Math.round(rating) : null,
    review: str(input.review, 5000),
    dateRead: /^\d{4}-\d{2}-\d{2}$/.test(input.dateRead) ? input.dateRead : null,
    shelf: input.shelf === 'dismissed' ? 'dismissed' : 'read',
  };
}

// ---------- API ----------
async function api(req, res, url) {
  const p = url.pathname;

  if (p === '/api/books' && req.method === 'GET') return send(res, 200, store.list('read'));

  if (p === '/api/books' && req.method === 'POST') {
    const book = { ...sanitizeBook(await body(req)), shelf: 'read' };
    if (!book.title) return send(res, 400, { error: 'Title is required' });
    return send(res, 201, store.create(book));
  }

  const m = p.match(/^\/api\/books\/([\w-]+)$/);
  if (m) {
    if (req.method === 'PUT') {
      const existing = store.get(m[1]);
      if (!existing) return send(res, 404, { error: 'Not found' });
      const book = { ...sanitizeBook({ ...existing, ...(await body(req)) }), shelf: existing.shelf };
      if (!book.title) return send(res, 400, { error: 'Title is required' });
      return send(res, 200, store.update(m[1], book));
    }
    if (req.method === 'DELETE') {
      if (!store.delete(m[1])) return send(res, 404, { error: 'Not found' });
      res.writeHead(204);
      return res.end();
    }
  }

  // "Not interested": a recommendation hidden from the list and used as mild negative feedback.
  if (p === '/api/dismissed' && req.method === 'GET') return send(res, 200, store.list('dismissed'));

  if (p === '/api/dismissed' && req.method === 'POST') {
    const book = { ...sanitizeBook(await body(req)), shelf: 'dismissed', rating: null, review: '', dateRead: null };
    if (!book.title) return send(res, 400, { error: 'Title is required' });
    return send(res, 201, store.create(book));
  }

  const d = p.match(/^\/api\/dismissed\/([\w-]+)$/);
  if (d && req.method === 'DELETE') {
    if (store.get(d[1])?.shelf !== 'dismissed') return send(res, 404, { error: 'Not found' });
    store.delete(d[1]);
    res.writeHead(204);
    return res.end();
  }

  // Goodreads import: the client uploads the export CSV as text; the import runs
  // in the background and the client polls for progress.
  if (p === '/api/import/goodreads' && req.method === 'POST') {
    let entries;
    try {
      entries = parseGoodreadsExport(await rawBody(req, 25e6));
    } catch (err) {
      if (err instanceof GoodreadsFormatError) return send(res, 400, { error: err.message });
      throw err;
    }
    if (!entries.some((e) => e.shelf === 'read')) {
      return send(res, 400, { error: 'No books on your Goodreads "read" shelf were found in this file' });
    }
    return send(res, 202, startGoodreadsImport(store, entries));
  }

  const imp = p.match(/^\/api\/import\/([\w-]+)$/);
  if (imp && req.method === 'GET') {
    const job = getImportJob(imp[1]);
    return job ? send(res, 200, job) : send(res, 404, { error: 'No such import' });
  }

  if (p === '/api/lookup' && req.method === 'GET') {
    const q = (url.searchParams.get('q') || '').trim();
    if (q.length < 2) return send(res, 200, []);
    return send(res, 200, await searchBooks(q, 8));
  }

  if (p === '/api/recommendations' && req.method === 'GET') {
    const books = store.list();
    const s = stamp(books);
    if (!recCache || recCache.stamp !== s || url.searchParams.has('refresh')) {
      recCache = { stamp: s, data: await recommend(books, { limit: 20 }) };
    }
    return send(res, 200, recCache.data);
  }

  if (p === '/api/availability' && req.method === 'GET') {
    const title = (url.searchParams.get('title') || '').trim();
    if (!title) return send(res, 400, { error: 'title is required' });
    return send(res, 200, await checkAvailability(title, url.searchParams.get('author') || ''));
  }

  if (p === '/api/export' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Disposition': 'attachment; filename="my-books.json"',
    });
    return res.end(JSON.stringify({ exportedAt: new Date().toISOString(), books: store.list() }, null, 2));
  }

  send(res, 404, { error: 'Unknown endpoint' });
}

// ---------- static files ----------
async function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = path.join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end(); }
  try {
    const data = await readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  } catch {
    res.writeHead(404); res.end('Not found');
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname.startsWith('/api/')) await api(req, res, url);
    else await serveStatic(res, url.pathname);
  } catch (err) {
    console.error(err);
    if (res.headersSent) return;
    if (err instanceof HttpError) send(res, err.status, { error: err.message });
    else if (err instanceof DuplicateBookError) send(res, 409, { error: err.message });
    else send(res, 502, { error: err.message || 'Server error' });
  }
});

function shutdown() {
  server.close();
  store.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(PORT, HOST, () => {
  const lan = Object.values(os.networkInterfaces()).flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
  console.log(`momsbookshelf running at http://localhost:${PORT}  (database: ${DB_FILE})`);
  for (const ip of lan) console.log(`  On your iPhone (same Wi-Fi): http://${ip}:${PORT}`);
});
