const $ = (s) => document.querySelector(s);
const esc = (s = '') => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const cover = (id, size = 'M') => (id ? `https://covers.openlibrary.org/b/id/${id}-${size}.jpg` : '');

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), 2200);
}

function coverHTML(book, cls = '') {
  if (book.coverId) return `<img class="cover ${cls}" src="${cover(book.coverId)}" alt="" loading="lazy">`;
  return `<div class="cover cover-fallback ${cls}" aria-hidden="true">${esc(book.title).slice(0, 40)}</div>`;
}
const starsHTML = (n) => n
  ? `<span class="rating" aria-label="${n} of 5 stars">${'★'.repeat(n)}<span class="off">${'★'.repeat(5 - n)}</span></span>`
  : '<span class="rating"><span class="off">Not rated</span></span>';

// ---------- state ----------
let books = [];
let recs = null;
let recsStamp = '';
const availability = new Map(); // workKey -> result

// ---------- navigation ----------
const TITLES = { books: 'My Books', add: 'Add a Book', recs: 'For You' };
function go(view) {
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${view}`));
  document.querySelectorAll('.tab').forEach((t) => {
    const on = t.dataset.go === view;
    t.classList.toggle('active', on);
    on ? t.setAttribute('aria-current', 'page') : t.removeAttribute('aria-current');
  });
  $('#screen-title').textContent = TITLES[view];
  updateSubtitle(view);
  window.scrollTo({ top: 0 });
  if (view === 'add') setTimeout(() => $('#search-input').focus(), 50);
  if (view === 'recs') loadRecs();
  history.replaceState(null, '', `#${view}`);
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-go]');
  if (b) go(b.dataset.go);
});

function updateSubtitle(view) {
  const sub = $('#screen-sub');
  if (view === 'books') {
    sub.textContent = books.length ? `${books.length} book${books.length === 1 ? '' : 's'} read` : '';
  } else if (view === 'add') {
    sub.textContent = 'Search Open Library';
  } else {
    sub.textContent = 'Checked against Hellertown Area Library';
  }
}

// ---------- my books ----------
async function loadBooks() {
  books = await api('/api/books');
  renderBooks();
}
function renderBooks() {
  $('#books-empty').classList.toggle('hidden', books.length > 0);
  $('#book-list').innerHTML = books.map((b) => `
    <li><button class="card" data-edit="${b.id}">
      ${coverHTML(b)}
      <div>
        <h3>${esc(b.title)}</h3>
        <p class="by">${esc(b.authors.join(', ') || 'Unknown author')}</p>
        ${starsHTML(b.rating)}
        ${b.review ? `<p class="excerpt">${esc(b.review)}</p>` : ''}
      </div>
    </button></li>`).join('');
  if ($('#view-books').classList.contains('active')) updateSubtitle('books');
}
$('#book-list').addEventListener('click', (e) => {
  const b = e.target.closest('[data-edit]');
  if (b) openSheet(books.find((x) => x.id === b.dataset.edit));
});

// ---------- add / search ----------
let searchTimer, searchSeq = 0, lastResults = [];
$('#search-input').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, 350);
});
$('#search-form').addEventListener('submit', (e) => {
  e.preventDefault();
  clearTimeout(searchTimer);
  runSearch();
  $('#search-input').blur();
});
async function runSearch() {
  const q = $('#search-input').value.trim();
  const seq = ++searchSeq;
  if (q.length < 2) {
    $('#search-results').innerHTML = '';
    $('#search-status').textContent = '';
    $('#manual-add').classList.add('hidden');
    return;
  }
  $('#search-status').textContent = 'Searching…';
  try {
    const results = await api(`/api/lookup?q=${encodeURIComponent(q)}`);
    if (seq !== searchSeq) return;
    lastResults = results;
    $('#search-status').textContent = results.length ? '' : 'No matches found.';
    $('#search-results').innerHTML = results.map((r, i) => {
      const have = books.some((b) => b.workKey && b.workKey === r.workKey);
      return `<li><button class="card" data-pick="${i}">
        ${coverHTML(r)}
        <div>
          <h3>${esc(r.title)}</h3>
          <p class="by">${esc(r.authors.slice(0, 2).join(', ') || 'Unknown author')}${r.year ? ` · ${r.year}` : ''}</p>
          ${have ? '<p class="why">Already on your shelf</p>' : ''}
        </div>
      </button></li>`;
    }).join('');
    $('#manual-add').classList.remove('hidden');
  } catch (err) {
    if (seq === searchSeq) $('#search-status').textContent = `Search failed: ${err.message}`;
  }
}
$('#search-results').addEventListener('click', (e) => {
  const b = e.target.closest('[data-pick]');
  if (b) openSheet(null, lastResults[+b.dataset.pick]);
});
$('#manual-add').addEventListener('click', () => {
  openSheet(null, { title: $('#search-input').value.trim(), authors: [] });
});

