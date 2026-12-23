// SQLite storage for the reading log, via Node's built-in node:sqlite module.
//
// Schema:
//   books          one row per book you have an opinion on: shelf = 'read'
//                  (on your shelf, rated/reviewed) or 'dismissed' (a
//                  recommendation you marked "Not interested")
//   book_authors   ordered authors of each book, with Open Library author IDs
//   book_subjects  ordered raw Open Library subject tags of each book
//
// Author and subject rows are deleted with their book (ON DELETE CASCADE).
// Schema changes go in MIGRATIONS; PRAGMA user_version records how many ran.

import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const MIGRATIONS = [
  // 1: initial schema
  `
  CREATE TABLE books (
    id              TEXT PRIMARY KEY,
    work_key        TEXT UNIQUE,                 -- Open Library work, e.g. /works/OL45804W; NULL for manual entries
    title           TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
    subtitle        TEXT NOT NULL DEFAULT '',
    first_published INTEGER,
    cover_id        INTEGER,
    isbn            TEXT,
    rating          INTEGER CHECK (rating BETWEEN 1 AND 5),
    review          TEXT NOT NULL DEFAULT '',
    date_read       TEXT CHECK (date_read IS NULL OR date_read GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL
  ) STRICT;

  CREATE TABLE book_authors (
    book_id    TEXT    NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    position   INTEGER NOT NULL,
    name       TEXT    NOT NULL,
    author_key TEXT,                              -- Open Library author, e.g. OL23919A
    PRIMARY KEY (book_id, position)
  ) STRICT;
  CREATE INDEX book_authors_key ON book_authors(author_key);

  CREATE TABLE book_subjects (
    book_id  TEXT    NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    subject  TEXT    NOT NULL,
    PRIMARY KEY (book_id, position)
  ) STRICT;
  CREATE INDEX book_subjects_subject ON book_subjects(subject);
  `,
  // 2: dismissed recommendations live alongside read books
  `
  ALTER TABLE books ADD COLUMN shelf TEXT NOT NULL DEFAULT 'read' CHECK (shelf IN ('read', 'dismissed'));
  CREATE INDEX books_shelf ON books(shelf);
  `,
  // 3: remember Goodreads book IDs so re-importing an export skips what's already here
  `
  ALTER TABLE books ADD COLUMN goodreads_id TEXT;
  CREATE UNIQUE INDEX books_goodreads_id ON books(goodreads_id) WHERE goodreads_id IS NOT NULL;
  `,
];

export class DuplicateBookError extends Error {}

export function openDb(file) {
  if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');

  // Run pending migrations, each in its own transaction.
  const version = db.prepare('PRAGMA user_version').get().user_version;
  for (let v = version; v < MIGRATIONS.length; v++) {
    transaction(db, () => {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    });
  }
  return new BookStore(db);
}

function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

class BookStore {
  constructor(db) {
    this.db = db;
    this.q = {
      allBooks: db.prepare('SELECT * FROM books ORDER BY created_at DESC, rowid DESC'),
      oneBook: db.prepare('SELECT * FROM books WHERE id = ?'),
      byWorkKey: db.prepare('SELECT id, shelf FROM books WHERE work_key = ?'),
      byGoodreadsId: db.prepare('SELECT id FROM books WHERE goodreads_id = ?'),
      allAuthors: db.prepare('SELECT * FROM book_authors ORDER BY book_id, position'),
      authorsOf: db.prepare('SELECT * FROM book_authors WHERE book_id = ? ORDER BY position'),
      allSubjects: db.prepare('SELECT * FROM book_subjects ORDER BY book_id, position'),
      subjectsOf: db.prepare('SELECT * FROM book_subjects WHERE book_id = ? ORDER BY position'),
      insertBook: db.prepare(`
        INSERT INTO books (id, work_key, title, subtitle, first_published, cover_id, isbn,
                           rating, review, date_read, shelf, goodreads_id, created_at, updated_at)
        VALUES (:id, :workKey, :title, :subtitle, :year, :coverId, :isbn,
                :rating, :review, :dateRead, :shelf, :goodreadsId, :createdAt, :updatedAt)`),
      updateBook: db.prepare(`
        UPDATE books SET work_key = :workKey, title = :title, subtitle = :subtitle,
          first_published = :year, cover_id = :coverId, isbn = :isbn, rating = :rating,
          review = :review, date_read = :dateRead, shelf = :shelf,
          goodreads_id = COALESCE(:goodreadsId, goodreads_id), updated_at = :updatedAt
        WHERE id = :id`),
      deleteBook: db.prepare('DELETE FROM books WHERE id = ?'),
      clearAuthors: db.prepare('DELETE FROM book_authors WHERE book_id = ?'),
      clearSubjects: db.prepare('DELETE FROM book_subjects WHERE book_id = ?'),
      insertAuthor: db.prepare('INSERT INTO book_authors (book_id, position, name, author_key) VALUES (?, ?, ?, ?)'),
      insertSubject: db.prepare('INSERT INTO book_subjects (book_id, position, subject) VALUES (?, ?, ?)'),
    };
  }

