import http from 'node:http';
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

import { searchBooks } from './lib/openlibrary.js';
import { checkAvailability } from './lib/catalog.js';
import { recommend } from './lib/recommender.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'books.json');
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';

// ---------- storage (a JSON file; one reader per install) ----------
let db = { books: [] };
async function load() {
  await mkdir(DATA_DIR, { recursive: true });
  if (existsSync(DB_FILE)) db = JSON.parse(await readFile(DB_FILE, 'utf8'));
}
let saving = Promise.resolve();
function save() {
  saving = saving.then(async () => {
    const tmp = DB_FILE + '.tmp';
    await writeFile(tmp, JSON.stringify(db, null, 2));
    await rename(tmp, DB_FILE);
  });
  return saving;
}

let recCache = null; // { stamp, data }
const stamp = () => JSON.stringify(db.books.map((b) => [b.id, b.rating, b.review, b.updatedAt]));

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

async function body(req) {
  let s = '';
  for await (const chunk of req) {
    s += chunk;
    if (s.length > 1e6) throw new Error('Body too large');
  }
  return s ? JSON.parse(s) : {};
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
    dateRead: str(input.dateRead, 10) || null,
  };
}

// ---------- API ----------
async function api(req, res, url) {
  const p = url.pathname;

  if (p === '/api/books' && req.method === 'GET') return send(res, 200, db.books);

  if (p === '/api/books' && req.method === 'POST') {
    const book = sanitizeBook(await body(req));
    if (!book.title) return send(res, 400, { error: 'Title is required' });
    const now = new Date().toISOString();
    const rec = { id: randomUUID(), ...book, createdAt: now, updatedAt: now };
    db.books.unshift(rec);
    await save();
    return send(res, 201, rec);
  }

  const m = p.match(/^\/api\/books\/([\w-]+)$/);
  if (m) {
    const i = db.books.findIndex((b) => b.id === m[1]);
    if (i < 0) return send(res, 404, { error: 'Not found' });
    if (req.method === 'PUT') {
      const patch = await body(req);
      const merged = sanitizeBook({ ...db.books[i], ...patch });
      db.books[i] = { ...db.books[i], ...merged, updatedAt: new Date().toISOString() };
      await save();
      return send(res, 200, db.books[i]);
    }
    if (req.method === 'DELETE') {
      db.books.splice(i, 1);
      await save();
      res.writeHead(204);
      return res.end();
    }
  }

  if (p === '/api/lookup' && req.method === 'GET') {
    const q = (url.searchParams.get('q') || '').trim();
    if (q.length < 2) return send(res, 200, []);
    return send(res, 200, await searchBooks(q, 8));
  }

  if (p === '/api/recommendations' && req.method === 'GET') {
    const s = stamp();
    if (!recCache || recCache.stamp !== s || url.searchParams.has('refresh')) {
      recCache = { stamp: s, data: await recommend(db.books, { limit: 20 }) };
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
    return res.end(JSON.stringify(db, null, 2));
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
    if (!res.headersSent) send(res, 502, { error: err.message || 'Server error' });
  }
});

await load();
server.listen(PORT, HOST, () => {
  const lan = Object.values(os.networkInterfaces()).flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
  console.log(`BookSearch running at http://localhost:${PORT}`);
  for (const ip of lan) console.log(`  On your iPhone (same Wi-Fi): http://${ip}:${PORT}`);
});