// ---------- editor sheet ----------
const sheet = $('#sheet');
let editing = null; // { id?, base }
let rating = 0;

const starRow = $('.star-row');
starRow.innerHTML = [1, 2, 3, 4, 5].map((n) => `<button type="button" data-star="${n}" aria-label="${n} star${n > 1 ? 's' : ''}">★</button>`).join('');
starRow.addEventListener('click', (e) => {
  const b = e.target.closest('[data-star]');
  if (!b) return;
  const n = +b.dataset.star;
  setStars(rating === n ? 0 : n); // tap the same star again to clear
});
function setStars(n) {
  rating = n;
  starRow.querySelectorAll('button').forEach((b) => {
    const on = +b.dataset.star <= n;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on);
  });
}

function openSheet(existing, picked) {
  const base = existing || picked || {};
  editing = { id: existing?.id, base };
  const img = $('#f-cover');
  if (base.coverId) { img.src = cover(base.coverId); img.classList.remove('hidden'); } else img.classList.add('hidden');
  $('#f-title').value = base.title || '';
  $('#f-author').value = (base.authors || []).join(', ');
  $('#f-review').value = existing?.review || '';
  $('#f-date').value = existing?.dateRead || new Date().toISOString().slice(0, 10);
  setStars(existing?.rating || 0);
  $('#f-delete').classList.toggle('hidden', !existing);
  $('#f-save').textContent = existing ? 'Save' : 'Add to shelf';
  sheet.showModal();
}
$('#f-cancel').addEventListener('click', () => sheet.close());
sheet.addEventListener('click', (e) => { if (e.target === sheet) sheet.close(); });

$('#book-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const { id, base } = editing;
  const authorsText = $('#f-author').value.trim();
  const authorsChanged = authorsText !== (base.authors || []).join(', ');
  const payload = {
    ...base,
    title: $('#f-title').value.trim(),
    authors: authorsText ? authorsText.split(/\s*,\s*/) : [],
    authorKeys: authorsChanged ? [] : base.authorKeys || [],
    rating: rating || null,
    review: $('#f-review').value.trim(),
    dateRead: $('#f-date').value || null,
  };
  if (!payload.title) return;
  $('#f-save').disabled = true;
  try {
    if (id) await api(`/api/books/${id}`, { method: 'PUT', body: payload });
    else await api('/api/books', { method: 'POST', body: payload });
    sheet.close();
    await loadBooks();
    toast(id ? 'Saved' : 'Added to your shelf');
    if (!id) {
      $('#search-input').value = '';
      $('#search-results').innerHTML = '';
      $('#manual-add').classList.add('hidden');
      go('books');
    }
  } catch (err) {
    toast(err.message);
  } finally {
    $('#f-save').disabled = false;
  }
});
$('#f-delete').addEventListener('click', async () => {
  if (!editing?.id || !confirm('Remove this book from your shelf?')) return;
  await api(`/api/books/${editing.id}`, { method: 'DELETE' });
  sheet.close();
  await loadBooks();
  toast('Removed');
});