  /** Books newest first, in the shape the API and recommender use. shelf: 'read' | 'dismissed' | undefined (all). */
  list(shelf) {
    const authors = groupBy(this.q.allAuthors.all());
    const subjects = groupBy(this.q.allSubjects.all());
    return this.q.allBooks.all()
      .filter((row) => !shelf || row.shelf === shelf)
      .map((row) => toBook(row, authors.get(row.id), subjects.get(row.id)));
  }

  get(id) {
    const row = this.q.oneBook.get(id);
    return row ? toBook(row, this.q.authorsOf.all(id), this.q.subjectsOf.all(id)) : null;
  }

  create(book) {
    // Adding a book you once dismissed moves that row onto your shelf.
    const prior = book.workKey ? this.q.byWorkKey.get(book.workKey) : null;
    if (prior) {
      if (prior.shelf === 'dismissed' && (book.shelf ?? 'read') === 'read') return this.update(prior.id, book);
      throw new DuplicateBookError(prior.shelf === 'read'
        ? 'That book is already on your shelf'
        : 'That book is already hidden from recommendations');
    }
    const now = new Date().toISOString();
    const id = randomUUID();
    transaction(this.db, () => {
      try {
        // Imports pass createdAt (e.g. Goodreads "Date Added") so the shelf keeps its order.
        this.q.insertBook.run(params({ ...book, id, createdAt: book.createdAt || now, updatedAt: now }));
      } catch (err) {
        if (/UNIQUE constraint failed: books\.work_key/.test(err.message)) {
          throw new DuplicateBookError('That book is already on your shelf');
        }
        throw err;
      }
      this.#writeChildren(id, book);
    });
    return this.get(id);
  }

  update(id, book) {
    const found = transaction(this.db, () => {
      let res;
      try {
        const p = params({ ...book, id, updatedAt: new Date().toISOString() });
        delete p.createdAt; // UPDATE never changes created_at
        res = this.q.updateBook.run(p);
      } catch (err) {
        if (/UNIQUE constraint failed: books\.work_key/.test(err.message)) {
          throw new DuplicateBookError('That book is already on your shelf');
        }
        throw err;
      }
      if (!res.changes) return false;
      this.q.clearAuthors.run(id);
      this.q.clearSubjects.run(id);
      this.#writeChildren(id, book);
      return true;
    });
    return found ? this.get(id) : null;
  }

  hasGoodreadsId(goodreadsId) {
    return !!this.q.byGoodreadsId.get(goodreadsId);
  }

  delete(id) {
    return this.q.deleteBook.run(id).changes > 0;
  }

  close() {
    this.db.close();
  }

  #writeChildren(id, book) {
    const names = book.authors || [];
    const keys = book.authorKeys || [];
    for (let i = 0; i < Math.max(names.length, keys.length); i++) {
      this.q.insertAuthor.run(id, i, names[i] || '', keys[i] || null);
    }
    (book.subjects || []).forEach((s, i) => this.q.insertSubject.run(id, i, s));
  }
}

function groupBy(rows) {
  const m = new Map();
  for (const r of rows) {
    if (!m.has(r.book_id)) m.set(r.book_id, []);
    m.get(r.book_id).push(r);
  }
  return m;
}

function params(b) {
  return {
    id: b.id,
    workKey: b.workKey ?? null,
    title: b.title,
    subtitle: b.subtitle ?? '',
    year: b.year ?? null,
    coverId: b.coverId ?? null,
    isbn: b.isbn ?? null,
    rating: b.rating ?? null,
    review: b.review ?? '',
    dateRead: b.dateRead ?? null,
    shelf: b.shelf ?? 'read',
    goodreadsId: b.goodreadsId ?? null,
    createdAt: b.createdAt,
    updatedAt: b.updatedAt,
  };
}

function toBook(row, authors = [], subjects = []) {
  return {
    id: row.id,
    workKey: row.work_key,
    title: row.title,
    subtitle: row.subtitle,
    authors: authors.map((a) => a.name).filter(Boolean),
    authorKeys: authors.map((a) => a.author_key).filter(Boolean),
    subjects: subjects.map((s) => s.subject),
    year: row.first_published,
    coverId: row.cover_id,
    isbn: row.isbn,
    rating: row.rating,
    review: row.review,
    dateRead: row.date_read,
    shelf: row.shelf,
    goodreadsId: row.goodreads_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
