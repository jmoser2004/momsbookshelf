// Parse a Goodreads library export (My Books → Import and export → Export Library).
//
// The file is CSV with a header row. Columns used (matched by name, so
// reordering or new columns don't break it):
//   Book Id, Title, Author, Additional Authors, ISBN, ISBN13, My Rating,
//   Original Publication Year, Year Published, Date Read, Date Added,
//   Exclusive Shelf ("read" | "to-read" | "currently-reading" | custom), My Review
// ISBNs come wrapped as ="0441172717" so spreadsheets keep leading zeros.
// Reviews may contain HTML such as <br/>.

/** RFC 4180 CSV: quoted fields, doubled quotes, newlines inside quotes. */
export function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((f) => f.trim()));
}

const unwrapIsbn = (s = '') => s.replace(/^="?|"$/g, '').replace(/[^0-9Xx]/g, '').toUpperCase();

function gdDate(s = '') {
  const m = s.trim().match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
  return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : null;
}

function reviewText(html = '') {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>\s*<p>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export class GoodreadsFormatError extends Error {}

/** Returns one entry per book in the export. */
export function parseGoodreadsExport(text) {
  const rows = parseCsv(text.replace(/^﻿/, ''));
  if (!rows.length) throw new GoodreadsFormatError('The file is empty');
  const header = rows[0].map((h) => h.trim());
  const col = (name) => header.indexOf(name);
  for (const required of ['Book Id', 'Title', 'Author', 'Exclusive Shelf']) {
    if (col(required) < 0) {
      throw new GoodreadsFormatError("This doesn't look like a Goodreads library export (no \"" + required + '" column)');
    }
  }
  const get = (r, name) => (col(name) >= 0 ? (r[col(name)] ?? '').trim() : '');

  return rows.slice(1).map((r) => {
    const year = parseInt(get(r, 'Original Publication Year') || get(r, 'Year Published'), 10);
    const rating = parseInt(get(r, 'My Rating'), 10);
    const extra = get(r, 'Additional Authors').split(',').map((a) => a.trim()).filter(Boolean);
    const dateAdded = gdDate(get(r, 'Date Added'));
    return {
      goodreadsId: get(r, 'Book Id'),
      title: get(r, 'Title'),
      authors: [get(r, 'Author'), ...extra].filter(Boolean),
      isbn13: unwrapIsbn(get(r, 'ISBN13')),
      isbn10: unwrapIsbn(get(r, 'ISBN')),
      rating: rating >= 1 && rating <= 5 ? rating : null, // 0 = not rated
      review: reviewText(get(r, 'My Review')),
      dateRead: gdDate(get(r, 'Date Read')),
      dateAdded: dateAdded ? `${dateAdded}T12:00:00.000Z` : null,
      year: Number.isInteger(year) && year > 0 ? year : null,
      shelf: get(r, 'Exclusive Shelf') || 'read',
    };
  }).filter((b) => b.goodreadsId && b.title);
}
