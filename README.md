# Shelf

A reading log for iPhone that recommends what to read next and checks whether
each recommendation is on the shelf at **Hellertown Area Library**.

## Run it

```sh
npm start            # Node 22.13+; no packages to install
```

The server prints a LAN address such as `http://192.168.1.198:3000`. On your
iPhone (same Wi‑Fi), open that address in Safari, then tap **Share → Add to Home
Screen** to get a full-screen app icon.

`npm test` runs the unit tests.

## Storage

Books live in a SQLite database, `data/shelf.db`, through Node's built-in
`node:sqlite` module (`lib/db.js`). Tables:

| Table | Holds |
|---|---|
| `books` | title, Open Library work ID (unique), year, cover, rating 1–5, review, date read, `shelf` (`read` or `dismissed`), timestamps |
| `book_authors` | ordered authors per book, with Open Library author IDs |
| `book_subjects` | ordered Open Library subject tags per book |

Authors and subjects are deleted with their book. Constraints enforce the
rating range, the `YYYY-MM-DD` date format and one row per Open Library work.
Schema changes are appended to `MIGRATIONS` in `lib/db.js`; `PRAGMA
user_version` records which have run.

Back up by copying `data/shelf.db` while the server is stopped, or download a
JSON export from `/api/export`. `DB_FILE`, `PORT` and `HOST` env vars override
the defaults.

## Importing from Goodreads

Goodreads has no public API, so import uses its library export:

1. In Safari, open <https://www.goodreads.com/review/import>, tap **Export
   Library**, and download the CSV when the link appears.
2. In Shelf, go to **Add → Import from Goodreads** and choose the file.

Books on your **read** shelf come in with stars (0 = unrated), reviews (HTML
stripped), read dates, and Goodreads' "date added" as their shelf position;
other shelves are skipped. Each book is matched on Open Library (ISBN first,
then title + author, preferring the record with the most ratings and subject
tags) to get the subjects the recommender needs. Unmatched books are still
added but don't affect recommendations; the summary lists them. Goodreads book
IDs are stored, so re-importing a newer export only adds new books.

The import runs in the background (`POST /api/import/goodreads`, then poll
`GET /api/import/:id`). 14 books took about 3 seconds in testing; a library of several hundred takes a few minutes.

## How recommendations work (`lib/recommender.js`)

Content-based filtering:

1. **Features.** Each book becomes a sparse vector of Open Library subjects,
   authors, and publication decade. Open Library merges subjects from every
   edition, translations included ("Families", "Familias", "Familles"), so only
   subjects made of English words are kept (`lib/english-words.txt`, from the
   SCOWL word list via Debian's `wamerican`).
2. **TF‑IDF.** Features are weighted by inverse document frequency across all
   books in play, so specific subjects ("generation ships") outweigh generic ones.
   Features found in only one book are dropped (min_df = 2): they can't link two
   books.
3. **Preference.** Each book you've read gets a weight in [‑1, 1]: stars
   (1★ = ‑1, 3★ = 0, 5★ = +1) blended with a lexicon-based sentiment score of
   your review (with negation handling: "did not enjoy" counts as negative).
4. **Profile.** Your taste vector = Σ weight × normalized book vector. Books you
   disliked push the profile *away* from their features. A recommendation you
   mark **Not interested** counts at a fixed −0.4 (weaker than a 1★ read book's
   −1, since you judged it by title and cover) and never comes back.
5. **Candidates.** Top-rated Open Library books in your strongest subjects and
   by your favorite authors.
6. **Scoring.** 78% cosine similarity to your profile + 14% Bayesian-averaged
   community rating + 8% popularity.
7. **Diversity.** Maximal Marginal Relevance (λ = 0.72) re-ranks the list, and
   no author gets more than 3 slots.

"Your taste" lists the subjects that contributed most to the recommendations
shown.

Tap a recommendation for a menu: **Add to My Books** (opens the rating sheet;
the book then counts as read), **Not interested** (hides it, with Undo, and
re-ranks the list), or open it in the Hellertown catalog. Hidden books are
listed at the bottom of For You, where they can be restored.

Each card says why it was picked: the most similar book you liked, plus the
shared subjects that contributed most.

## Library availability (`lib/catalog.js`)

Hellertown's catalog is the SPARK Evergreen OPAC at `hal.sparkpa.org`
(org unit `1172`). There is no public API, so the server:

- searches `ti:<title> au:<surname>` scoped to Hellertown (falling back to a
  keyword search), and parses "N of M copies available at Hellertown Area
  Library" from the results;
- handles Evergreen's `nb_bounce` cookie redirect;
- identifies itself as `BookSearch/1.0`, makes at most 2 requests at a time,
  and caches answers for 30 minutes.

If the library changes its catalog's HTML, `parseResults` is the one place to
update.