// ---------- recommendations ----------
async function loadRecs(force = false) {
  const stamp = JSON.stringify(books.map((b) => [b.id, b.rating, b.review]));
  if (recs && stamp === recsStamp && !force) return renderRecs();
  if (!books.length) {
    recs = null;
    $('#rec-list').innerHTML = '';
    $('#taste').classList.add('hidden');
    $('#rec-controls').classList.add('hidden');
    $('#recs-status').textContent = 'Add and rate a few books first, and recommendations will appear here.';
    return;
  }
  $('#recs-status').textContent = 'Reading your shelf and finding books…';
  $('#rec-list').innerHTML = '';
  try {
    recs = await api(`/api/recommendations${force ? '?refresh=1' : ''}`);
    recsStamp = stamp;
    renderRecs();
    checkAllAvailability();
  } catch (err) {
    $('#recs-status').textContent = `Couldn't load recommendations: ${err.message}`;
  }
}
$('#refresh-recs').addEventListener('click', () => { availability.clear(); loadRecs(true); });
$('#only-available').addEventListener('change', renderRecs);

function availHTML(r) {
  const a = availability.get(r.workKey);
  if (!a) return '<span class="avail loading"><span class="dot"></span>Checking Hellertown…</span>';
  if (a.status === 'error') return '<span class="avail error">Catalog unavailable</span>';
  if (a.status === 'not_owned') return `<a class="avail not_owned" href="${esc(a.catalogUrl)}" target="_blank" rel="noopener">Not in Hellertown's collection</a>`;
  const label = a.status === 'available'
    ? `On the shelf · ${a.available} of ${a.total}`
    : `All ${a.total} checked out · place a hold`;
  return `<a class="avail ${a.status}" href="${esc(a.recordUrl)}" target="_blank" rel="noopener"><span class="dot"></span>${label}</a>
    ${a.callNumber ? `<span class="callno">${esc(a.callNumber)}</span>` : ''}`;
}

function renderRecs() {
  if (!recs) return;
  const list = recs.recommendations;
  $('#taste').classList.toggle('hidden', !recs.profile.length);
  $('#taste-chips').innerHTML = recs.profile.map((s) => `<span class="chip">${esc(s)}</span>`).join('');
  $('#rec-controls').classList.toggle('hidden', !list.length);

  const onlyAvail = $('#only-available').checked;
  const shown = onlyAvail ? list.filter((r) => availability.get(r.workKey)?.status === 'available') : list;
  const pending = list.some((r) => !availability.has(r.workKey));

  $('#recs-status').textContent = !list.length
    ? 'No recommendations yet. Try rating a few more books highly.'
    : onlyAvail && !shown.length ? (pending ? 'Checking the catalog…' : 'None of these are on the shelf right now.') : '';

  $('#rec-list').innerHTML = shown.map((r) => {
    const why = [];
    if (r.similarTo) why.push(`Because you liked <b>${esc(r.similarTo)}</b>`);
    if (r.because.length) why.push(esc(r.because.slice(0, 3).join(' · ')));
    return `<li class="card" data-rec="${esc(r.workKey)}">
      ${coverHTML(r)}
      <div>
        <span class="match" title="How closely this matches your taste">${r.match}%</span>
        <h3>${esc(r.title)}</h3>
        <p class="by">${esc(r.authors.slice(0, 2).join(', '))}${r.year ? ` · ${r.year}` : ''}</p>
        ${why.length ? `<p class="why">${why.join('<br>')}</p>` : ''}
        <div class="avail-slot">${availHTML(r)}</div>
      </div>
    </li>`;
  }).join('');
}

async function checkAllAvailability() {
  const list = recs?.recommendations || [];
  // The server rate-limits the catalog requests; fire these off and fill in as they land.
  await Promise.all(list.map(async (r) => {
    if (availability.has(r.workKey)) return;
    try {
      const a = await api(`/api/availability?title=${encodeURIComponent(r.title)}&author=${encodeURIComponent(r.authors[0] || '')}`);
      availability.set(r.workKey, a);
    } catch {
      availability.set(r.workKey, { status: 'error' });
    }
    const slot = document.querySelector(`[data-rec="${CSS.escape(r.workKey)}"] .avail-slot`);
    if (slot) slot.innerHTML = availHTML(r);
    if ($('#only-available').checked) renderRecs();
  }));
}

// ---------- boot ----------
await loadBooks();
go(['books', 'add', 'recs'].includes(location.hash.slice(1)) ? location.hash.slice(1) : 'books');
