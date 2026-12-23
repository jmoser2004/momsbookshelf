# Shelf

A reading log for iPhone that recommends what to read next and checks whether
each recommendation is on the shelf at **Hellertown Area Library**.

## Run it

```sh
npm start            # Node 18+; no dependencies to install
```

The server prints a LAN address such as `http://192.168.1.198:3000`. On your
iPhone (same Wi‑Fi), open that address in Safari, then tap **Share → Add to Home
Screen** to get a full-screen app icon.

Your books are saved in `data/books.json` (back it up with `GET /api/export`).
`PORT`, `HOST` and `DATA_DIR` env vars override the defaults.

`npm test` runs the unit tests.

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
   disliked push the profile *away* from their features.
5. **Candidates.** Top-rated Open Library books in your strongest subjects and
   by your favorite authors.
6. **Scoring.** 78% cosine similarity to your profile + 14% Bayesian-averaged
   community rating + 8% popularity.
7. **Diversity.** Maximal Marginal Relevance (λ = 0.72) re-ranks the list, and
   no author gets more than 3 slots.

"Your taste" lists the subjects that contributed most to the recommendations
shown.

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
