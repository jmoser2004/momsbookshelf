import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sentiment, cleanSubjects, titleSimilarity } from '../lib/text.js';
import { preference, features } from '../lib/recommender.js';
import { parseResults } from '../lib/catalog.js';

test('sentiment reads opinion and negation', () => {
  assert.ok(sentiment('Absolutely loved it, so clever') > 0.5);
  assert.ok(sentiment('Boring and predictable') < -0.5);
  assert.ok(sentiment('I did not enjoy this') < 0);
  assert.equal(sentiment('Read it on vacation.'), 0);
});

test('preference combines stars and review', () => {
  assert.ok(preference(5, '') > 0.7);
  assert.ok(preference(1, 'hated it') <= -0.9);
  assert.ok(preference(3, 'loved it') > 0);
  assert.ok(preference(null, '') > 0);
});

test('cleanSubjects drops noise and foreign duplicates', () => {
  const s = cleanSubjects(['nyt:hardcover-fiction=2021', 'Fiction, science fiction, hard science fiction',
    'Romans, nouvelles', 'Astronautes', 'Survival', 'Accessible book']);
  assert.deepEqual(s.sort(), ['hard science fiction', 'science fiction', 'survival']);
});

test('titleSimilarity tolerates subtitles and articles', () => {
  assert.ok(titleSimilarity('The Hunger Games', 'The hunger games') >= 1);
  assert.ok(titleSimilarity('Artemis', 'Artemis : a novel') >= 0.6);
  assert.ok(titleSimilarity('Dune', 'Wolves of the Calla') < 0.6);
});

test('features include subjects, authors and era', () => {
  const f = features({ subjects: ['Space flight'], authorKeys: ['OL1A'], year: 2014 });
  assert.ok(f.has('s:space flight') && f.has('a:OL1A') && f.has('e:2010'));
});

test('parseResults reads Hellertown copy counts', () => {
  const html = `<div class="results_row row"><a class='search_link' id='record_42' href="#">Artemis : a novel</a>
    <a class="record_author" href="#">Weir, Andy</a>
    <div class="result_call_number">Call Number: FIC WEI</div>
    <div class="result_count"> 0 of 2 copies available at Hellertown Area Library System. </div>
    <div class="result_count"> 0 of 2 copies available at Hellertown Area Library. </div></div>`;
  const [r] = parseResults(html);
  assert.equal(r.recordId, '42');
  assert.equal(r.callNumber, 'FIC WEI');
  assert.equal(r.available, 0);
  assert.equal(r.total, 2);
});

test('English-only subjects: translated edition tags are dropped', () => {
  const s = cleanSubjects(['Families', 'Familias', 'Familles', 'Journaux intimes', 'Ficción juvenil',
    'Parques de diversiones', 'Etc. pour la jeunesse', 'Ke xue huan xiang xiao shuo', 'Dinosaurios',
    'Dinosaurs', 'Greg Heffley (Fictitious character)', 'Astronautes']);
  assert.deepEqual(s.sort(), ['dinosaurs', 'families', 'greg heffley fictitious character']);
});
