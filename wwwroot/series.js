let seriesFilter = "all";
let seriesQuery = "";

const seriesWordNumbers = {
  en: 1, ett: 1, one: 1, to: 2, two: 2, tre: 3, three: 3, fire: 4, four: 4, fem: 5, five: 5,
  seks: 6, six: 6, sju: 7, syv: 7, seven: 7, åtte: 8, eight: 8, ni: 9, nine: 9, ti: 10, ten: 10,
  elleve: 11, eleven: 11, tolv: 12, twelve: 12
};
const seriesRomanValues = { i: 1, v: 5, x: 10, l: 50 };
const seriesKeywords = "bok|book|bind|del|vol\\.?|volume|part|nr\\.?|no\\.?|episode|kapittel";

function seriesRomanToNumber(text) {
  const value = String(text).toLowerCase();
  if (!/^[ivxl]+$/.test(value)) return null;
  let total = 0;
  for (let i = 0; i < value.length; i++) {
    const current = seriesRomanValues[value[i]];
    const next = seriesRomanValues[value[i + 1]] || 0;
    total += current < next ? -current : current;
  }
  return total > 0 && total <= 50 ? total : null;
}

function seriesTokenToNumber(token) {
  const value = String(token).toLowerCase();
  if (/^\d+$/.test(value)) {
    const number = Number(value);
    return number > 0 && number < 1000 && !(number >= 1900 && number <= 2100) ? number : null;
  }
  return seriesWordNumbers[value] ?? seriesRomanToNumber(value);
}

function parseVolumeNumber(title) {
  const text = String(title ?? "");
  const patterns = [
    /#\s*(\d+)/,
    new RegExp(`\\b(?:${seriesKeywords})\\s*([\\p{L}\\d]+)`, "iu"),
    /\((\d+)\)/,
    /(?:^|[\s:,-])([ivxl]+)\s*$/i
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    const number = match ? seriesTokenToNumber(match[1]) : null;
    if (number) return number;
  }
  const numbers = [...text.matchAll(/\d+/g)].map(match => seriesTokenToNumber(match[0])).filter(Boolean);
  return numbers.length ? numbers[numbers.length - 1] : null;
}

function buildSeriesShelves() {
  const map = new Map();
  libraryBooks().forEach(book => {
    const name = String(book.series ?? "").trim();
    if (!name || book.noSeries) return;
    const key = groupKey(name);
    if (!map.has(key)) map.set(key, { name, books: [] });
    map.get(key).books.push({ book, number: parseVolumeNumber(book.fullTitle ?? book.title) });
  });
  return [...map.values()].map(shelf => {
    shelf.books.sort((a, b) => (a.number ?? Infinity) - (b.number ?? Infinity) || bookCollator.compare(a.book.title, b.book.title));
    const numbers = [...new Set(shelf.books.map(entry => entry.number).filter(Boolean))];
    const first = numbers.length ? Math.min(...numbers) : 0;
    const last = numbers.length ? Math.max(...numbers) : 0;
    shelf.missing = numbers.length && last - first <= 40 ? Array.from({ length: last - first + 1 }, (_, i) => first + i).filter(n => !numbers.includes(n)) : [];
    shelf.authors = [...new Set(shelf.books.flatMap(entry => authorsOf(entry.book)))];
    shelf.readCount = shelf.books.filter(entry => entry.book.read).length;
    shelf.reading = shelf.books.some(entry => entry.book.isCurrentlyReading && !entry.book.read);
    shelf.complete = shelf.readCount === shelf.books.length;
    shelf.ongoing = !shelf.complete && (shelf.reading || shelf.readCount > 0);
    return shelf;
  });
}

function seriesShelfMatches(shelf) {
  if (seriesQuery && !groupKey(shelf.name).includes(seriesQuery)) return false;
  if (seriesFilter === "ongoing") return shelf.ongoing;
  if (seriesFilter === "complete") return shelf.complete;
  if (seriesFilter === "gaps") return shelf.missing.length > 0;
  return true;
}

