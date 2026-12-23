import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, parseGoodreadsExport, GoodreadsFormatError } from '../lib/goodreads.js';

const HEADER = 'Book Id,Title,Author,Author l-f,Additional Authors,ISBN,ISBN13,My Rating,Average Rating,Publisher,Binding,Number of Pages,Year Published,Original Publication Year,Date Read,Date Added,Bookshelves,Bookshelves with positions,Exclusive Shelf,My Review,Spoiler,Private Notes,Read Count,Owned Copies';

test('parseCsv handles quotes, doubled quotes, commas and newlines in fields', () => {
  assert.deepEqual(parseCsv('a,"b, c","say ""hi""","line1\nline2"\r\nx,y,z,w\n'),
    [['a', 'b, c', 'say "hi"', 'line1\nline2'], ['x', 'y', 'z', 'w']]);
});

test('parseGoodreadsExport maps a real-format row', () => {
  const csv = `﻿${HEADER}
234225,"Dune (Dune, #1)",Frank Herbert,"Herbert, Frank",,"=""0441172717""","=""9780441172719""",5,4.27,Ace Books,Paperback,688,1990,1965,2024/03/09,2024/01/15,,,read,"Loved it.<br/><br/>The ""spice"" world-building is unreal &amp; deep.",,,1,0
11,The Hitchhiker's Guide to the Galaxy,Douglas Adams,"Adams, Douglas","Eoin Colfer, Someone Else","=""""","=""""",0,4.22,,,,,1979,,2023/06/01,to-read,to-read (#3),to-read,,,,0,0`;
  const [dune, hhgttg] = parseGoodreadsExport(csv);
  assert.deepEqual(dune, {
    goodreadsId: '234225', title: 'Dune (Dune, #1)', authors: ['Frank Herbert'],
    isbn13: '9780441172719', isbn10: '0441172717', rating: 5,
    review: 'Loved it.\n\nThe "spice" world-building is unreal & deep.',
    dateRead: '2024-03-09', dateAdded: '2024-01-15T12:00:00.000Z', year: 1965, shelf: 'read',
  });
  assert.equal(hhgttg.rating, null); // 0 stars = unrated
  assert.equal(hhgttg.isbn13, '');
  assert.deepEqual(hhgttg.authors, ['Douglas Adams', 'Eoin Colfer', 'Someone Else']);
  assert.equal(hhgttg.shelf, 'to-read');
  assert.equal(hhgttg.dateRead, null);
});

test('rejects files that are not Goodreads exports', () => {
  assert.throws(() => parseGoodreadsExport('Title,Author\nDune,Herbert'), GoodreadsFormatError);
  assert.throws(() => parseGoodreadsExport(''), GoodreadsFormatError);
});
