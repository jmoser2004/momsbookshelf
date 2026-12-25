# momsbookshelf

Reading log with book recommendations and Hellertown Area Library availability.

## Run

```sh
npm start    # Node 22.13+
npm test
```

Open the printed LAN address on your iPhone, then **Share → Add to Home Screen**.

Env vars: `PORT`, `HOST`, `DB_FILE` (default `data/shelf.db`).

## Goodreads import

1. In Safari, open <https://www.goodreads.com/review/import>.
2. Tap **Export Library** and download the file.
3. In momsbookshelf: **Add → Import from Goodreads**.

Only the read shelf is imported. Re-importing skips books already added.

## Code

| File | Does |
|---|---|
| `server.js` | HTTP server and API |
| `lib/db.js` | SQLite storage (`books`, `book_authors`, `book_subjects`); migrations |
| `lib/recommender.js` | TF‑IDF content-based recommender with MMR diversity |
| `lib/catalog.js` | Hellertown availability from the SPARK Evergreen catalog (`hal.sparkpa.org`) |
| `lib/openlibrary.js` | Open Library search client |
| `lib/goodreads.js`, `lib/importer.js` | Goodreads CSV parsing and background import |
| `lib/text.js` | Title matching, subject cleanup, review sentiment |
| `lib/english-words.txt` | SCOWL English word list (from Debian `wamerican`), used to drop non-English subjects |
| `public/` | iPhone web app |

## Backup

Copy `data/shelf.db` while the server is stopped, or download `/api/export`.