function ensureSeriesOverviewShell(panel) {
  if (panel.querySelector(".so-toolbar")) return;
  panel.innerHTML = `<div class="so-stats" id="seriesStats"></div>
    <div class="so-toolbar">
      <div class="group-switch" role="group" aria-label="Filtrer serier">
        <button type="button" data-series-filter="all">Alle</button>
        <button type="button" data-series-filter="ongoing">Pågående</button>
        <button type="button" data-series-filter="complete">Fullførte</button>
        <button type="button" data-series-filter="gaps">Har hull</button>
      </div>
      <input type="search" id="seriesSearch" class="so-search" placeholder="Søk i serienavn …" aria-label="Søk i serienavn" autocomplete="off">
    </div>
    <div class="so-shelves" id="seriesShelves"></div>`;
  panel.querySelectorAll("[data-series-filter]").forEach(button => button.addEventListener("click", () => {
    seriesFilter = button.dataset.seriesFilter;
    renderSeriesOverview();
  }));
  byId("seriesSearch").addEventListener("input", event => {
    seriesQuery = groupKey(event.target.value);
    renderSeriesOverview();
  });
}

function seriesSpine(entry) {
  const { book, number } = entry;
  const state = book.read ? "read" : book.isCurrentlyReading ? "reading" : "unread";
  const label = `${book.title}${number ? ` (bind ${number})` : ""}${book.read ? " – lest" : book.isCurrentlyReading ? " – leser nå" : ""}`;
  const button = document.createElement("button");
  button.type = "button";
  button.className = `so-book so-${state}`;
  button.title = label;
  button.setAttribute("aria-label", `Åpne ${label}`);
  const cover = book.coverUrl
    ? `<img src="${escapeText(book.coverUrl)}" alt="" loading="lazy">`
    : `<span class="so-fallback">${escapeText(book.title)}</span>`;
  button.innerHTML = `${cover}<span class="so-number">${number ?? "?"}</span>${book.read ? `<span class="so-check" aria-hidden="true">✓</span>` : ""}`;
  button.addEventListener("click", () => openBook(book));
  return button;
}

function seriesGap(number) {
  const gap = document.createElement("div");
  gap.className = "so-book so-gap";
  gap.title = `Mangler bind ${number}`;
  gap.innerHTML = `<span class="so-gap-number">${number}</span><span class="so-gap-label">Mangler bind ${number}</span>`;
  return gap;
}

function seriesShelfElement(shelf) {
  const article = document.createElement("article");
  article.className = `so-shelf${shelf.complete ? " so-complete" : ""}`;
  const percent = Math.round(shelf.readCount / shelf.books.length * 100);
  const status = shelf.complete ? "Fullført" : shelf.reading ? "Leser nå" : shelf.ongoing ? "Pågående" : "Ikke startet";
  const gaps = shelf.missing.length ? `<span class="so-badge so-badge-gap">${shelf.missing.length} hull</span>` : "";
  article.innerHTML = `<header class="so-head">
      <div><h3>${escapeText(shelf.name)}</h3><p>${escapeText(shelf.authors.join(", ") || "Ukjent forfatter")}</p></div>
      <div class="so-badges"><span class="so-badge">${status}</span>${gaps}</div>
    </header>
    <div class="so-progress"><div class="so-bar" role="progressbar" aria-valuemin="0" aria-valuemax="${shelf.books.length}" aria-valuenow="${shelf.readCount}" aria-label="Fremdrift for ${escapeText(shelf.name)}"><span style="width:${percent}%"></span></div>
      <small>${shelf.readCount} av ${shelf.books.length} bind lest</small></div>`;
  const row = document.createElement("div");
  row.className = "so-row";
  const items = shelf.books.map(entry => ({ number: entry.number, node: seriesSpine(entry) }));
  shelf.missing.forEach(number => items.push({ number, node: seriesGap(number) }));
  items.sort((a, b) => (a.number ?? Infinity) - (b.number ?? Infinity));
  row.append(...items.map(item => item.node));
  article.append(row);
  return article;
}

function renderSeriesOverview() {
  const panel = byId("seriesOverviewPanel");
  if (!panel) return;
  ensureSeriesOverviewShell(panel);
  const all = buildSeriesShelves();
  const stats = [
    ["Serier", all.length],
    ["Fullførte", all.filter(shelf => shelf.complete).length],
    ["Pågående", all.filter(shelf => shelf.ongoing).length],
    ["Med hull", all.filter(shelf => shelf.missing.length).length]
  ];
  byId("seriesStats").innerHTML = stats.map(([label, value]) => `<div class="so-stat"><strong>${value}</strong><span>${label}</span></div>`).join("");
  panel.querySelectorAll("[data-series-filter]").forEach(button => {
    const active = button.dataset.seriesFilter === seriesFilter;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });
  const shelves = all.filter(seriesShelfMatches)
    .sort((a, b) => Number(b.ongoing) - Number(a.ongoing) || bookCollator.compare(a.name, b.name));
  const container = byId("seriesShelves");
  container.replaceChildren();
  if (!shelves.length) {
    const empty = document.createElement("p");
    empty.className = "statistics-empty";
    empty.textContent = all.length ? "Ingen serier matcher filteret." : "Ingen serier funnet ennå.";
    container.append(empty);
    return;
  }
  container.append(...shelves.map(seriesShelfElement));
}

