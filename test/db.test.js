import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, DuplicateBookError } from '../lib/db.js';

const sample = {
  title: 'Artemis', workKey: '/works/OL1W', authors: ['Andy Weir'], authorKeys: ['OL7234434A'],
  subjects: ['Science fiction', 'Moon'], year: 2017, coverId: 123, rating: 4, review: 'Fun', dateRead: '2026-12-01',
};

test('create, list, get round-trip every field', () => {
  const store = openDb(':memory:');
  const b = store.create(sample);
  assert.equal(b.title, 'Artemis');
  assert.deepEqual(b.authors, ['Andy Weir']);
  assert.deepEqual(b.authorKeys, ['OL7234434A']);
  assert.deepEqual(b.subjects, ['Science fiction', 'Moon']);
  assert.equal(b.rating, 4);
  assert.equal(b.dateRead, '2026-12-01');
  assert.deepEqual(store.list(), [b]);
  assert.deepEqual(store.get(b.id), b);
});

test('update replaces authors and subjects', () => {
  const store = openDb(':memory:');
  const b = store.create(sample);
  const u = store.update(b.id, { ...b, rating: 2, subjects: ['Heists'], authors: ['A. Weir'], authorKeys: [] });
  assert.equal(u.rating, 2);
  assert.deepEqual(u.subjects, ['Heists']);
  assert.deepEqual(u.authors, ['A. Weir']);
  assert.deepEqual(u.authorKeys, []);
  assert.equal(store.update('missing', sample), null);
});

test('delete cascades to authors and subjects', () => {
  const store = openDb(':memory:');
  const b = store.create(sample);
  assert.equal(store.delete(b.id), true);
  assert.equal(store.delete(b.id), false);
  assert.equal(store.db.prepare('SELECT count(*) n FROM book_subjects').get().n, 0);
  assert.equal(store.db.prepare('SELECT count(*) n FROM book_authors').get().n, 0);
});

test('same Open Library work cannot be added twice; manual entries can', () => {
  const store = openDb(':memory:');
  store.create(sample);
  assert.throws(() => store.create(sample), DuplicateBookError);
  store.create({ title: 'Zine', workKey: null });
  store.create({ title: 'Zine 2', workKey: null });
  assert.equal(store.list().length, 3);
});

test('constraints reject bad ratings and dates, and roll back cleanly', () => {
  const store = openDb(':memory:');
  assert.throws(() => store.create({ ...sample, rating: 9 }));
  assert.throws(() => store.create({ ...sample, dateRead: 'yesterday' }));
  assert.equal(store.list().length, 0);
  assert.equal(store.db.prepare('SELECT count(*) n FROM book_subjects').get().n, 0);
});

test('dismissed books are kept apart from the shelf', () => {
  const store = openDb(':memory:');
  store.create(sample);
  store.create({ ...sample, title: 'Nope', workKey: '/works/OL2W', shelf: 'dismissed' });
  assert.deepEqual(store.list('read').map((b) => b.title), ['Artemis']);
  assert.deepEqual(store.list('dismissed').map((b) => b.title), ['Nope']);
  assert.equal(store.list().length, 2);
  assert.throws(() => store.create({ ...sample, shelf: 'dismissed' }), DuplicateBookError);
});

test('adding a dismissed book to the shelf moves it there', () => {
  const store = openDb(':memory:');
  const d = store.create({ ...sample, shelf: 'dismissed', rating: null });
  const r = store.create({ ...sample, shelf: 'read', rating: 5 });
  assert.equal(r.id, d.id);
  assert.equal(r.shelf, 'read');
  assert.equal(r.rating, 5);
  assert.equal(store.list('dismissed').length, 0);
});