function renderSeriesReadingOrder() {
  const panel = byId("seriesReadingOrderPanel");
  if (!panel) return;
  const shelves = buildSeriesShelves()
    .filter(shelf => !shelf.complete)
    .map(shelf => ({
      ...shelf,
      next: shelf.books.find(entry => !entry.book.read),
      current: shelf.books.find(entry => entry.book.isCurrentlyReading && !entry.book.read)
    }))
    .filter(shelf => shelf.next)
    .sort((a, b) => Number(Boolean(b.current)) - Number(Boolean(a.current))
      || Number(b.readCount > 0) - Number(a.readCount > 0)
      || bookCollator.compare(a.name, b.name));

  panel.replaceChildren();
  const intro = document.createElement("p");
  intro.className = "series-order-intro";
  intro.textContent = "Seriene er sortert med bøkene i antatt leseorden. Neste uleste bok er markert først; bindnummer hentes fra tittelen der det finnes.";
  panel.append(intro);
  if (!shelves.length) {
    const empty = document.createElement("p");
    empty.className = "statistics-empty";
    empty.textContent = "Alle registrerte serier er lest ferdig.";
    panel.append(empty);
    return;
  }

  const list = document.createElement("div");
  list.className = "series-order-list";
  shelves.forEach(shelf => {
    const card = document.createElement("article");
    card.className = "series-order-card";
    const next = shelf.next;
    const nextBook = document.createElement("button");
    nextBook.type = "button";
    nextBook.className = "series-order-next";
    const cover = next.book.coverUrl
      ? `<img src="${escapeText(next.book.coverUrl)}" alt="" loading="lazy">`
      : `<span class="series-order-cover-fallback">${escapeText(next.book.title)}</span>`;
    nextBook.innerHTML = `${cover}<span><small>${next.book.isCurrentlyReading ? "Leser nå" : "Neste uleste bok"}${next.number ? ` · bind ${next.number}` : " · bindnummer ukjent"}</small><strong>${escapeText(next.book.title)}</strong><span>${escapeText(authorsOf(next.book).join(", ") || "Ukjent forfatter")}</span></span>`;
    nextBook.addEventListener("click", () => openBook(next.book));
    const heading = document.createElement("header");
    heading.className = "series-order-heading";
    const progress = Math.round(shelf.readCount / shelf.books.length * 100);
    heading.innerHTML = `<div><h3>${escapeText(shelf.name)}</h3><span>${shelf.readCount} av ${shelf.books.length} lest</span></div><div class="so-bar" role="progressbar" aria-valuemin="0" aria-valuemax="${shelf.books.length}" aria-valuenow="${shelf.readCount}" aria-label="Fremdrift for ${escapeText(shelf.name)}"><span style="width:${progress}%"></span></div>`;
    const remaining = document.createElement("div");
    remaining.className = "series-order-remaining";
    shelf.books.filter(entry => !entry.book.read && entry.book.id !== next.book.id).forEach(entry => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "series-order-item";
      item.textContent = `${entry.number ? `Bind ${entry.number}: ` : "Uten bindnummer: "}${entry.book.title}`;
      item.addEventListener("click", () => openBook(entry.book));
      remaining.append(item);
    });
    card.append(heading, nextBook);
    if (remaining.childElementCount) {
      const label = document.createElement("p");
      label.className = "series-order-label";
      label.textContent = "Deretter";
      card.append(label, remaining);
    }
    list.append(card);
  });
  panel.append(list);
}

let authorQuery = "";

function buildAuthorShelves() {
  const map = new Map();
  libraryBooks().forEach(book => {
    const name = authorsOf(book)[0] || "Ukjent forfatter";
    const key = groupKey(name);
    if (!map.has(key)) map.set(key, { name, books: [] });
    map.get(key).books.push(book);
  });
  return [...map.values()].map(shelf => {
    shelf.books.sort((a, b) => bookCollator.compare(a.title, b.title));
    shelf.series = [...new Set(shelf.books.map(book => book.series).filter(Boolean))].sort(bookCollator.compare);
    shelf.readCount = shelf.books.filter(book => book.read).length;
    shelf.reading = shelf.books.some(book => book.isCurrentlyReading && !book.read);
    shelf.complete = shelf.readCount === shelf.books.length;
    return shelf;
  });
}

function authorSpine(book) {
  const state = book.read ? "read" : book.isCurrentlyReading ? "reading" : "unread";
  const label = `${book.title}${book.read ? " – lest" : book.isCurrentlyReading ? " – leser nå" : ""}`;
  const button = document.createElement("button");
  button.type = "button";
  button.className = `so-book so-${state}`;
  button.title = label;
  button.setAttribute("aria-label", `Åpne ${label}`);
  const cover = book.coverUrl
    ? `<img src="${escapeText(book.coverUrl)}" alt="" loading="lazy">`
    : `<span class="so-fallback">${escapeText(book.title)}</span>`;
  button.innerHTML = `${cover}${book.read ? `<span class="so-check" aria-hidden="true">✓</span>` : ""}`;
  button.addEventListener("click", () => openBook(book));
  return button;
}

function authorShelfElement(shelf) {
  const article = document.createElement("article");
  article.className = `so-shelf${shelf.complete ? " so-complete" : ""}`;
  const percent = Math.round(shelf.readCount / shelf.books.length * 100);
  const status = shelf.complete ? "Alle lest" : shelf.reading ? "Leser nå" : shelf.readCount > 0 ? "Pågående" : "Ikke startet";
  const count = `${shelf.books.length} ${shelf.books.length === 1 ? "bok" : "bøker"}`;
  article.innerHTML = `<header class="so-head">
      <div><h3>${escapeText(shelf.name)}</h3><p>${count}${shelf.series.length ? ` · Serier: ${shelf.series.map(escapeText).join(", ")}` : ""}</p></div>
      <div class="so-badges"><span class="so-badge">${status}</span></div>
    </header>
    <div class="so-progress"><div class="so-bar" role="progressbar" aria-valuemin="0" aria-valuemax="${shelf.books.length}" aria-valuenow="${shelf.readCount}" aria-label="Fremdrift for ${escapeText(shelf.name)}"><span style="width:${percent}%"></span></div>
      <small>${shelf.readCount} av ${shelf.books.length} bøker lest</small></div>`;
  const row = document.createElement("div");
  row.className = "so-row";
  row.append(...shelf.books.map(authorSpine));
  article.append(row);
  return article;
}

function ensureAuthorOverviewShell(panel) {
  if (panel.querySelector(".so-toolbar")) return;
  panel.innerHTML = `<div class="so-stats" id="authorStats"></div>
    <div class="so-toolbar">
      <input type="search" id="authorSearch" class="so-search" placeholder="Søk i forfatternavn …" aria-label="Søk i forfatternavn" autocomplete="off">
    </div>
    <div class="so-shelves" id="authorShelves"></div>`;
  byId("authorSearch").addEventListener("input", event => {
    authorQuery = groupKey(event.target.value);
    renderAuthorOverview();
  });
}

function renderAuthorOverview() {
  const panel = byId("authorOverviewPanel");
  if (!panel) return;
  ensureAuthorOverviewShell(panel);
  const all = buildAuthorShelves();
  const stats = [
    ["Forfattere", all.length],
    ["Alle lest", all.filter(shelf => shelf.complete).length],
    ["Pågående", all.filter(shelf => !shelf.complete && (shelf.reading || shelf.readCount > 0)).length],
    ["Med serier", all.filter(shelf => shelf.series.length).length]
  ];
  byId("authorStats").innerHTML = stats.map(([label, value]) => `<div class="so-stat"><strong>${value}</strong><span>${label}</span></div>`).join("");
  const sortByCount = groupSortKind === "count";
  const shelves = all.filter(shelf => !authorQuery || groupKey(shelf.name).includes(authorQuery))
    .sort((a, b) => sortByCount
      ? b.books.length - a.books.length || bookCollator.compare(a.name, b.name)
      : bookCollator.compare(a.name, b.name));
  const container = byId("authorShelves");
  container.replaceChildren();
  if (!shelves.length) {
    const empty = document.createElement("p");
    empty.className = "statistics-empty";
    empty.textContent = all.length ? "Ingen forfattere matcher søket." : "Ingen forfattere funnet ennå.";
    container.append(empty);
    return;
  }
  container.append(...shelves.map(authorShelfElement));
}
