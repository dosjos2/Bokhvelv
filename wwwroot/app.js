const $ = (selector) => document.querySelector(selector);
const byId = (id) => document.getElementById(id);
let books = [];
let wishlistBooks = [];
let recommendedBooks = [];
let suggestionFeedback = [];
let bookCollections = [];
let selectedBookCollectionId = null;
let seriesBooksScan = { status: "idle" };
let seriesBooksScanActive = false;
let wishlistBookMode = false;
let openLibraryUnmatchedBooks = [];
let pendingApprovalBooks = [];
let readingQueue = [];
let missingCoverIds = new Set();
const selected = new Set();
let bookRenderVersion = 0;
let scannerStream;
let scanTimer;
let groupViewKind = "author";
let groupSortKind = "alphabetical";
let selectedReadYear = null;
let statisticsDrilldown = null;
let reviewViewKind = "unmatched";
const bookCollator = new Intl.Collator("no", { sensitivity: "base", numeric: true });
const groupKey = (value) => String(value ?? "").trim().normalize("NFKC").toLocaleLowerCase("no");
const authorsOf = (book) => Array.isArray(book.authors) ? book.authors : [];
const readYearsOf = book => Array.isArray(book.readYears) && book.readYears.length ? book.readYears : (book.read && Number.isInteger(book.readYear) ? [book.readYear] : []);
const readInstancesOf = list => list.flatMap(book => readYearsOf(book).map(year => ({ ...book, readYear: year })));
const hasEpub = book => Boolean(book?.ebookPath || book?.additionalEbookPaths?.some(Boolean));
const libraryBooks = () => books.filter(book => !book.notInteresting && !book.pendingApproval);
const genresOf = (book) => {
  const genres = new Map();
  String(book.genre ?? "").split(",").forEach(value => {
    const genre = value.trim();
    const key = groupKey(genre);
    if (key && !genres.has(key)) genres.set(key, genre);
  });
  return [...genres.values()];
};

const formatIcons = format => {
  const physical = '<svg viewBox="0 0 24 24" aria-hidden="true"><title>Fysisk bok</title><path d="M12 6.5C9.5 4.7 6.4 4.4 3 5.4v13c3.4-1 6.5-.7 9 1.1m0-13c2.5-1.8 5.6-2.1 9-1.1v13c-3.4-1-6.5-.7-9 1.1m0-13v13"/></svg>';
  const ebook = '<svg viewBox="0 0 24 24" aria-hidden="true"><title>E-bok</title><rect x="5" y="2.5" width="14" height="19" rx="2"/><path d="M9 5.5h6m-2.5 12.8h-1"/></svg>';
  const label = format === "Physical" ? "Fysisk bok" : format === "Both" ? "Fysisk bok og e-bok" : "E-bok";
  const icons = format === "Physical" ? physical : format === "Both" ? `${physical}${ebook}` : ebook;
  return `<span class="format-icons" data-format="${format}" role="img" aria-label="${label}">${icons}</span>`;
};
const escapeText = (value) => String(value ?? "").replace(/[&<>"']/g, char => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[char]));
function restoreFullTitle(options) {
  if (typeof options.body !== "string" || !options.body.includes('"fullTitle"')) return options;
  try {
    const payload = JSON.parse(options.body);
    if (payload && typeof payload.fullTitle === "string") {
      if (payload.title === payload.fullTitle.replace(titleVolumeSuffix, "")) payload.title = payload.fullTitle;
      delete payload.fullTitle;
      return { ...options, body: JSON.stringify(payload) };
    }
  } catch { /* Not JSON; send as is. */ }
  return options;
}
async function api(url, options = {}) {
  const response = await fetch(url, restoreFullTitle(options));
  if (!response.ok) {
    const body = await response.text();
    let problem = {};
    try { problem = body ? JSON.parse(body) : {}; } catch { /* Keep non-JSON response text for the error below. */ }
    const failure = new Error(problem.error || problem.detail || problem.message || body || `Noe gikk galt (${response.status}).`);
    failure.status = response.status;
    failure.problem = problem;
    throw failure;
  }
  return response.status === 204 ? null : response.json();
}
function toast(message) {
  const element = byId("toast");
  element.textContent = message;
  element.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => element.classList.remove("show"), 3000);
}
function showError(message, target) {
  target.textContent = message;
  target.classList.remove("hidden");
  target.classList.add("error");
}
function reportError(error, target = null) {
  console.error("Bokhylle-feil:", error);
  const message = error instanceof Error ? error.message : String(error);
  if (target) showError(message, target);
  else toast(message);
}
const titleVolumeSuffix = /\s*\(\d{1,3}\)\s*$/;
function hideTitleVolume(book) {
  if (!titleVolumeSuffix.test(book.title ?? "")) return book;
  const fullTitle = book.title;
  Object.defineProperty(book, "fullTitle", { value: fullTitle, enumerable: true, writable: true, configurable: true });
  book.title = fullTitle.replace(titleVolumeSuffix, "");
  return book;
}
async function refresh() {
  const goalsLoad = typeof loadReadingGoals === "function" ? loadReadingGoals().then(() => {
    renderStatistics();
    renderNextBookSuggestion();
  }).catch(reportError) : Promise.resolve();
  books = (await api("/api/books")).books.map(hideTitleVolume);
  updateBookCounters();
  renderNotInterestingBooks();
  renderCurrentlyReading();
  renderStatistics();
  renderGroups();
  renderNextBookSuggestion();
  renderOpenLibraryUnmatched();

  const loadPart = (url, apply) => api(url).then(value => { apply(value); return value; }).catch(error => { reportError(error); });
  const auxiliaryLoads = [
    loadPart("/api/books/pending-approval", value => { pendingApprovalBooks = value; byId("approvalCount").textContent = value.length; renderApprovalBooks(); }),
    loadPart("/api/wishlist-books", value => { wishlistBooks = value; renderWishlistBooks(); }),
    loadPart("/api/book-collections", value => { bookCollections = value; renderBookCollections(); }),
    loadPart("/api/recommended-books", value => { recommendedBooks = value; renderWishlistBooks(true); renderNextBookSuggestion(); }),
    loadPart("/api/suggestion-feedback", value => { suggestionFeedback = value; renderNextBookSuggestion(); }),
    loadPart("/api/series-books-scan", value => { seriesBooksScan = value; renderSeriesBooksProgress(); }),
    loadPart("/api/books/openlibrary-unmatched", value => { openLibraryUnmatchedBooks = value; updateAuxiliaryCounters(); renderOpenLibraryUnmatched(); }),
    loadPart("/api/reading-queue", value => { readingQueue = value.filter(book => !book.notInteresting && !book.pendingApproval); updateAuxiliaryCounters(); renderReadingQueue(); }),
    loadPart("/api/books/missing-covers", value => { missingCoverIds = new Set(value); renderOpenLibraryUnmatched(); })
  ];
  await renderBooks();
  selected.forEach(id => {
    if (!books.some(book => book.id === id && (book.ebookPath || book.additionalEbookPaths?.length) && !book.notInteresting && !book.pendingApproval))
      selected.delete(id);
  });
  await Promise.allSettled([...auxiliaryLoads, goalsLoad]);
  updateBookCounters();
  updateAuxiliaryCounters();
}
function updateBookCounters() {
  const visibleBooks = libraryBooks();
  byId("bookCount").textContent = visibleBooks.length;
  byId("notInterestingCount").textContent = books.filter(book => book.notInteresting).length;
  byId("statBooks").textContent = visibleBooks.length;
  byId("statRead").textContent = visibleBooks.filter(book => book.read).length;
  byId("statEbooks").textContent = visibleBooks.filter(book => book.format !== "Physical").length;
  byId("statPhysicalBooks").textContent = visibleBooks.filter(book => book.format !== "Ebook").length;
}
function updateAuxiliaryCounters() {
  byId("openLibraryUnmatchedCount").textContent = openLibraryUnmatchedBooks.filter(book => !book.notInteresting && !book.pendingApproval).length;
  byId("readingQueueCount").textContent = readingQueue.length;
}
const searchNormalize = (value) => String(value ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase("no").replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
function bookSearchText(book) {
  return searchNormalize(`${book.title} ${authorsOf(book).join(" ")} ${book.genre} ${book.series} ${book.isbn} ${book.readYear ?? ""} ${book.loanedTo ?? ""}`);
}
function updateSearchSuggestions() {
  const tokens = searchNormalize(byId("search").value).split(" ").filter(Boolean);
  const datalist = byId("searchSuggestions");
  datalist.replaceChildren();
  if (!tokens.length || tokens.join("").length < 2) return;
  const seen = new Set();
  for (const book of libraryBooks()) {
    for (const value of [book.title, ...authorsOf(book), book.series]) {
      const text = searchNormalize(value);
      if (!value || seen.has(text) || !tokens.every(token => text.includes(token))) continue;
      seen.add(text);
      datalist.append(Object.assign(document.createElement("option"), { value }));
      if (seen.size >= 8) return;
    }
  }
}
function filteredBooks() {
  const queryTokens = searchNormalize(byId("search").value).split(" ").filter(Boolean);
  const sort = byId("sortSelect").value;
  const readFilter = byId("readFilter").value;
  const formatFilter = byId("formatFilter").value;
  const epubFilter = byId("epubFilter").value;
  const genreFilter = byId("genreFilter").value;
  let list = libraryBooks().filter(book =>
    (readFilter === "all" || (readFilter === "read" ? book.read : !book.read))
    && (formatFilter === "all" || book.format === formatFilter)
    && (epubFilter === "all" || hasEpub(book))
    && (genreFilter === "all" || genresOf(book).some(genre => groupKey(genre) === genreFilter))
    && (!statisticsDrilldown || (statisticsDrilldown.type === "genre"
      ? genresOf(book).some(genre => groupKey(genre) === statisticsDrilldown.key)
      : statisticsDrilldown.type === "author"
        ? groupKey(authorsOf(book)[0] || "") === statisticsDrilldown.key
        : groupKey(book.series) === statisticsDrilldown.key))
    && (!queryTokens.length || queryTokens.every(token => bookSearchText(book).includes(token))));
  const groupBy = byId("groupSelect").value;
  list.sort((a, b) => {
    if (groupBy !== "none") {
      const aGroup = groupBy === "author" ? (authorsOf(a)[0] || "Ukjent forfatter") : (a.series || "Uten serie");
      const bGroup = groupBy === "author" ? (authorsOf(b)[0] || "Ukjent forfatter") : (b.series || "Uten serie");
      const groupOrder = bookCollator.compare(aGroup, bGroup);
      if (groupOrder !== 0) return groupOrder;
    }
    if (sort === "author") return bookCollator.compare(authorsOf(a)[0] || "", authorsOf(b)[0] || "") || bookCollator.compare(a.title, b.title);
    if (sort === "genre") return bookCollator.compare(a.genre || "", b.genre || "") || bookCollator.compare(a.title, b.title);
    if (sort === "rating") return (b.popularityRating || 0) - (a.popularityRating || 0) || (b.popularityCount || 0) - (a.popularityCount || 0) || bookCollator.compare(a.title, b.title);
    if (sort === "pages") return (a.pageCount || Infinity) - (b.pageCount || Infinity) || bookCollator.compare(a.title, b.title);
    return bookCollator.compare(a.title, b.title);
  });
  return list;
}
let activeReaderBook = null;
let activeReaderDocument = null;
let activeReaderRendition = null;
let activeReaderRequest = null;
let readerSaveTimer = null;
function scheduleEpubLocationSave(location) {
  if (!activeReaderBook || !location?.start?.cfi) return;
  activeReaderBook.epubLocation = location.start.cfi;
  const currentBook = activeReaderBook;
  clearTimeout(readerSaveTimer);
  readerSaveTimer = setTimeout(async () => {
    try {
      await api(`/api/books/${encodeURIComponent(currentBook.id)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(currentBook)
      });
    } catch (error) { console.warn("Kunne ikke lagre leseplasseringen.", error); }
  }, 1200);
}
function fetchEpubArchive(url, onProgress) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    activeReaderRequest = request;
    request.open("GET", url);
    request.responseType = "arraybuffer";
    request.timeout = 180000;
    request.onprogress = event => onProgress(event.loaded, event.lengthComputable ? event.total : 0);
    request.onload = () => {
      activeReaderRequest = null;
      if (request.status >= 200 && request.status < 300 && request.response?.byteLength)
        resolve(request.response);
      else reject(new Error(request.status ? `Serveren svarte ${request.status}.` : "EPUB-filen var tom."));
    };
    request.onerror = () => { activeReaderRequest = null; reject(new Error("Nettverksfeil ved nedlasting av EPUB-filen.")); };
    request.ontimeout = () => { activeReaderRequest = null; reject(new Error("Nedlastingen tok for lang tid. Prøv igjen med en raskere tilkobling.")); };
    request.onabort = () => { activeReaderRequest = null; reject(new Error("Innlastingen ble avbrutt.")); };
    request.send();
  });
}
function formatBytes(bytes) {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} kB`;
}
async function openEpubReader(book) {
  if (typeof window.ePub !== "function") {
    toast("E-bokleseren kunne ikke lastes. Kontroller internettilkoblingen og prøv igjen.");
    return;
  }
  if (byId("readerDialog").open) byId("readerDialog").close();
  activeReaderBook = book;
  byId("readerTitle").textContent = book.title || "E-bokleser";
  byId("readerProgress").textContent = "";
  byId("readerStatusText").textContent = "Kobler til EPUB-filen …";
  byId("readerStatusText").parentElement.classList.remove("hidden");
  byId("readerLoadingProgress").hidden = true;
  byId("readerLoadingProgress").value = 0;
  byId("readerView").replaceChildren();
  byId("readerDialog").showModal();
  try {
    const archive = await fetchEpubArchive(`/api/books/${encodeURIComponent(book.id)}/epub`, (loaded, total) => {
      if (!byId("readerDialog").open) return;
      byId("readerLoadingProgress").hidden = !total;
      if (total) {
        byId("readerLoadingProgress").value = Math.round(loaded / total * 100);
        byId("readerStatusText").textContent = `Laster bok … ${Math.round(loaded / total * 100)} % (${formatBytes(loaded)} av ${formatBytes(total)})`;
      } else {
        byId("readerStatusText").textContent = `Laster bok … ${formatBytes(loaded)}`;
      }
    });
    if (!byId("readerDialog").open) return;
    byId("readerStatusText").textContent = "EPUB-filen er lastet. Pakker ut innholdet og åpner første side …";
    byId("readerLoadingProgress").hidden = true;
    activeReaderDocument = window.ePub(archive);
    activeReaderRendition = activeReaderDocument.renderTo("readerView", {
      width: "100%", height: "100%", spread: "none", flow: "paginated"
    });
    activeReaderRendition.on("relocated", location => {
      const percentage = location.start?.percentage;
      byId("readerProgress").textContent = Number.isFinite(percentage)
        ? `${Math.round(percentage * 100)} %` : "";
      byId("readerStatusText").textContent = "";
      byId("readerStatusText").parentElement.classList.add("hidden");
      scheduleEpubLocationSave(location);
    });
    await activeReaderDocument.ready;
    try {
      await activeReaderRendition.display(book.epubLocation || undefined);
    } catch (error) {
      if (!book.epubLocation) throw error;
      book.epubLocation = null;
      byId("readerStatusText").textContent = "Den lagrede leseplassen finnes ikke i denne filen. Starter fra begynnelsen …";
      await activeReaderRendition.display();
    }
  } catch (error) {
    if (!byId("readerDialog").open) return;
    byId("readerLoadingProgress").hidden = true;
    byId("readerStatusText").parentElement.classList.remove("hidden");
    byId("readerStatusText").textContent = `Kunne ikke åpne EPUB-filen: ${error.message}`;
  }
}
byId("readerPrevious").addEventListener("click", () => activeReaderRendition?.prev());
byId("readerNext").addEventListener("click", () => activeReaderRendition?.next());
byId("readerClose").addEventListener("click", () => byId("readerDialog").close());
byId("readerDialog").addEventListener("close", () => {
  clearTimeout(readerSaveTimer);
  activeReaderRequest?.abort();
  activeReaderRequest = null;
  if (activeReaderBook?.epubLocation) {
    const currentBook = activeReaderBook;
    api(`/api/books/${encodeURIComponent(currentBook.id)}`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(currentBook)
    }).catch(error => console.warn("Kunne ikke lagre leseplasseringen.", error));
  }
  activeReaderRendition?.destroy?.();
  activeReaderDocument?.destroy?.();
  activeReaderRendition = null;
  activeReaderDocument = null;
  activeReaderBook = null;
});
async function renderBooks() {
  const renderVersion = ++bookRenderVersion;
  renderGenreFilter();
  byId("statisticsDrilldown").classList.toggle("hidden", !statisticsDrilldown);
  if (statisticsDrilldown)
    byId("statisticsDrilldownLabel").textContent = `${statisticsDrilldown.type === "genre" ? "Sjanger" : statisticsDrilldown.type === "author" ? "Forfatter" : "Serie"}: ${statisticsDrilldown.label}`;
  const list = filteredBooks();
  const grid = byId("bookGrid");
  grid.replaceChildren();
  const visibleBooks = libraryBooks();
  byId("shownBookCount").textContent = visibleBooks.length
    ? `Viser ${list.length.toLocaleString("no")} av ${visibleBooks.length.toLocaleString("no")} bøker`
    : "";
  byId("emptyState").style.display = list.length ? "none" : "block";
  byId("emptyState").querySelector("h3").textContent = visibleBooks.length
    ? "Ingen bøker samsvarer med søket"
    : pendingApprovalBooks.length
      ? "Bøkene dine venter på godkjenning"
      : books.length
        ? "Ingen bøker i biblioteket"
        : "Biblioteket ditt begynner her";
  byId("emptyState").querySelector("p").textContent = visibleBooks.length
    ? "Prøv et annet søkeord eller fjern søket."
  : pendingApprovalBooks.length ? "Gå til «Til godkjenning» for å gjennomgå importerte bøker."
    : books.length ? "Alle bøkene er markert som ikke interessante. Du finner dem på siden for ikke interessante bøker."
      : "Legg til en bok, importer EPUB-filene dine eller søk opp en tittel.";
  byId("emptyState").querySelector(".primary-button").classList.toggle("hidden", visibleBooks.length > 0);
  if (!list.length) return;
  const groupBy = byId("groupSelect").value;
  let lastGroup = null;
  let renderedCount = 0;
  for (const book of list) {
    if (renderVersion !== bookRenderVersion) return;
    const groupName = groupBy === "author" ? (authorsOf(book)[0] || "Ukjent forfatter") : groupBy === "series" ? (book.series || "Uten serie") : "";
    const key = groupKey(groupName);
    if (groupName && key !== lastGroup) {
      const heading = document.createElement("h3");
      heading.className = "group-heading";
      heading.textContent = groupName;
      grid.append(heading);
      lastGroup = key;
    }
    const card = document.createElement("article");
    card.className = "book-card";
    const cover = book.coverUrl
      ? `<img src="${escapeText(book.coverUrl)}" alt="" onerror="this.remove()">`
      : `<span class="cover-placeholder">${escapeText(book.title)}</span>`;
    const selectionControl = `<input class="book-check" type="checkbox" aria-label="Velg ${escapeText(book.title)}" ${selected.has(book.id) ? "checked" : ""}>`;
    card.innerHTML = `${selectionControl}<div class="cover">${cover}${book.read ? '<span class="read-badge">LEST</span>' : `<input class="read-check" type="checkbox" aria-label="Marker ${escapeText(book.title)} som lest">`}${popularityChip(book)}</div><div class="book-info"><div class="book-title">${escapeText(book.title)}</div><div class="book-author">${escapeText(authorsOf(book).join(", ") || "Ukjent forfatter")}</div>${book.loanedTo ? `<div class="loan-badge">Utlånt til ${escapeText(book.loanedTo)}</div>` : ""}<div class="book-meta"><span>${escapeText(book.genre || book.series || "—")}</span>${formatIcons(book.format)}</div></div>`;
    if (hasEpub(book)) {
      const readButton = document.createElement("button");
      readButton.type = "button";
      readButton.className = "read-epub-button";
      readButton.textContent = "Les";
      readButton.title = "Les EPUB i appen";
      readButton.setAttribute("aria-label", `Les ${book.title} i appen`);
      readButton.addEventListener("click", event => {
        event.stopPropagation();
        openEpubReader(book);
      });
      const formatIcons = card.querySelector(".format-icons");
      const formatActions = document.createElement("span");
      formatActions.className = "book-format-actions";
      formatIcons.replaceWith(formatActions);
      formatActions.append(formatIcons, readButton);
    }
    let previewTimer;
    card.addEventListener("mouseenter", () => {
      previewTimer = setTimeout(() => {
        const preview = document.createElement("div");
        preview.className = "book-hover-preview";
        preview.setAttribute("role", "tooltip");
        preview.innerHTML = `<strong>${escapeText(book.title)}</strong><span class="book-hover-genre">${escapeText(book.genre || "Sjanger ikke registrert")}</span><p>${escapeText(book.description || "Ingen beskrivelse er registrert.")}</p>`;
        card.append(preview);
        requestAnimationFrame(() => preview.classList.add("visible"));
      }, 2000);
    });
    card.addEventListener("mouseleave", () => {
      clearTimeout(previewTimer);
      card.querySelector(".book-hover-preview")?.remove();
    });
    card.querySelector(".book-check")?.addEventListener("click", event => {
      event.stopPropagation();
      if (event.target.checked) selected.add(book.id); else selected.delete(book.id);
      updateSelection();
    });
    const readCheck = card.querySelector(".read-check");
    readCheck?.addEventListener("click", event => event.stopPropagation());
    readCheck?.addEventListener("change", async event => {
      const checkbox = event.currentTarget;
      checkbox.disabled = true;
      try {
        await api(`/api/books/${encodeURIComponent(book.id)}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...book, read: true, readYear: new Date().getFullYear(), readMonth: new Date().getMonth() + 1 })
        });
        await refresh();
      } catch (error) {
        checkbox.checked = false;
        checkbox.disabled = false;
        reportError(error);
      }
    });
    card.addEventListener("click", event => { if (!event.target.matches("input")) openBook(book); });
    grid.append(card);
    if (++renderedCount % 24 === 0) {
      await new Promise(resolve => requestAnimationFrame(resolve));
      if (renderVersion !== bookRenderVersion) return;
    }
  }
  updateSelection();
}
function renderGenreFilter() {
  const filter = byId("genreFilter");
  const selectedGenre = filter.value;
  const genres = new Map();
  libraryBooks().forEach(book => {
    genresOf(book).forEach(label => {
      const key = groupKey(label);
      if (key && !genres.has(key)) genres.set(key, label);
    });
  });
  filter.replaceChildren(new Option("Alle sjangre", "all"));
  [...genres.entries()]
    .sort((a, b) => bookCollator.compare(a[1], b[1]))
    .forEach(([key, label]) => filter.add(new Option(label, key)));
  filter.value = genres.has(selectedGenre) ? selectedGenre : "all";
}
function renderNotInterestingBooks() {
  const ignoredBooks = books.filter(book => book.notInteresting)
    .sort((a, b) => bookCollator.compare(a.title, b.title));
  const grid = byId("notInterestingBookGrid");
  grid.replaceChildren();
  byId("notInterestingEmpty").classList.toggle("hidden", ignoredBooks.length > 0);
  ignoredBooks.forEach(book => {
    const card = document.createElement("article");
    card.className = "book-card";
    const cover = book.coverUrl
      ? `<img src="${escapeText(book.coverUrl)}" alt="" onerror="this.remove()">`
      : `<span class="cover-placeholder">${escapeText(book.title)}</span>`;
    card.innerHTML = `<div class="cover">${cover}</div><div class="book-info"><div class="book-title">${escapeText(book.title)}</div><div class="book-author">${escapeText(authorsOf(book).join(", ") || "Ukjent forfatter")}</div><div class="book-meta"><span>${escapeText(book.genre || book.series || "—")}</span>${formatIcons(book.format)}</div></div>`;
    card.addEventListener("click", () => openBook(book));
    grid.append(card);
  });
}
function renderApprovalBooks() {
  const list = byId("approvalBookList");
  list.replaceChildren();
  byId("approvalEmpty").classList.toggle("hidden", pendingApprovalBooks.length > 0);
  pendingApprovalBooks
    .sort((a, b) => bookCollator.compare(a.title, b.title))
    .forEach(book => {
      const card = document.createElement("article");
      card.className = "approval-book-card";
      const authors = authorsOf(book).join(", ") || "Ukjent forfatter";
      const details = [
        book.isbn ? `ISBN ${book.isbn}` : "",
        book.amazonAsin ? `ASIN ${book.amazonAsin}` : "",
        book.pageCount ? `${book.pageCount} sider` : "",
        (book.ebookPath || book.additionalEbookPaths?.length) ? "EPUB" : ""
      ].filter(Boolean).join(" · ");
      card.innerHTML = `<div class="approval-book-info"><h3>${escapeText(book.title)}</h3><p>${escapeText(authors)}</p>${details ? `<small>${escapeText(details)}</small>` : ""}</div><div class="approval-book-actions"><button type="button" class="quiet-button" data-action="edit">Rediger</button><button type="button" class="quiet-button" data-action="sync">↻ Open Library</button><button type="button" class="primary-button" data-action="approve">Godkjenn</button><button type="button" class="quiet-button approval-ignore" data-action="ignore">Ikke interessant</button><button type="button" class="quiet-button approval-delete" data-action="delete">Slett</button></div>`;
      card.querySelector('[data-action="edit"]').addEventListener("click", () => openBook(book));
      card.querySelector('[data-action="sync"]').addEventListener("click", async event => {
        const button = event.currentTarget;
        const status = byId("approvalStatus");
        button.disabled = true;
        status.classList.remove("hidden", "error");
        status.textContent = `Henter metadata for «${book.title}» fra Open Library …`;
        try {
          const result = await api("/api/books/sync-openlibrary", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify([book.id])
          });
          await refresh();
          status.textContent = result.matched
            ? `Metadata oppdatert for «${book.title}». Kontroller boken før du godkjenner.`
            : `Fant ikke metadata for «${book.title}» i Open Library.`;
        } catch (error) {
          button.disabled = false;
          reportError(error, status);
        }
      });
      card.querySelector('[data-action="approve"]').addEventListener("click", () => decideImportedBook(book, "approve"));
      card.querySelector('[data-action="ignore"]').addEventListener("click", () => decideImportedBook(book, "not-interesting"));
      card.querySelector('[data-action="delete"]').addEventListener("click", async () => {
        if (!confirm(`Slette «${book.title}» fra godkjenningslisten?`)) return;
        const status = byId("approvalStatus");
        try {
          await api(`/api/books/${encodeURIComponent(book.id)}`, { method: "DELETE" });
          await refresh();
          toast("Oppføringen er slettet.");
        } catch (error) {
          reportError(error, status);
        }
      });
      list.append(card);
    });
}
async function decideImportedBook(book, decision) {
  const status = byId("approvalStatus");
  status.classList.add("hidden");
  try {
    await api(`/api/books/${encodeURIComponent(book.id)}/${decision}`, { method: "POST" });
    await refresh();
    toast(decision === "approve" ? "Boken er godkjent og lagt i biblioteket." : "Boken er flyttet til Ikke interessante bøker.");
  } catch (error) {
    reportError(error, status);
  }
}
function updateSelection() {
  byId("selectionBar").classList.toggle("hidden", selected.size === 0);
  byId("selectedCount").textContent = `${selected.size} valgt`;
}
function renderWishlistBooks(recommendedOnly = false) {
  const renderCards = (container, items, recommended = false) => {
    container.replaceChildren();
    items.forEach(entry => {
      const book = recommended ? entry.book : entry;
      const card = document.createElement("article"); card.className = "book-card";
      const cover = book.coverUrl ? `<img src="${escapeText(book.coverUrl)}" alt="" onerror="this.remove()">` : `<span class="cover-placeholder">${escapeText(book.title)}</span>`;
      card.innerHTML = `<div class="cover">${cover}</div><button type="button" class="quiet-button wishlist-remove" data-remove aria-label="${recommended ? "Fjern forslag" : "Slett fra ønskelisten"}" title="${recommended ? "Fjern forslag" : "Slett fra ønskelisten"}">×</button><div class="book-info"><div class="book-title">${escapeText(book.title)}</div><div class="book-author">${escapeText(authorsOf(book).join(", ") || "Ukjent forfatter")}</div><div class="book-meta">${escapeText(book.series || (recommended ? entry.series : "Ønsket bok"))} · ${escapeText(book.pageCount ? `${book.pageCount} sider` : "Sidetall mangler")}</div><button type="button" class="quiet-button" data-primary>${recommended ? "Legg til i ønskelisten" : "Jeg har skaffet den · Flytt til biblioteket"}</button><button type="button" class="text-button" data-edit>Rediger bok</button></div>`;
      card.querySelector("[data-remove]").addEventListener("click", async event => {
        event.stopPropagation(); const button = event.currentTarget; button.disabled = true;
        try { await api(`${recommended ? "/api/recommended-books" : "/api/wishlist-books"}/${encodeURIComponent(book.id)}`, { method: "DELETE" }); await refresh(); toast(recommended ? "Forslaget er fjernet." : "Boken er slettet fra ønskelisten."); }
        catch (error) { button.disabled = false; reportError(error); }
      });
      card.querySelector("[data-edit]").addEventListener("click", () => {
        openBook(book); wishlistBookMode = true; byId("deleteBook").classList.add("hidden");
        byId("bookDialogTitle").textContent = "Rediger ønsket bok";
      });
      card.querySelector("[data-primary]").addEventListener("click", async event => {
        const button = event.currentTarget; button.disabled = true;
        try {
          if (recommended) await api("/api/wishlist-books", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(book) });
          else await api(`/api/wishlist-books/${encodeURIComponent(book.id)}/transfer`, { method: "POST" });
          await refresh(); toast(recommended ? "Boken er lagt til i ønskelisten." : "Boken er flyttet til biblioteket.");
        } catch (error) { button.disabled = false; reportError(error); }
      }); container.append(card);
    });
  };
  if (!recommendedOnly) renderCards(byId("wishlistBooks"), wishlistBooks);
  renderCards(byId("recommendedBooks"), recommendedBooks, true);
  if (!recommendedOnly) byId("wishlistBooksEmpty").classList.toggle("hidden", wishlistBooks.length > 0);
}
function renderBookCollections() {
  const tabs = byId("bookCollectionTabs");
  const list = byId("bookCollectionBooks");
  byId("createBookCollectionForm").querySelectorAll("input, button").forEach(control => { control.disabled = !isAuthed; });
  tabs.replaceChildren();
  list.replaceChildren();
  if (!bookCollections.some(collection => collection.id === selectedBookCollectionId))
    selectedBookCollectionId = bookCollections[0]?.id ?? null;
  bookCollections.forEach(collection => {
    const button = document.createElement("button");
    button.type = "button";
    button.role = "tab";
    button.className = selectedBookCollectionId === collection.id ? "active" : "";
    button.setAttribute("aria-selected", String(selectedBookCollectionId === collection.id));
    button.textContent = `${collection.name} (${collection.bookIds.length})`;
    button.addEventListener("click", () => { selectedBookCollectionId = collection.id; renderBookCollections(); });
    tabs.append(button);
  });
  const selectedCollection = bookCollections.find(collection => collection.id === selectedBookCollectionId);
  byId("bookCollectionManage").classList.toggle("hidden", !selectedCollection);
  byId("renameBookCollection").disabled = !isAuthed || !selectedCollection;
  byId("deleteBookCollection").disabled = !isAuthed || !selectedCollection;
  byId("editBookCollectionName").value = selectedCollection?.name ?? "";
  const memberBooks = selectedCollection ? selectedCollection.bookIds.map(id => books.find(book => book.id === id)).filter(Boolean) : [];
  byId("bookCollectionEmpty").textContent = selectedCollection
    ? memberBooks.length ? "" : "Denne samlingen er tom. Åpne en bok og legg den til i samlingen."
    : "Lag en samling for å samle bøker etter tema, anledning eller leseprosjekt.";
  byId("bookCollectionEmpty").classList.toggle("hidden", !!selectedCollection && memberBooks.length > 0);
  memberBooks.forEach(book => {
    const card = document.createElement("article");
    card.className = "book-card collection-book-card";
    const cover = book.coverUrl ? `<img src="${escapeText(book.coverUrl)}" alt="" onerror="this.remove()">` : `<span class="cover-placeholder">${escapeText(book.title)}</span>`;
    card.innerHTML = `<div class="cover">${cover}</div><div class="book-info"><button type="button" class="collection-open-book"><div class="book-title">${escapeText(book.title)}</div><div class="book-author">${escapeText(authorsOf(book).join(", ") || "Ukjent forfatter")}</div></button><button type="button" class="quiet-button collection-remove-book" ${isAuthed ? "" : "disabled"}>Fjern fra samlingen</button></div>`;
    card.querySelector(".collection-open-book").addEventListener("click", () => openBook(book));
    card.querySelector(".collection-remove-book").addEventListener("click", async event => {
      const button = event.currentTarget; button.disabled = true;
      try {
        await api(`/api/book-collections/${encodeURIComponent(selectedCollection.id)}/books/${encodeURIComponent(book.id)}`, { method: "DELETE" });
        bookCollections = await api("/api/book-collections");
        renderBookCollections();
        toast("Boken er fjernet fra samlingen.");
      } catch (error) { button.disabled = false; reportError(error); }
    });
    list.append(card);
  });
}
function renderBookCollectionPicker(book) {
  const picker = byId("bookCollectionPicker");
  const memberships = byId("bookCollectionMemberships");
  memberships.replaceChildren();
  const isLibraryBook = book?.id && books.some(item => item.id === book.id && !item.notInteresting && !item.pendingApproval);
  picker.classList.toggle("hidden", !isLibraryBook || wishlistBookMode);
  if (!isLibraryBook || wishlistBookMode) return;
  if (!bookCollections.length) {
    memberships.textContent = "Du har ingen samlinger ennå. Lag en på Ønskeliste-siden.";
    return;
  }
  bookCollections.forEach(collection => {
    const label = document.createElement("label");
    label.className = "check-field collection-membership";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = collection.bookIds.includes(book.id);
    checkbox.disabled = !isAuthed;
    const text = document.createElement("span"); text.textContent = collection.name;
    checkbox.addEventListener("change", async () => {
      checkbox.disabled = true;
      try {
        await api(`/api/book-collections/${encodeURIComponent(collection.id)}/books`, {
          method: checkbox.checked ? "POST" : "DELETE",
          headers: checkbox.checked ? { "Content-Type": "application/json" } : undefined,
          body: checkbox.checked ? JSON.stringify({ bookId: book.id }) : undefined
        });
        bookCollections = await api("/api/book-collections");
        renderBookCollectionPicker(book);
        renderBookCollections();
      } catch (error) { checkbox.checked = !checkbox.checked; checkbox.disabled = !isAuthed; reportError(error); }
    });
    label.append(checkbox, text); memberships.append(label);
  });
}
function renderSeriesBooksProgress() {
  const status = byId("seriesBooksProgress");
  if (!status) return;
  const scan = seriesBooksScan;
  if (seriesBooksScanActive) {
    status.textContent = `Søkt i ${scan.processed || 0} av ${scan.total || 0} serier${scan.currentSeries ? ` · undersøker ${scan.currentSeries}` : ""} · ${scan.found || 0} forslag funnet · hoppet over ${scan.duplicatesSkipped || 0} duplikater og ${scan.collectionsSkipped || 0} samlinger.`;
  } else if (scan.status === "running" || scan.status === "interrupted") {
    status.textContent = `Søket ble avbrutt etter ${scan.processed || 0} av ${scan.total || 0} serier. Fremdriften er lagret; trykk «Fortsett søket».`;
  } else if (scan.status === "complete") {
    status.textContent = `Ferdig: undersøkt ${scan.total} serier, fant ${scan.found} forslag. Hoppet over ${scan.duplicatesSkipped || 0} duplikater og ${scan.collectionsSkipped || 0} samlinger.`;
  } else status.textContent = "";
  const button = byId("findSeriesBooks");
  if (button) button.textContent = seriesBooksScanActive ? "Søk pågår …" : scan.status === "running" || scan.status === "interrupted" ? "Fortsett søket" : scan.status === "complete" ? "Søk på nytt" : "Hent bøker i serien";
}
function yearlyPageStatistics(readBooks, today = new Date()) {
  const year = today.getFullYear();
  // UTC calendar dates avoid daylight-saving shifts when counting local calendar days.
  const elapsedDays = (Date.UTC(year, today.getMonth(), today.getDate()) - Date.UTC(year, 0, 1)) / 86400000 + 1;
  const pages = readBooks.filter(book => book.read && book.readYear === year
    && Number.isFinite(book.pageCount) && book.pageCount > 0)
    .map(book => book.pageCount).sort((a, b) => a - b);
  const middle = Math.floor(pages.length / 2);
  return {
    elapsedDays,
    count: pages.length,
    average: pages.reduce((sum, count) => sum + count, 0) / elapsedDays,
    median: pages.length ? (pages.length % 2 ? pages[middle] : (pages[middle - 1] + pages[middle]) / 2) : null
  };
}
let frontReadingId = null;
function renderCurrentlyReading() {
  const container = byId("currentlyReading");
  const current = libraryBooks().filter(book => book.isCurrentlyReading && !book.read).slice(0, 3);
  if (!current.length) {
    container.innerHTML = '<div class="currently-reading-card"><div><div class="eyebrow">LESER NÅ</div><h2>Hva leser du nå?</h2><p>Velg «Leser nå» når du redigerer en bok (opptil tre bøker), eller start en bok fra lesekøen.</p></div></div>';
    return;
  }
  container.replaceChildren();
  {
    const selectedIndex = Math.max(0, current.findIndex(book => book.id === frontReadingId));
    const book = current[selectedIndex];
    frontReadingId = book.id;
    const card = document.createElement("div");
    card.className = "currently-reading-card";
    if (book.coverUrl) card.style.setProperty("--cover", `url("${encodeURI(book.coverUrl).replace(/"/g, "%22")}")`);
    const coverHtml = item => item.coverUrl ? `<img src="${escapeText(item.coverUrl)}" alt="Omslaget til ${escapeText(item.title)}" onerror="this.remove()">` : `<span class="cover-placeholder">${escapeText(item.title)}</span>`;
    const fan = current.map((item, index) => {
      const front = index === selectedIndex;
      const distance = Math.abs(index - selectedIndex);
      return `<button type="button" class="reading-fan-cover${front ? " front" : ""}" data-id="${escapeText(item.id)}" style="--tilt:${((index - (current.length - 1) / 2) * 5).toFixed(1)}deg;z-index:${front ? 10 : 9 - distance}" aria-label="${front ? "Viser" : "Vis"} ${escapeText(item.title)}"${front ? ' aria-current="true"' : ""}>${coverHtml(item)}</button>`;
    }).join("");
    const total = book.pageCount > 0 ? book.pageCount : 0;
    const currentPage = Number(book.currentPage) > 0 ? Number(book.currentPage) : 0;
    const percent = total ? Math.min(100, Math.round(currentPage / total * 100)) : 0;
    const progressHtml = total && currentPage ? `<div class="reading-progress-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}" title="Side ${currentPage} av ${total}"><span style="width:${percent}%"></span><b>Side ${currentPage} av ${total} · ${percent}%</b></div>` : "";
    card.innerHTML = `<div class="reading-head"><div class="eyebrow">LESER NÅ${current.length > 1 ? ` · ${selectedIndex + 1} av ${current.length}` : ""}</div><h2>${escapeText(book.title)}</h2></div><div class="currently-reading-cover reading-fan">${fan}</div><div class="currently-reading-info"><p>${escapeText(authorsOf(book).join(", ") || "Ukjent forfatter")}</p><p>${book.pageCount > 0 ? `${escapeText(book.pageCount)} sider · ` : ""}${escapeText(book.genre || book.series || "")}</p>${progressHtml}<div class="currently-reading-actions"><button type="button" class="quiet-button" data-open>Vis bok</button><button type="button" class="primary-button" data-finish>Marker som lest</button><button type="button" class="quiet-button" data-stop>Avslutt lesing</button></div></div>`;
    card.querySelectorAll(".reading-fan-cover:not(.front)").forEach(button => button.addEventListener("click", () => {
      frontReadingId = button.dataset.id;
      renderCurrentlyReading();
    }));
    card.querySelector("[data-open]").addEventListener("click", () => openBook(book));
    card.querySelector("[data-finish]").addEventListener("click", event => updateReadingStatus(book, { read: true, readYear: new Date().getFullYear(), readMonth: new Date().getMonth() + 1, isCurrentlyReading: false }, event.currentTarget));
    card.querySelector("[data-stop]").addEventListener("click", event => updateReadingStatus(book, { isCurrentlyReading: false }, event.currentTarget));
    container.append(card);
  }
}
const suggestionHistoryKey = "bokhvelv.suggestionHistory";
let nextSuggestion = null;
function suggestionHistory() {
  try { return JSON.parse(localStorage.getItem(suggestionHistoryKey)) || []; } catch { return []; }
}
function rememberSuggestion(id) {
  const history = [id, ...suggestionHistory().filter(item => item !== id)].slice(0, 12);
  try { localStorage.setItem(suggestionHistoryKey, JSON.stringify(history)); } catch { /* lagring er valgfritt */ }
}
function scoreNextBookCandidates() {
  const library = libraryBooks();
  // A reread can be a useful signal, but counting every read year as a separate
  // book lets prolific authors dominate the taste profile.
  const readBooks = library.filter(book => book.read);
  const candidates = library.filter(book => !book.read && !book.isCurrentlyReading);
  const isHarryPotter = book => /harry\s+potter|wizarding\s+world|hogwarts/i.test([book.title, book.series, ...authorsOf(book)].join(" "));
  const weightOf = book => (book.rating > 0 ? 0.3 + book.rating / 5 * 1.4 : 1) * (isHarryPotter(book) ? 0.35 : 1);
  const feedbackScore = book => {
    const bookAuthors = new Set(authorsOf(book).map(groupKey));
    const bookGenres = new Set(genresOf(book).map(groupKey));
    const score = suggestionFeedback.reduce((total, feedback) => {
      let similarity = feedback.bookId === book.id ? 6 : 0;
      if (feedback.series && book.series && groupKey(feedback.series) === groupKey(book.series)) similarity += 2;
      const sharedAuthors = (feedback.authors ?? []).map(groupKey).filter(author => author && bookAuthors.has(author)).length;
      similarity += Math.min(2, sharedAuthors) * 1.5;
      const sharedGenres = String(feedback.genre ?? "").split(",").map(groupKey).filter(genre => genre && bookGenres.has(genre)).length;
      similarity += Math.min(2, sharedGenres) * 0.5;
      return total + (feedback.preference || 0) * similarity;
    }, 0);
    return Math.max(-8, Math.min(8, score));
  };
  const authorWeight = new Map(), authorBestRead = new Map(), authorBestCurrent = new Map(), authorBestQueued = new Map();
  const genreWeight = new Map(), seriesWeight = new Map(), seriesQueuePriority = new Map(), recentGenres = new Map(), authorCount = new Map();
  const yearAgo = new Date().getFullYear() - 1;
  const bump = (map, key, value) => map.set(key, (map.get(key) ?? 0) + value);
  const keepBest = (map, key, book) => { if (!map.has(key) || weightOf(book) > weightOf(map.get(key))) map.set(key, book); };
  const queuedBookIds = new Set(readingQueue.map(book => book.id));
  const tasteSamples = [
    ...readBooks.map(book => ({ book, placementWeight: 1, source: "read" })),
    ...readingQueue.filter(book => !book.read && !book.isCurrentlyReading).map(book => ({ book, placementWeight: 1.25 - (book.queueTier ?? 0) * 0.1, source: "queued" })),
    ...library.filter(book => book.isCurrentlyReading && !book.read && !queuedBookIds.has(book.id)).map(book => ({ book, placementWeight: 1.5, source: "current" })),
    ...readingQueue.filter(book => book.isCurrentlyReading && !book.read).map(book => ({ book, placementWeight: 1.5, source: "current" }))
  ];
  tasteSamples.forEach(({ book, placementWeight, source }) => {
    const weight = weightOf(book) * placementWeight;
    authorsOf(book).map(groupKey).filter(Boolean).forEach(author => {
      bump(authorWeight, author, weight);
      const evidence = source === "read" ? authorBestRead : source === "current" ? authorBestCurrent : authorBestQueued;
      keepBest(evidence, author, book);
    });
    genresOf(book).map(groupKey).filter(Boolean).forEach(genre => {
      bump(genreWeight, genre, weight);
      if (book.readYear >= yearAgo) bump(recentGenres, genre, 1);
    });
    if (book.series && !book.noSeries && (book.read || book.isCurrentlyReading)) bump(seriesWeight, groupKey(book.series), weight);
  });
  readingQueue.forEach(book => {
    if (!book.series || book.noSeries) return;
    const key = groupKey(book.series);
    const priority = Math.max(0, (10 - (book.queueTier ?? 9)) / 10);
    seriesQueuePriority.set(key, Math.max(seriesQueuePriority.get(key) ?? 0, priority));
  });
  library.forEach(book => authorsOf(book).map(groupKey).filter(Boolean).forEach(author => bump(authorCount, author, 1)));
  const maxGenre = Math.max(1, ...genreWeight.values());
  const maxRecent = Math.max(1, ...recentGenres.values());
  const tierById = new Map(readingQueue.map(book => [book.id, book.queueTier ?? 0]));
  return candidates.map(book => {
    const reasons = [];
    let score = 0;
    const authors = authorsOf(book).map(groupKey).filter(Boolean);
    const topAuthor = authors.reduce((best, author) => (authorWeight.get(author) ?? 0) > (authorWeight.get(best) ?? 0) ? author : best, authors[0]);
    const authorValue = topAuthor ? authorWeight.get(topAuthor) ?? 0 : 0;
    if (authorValue > 0) {
      // Saturate this signal: a long backlist should not drown out series progress.
      score += 3.2 * authorValue / (authorValue + 4);
      if (authorValue >= 0.6) {
        const readEvidence = authorBestRead.get(topAuthor);
        const currentEvidence = authorBestCurrent.get(topAuthor);
        const queuedEvidence = authorBestQueued.get(topAuthor);
        if (readEvidence) reasons.push(`Du har lest «${readEvidence.title}» av samme forfatter`);
        else if (currentEvidence) reasons.push(`Du leser nå «${currentEvidence.title}» av samme forfatter`);
        else if (queuedEvidence) reasons.push(`Du har «${queuedEvidence.title}» av samme forfatter i lesekøen`);
      }
    }
    const seriesKey = book.series && !book.noSeries ? groupKey(book.series) : "";
    if (seriesKey && seriesWeight.has(seriesKey)) {
      // Give an unfinished series a clear continuation bonus while keeping it bounded.
      score += 4 + Math.min(2.5, seriesWeight.get(seriesKey) * 0.35);
      reasons.push(`Fortsetter serien ${book.series} du har begynt på`);
    } else if (seriesKey && seriesQueuePriority.has(seriesKey)) {
      score += 0.4 + seriesQueuePriority.get(seriesKey) * 1.1;
      if (seriesQueuePriority.get(seriesKey) >= 0.5) reasons.push(`Du har prioritert bøker i serien ${book.series}`);
    }
    const genres = genresOf(book).map(groupKey).filter(Boolean);
    const genreShares = genres.map(genre => (genreWeight.get(genre) ?? 0) / maxGenre).sort((a, b) => b - a).slice(0, 2);
    if (genreShares.length && genreShares[0] > 0) {
      score += genreShares.reduce((sum, share) => sum + share, 0) / genreShares.length * 2.6;
      const bestGenre = genresOf(book).filter(Boolean).sort((a, b) => (genreWeight.get(groupKey(b)) ?? 0) - (genreWeight.get(groupKey(a)) ?? 0))[0];
      if (genreShares[0] >= 0.35) reasons.push(`Passer sjangeren du liker: ${bestGenre}`);
    }
    const trend = genres.reduce((best, genre) => Math.max(best, (recentGenres.get(genre) ?? 0) / maxRecent), 0);
    if (trend > 0) { score += trend * 1.2; if (trend >= 0.5) reasons.push("Populær sjanger hos deg det siste året"); }
    const authorBreadth = Math.log2(1 + (topAuthor ? authorCount.get(topAuthor) ?? 0 : 0));
    score += Math.min(0.65, authorBreadth * 0.18);
    if (authorBreadth >= 2) reasons.push("Forfatter som er populær i samlingen din");
    if (tierById.has(book.id)) {
      const tier = tierById.get(book.id);
      score += (10 - tier) / 10 * 2;
      if (tier <= 1) reasons.push("Står høyt oppe i lesekøen din");
    }
    // Personal ratings are a signal from books already read, never from candidates.
    if (book.popularityRating > 0) {
      const publicRating = (book.popularityRating - 3.5) * 0.35 + Math.log10(1 + (book.popularityCount ?? 0)) * 0.12;
      score += Math.max(-0.4, Math.min(0.8, publicRating));
      if (book.popularityRating >= 4) reasons.push(`Populær: ${book.popularityRating.toLocaleString("no", { maximumFractionDigits: 1 })} ★${book.popularityCount ? ` fra ${book.popularityCount.toLocaleString("no")} vurderinger` : ""}`);
    }
    score += feedbackScore(book);
    // Keep familiar series useful, while letting other strong matches compete.
    if (isHarryPotter(book)) score *= 0.65;
    return { book, score, reasons, newAuthor: authorValue === 0 };
  });
}
const suggestionMoods = [
  { key: "taste", label: "Min smak" },
  { key: "surprise", label: "Overrask meg" },
  { key: "short", label: "Kort" },
  { key: "light", label: "Lett" },
  { key: "dark", label: "Mørk" },
  { key: "series", label: "Serie" },
  { key: "newAuthor", label: "Ny forfatter" }
];
let suggestionMood = "taste";
const moodGenres = {
  light: /humor|komedi|romantikk|romance|feelgood|ungdom|young|chick|cozy|barn|tegneserie|comic/i,
  dark: /krim|thriller|skrekk|horror|mørk|dark|spenning|noir|true crime|mystery|mysterie/i
};
function matchesMood(item, mood) {
  const { book } = item;
  if (mood === "short") return book.pageCount > 0 && book.pageCount <= 300;
  if (mood === "light" || mood === "dark") return moodGenres[mood].test(book.genre || "");
  if (mood === "series") return !!book.series && !book.noSeries;
  if (mood === "newAuthor") return item.newAuthor;
  return true;
}
function pickNextBook(excludeId = null) {
  let scored = scoreNextBookCandidates().sort((a, b) => b.score - a.score);
  const best = Math.max(scored[0]?.score ?? 1, 1);
  const moodMatches = scored.filter(item => matchesMood(item, suggestionMood));
  if (!moodMatches.length) return null;
  scored = moodMatches;
  if (!scored.length) return null;
  const surprise = suggestionMood === "surprise";
  const recent = new Set(suggestionHistory());
  let pool = scored.filter(item => item.book.id !== excludeId && !recent.has(item.book.id));
  if (pool.length < 3) pool = scored.filter(item => item.book.id !== excludeId);
  if (!pool.length) pool = scored;
  // Keep the random draw broad: the raw ranking can otherwise be filled with
  // many neighboring titles from one author or one long series.
  const diversified = [];
  const authorCounts = new Map();
  const seriesCounts = new Map();
  for (const item of pool) {
    const author = groupKey(authorsOf(item.book)[0] || "");
    const series = item.book.series && !item.book.noSeries ? groupKey(item.book.series) : "";
    if ((author && (authorCounts.get(author) ?? 0) >= 3) || (series && (seriesCounts.get(series) ?? 0) >= 2)) continue;
    diversified.push(item);
    if (author) authorCounts.set(author, (authorCounts.get(author) ?? 0) + 1);
    if (series) seriesCounts.set(series, (seriesCounts.get(series) ?? 0) + 1);
  }
  const top = diversified.slice(0, surprise ? 40 : 20);
  const weights = top.map(item => Math.exp((item.score - top[0].score) / (surprise ? 8 : 3.5)));
  let roll = Math.random() * weights.reduce((sum, weight) => sum + weight, 0);
  const index = weights.findIndex(weight => (roll -= weight) <= 0);
  const chosen = top[index < 0 ? 0 : index];
  return { ...chosen, match: Math.max(40, Math.min(99, Math.round(chosen.score / best * 99))) };
}
function nextBookMoodBar() {
  return `<div class="next-book-moods" role="group" aria-label="Stemning">${suggestionMoods.map(mood => `<button type="button" data-mood="${mood.key}" class="${mood.key === suggestionMood ? "active" : ""}" aria-pressed="${mood.key === suggestionMood}">${escapeText(mood.label)}</button>`).join("")}</div>`;
}
function bindNextBookMoods(container) {
  container.querySelectorAll("[data-mood]").forEach(button => button.addEventListener("click", () => {
    suggestionMood = button.dataset.mood;
    nextSuggestion = null;
    renderNextBookSuggestion();
  }));
}
function renderNextBookSuggestion(reroll = false) {
  const container = byId("nextBookSuggestion");
  const stillValid = nextSuggestion && libraryBooks().some(book => book.id === nextSuggestion.book.id && !book.read && !book.isCurrentlyReading);
  if (reroll || !stillValid) {
    nextSuggestion = pickNextBook(reroll ? nextSuggestion?.book.id : null);
    if (nextSuggestion) rememberSuggestion(nextSuggestion.book.id);
  } else {
    nextSuggestion.book = libraryBooks().find(book => book.id === nextSuggestion.book.id);
  }
  if (!nextSuggestion) {
    container.innerHTML = `<div class="next-book-inner"><div class="eyebrow">✦ NESTE BOK</div><h2>Ingen forslag</h2><p>${suggestionMood === "taste" ? "Legg til uleste bøker, så finner jeg noe du vil elske." : "Ingen uleste bøker passer denne stemningen akkurat nå."}</p>${nextBookMoodBar()}</div>`;
    bindNextBookMoods(container);
    return;
  }
  const { book, reasons, match } = nextSuggestion;
  container.innerHTML = `<div class="next-book-inner"><button type="button" class="next-book-reroll" aria-label="Foreslå en annen bok" title="Foreslå en annen bok">⟳</button><div class="next-book-top"><div class="next-book-cover">${book.coverUrl ? `<img src="${escapeText(book.coverUrl)}" alt="Omslaget til ${escapeText(book.title)}" onerror="this.remove()">` : `<span class="cover-placeholder">${escapeText(book.title)}</span>`}</div><div class="next-book-info"><div class="eyebrow">✦ NESTE BOK-FORSLAG</div><h2>${escapeText(book.title)}</h2><p>${escapeText(authorsOf(book).join(", ") || "Ukjent forfatter")}</p><p>${book.pageCount > 0 ? `${escapeText(book.pageCount)} sider · ` : ""}${escapeText(book.genre || book.series || "")}</p>${popularityChip(book, true)}<div class="next-book-match" title="Hvor godt boken passer smaken din"><span style="width:${match}%"></span><b>${match}% match</b></div></div></div><ul class="next-book-reasons">${(reasons.length ? reasons.slice(0, 3) : ["Noe nytt å oppdage i samlingen din"]).map(reason => `<li>${escapeText(reason)}</li>`).join("")}</ul>${nextBookMoodBar()}<div class="currently-reading-actions"><button type="button" class="primary-button" data-start>Start å lese</button><button type="button" class="quiet-button" data-open>Vis bok</button></div></div>`;
  bindNextBookMoods(container);
  container.querySelector(".next-book-reroll").addEventListener("click", () => renderNextBookSuggestion(true));
  container.querySelector("[data-open]").addEventListener("click", () => openBook(book));
  container.querySelector("[data-start]").addEventListener("click", event => updateReadingStatus(book, { isCurrentlyReading: true }, event.currentTarget));
  const preference = suggestionFeedback.find(item => item.bookId === book.id)?.preference ?? 0;
  const feedbackControls = document.createElement("div");
  feedbackControls.className = "suggestion-feedback";
  feedbackControls.setAttribute("role", "group");
  feedbackControls.setAttribute("aria-label", "Tilbakemelding på forslaget");
  feedbackControls.innerHTML = `<button type="button" class="quiet-button${preference === 1 ? " selected" : ""}" data-feedback="1" aria-pressed="${preference === 1}" ${isAuthed ? "" : "disabled"}>Mer av dette</button><button type="button" class="quiet-button${preference === -1 ? " selected" : ""}" data-feedback="-1" aria-pressed="${preference === -1}" ${isAuthed ? "" : "disabled"}>Mindre av dette</button>`;
  container.querySelector(".currently-reading-actions").before(feedbackControls);
  feedbackControls.querySelectorAll("[data-feedback]").forEach(button => button.addEventListener("click", async event => {
    const current = suggestionFeedback.find(item => item.bookId === book.id)?.preference ?? 0;
    const requested = Number(event.currentTarget.dataset.feedback);
    const preference = requested === current ? 0 : requested;
    event.currentTarget.disabled = true;
    try {
      suggestionFeedback = await api("/api/suggestion-feedback", {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bookId: book.id, preference })
      });
      nextSuggestion = pickNextBook(book.id) ?? { ...nextSuggestion, book };
      rememberSuggestion(nextSuggestion.book.id);
      renderNextBookSuggestion();
      toast(preference === 1 ? "Notert — jeg foreslår gjerne lignende bøker." : preference === -1 ? "Notert — jeg viser færre lignende bøker." : "Tilbakemeldingen er fjernet.");
    } catch (error) { event.currentTarget.disabled = false; reportError(error); }
  }));
}
async function updateReadingStatus(book, changes, button) {
  button.disabled = true;
  try {
    await api(`/api/books/${encodeURIComponent(book.id)}`, {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...book, ...changes })
    });
    await refresh();
  } catch (error) { reportError(error); }
  finally { button.disabled = false; }
}
function renderStatistics() {
  const activeBooks = libraryBooks();
  const total = activeBooks.length;
  const readBooks = readInstancesOf(activeBooks);
  const currentYear = new Date().getFullYear();
  const booksReadThisYear = readBooks.filter(book => book.readYear === currentYear);
  const yearlyPages = yearlyPageStatistics(readBooks);
  const knownPageBooks = activeBooks.filter(book => Number.isFinite(book.pageCount) && book.pageCount > 0);
  const totalPages = knownPageBooks.reduce((sum, book) => sum + book.pageCount, 0);
  const readPages = readBooks.reduce((sum, book) => sum + (Number.isFinite(book.pageCount) && book.pageCount > 0 ? book.pageCount : 0), 0);
  const readPagesThisYear = booksReadThisYear
    .reduce((sum, book) => sum + (Number.isFinite(book.pageCount) && book.pageCount > 0 ? book.pageCount : 0), 0);
  const completedPercent = total ? Math.round(readBooks.length / total * 100) : 0;
  const ebooks = activeBooks.filter(book => book.format === "Ebook").length;
  const physical = activeBooks.filter(book => book.format === "Physical").length;
  const both = activeBooks.filter(book => book.format === "Both").length;
  const uniqueBooks = new Set(activeBooks.map(bookDuplicateKey));
  const authors = new Set(activeBooks.flatMap(authorsOf).map(groupKey).filter(Boolean));
  const series = new Set(activeBooks.map(book => groupKey(book.series)).filter(Boolean));
  const genres = new Set(activeBooks.flatMap(genresOf).map(groupKey));
  const summary = byId("statisticsSummary");
  const metrics = [
    { label: "BØKER LEST", value: readBooks.length.toLocaleString("no"), detail: `${completedPercent}% av biblioteket`, color: "green", icon: "✓" },
    { label: "BØKER LEST I ÅR", value: booksReadThisYear.length.toLocaleString("no"), detail: `lest i ${currentYear}`, color: "green", icon: "✓" },
    { label: "UNIKE BØKER", value: uniqueBooks.size.toLocaleString("no"), detail: "ulike titler i samlingen", color: "lavender", icon: "◈" },
    { label: "FYSISKE BØKER", value: (physical + both).toLocaleString("no"), detail: "inkludert bøker du også har digitalt", color: "yellow", icon: "▣" },
    { label: "SIDER LEST I ÅR", value: readPagesThisYear.toLocaleString("no"), detail: `fra bøker lest i ${currentYear}`, color: "green", icon: "▤" },
    { label: "SIDER PER DAG HITTIL I ÅR", value: yearlyPages.average.toLocaleString("no", { maximumFractionDigits: 1 }), detail: `sider fra fullførte bøker / ${yearlyPages.elapsedDays} kalenderdager`, color: "green", icon: "≡" },
    { label: "MEDIAN SIDETALL I ÅR", value: yearlyPages.median === null ? "—" : yearlyPages.median.toLocaleString("no", { maximumFractionDigits: 1 }), detail: `${yearlyPages.count} bøker lest i ${currentYear} med kjent sidetall`, color: "lavender", icon: "▤" },
    { label: "SIDER LEST", value: readPages.toLocaleString("no"), detail: "fra bøker markert som lest", color: "lavender", icon: "▤" },
    { label: "SIDER I ALT", value: totalPages.toLocaleString("no"), detail: `${knownPageBooks.length} bøker har sidetall`, color: "peach", icon: "≡" },
    { label: "FORFATTERE", value: authors.size.toLocaleString("no"), detail: "registrert i samlingen", color: "yellow", icon: "✎" },
    { label: "SJANGRE", value: genres.size.toLocaleString("no"), detail: "ulike sjangre i samlingen", color: "peach", icon: "◇" },
    { label: "SERIER", value: series.size.toLocaleString("no"), detail: "registrerte serier", color: "green", icon: "☷" }
  ];
  summary.replaceChildren();
  metrics.forEach(metric => {
    const card = document.createElement("article");
    card.className = "statistics-card";
    card.innerHTML = `<span class="stat-icon ${metric.color}">${metric.icon}</span><div><small>${metric.label}</small><strong>${metric.value}</strong><p>${metric.detail}</p></div>`;
    summary.append(card);
  });

  const renderBreakdown = (elementId, entries, emptyText = "Ingen data ennå.", onEntry = null) => {
    const container = byId(elementId);
    container.replaceChildren();
    const max = Math.max(1, ...entries.map(entry => entry.count));
    if (!entries.length) {
      const empty = document.createElement("p");
      empty.className = "statistics-empty";
      empty.textContent = emptyText;
      container.append(empty);
      return;
    }
    entries.forEach(entry => {
      const row = document.createElement("div");
      row.className = "statistics-row";
      if (onEntry) {
        row.classList.add("statistics-row-clickable");
        row.tabIndex = 0;
        row.setAttribute("role", "button");
        row.setAttribute("aria-label", `Vis bøker for ${entry.label}`);
        row.addEventListener("click", () => onEntry(entry));
        row.addEventListener("keydown", event => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onEntry(entry);
          }
        });
      }
      const header = document.createElement("div");
      header.className = "statistics-row-header";
      const label = document.createElement("span");
      label.textContent = entry.label;
      const count = document.createElement("b");
      count.textContent = entry.detail || entry.count.toLocaleString("no");
      const track = document.createElement("div");
      track.className = "statistics-track";
      const fill = document.createElement("span");
      fill.style.width = `${Math.max(5, entry.count / max * 100)}%`;
      track.append(fill);
      header.append(label, count);
      row.append(header, track);
      container.append(row);
    });
  };

  renderBreakdown("formatBreakdown", [
    { label: "E-bok", count: ebooks },
    { label: "Fysisk", count: physical },
    { label: "Begge deler", count: both }
  ]);
  renderBreakdown("readingBreakdown", [
    { label: "Lest", count: readBooks.length },
    { label: "Ulest", count: total - readBooks.length }
  ]);
  const countBy = (items, selector) => {
    const groups = new Map();
    items.forEach(book => {
      const label = selector(book);
      const key = groupKey(label);
      if (!key) return;
      const group = groups.get(key) || { label, count: 0 };
      group.count++;
      groups.set(key, group);
    });
    return [...groups.values()].sort((a, b) => b.count - a.count || bookCollator.compare(a.label, b.label)).slice(0, 10);
  };
  renderBreakdown("authorBreakdown", countBy(readBooks, book => authorsOf(book)[0] || ""), "Ingen leste bøker med forfatter registrert.", entry => showStatisticBooks("author", entry));
  renderBreakdown("genreBreakdown", countBy(readBooks.flatMap(genresOf), genre => genre), "Ingen leste bøker med sjanger registrert.", entry => showStatisticBooks("genre", entry));
  renderBreakdown("seriesBreakdown", countBy(readBooks, book => book.series || ""), "Ingen leste bøker med serie registrert.", entry => showStatisticBooks("series", entry));
  const readByYear = new Map();
  readBooks.forEach(book => {
    if (!Number.isInteger(book.readYear)) return;
    const group = readByYear.get(book.readYear) || { label: String(book.readYear), count: 0, pages: 0 };
    group.count++;
    if (Number.isFinite(book.pageCount) && book.pageCount > 0) group.pages += book.pageCount;
    readByYear.set(book.readYear, group);
  });
  const yearBreakdown = [...readByYear.values()]
    .sort((a, b) => Number(b.label) - Number(a.label))
    .map(group => ({ ...group, detail: `${group.count.toLocaleString("no")} bøker` }));
  renderBreakdown("readYearBreakdown", yearBreakdown, "Ingen leste bøker har et registrert leseår.", entry => {
    selectedReadYear = Number(entry.label);
    renderReadYearBooks(readBooks);
  });
  renderReadYearBooks(readBooks);
  renderBreakdown(
    "pagesByYearBreakdown",
    yearBreakdown.map(group => ({
      label: group.label,
      count: group.pages,
      detail: `${group.pages.toLocaleString("no")} sider`
    })),
    "Ingen leste bøker har registrerte sidetall og leseår."
  );
  if (typeof renderInsights === "function") renderInsights();
}
function showStatisticBooks(type, entry) {
  statisticsDrilldown = { type, key: groupKey(entry.label), label: entry.label };
  byId("search").value = "";
  byId("readFilter").value = "all";
  byId("formatFilter").value = "all";
  byId("genreFilter").value = "all";
  byId("groupSelect").value = type === "author" || type === "series" ? type : "none";
  if (type === "genre") {
    renderGenreFilter();
    byId("genreFilter").value = groupKey(entry.label);
  }
  renderBooks();
  switchView("library");
}
function renderReadYearBooks(readBooks) {
  const panel = byId("readYearBooksPanel");
  const yearBooks = readBooks.filter(book => book.readYear === selectedReadYear)
    .sort((a, b) => bookCollator.compare(a.title, b.title));
  if (selectedReadYear === null || !yearBooks.length) {
    panel.classList.add("hidden");
    return;
  }
  byId("readYearBooksTitle").textContent = `Bøker lest i ${selectedReadYear}`;
  const list = byId("readYearBooksList");
  list.replaceChildren();
  yearBooks.forEach(book => {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "group-card";
    card.innerHTML = `<h3>${escapeText(book.title)}</h3><p>${escapeText(authorsOf(book).join(", ") || "Ukjent forfatter")}</p>${book.pageCount ? `<small>${book.pageCount.toLocaleString("no")} sider</small>` : ""}`;
    card.addEventListener("click", () => openBook(book));
    list.append(card);
  });
  panel.classList.remove("hidden");
}
function popularityChip(book, inline = false) {
  if (!(book.popularityRating > 0)) return "";
  const rating = book.popularityRating.toLocaleString("no", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const votes = book.popularityCount ? ` fra ${book.popularityCount.toLocaleString("no")} vurderinger` : "";
  return `<span class="popularity-chip${inline ? " inline" : ""}" title="Populæritet: ${rating} av 5${votes}"><i aria-hidden="true">★</i>${rating}</span>`;
}
function switchView(view) {
  closeMobileNavigation();
  document.querySelectorAll(".nav-link").forEach(button => button.classList.toggle("active", button.dataset.view === view));
  ["library", "approval", "notInteresting", "readingQueue", "ratings", "groups", "statistics", "openlibraryReview", "wishlist"].forEach(name => {
    const section = byId(`${name}View`);
    section.classList.toggle("hidden", name !== view);
  });
  byId("pageTitle").textContent = view === "wishlist" ? "Bøker på listen." : view === "groups" ? "Finn bøkene i sammenheng." : "Et hjem for alle bøkene dine.";
  byId("pageSubtitle").textContent = view === "wishlist" ? "Hold styr på ønskelista og egne samlinger." : view === "groups" ? "Utforsk samlingen etter forfatter eller serie." : "Samlet på ett sted, uansett hvor du fant dem.";
  document.querySelector(".page-heading").classList.toggle("hidden", view !== "library");
  if (view === "groups") renderGroups();
  if (view === "approval") renderApprovalBooks();
  if (view === "notInteresting") renderNotInterestingBooks();
  if (view === "readingQueue") renderReadingQueue();
  if (view === "ratings") renderRatings();
  if (view === "statistics") renderStatistics();
  if (view === "openlibraryReview") renderOpenLibraryUnmatched();
}
function closeMobileNavigation() {
  document.body.classList.remove("mobile-nav-open");
  const toggle = byId("mobileMenuToggle");
  const sidebar = byId("appSidebar");
  if (toggle) toggle.setAttribute("aria-expanded", "false");
  if (toggle) toggle.setAttribute("aria-label", "Åpne meny");
  if (sidebar && window.matchMedia("(max-width: 800px)").matches) sidebar.inert = true;
}
function syncMobileNavigation() {
  const mobile = window.matchMedia("(max-width: 800px)").matches;
  const sidebar = byId("appSidebar");
  if (sidebar) sidebar.inert = mobile && !document.body.classList.contains("mobile-nav-open");
  if (!mobile) closeMobileNavigation();
}
byId("mobileMenuToggle")?.addEventListener("click", () => {
  const open = !document.body.classList.contains("mobile-nav-open");
  document.body.classList.toggle("mobile-nav-open", open);
  byId("mobileMenuToggle").setAttribute("aria-expanded", String(open));
  byId("mobileMenuToggle").setAttribute("aria-label", open ? "Lukk meny" : "Åpne meny");
  const sidebar = byId("appSidebar");
  if (sidebar) sidebar.inert = !open;
});
byId("mobileNavBackdrop")?.addEventListener("click", closeMobileNavigation);
byId("appSidebar")?.addEventListener("click", event => {
  if (event.target.closest("button, a")) closeMobileNavigation();
});
window.addEventListener("resize", syncMobileNavigation);
window.addEventListener("keydown", event => { if (event.key === "Escape") closeMobileNavigation(); });
syncMobileNavigation();
function renderOpenLibraryUnmatched() {
  const list = byId("openLibraryUnmatchedList");
  const empty = byId("openLibraryUnmatchedEmpty");
  list.replaceChildren();
  const visibleUnmatchedBooks = openLibraryUnmatchedBooks.filter(book => !book.notInteresting && !book.pendingApproval);
  empty.classList.toggle("hidden", visibleUnmatchedBooks.length > 0);
  visibleUnmatchedBooks.forEach(book => {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "group-card openlibrary-review-card";
    card.innerHTML = `<h3>${escapeText(book.title)}</h3><p>${escapeText(authorsOf(book).join(", ") || "Ukjent forfatter")}</p><small>${escapeText(book.isbn ? `ISBN ${book.isbn}` : "Ingen ISBN")} · Klikk for å redigere eller søke på nytt</small>`;
    card.addEventListener("click", () => {
      openBook(book, "openlibrary");
      byId("lookupQuery").value = [book.title, authorsOf(book)[0]].filter(Boolean).join(" ");
    });
    list.append(card);
  });
  byId("openLibraryUnmatchedTabCount").textContent = visibleUnmatchedBooks.length;
  renderMissingPages();
  renderMissingReadYear();
  renderMissingReadMonth();
  renderMissingCovers();
  renderDuplicates();
  if (typeof renderLoans === "function") renderLoans();
  setReviewKind(reviewViewKind);
}
function bookDuplicateKey(book) {
  const normalize = value => String(value).normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase("no");
  return `${normalize(book.title || "")}\u001e${authorsOf(book).map(normalize).filter(Boolean).sort().join("|")}`;
}
function duplicateGroups() {
  const groups = new Map();
  libraryBooks().forEach(book => {
    const key = bookDuplicateKey(book);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(book);
  });
  return [...groups.values()].filter(group => group.length > 1)
    .sort((a, b) => bookCollator.compare(a[0].title, b[0].title));
}
let duplicateMergeGroup = [];
const duplicateMergeFields = [
  ["title", "Tittel", book => book.title],
  ["authors", "Forfattere", book => authorsOf(book).join(", ")],
  ["isbn", "ISBN", book => book.isbn],
  ["genre", "Sjanger", book => book.genre],
  ["series", "Serie", book => book.series],
  ["description", "Beskrivelse", book => book.description],
  ["publisher", "Forlag", book => book.publisher],
  ["pageCount", "Sidetall", book => book.pageCount],
  ["epubPositions", "E-bokposisjoner", book => book.epubPositions],
  ["coverUrl", "Omslag", book => book.coverUrl],
  ["amazonAsin", "Amazon ASIN", book => book.amazonAsin],
  ["rating", "Personlig rating", book => book.rating],
  ["popularity", "Popularitetsrating", book => book.popularityRating ? `${book.popularityRating} / 5 · ${book.popularityCount ?? 0} vurderinger` : ""],
  ["loanedTo", "Utlånt til", book => book.loanedTo],
  ["loanedDate", "Utlånt dato", book => book.loanedDate],
  ["loanDueDate", "Returfrist", book => book.loanDueDate],
  ["ebookPath", "EPUB-filer", book => [book.ebookPath, ...(book.additionalEbookPaths ?? [])].filter(Boolean).join(" · ")]
];
function duplicateFieldText(field, book) {
  const value = field[2](book);
  if (value === null || value === undefined || value === "") return "—";
  if (field[0] === "rating" || field[0] === "popularityRating") return `${value} / 5`;
  return String(value);
}
function openDuplicateMerge(keep, group) {
  duplicateMergeGroup = group;
  byId("duplicateMergeStatus").classList.add("hidden");
  const select = byId("duplicateMergeKeeper");
  select.replaceChildren(...group.map(book => {
    const option = new Option(`${book.title} · ${authorsOf(book).join(", ") || "Ukjent forfatter"} · ${book.format}`, book.id);
    return option;
  }));
  select.value = keep.id;
  const matrix = byId("duplicateMergeMatrix");
  matrix.replaceChildren();
  const grid = document.createElement("div");
  grid.className = "duplicate-merge-table";
  const header = document.createElement("div");
  header.className = "duplicate-merge-header duplicate-merge-row";
  const gridColumns = `minmax(115px, .7fr) repeat(${group.length}, minmax(190px, 1fr))`;
  header.style.gridTemplateColumns = gridColumns;
  const fieldHeader = document.createElement("strong"); fieldHeader.textContent = "Felt"; header.append(fieldHeader);
  group.forEach(book => {
    const column = document.createElement("strong");
    column.textContent = `${book.title} · ${book.format}${book.read ? " · Lest" : ""}`;
    header.append(column);
  });
  grid.append(header);
  duplicateMergeFields.forEach(field => {
    const row = document.createElement("div"); row.className = "duplicate-merge-row";
    row.style.gridTemplateColumns = gridColumns;
    const label = document.createElement("b"); label.textContent = field[1]; row.append(label);
    const preferred = group.find(book => book.id === keep.id && field[2](book) !== null && field[2](book) !== undefined && field[2](book) !== "")
      ?? group.find(book => field[2](book) !== null && field[2](book) !== undefined && field[2](book) !== "")
      ?? keep;
    group.forEach(book => {
      const cell = document.createElement("label"); cell.className = "duplicate-merge-cell";
      const radio = document.createElement("input");
      radio.type = "radio"; radio.name = `merge-${field[0]}`; radio.value = book.id; radio.checked = book.id === preferred.id;
      const value = document.createElement("span"); value.textContent = duplicateFieldText(field, book); value.title = value.textContent;
      cell.append(radio, value); row.append(cell);
    });
    grid.append(row);
  });
  const automatic = document.createElement("p");
  automatic.className = "notice duplicate-merge-automatic";
  automatic.textContent = "Lestestatus og leseår slås sammen. Den høyeste køprioriteten beholdes. E-bok og fysisk format kombineres; alle EPUB-filer beholdes, og du velger hovedfilen over.";
  matrix.append(grid, automatic);
  renderDuplicateMergeChooserKeepText(keep);
  byId("duplicateMergeDialog").showModal();
}
function buildMergedBookFromWizard() {
  const keepBookId = byId("duplicateMergeKeeper").value;
  const keep = duplicateMergeGroup.find(book => book.id === keepBookId);
  const merged = { ...keep };
  duplicateMergeFields.forEach(field => {
    const selectedId = byId("duplicateMergeMatrix").querySelector(`input[name="merge-${field[0]}"]:checked`)?.value;
    const source = duplicateMergeGroup.find(book => book.id === selectedId) ?? keep;
    if (field[0] === "popularity") {
      merged.popularityRating = source.popularityRating;
      merged.popularityCount = source.popularityCount;
      merged.popularityCheckedAt = source.popularityCheckedAt;
    } else merged[field[0]] = source[field[0]];
    if (field[0] === "ebookPath") {
      merged.ebookPath = source.ebookPath || source.additionalEbookPaths?.[0] || null;
      merged.ebookFileName = source.ebookPath ? source.ebookFileName : null;
    }
  });
  const years = [...new Set(duplicateMergeGroup.flatMap(book => [...(book.readYears ?? []), ...(book.readYear ? [book.readYear] : [])]))].sort((a, b) => a - b);
  merged.read = duplicateMergeGroup.some(book => book.read) || years.length > 0;
  merged.readYears = years;
  merged.readYear = years.at(-1) ?? null;
  merged.noSeries = !merged.series && duplicateMergeGroup.some(book => book.noSeries);
  merged.isCurrentlyReading = !merged.read && duplicateMergeGroup.some(book => book.isCurrentlyReading);
  merged.currentPage = merged.isCurrentlyReading
    ? merged.currentPage ?? duplicateMergeGroup.find(book => book.isCurrentlyReading && book.currentPage)?.currentPage ?? null
    : null;
  merged.queueTier = duplicateMergeGroup.map(book => book.queueTier).filter(Number.isInteger).sort((a, b) => a - b)[0] ?? null;
  merged.isKindle = duplicateMergeGroup.some(book => book.isKindle);
  merged.format = duplicateMergeGroup.some(book => book.format !== "Physical")
    ? duplicateMergeGroup.some(book => book.format !== "Ebook") ? "Both" : "Ebook"
    : "Physical";
  const ebookPaths = [...new Set(duplicateMergeGroup.flatMap(book => [book.ebookPath, ...(book.additionalEbookPaths ?? [])]).filter(Boolean))];
  merged.additionalEbookPaths = ebookPaths.filter(path => path !== merged.ebookPath);
  return { keepBookId, removeBookIds: duplicateMergeGroup.filter(book => book.id !== keepBookId).map(book => book.id), mergedBook: merged };
}
async function resolveDuplicate(keep, group, action) {
  const others = group.filter(book => book.id !== keep.id);
  const status = byId("duplicatesStatus");
  status.classList.add("hidden");
  try {
    if (!confirm(`Slette denne oppføringen av «${keep.title}»?`)) return;
    await api(`/api/books/${encodeURIComponent(keep.id)}`, { method: "DELETE" });
    toast("Duplikatet er slettet.");
    await refresh();
  } catch (error) { reportError(error, status); }
}
function renderDuplicates() {
  const list = byId("duplicatesList");
  const groups = duplicateGroups();
  list.replaceChildren();
  byId("duplicatesEmpty").classList.toggle("hidden", groups.length > 0);
  byId("duplicateCount").textContent = groups.length;
  const formatNames = { Ebook: "E-bok", Physical: "Fysisk", Both: "E-bok og fysisk" };
  groups.forEach(group => {
    const card = document.createElement("div");
    card.className = "group-card duplicate-card";
    card.innerHTML = `<h3>${escapeText(group[0].title)}</h3><p>${escapeText(authorsOf(group[0]).join(", ") || "Ukjent forfatter")}</p>`;
    group.forEach(book => {
      const row = document.createElement("div");
      row.className = "duplicate-row";
      const details = [formatNames[book.format] || book.format, book.read ? "Lest" : "Ikke lest", book.readYear, book.isbn ? `ISBN ${book.isbn}` : "", book.series].filter(Boolean).join(" · ");
      row.innerHTML = `<span>${escapeText(details)}</span><span class="duplicate-actions"><button type="button" class="quiet-button" data-act="open">Åpne</button><button type="button" class="primary-button" data-act="merge">Sammenlign og slå sammen</button><button type="button" class="quiet-button" data-act="delete">Slett</button></span>`;
      row.querySelector('[data-act="open"]').addEventListener("click", () => openBook(book));
      const mergeButton = row.querySelector('[data-act="merge"]'); mergeButton.disabled = !isAuthed;
      mergeButton.addEventListener("click", () => openDuplicateMerge(book, group));
      const deleteButton = row.querySelector('[data-act="delete"]'); deleteButton.disabled = !isAuthed;
      deleteButton.addEventListener("click", () => resolveDuplicate(book, group, "delete"));
      card.append(row);
    });
    list.append(card);
  });
}
byId("duplicateMergeKeeper").addEventListener("change", event => {
  const keep = duplicateMergeGroup.find(book => book.id === event.target.value);
  if (keep) renderDuplicateMergeChooserKeepText(keep);
});
function renderDuplicateMergeChooserKeepText(keep) {
  const hint = byId("duplicateMergeKeepHint");
  if (hint) hint.textContent = `Hovedoppføringen beholder ID-en til «${keep.title}».`;
}
byId("confirmDuplicateMerge").addEventListener("click", async event => {
  const request = buildMergedBookFromWizard();
  const keeper = duplicateMergeGroup.find(book => book.id === request.keepBookId);
  if (!keeper || !confirm(`Slå sammen ${duplicateMergeGroup.length} oppføringer til «${keeper.title}»? Lesehistorikk, EPUB-filer og samlingstilknytning beholdes.`)) return;
  const button = event.currentTarget;
  button.disabled = true;
  byId("duplicateMergeStatus").classList.add("hidden");
  try {
    await api("/api/books/merge-duplicates", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request) });
    byId("duplicateMergeDialog").close();
    await refresh();
    toast("Duplikatene er slått sammen.");
  } catch (error) { showError(error instanceof Error ? error.message : String(error), byId("duplicateMergeStatus")); }
  finally { button.disabled = false; }
});
function renderMissingCovers() {
  const list = byId("missingCoversList");
  const booksWithoutCover = libraryBooks().filter(book => missingCoverIds.has(book.id))
    .sort((a, b) => bookCollator.compare(a.title, b.title));
  list.replaceChildren();
  byId("missingCoversEmpty").classList.toggle("hidden", booksWithoutCover.length > 0);
  byId("missingCoverCount").textContent = booksWithoutCover.length;
  booksWithoutCover.forEach(book => {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "group-card openlibrary-review-card";
    card.innerHTML = `<h3>${escapeText(book.title)}</h3><p>${escapeText(authorsOf(book).join(", ") || "Ukjent forfatter")}</p><small>${escapeText(book.isbn ? `ISBN ${book.isbn}` : "Ingen ISBN")} · Klikk for å legge inn coverbilde</small>`;
    card.addEventListener("click", () => openBook(book));
    list.append(card);
  });
}
function renderMissingPages() {
  const list = byId("missingPagesList");
  const missingPages = libraryBooks().filter(book => !(Number(book.pageCount) > 0))
    .sort((a, b) => bookCollator.compare(a.title, b.title));
  list.replaceChildren();
  byId("missingPagesEmpty").classList.toggle("hidden", missingPages.length > 0);
  byId("missingPageCount").textContent = missingPages.length;
  missingPages.forEach(book => {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "group-card openlibrary-review-card";
    card.innerHTML = `<h3>${escapeText(book.title)}</h3><p>${escapeText(authorsOf(book).join(", ") || "Ukjent forfatter")}</p><small>${escapeText(book.isbn ? `ISBN ${book.isbn}` : "Ingen ISBN")} · Klikk for å legge inn sidetall</small>`;
    card.addEventListener("click", () => openBook(book));
    list.append(card);
  });
}
function renderMissingReadYear() {
  const list = byId("missingReadYearList");
  const booksMissingYear = libraryBooks()
    .filter(book => book.read && !Number.isInteger(book.readYear))
    .sort((a, b) => bookCollator.compare(a.title, b.title));
  list.replaceChildren();
  byId("missingReadYearEmpty").classList.toggle("hidden", booksMissingYear.length > 0);
  byId("missingReadYearCount").textContent = booksMissingYear.length;
  booksMissingYear.forEach(book => {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "group-card openlibrary-review-card";
    card.innerHTML = `<h3>${escapeText(book.title)}</h3><p>${escapeText(authorsOf(book).join(", ") || "Ukjent forfatter")}</p><small>${escapeText(book.isbn ? `ISBN ${book.isbn}` : "Ingen ISBN")} · Klikk for å angi leseår</small>`;
    card.addEventListener("click", () => openBook(book));
    list.append(card);
  });
}
function renderMissingReadMonth() {
  const list = byId("missingReadMonthList");
  if (!list) return;
  const booksMissingMonth = libraryBooks()
    .filter(book => book.read && Number.isInteger(book.readYear) && book.readYear >= 2026
      && !(Number.isInteger(book.readMonth) && book.readMonth >= 1 && book.readMonth <= 12))
    .sort((a, b) => bookCollator.compare(a.title, b.title));
  list.replaceChildren();
  byId("missingReadMonthEmpty").classList.toggle("hidden", booksMissingMonth.length > 0);
  byId("missingReadMonthCount").textContent = booksMissingMonth.length;
  booksMissingMonth.forEach(book => {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "group-card openlibrary-review-card";
    card.innerHTML = `<h3>${escapeText(book.title)}</h3><p>${escapeText(authorsOf(book).join(", ") || "Ukjent forfatter")}</p><small>Lest i ${book.readYear} · Klikk for å legge inn lesemåned</small>`;
    card.addEventListener("click", () => openBook(book));
    list.append(card);
  });
}
function setReviewKind(kind) {
  reviewViewKind = kind;
  byId("openLibraryUnmatchedPanel").classList.toggle("hidden", kind !== "unmatched");
  byId("missingPagesPanel").classList.toggle("hidden", kind !== "missingPages");
  byId("missingReadYearPanel").classList.toggle("hidden", kind !== "missingReadYear");
  byId("missingReadMonthPanel").classList.toggle("hidden", kind !== "missingReadMonth");
  byId("missingCoversPanel").classList.toggle("hidden", kind !== "missingCovers");
  byId("duplicatesPanel").classList.toggle("hidden", kind !== "duplicates");
  byId("loansPanel").classList.toggle("hidden", kind !== "loans");
  document.querySelectorAll("[data-review-kind]").forEach(button => {
    const active = button.dataset.reviewKind === kind;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  });
}
const queueTierNames = ["Neste bok", "Sterk kandidat", "Et godt valg", "Anbefales", "Verdt et forsøk", "Kanskje senere", "Når tiden er inne", "På sikt", "Langtidsplan", "Bakhylla"];
let readingQueueTier = 0;
let readingQueueView = "tiers";
let readingQueueSearch = "";
let readingQueueGenre = "";
let readingQueueSeries = "";
let readingQueuePopularity = "all";
function queueTierBooks(tier) {
  return readingQueue.filter(book => (book.queueTier ?? 0) === tier);
}
function queueFiltersActive() {
  return !!readingQueueSearch.trim() || !!readingQueueGenre || !!readingQueueSeries || readingQueuePopularity !== "all";
}
function booksMatchingQueueFilters(items) {
  const terms = groupKey(readingQueueSearch).split(/\s+/).filter(Boolean);
  return items.filter(book => {
    const text = groupKey([book.title, ...authorsOf(book), book.genre, book.series].join(" "));
    if (terms.some(term => !text.includes(term))) return false;
    if (readingQueueGenre && !genresOf(book).some(genre => groupKey(genre) === readingQueueGenre)) return false;
    if (readingQueueSeries && groupKey(book.series) !== readingQueueSeries) return false;
    const hasPopularity = Number.isFinite(book.popularityRating) && book.popularityRating > 0;
    if (readingQueuePopularity === "rated" && !hasPopularity) return false;
    if (readingQueuePopularity === "unrated" && hasPopularity) return false;
    return true;
  });
}
function renderReadingQueueFilterOptions() {
  const unread = libraryBooks().filter(book => !book.read);
  const genres = new Map();
  unread.flatMap(genresOf).forEach(genre => genres.set(groupKey(genre), genre));
  const series = new Map(unread.filter(book => book.series).map(book => [groupKey(book.series), book.series]));
  const genreSelect = byId("readingQueueGenre");
  genreSelect.replaceChildren(new Option("Alle sjangre", ""), ...[...genres.entries()].sort((a, b) => bookCollator.compare(a[1], b[1])).map(([key, label]) => new Option(label, key)));
  if (genres.has(readingQueueGenre)) genreSelect.value = readingQueueGenre; else readingQueueGenre = "";
  const seriesSelect = byId("readingQueueSeries");
  seriesSelect.replaceChildren(new Option("Alle serier", ""), ...[...series.entries()].sort((a, b) => bookCollator.compare(a[1], b[1])).map(([key, label]) => new Option(label, key)));
  if (series.has(readingQueueSeries)) seriesSelect.value = readingQueueSeries; else readingQueueSeries = "";
  const search = byId("readingQueueSearch");
  if (search.value !== readingQueueSearch) search.value = readingQueueSearch;
  byId("readingQueuePopularity").value = readingQueuePopularity;
}
function queueEntries(tiers) {
  return tiers.flatMap((books, tier) => books.map(book => ({ id: book.id, tier })));
}
async function moveQueueBook(bookId, targetTier, targetIndex) {
  const tiers = queueTierNames.map((_, tier) => queueTierBooks(tier).filter(book => book.id !== bookId));
  const moving = readingQueue.find(book => book.id === bookId);
  if (!moving) return;
  tiers[targetTier].splice(Math.max(0, Math.min(targetIndex, tiers[targetTier].length)), 0, moving);
  await saveReadingQueueOrder(queueEntries(tiers));
}
async function moveQueueBookToTier(bookId, targetTier) {
  const book = readingQueue.find(item => item.id === bookId);
  if (!book) return;
  const sourceTier = book.queueTier ?? 0;
  if (sourceTier === targetTier) return;
  // Ned: 30 plasser inn i neste tier. Opp: ca. 30 plasser fra bunnen av tieret over.
  const targetLength = queueTierBooks(targetTier).length;
  await moveQueueBook(bookId, targetTier, targetTier > sourceTier ? 29 : Math.max(0, targetLength - 30));
}
function renderQueueTierTabs() {
  const switcher = byId("queueTierTabs");
  switcher.replaceChildren();
  queueTierNames.forEach((name, tier) => {
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("role", "tab");
    button.dataset.queueTier = tier;
    button.innerHTML = `${escapeText(name)} <span>${queueTierBooks(tier).length}</span>`;
    button.addEventListener("click", () => { readingQueueTier = tier; renderReadingQueue(); });
    button.addEventListener("dragover", event => { event.preventDefault(); button.classList.add("drop-target"); });
    button.addEventListener("dragleave", () => button.classList.remove("drop-target"));
    button.addEventListener("drop", async event => {
      event.preventDefault();
      button.classList.remove("drop-target");
      const bookId = event.dataTransfer.getData("text/plain");
      if (bookId) await moveQueueBookToTier(bookId, tier);
    });
    switcher.append(button);
  });
}
function renderReadingQueue() {
  const list = byId("readingQueueList");
  list.replaceChildren();
  renderQueueTierTabs();
  const ratingView = readingQueueView === "rating";
  const allUnreadBooks = libraryBooks().filter(book => !book.read);
  const sourceBooks = ratingView ? allUnreadBooks : queueTierBooks(readingQueueTier);
  const visibleBooks = booksMatchingQueueFilters(sourceBooks);
  const filtersActive = queueFiltersActive();
  renderReadingQueueFilterOptions();
  list.classList.toggle("filtered", filtersActive);
  byId("readingQueueEmpty").textContent = ratingView ? "Ingen uleste bøker i biblioteket." : "Ingen uleste bøker i denne prioriteten.";
  byId("readingQueueEmpty").classList.toggle("hidden", sourceBooks.length > 0);
  byId("readingQueueNoResults").classList.toggle("hidden", sourceBooks.length === 0 || visibleBooks.length > 0);
  byId("readingQueueResultCount").textContent = `Viser ${visibleBooks.length} av ${sourceBooks.length} bøker`;
  byId("queueTierTabs").classList.toggle("hidden", ratingView);
  byId("autoSortQueueButton").classList.toggle("hidden", ratingView);
  document.querySelectorAll("[data-queue-view]").forEach(button => {
    const active = button.dataset.queueView === readingQueueView;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });
  if (ratingView) {
    const popularitySorted = [...visibleBooks].sort((a, b) => (b.popularityRating ?? -1) - (a.popularityRating ?? -1) || (b.popularityCount ?? 0) - (a.popularityCount ?? 0) || bookCollator.compare(a.title, b.title));
    popularitySorted.forEach((book, index) => {
      const item = document.createElement("li");
      item.className = "reading-queue-item";
      item.dataset.bookId = book.id;
      const tier = readingQueue.find(entry => entry.id === book.id)?.queueTier;
      item.innerHTML = `<span class="reading-queue-position">${index + 1}</span>${book.coverUrl ? `<img class="reading-queue-cover" src="${escapeText(book.coverUrl)}" alt="">` : ""}<button class="reading-queue-book" type="button"><strong>${escapeText(book.title)}</strong><span>${escapeText(authorsOf(book).join(", ") || "Ukjent forfatter")}${tier !== undefined ? ` · ${escapeText(queueTierNames[tier] || "Lesekø")}` : ""}</span></button><span class="queue-book-rating"></span>`;
      item.querySelector(".reading-queue-book").addEventListener("click", () => openBook(book));
      const rating = item.querySelector(".queue-book-rating");
      if (Number.isFinite(book.popularityRating) && book.popularityRating > 0) rating.innerHTML = popularityChip(book, true);
      else { rating.className += " unrated"; rating.textContent = "Ikke ratet"; }
      list.append(item);
    });
    return;
  }
  document.querySelectorAll("[data-queue-tier]").forEach(button => {
    const active = Number(button.dataset.queueTier) === readingQueueTier;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  });
  const tierBooks = visibleBooks;
  tierBooks.forEach((book, index) => {
    const item = document.createElement("li");
    item.className = "reading-queue-item";
    item.draggable = !filtersActive;
    item.dataset.bookId = book.id;
    const tierSelect = `<select class="reading-queue-tier-select" aria-label="Flytt ${escapeText(book.title)} til tier" title="Flytt til tier"><option value="">Flytt til…</option>${queueTierNames.map((name, tier) => tier === readingQueueTier ? "" : `<option value="${tier}">${tier + 1}. ${escapeText(name)}</option>`).join("")}</select>`;
    item.innerHTML = `<span class="reading-queue-grip" aria-hidden="true">⠿</span><span class="reading-queue-position">${index + 1}</span>${book.coverUrl ? `<img class="reading-queue-cover" src="${escapeText(book.coverUrl)}" alt="">` : ""}<button class="reading-queue-book" type="button"><strong>${escapeText(book.title)}</strong><span>${escapeText(authorsOf(book).join(", ") || "Ukjent forfatter")}</span></button>${popularityChip(book, true)}<span class="reading-queue-actions">${tierSelect}<button type="button" data-move="up" aria-label="Flytt ${escapeText(book.title)} opp" ${readingQueueTier === 0 && index === 0 ? "disabled" : ""}>↑</button><button type="button" data-move="down" aria-label="Flytt ${escapeText(book.title)} ned" ${readingQueueTier === queueTierNames.length - 1 && index === tierBooks.length - 1 ? "disabled" : ""}>↓</button></span>`;
    item.querySelector(".reading-queue-book").addEventListener("click", () => openBook(book));
    const start = document.createElement("button");
    start.type = "button";
    start.className = "quiet-button start-reading";
    start.textContent = book.isCurrentlyReading ? "Leser nå" : "Les nå";
    start.disabled = !!book.isCurrentlyReading;
    start.setAttribute("aria-label", `${start.textContent}: ${book.title}`);
    start.addEventListener("click", () => updateReadingStatus(book, { isCurrentlyReading: true }, start));
    item.querySelector(".reading-queue-actions").before(start);
    item.querySelectorAll("[data-move]").forEach(button => button.addEventListener("click", async event => {
      event.stopPropagation();
      const up = button.dataset.move === "up";
      if (up && index === 0) await moveQueueBookToTier(book.id, readingQueueTier - 1);
      else if (!up && index === tierBooks.length - 1) await moveQueueBookToTier(book.id, readingQueueTier + 1);
      else await moveQueueBook(book.id, readingQueueTier, index + (up ? -1 : 1));
    }));
    item.querySelector(".reading-queue-tier-select").addEventListener("change", async event => {
      if (event.target.value !== "") await moveQueueBookToTier(book.id, Number(event.target.value));
    });
    item.addEventListener("dragstart", event => {
      event.dataTransfer.setData("text/plain", book.id);
      event.dataTransfer.effectAllowed = "move";
      item.classList.add("dragging");
    });
    item.addEventListener("dragend", () => item.classList.remove("dragging"));
    item.addEventListener("dragover", event => {
      event.preventDefault();
      const dragging = list.querySelector(".dragging");
      if (!dragging || dragging === item) return;
      const bounds = item.getBoundingClientRect();
      const insertAfter = event.clientY > bounds.top + bounds.height / 2;
      list.insertBefore(dragging, insertAfter ? item.nextSibling : item);
    });
    item.addEventListener("drop", async event => {
      event.preventDefault();
      const ids = [...list.querySelectorAll(".reading-queue-item")].map(row => row.dataset.bookId);
      const visible = ids.map(id => readingQueue.find(book => book.id === id)).filter(Boolean);
      const tiers = queueTierNames.map((_, tier) => tier === readingQueueTier ? visible : queueTierBooks(tier));
      await saveReadingQueueOrder(queueEntries(tiers));
    });
    list.append(item);
  });
}
document.querySelectorAll("[data-queue-view]").forEach(button => button.addEventListener("click", () => {
  readingQueueView = button.dataset.queueView;
  renderReadingQueue();
}));
byId("readingQueueSearch").addEventListener("input", event => { readingQueueSearch = event.target.value; renderReadingQueue(); });
byId("readingQueueGenre").addEventListener("change", event => { readingQueueGenre = event.target.value; renderReadingQueue(); });
byId("readingQueueSeries").addEventListener("change", event => { readingQueueSeries = event.target.value; renderReadingQueue(); });
byId("readingQueuePopularity").addEventListener("change", event => { readingQueuePopularity = event.target.value; renderReadingQueue(); });
byId("clearReadingQueueFilters").addEventListener("click", () => {
  readingQueueSearch = ""; readingQueueGenre = ""; readingQueueSeries = ""; readingQueuePopularity = "all";
  renderReadingQueue();
});
function createStarRating(rating, onRate = null) {
  const widget = document.createElement("span");
  widget.className = onRate ? "star-rating star-rating-interactive" : "star-rating";
  if (!onRate) {
    widget.setAttribute("role", "img");
    widget.setAttribute("aria-label", `${rating.toLocaleString("no")} av 5 stjerner`);
  }
  const score = Number.isFinite(rating) ? rating : 0;
  if (onRate) {
    const zero = document.createElement("button");
    zero.type = "button";
    zero.className = "star-zero";
    zero.textContent = "0";
    zero.title = "Gi 0 av 5";
    zero.setAttribute("aria-label", "Gi 0 av 5");
    zero.addEventListener("click", () => onRate(0));
    widget.append(zero);
  }
  for (let index = 0; index < 5; index++) {
    const fill = Math.max(0, Math.min(1, score - index)) * 100;
    const star = document.createElement(onRate ? "button" : "span");
    if (onRate) {
      star.type = "button";
      star.setAttribute("aria-label", `Velg rating fra ${index + 0.25} til ${index + 1}`);
      star.title = `${index + 0.25}–${index + 1} av 5`;
      star.addEventListener("click", event => {
        const rect = star.getBoundingClientRect();
        const position = event.detail === 0 ? 1 : (event.clientX - rect.left) / rect.width;
        const quarter = Math.max(1, Math.min(4, Math.ceil(position * 4)));
        onRate(index + quarter / 4);
      });
    }
    star.className = "star-rating-item";
    star.style.setProperty("--star-fill", `${fill}%`);
    star.textContent = "★";
    widget.append(star);
  }
  return widget;
}
function renderRatings() {
  const readBooks = readInstancesOf(libraryBooks());
  const ratedBooks = readBooks
    .filter(book => Number.isFinite(book.rating))
    .sort((a, b) => b.rating - a.rating || bookCollator.compare(a.title, b.title));
  const unratedBooks = readBooks
    .filter(book => !Number.isFinite(book.rating))
    .sort((a, b) => bookCollator.compare(a.title, b.title));
  const topList = byId("topRatedList");
  const unratedList = byId("unratedList");
  topList.replaceChildren();
  unratedList.replaceChildren();
  byId("topRatedEmpty").classList.toggle("hidden", ratedBooks.length > 0);
  byId("unratedEmpty").classList.toggle("hidden", unratedBooks.length > 0);

  ratedBooks.forEach((book, index) => {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "rating-row";
    row.innerHTML = `<span class="rating-rank">${index + 1}</span><span class="rating-book"><strong>${escapeText(book.title)}</strong><small>${escapeText(authorsOf(book).join(", ") || "Ukjent forfatter")}</small></span>`;
    row.append(createStarRating(book.rating), Object.assign(document.createElement("b"), { className: "rating-score", textContent: `${book.rating.toLocaleString("no")} / 5` }));
    row.addEventListener("click", () => openBook(book));
    topList.append(row);
  });
  unratedBooks.forEach(book => {
    const row = document.createElement("div");
    row.className = "rating-row unrated-row";
    row.innerHTML = `<span class="rating-book"><strong>${escapeText(book.title)}</strong><small>${escapeText(authorsOf(book).join(", ") || "Ukjent forfatter")}</small></span>`;
    const stars = createStarRating(0, async rating => {
      stars.querySelectorAll("button").forEach(button => { button.disabled = true; });
      try {
        await api(`/api/books/${encodeURIComponent(book.id)}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...book, rating })
        });
        await refresh();
      } catch (error) {
        stars.querySelectorAll("button").forEach(button => { button.disabled = false; });
        reportError(error, byId("ratingStatus"));
      }
    });
    row.append(stars);
    unratedList.append(row);
  });
}
async function saveReadingQueueOrder(entries) {
  const status = byId("readingQueueStatus");
  status.classList.add("hidden");
  try {
    readingQueue = (await api("/api/reading-queue", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(entries)
      })).filter(book => !book.notInteresting);
    renderReadingQueue();
    byId("readingQueueCount").textContent = readingQueue.length;
  } catch (error) {
    reportError(error, status);
  }
}
function renderGroups() {
  const overview = groupViewKind === "seriesOverview";
  const readingOrder = groupViewKind === "seriesReadingOrder";
  byId("seriesOverviewPanel")?.classList.toggle("hidden", !overview);
  byId("seriesReadingOrderPanel")?.classList.toggle("hidden", !readingOrder);
  byId("authorOverviewPanel")?.classList.toggle("hidden", overview || readingOrder);
  document.querySelector(".group-sort-control")?.classList.toggle("hidden", overview || readingOrder);
  if (overview) {
    if (typeof renderSeriesOverview === "function") renderSeriesOverview();
  } else if (readingOrder) {
    if (typeof renderSeriesReadingOrder === "function") renderSeriesReadingOrder();
  } else if (typeof renderAuthorOverview === "function") {
    renderAuthorOverview();
  }
}
function renderGroupCards() {
  const container = byId("groupList");
  container.replaceChildren();
  const groups = new Map();
  libraryBooks().forEach(book => {
    const name = groupViewKind === "author" ? (authorsOf(book)[0] || "Ukjent forfatter") : (book.series || "Uten serie");
    const key = groupKey(name);
    if (!groups.has(key)) groups.set(key, { name, books: [], related: new Map() });
    const group = groups.get(key);
    group.books.push(book);
    const relatedName = groupViewKind === "author" ? book.series : authorsOf(book)[0];
    if (relatedName) group.related.set(groupKey(relatedName), relatedName);
  });
  const sortByCount = groupSortKind === "count";
  [...groups.values()]
    .sort((a, b) => sortByCount
      ? b.books.length - a.books.length || bookCollator.compare(a.name, b.name)
      : bookCollator.compare(a.name, b.name))
    .forEach(group => {
    const card = document.createElement("article");
    card.className = "group-card";
    const related = [...group.related.values()].sort(bookCollator.compare);
    const titles = group.books.map(book => book.title).sort(bookCollator.compare);
    card.innerHTML = `<h3>${escapeText(group.name)}</h3><p>${group.books.length} ${group.books.length === 1 ? "bok" : "bøker"}${related.length ? ` · ${groupViewKind === "author" ? "Serier" : "Forfattere"}: ${related.map(escapeText).join(", ")}` : ""}</p><small>${titles.map(escapeText).join(" · ")}</small>`;
    card.tabIndex = 0;
    card.setAttribute("role", "button");
    card.setAttribute("aria-label", `Vis bøker i ${group.name}`);
    card.addEventListener("click", () => {
      byId("search").value = group.name === "Ukjent forfatter" || group.name === "Uten serie" ? "" : group.name;
      byId("groupSelect").value = groupViewKind;
      renderBooks();
      switchView("library");
    });
    card.addEventListener("keydown", event => {
      if (event.key === "Enter" || event.key === " ") { event.preventDefault(); card.click(); }
    });
    container.append(card);
  });
}
function openBook(book = null, lookupSource = "all", defaultFormat = "Ebook") {
  wishlistBookMode = false;
  byId("bookForm").reset();
  byId("bookForm").querySelectorAll("input, select, textarea").forEach(control => { control.disabled = !isAuthed; });
  byId("lookupResults").replaceChildren();
  byId("lookupSource").value = lookupSource;
  byId("bookDialogTitle").textContent = book ? "Rediger bok" : "Legg til bok";
  byId("deleteBook").classList.toggle("hidden", !book);
  byId("readAgain").classList.toggle("hidden", !book?.read);
  byId("bookId").value = book?.id || "";
  byId("bookIsKindle").value = String(!!book?.isKindle);
  byId("bookAmazonAsin").value = book?.amazonAsin || "";
  byId("bookTitle").value = book?.fullTitle ?? book?.title ?? "";
  byId("bookAuthors").value = authorsOf(book || {}).join("; ");
  byId("bookGenre").value = book?.genre || "";
  byId("bookIsbn").value = book?.isbn || "";
  byId("bookSeries").value = book?.series || "";
  byId("bookPages").value = book?.pageCount || "";
  byId("bookRating").value = Number.isFinite(book?.rating) ? book.rating : "";
  byId("bookFormat").value = book?.format || defaultFormat;
  byId("bookCover").value = book?.coverUrl || "";
  byId("bookNoSeries").checked = !!book?.noSeries;
  byId("bookRead").checked = !!book?.read;
  byId("bookCurrentlyReading").checked = !!book?.isCurrentlyReading;
  byId("bookCurrentPage").value = book?.currentPage || "";
  byId("currentPageField").classList.toggle("hidden", !book?.isCurrentlyReading);
  byId("bookCurrentlyReading").disabled = !!book?.read || !!book?.notInteresting || !!book?.pendingApproval;
  byId("bookNotInteresting").checked = !!book?.notInteresting;
  byId("bookReadYear").value = book?.readYear ?? "";
  byId("bookReadMonth").value = book?.readMonth ?? "";
  byId("readYearField").classList.toggle("hidden", !book?.read);
  byId("bookLoanedTo").value = book?.loanedTo || "";
  byId("bookLoanedDate").value = book?.loanedDate || "";
  byId("bookLoanDueDate").value = book?.loanDueDate || "";
  renderBookCollectionPicker(book);
  byId("bookDialog").showModal();
}
function fillFromMetadata(book) {
  if (!byId("bookRead").checked)
    byId("bookTitle").value = book.title || "";
  byId("bookAuthors").value = (book.authors || []).join("; ");
  byId("bookGenre").value = book.genre || "";
  byId("bookIsbn").value = book.isbn || "";
  byId("bookCover").value = book.coverUrl || "";
  byId("bookPages").value = book.pageCount || "";
}
async function lookup(query, source = byId("lookupSource").value) {
  const sourceParameter = source === "openlibrary" ? "&source=openlibrary" : "";
  const result = await api(`/api/lookup?query=${encodeURIComponent(query)}${sourceParameter}`);
  const container = byId("lookupResults");
  container.replaceChildren();
  result.books.forEach(book => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "lookup-result";
    button.innerHTML = `${book.coverUrl ? `<img src="${escapeText(book.coverUrl)}" alt="">` : ""}<span><b>${escapeText(book.title)}</b><small>${escapeText(authorsOf(book).join(", ") || "Ukjent forfatter")} · ${escapeText(book.isbn || "Uten ISBN")}</small></span>`;
    button.addEventListener("click", () => { fillFromMetadata(book); container.replaceChildren(); });
    container.append(button);
  });
  if (result.source === "openlibrary" && result.books.length) toast("Fant metadata via Open Library (reservekilde).");
  if (!result.books.length) toast("Fant ingen bøker. Prøv med ISBN.");
}

document.querySelectorAll("[data-view]").forEach(button => button.addEventListener("click", () => switchView(button.dataset.view)));
document.querySelectorAll("[data-group-kind]").forEach(button => button.addEventListener("click", () => {
  groupViewKind = button.dataset.groupKind;
  document.querySelectorAll("[data-group-kind]").forEach(option => option.classList.toggle("active", option === button));
  renderGroups();
}));
document.querySelectorAll("[data-group-sort]").forEach(button => button.addEventListener("click", () => {
  groupSortKind = button.dataset.groupSort;
  document.querySelectorAll("[data-group-sort]").forEach(option => {
    const active = option.dataset.groupSort === groupSortKind;
    option.classList.toggle("active", active);
    option.setAttribute("aria-pressed", String(active));
  });
  renderGroups();
}));
byId("closeReadYearBooks").addEventListener("click", () => {
  selectedReadYear = null;
  byId("readYearBooksPanel").classList.add("hidden");
});
document.querySelectorAll("[data-close]").forEach(button => button.addEventListener("click", () => button.closest("dialog").close()));
byId("addBook").addEventListener("click", () => openBook());
byId("emptyAdd").addEventListener("click", () => openBook());
byId("search").addEventListener("input", () => { updateSearchSuggestions(); renderBooks(); });
byId("sortSelect").addEventListener("change", renderBooks);
byId("readFilter").addEventListener("change", renderBooks);
byId("formatFilter").addEventListener("change", renderBooks);
byId("epubFilter").addEventListener("change", renderBooks);
byId("genreFilter").addEventListener("change", renderBooks);
byId("groupSelect").addEventListener("change", renderBooks);
byId("autoSortQueueButton").addEventListener("click", async event => {
  if (!confirm("Lesekøen sorteres på nytt og din nåværende rekkefølge overskrives. Vil du fortsette?")) return;
  const button = event.currentTarget;
  const status = byId("readingQueueStatus");
  button.disabled = true;
  status.classList.add("hidden");
  try {
    readingQueue = (await api("/api/reading-queue/auto-sort", { method: "POST" })).filter(book => !book.notInteresting);
    renderReadingQueue();
    toast("Lesekøen er sortert: Tier 1 har serier du er i gang med og bøker som ligger nærmest smaken din.");
  } catch (error) { reportError(error, status); }
  finally { button.disabled = false; }
});
document.querySelectorAll("[data-review-kind]").forEach(button => button.addEventListener("click", () => setReviewKind(button.dataset.reviewKind)));
byId("importOpen").addEventListener("click", () => byId("importDialog").showModal());
byId("syncOpenLibraryButton").addEventListener("click", async event => {
  const button = event.currentTarget;
  const status = byId("openLibrarySyncStatus");
  const booksToSync = libraryBooks().filter(book =>
    !authorsOf(book).some(author => author.trim())
    || !Number.isFinite(book.pageCount) || book.pageCount <= 0
    || !book.coverUrl
    || !book.coverUrl.startsWith("/covers/")
    || !book.genre?.trim()
    || (!book.series?.trim() && !book.noSeries));
  if (!booksToSync.length) {
    status.classList.remove("hidden", "error");
    status.textContent = libraryBooks().length
      ? "Alle bøkene har forfatter, sidetall, coverbilde, cachet coverbilde og sjanger registrert, og serie er enten angitt eller markert som ikke relevant."
      : "Ingen bøker å synkronisere. Bøker markert «Ikke interessant» hoppes over.";
    return;
  }

  button.disabled = true;
  status.classList.remove("hidden", "error");
  let checked = 0;
  let matched = 0;
  let pagesUpdated = 0;
  let notFound = 0;
  let failed = 0;
  const failedTitles = [];
  try {
    const batchSize = 10;
    for (let start = 0; start < booksToSync.length; start += batchSize) {
      const batch = booksToSync.slice(start, start + batchSize);
      status.textContent = `Synkroniserer ${Math.min(start + batch.length, booksToSync.length)} av ${booksToSync.length} bøker som mangler metadata fra Open Library …`;
      const result = await api("/api/books/sync-openlibrary", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(batch.map(book => book.id))
      });
      checked += result.checkedBooks;
      matched += result.matched;
      pagesUpdated += result.pagesUpdated;
      notFound += result.notFound;
      failed += result.failed || 0;
      failedTitles.push(...(result.failedBooks || []));
    }
    await refresh();
    await cacheRemoteCovers(booksToSync.map(book => book.id));
    const failures = failed ? `, ${failed} oppslag feilet (${failedTitles.slice(0, 3).join(", ")}${failedTitles.length > 3 ? ", …" : ""})` : "";
    status.textContent = `Ferdig: ${matched} av ${checked} bøker oppdatert, sidetall funnet for ${pagesUpdated}. Ingen treff for ${notFound}${failures}.`;
  } catch (error) {
    reportError(error, status);
  } finally {
    button.disabled = false;
  }
});
byId("bookCoverUploadButton").addEventListener("click", () => byId("bookCoverFile").click());
byId("bookCoverFile").addEventListener("change", async event => {
  const input = event.currentTarget;
  const file = input.files[0];
  input.value = "";
  if (!file) return;
  const button = byId("bookCoverUploadButton");
  button.disabled = true;
  try {
    const result = await api("/api/covers/upload", { method: "POST", headers: { "Content-Type": file.type }, body: file });
    byId("bookCover").value = result.url;
  } catch (error) {
    alert(error.message);
  } finally {
    button.disabled = false;
  }
});
const maxEpubUploadBytes = 240 * 1024 * 1024;
byId("fetchMissingCoversButton").addEventListener("click", async event => {
  const button = event.currentTarget;
  const status = byId("missingCoversStatus");
  status.classList.remove("hidden", "error");
  let missing;
  try {
    const missingIds = new Set(await api("/api/books/missing-covers"));
    missing = books.filter(book => !book.pendingApproval && missingIds.has(book.id));
  } catch (error) { return reportError(error, status); }
  if (!missing.length) {
    status.textContent = "Alle bøkene har allerede coverbilde.";
    return;
  }
  button.disabled = true;
  let updated = 0;
  let notFound = 0;
  try {
    for (let start = 0; start < missing.length; start += 10) {
      const batch = missing.slice(start, start + 10);
      status.textContent = `Henter covere … ${start} av ${missing.length} bøker behandlet.`;
      const result = await api("/api/books/fetch-missing-covers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(batch.map(book => book.id))
      });
      updated += result.updated;
      notFound += result.notFound;
    }
    await refresh();
    status.textContent = `Ferdig: ${updated} av ${missing.length} bøker fikk coverbilde. Fant ikke cover til ${notFound}.`;
  } catch (error) {
    reportError(error, status);
  } finally {
    button.disabled = false;
  }
});
function createEpubBatches(files) {
  const batches = [];
  let batch = [];
  let bytes = 0;
  for (const file of files) {
    const fileBytes = Number(file.size) || 0;
    if (fileBytes > maxEpubUploadBytes)
      throw new Error(`«${file.name}» er større enn maksgrensen på 240 MB.`);
    if (batch.length && (batch.length >= 8 || bytes + fileBytes > 20 * 1024 * 1024)) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(file);
    bytes += fileBytes;
  }
  if (batch.length) batches.push(batch);
  return batches;
}
async function uploadEpubFiles(files, status, describeImport) {
  const epubFiles = files.filter(file => file.name.toLowerCase().endsWith(".epub"));
  const batches = createEpubBatches(epubFiles);
  if (!batches.length) {
    status.textContent = "Fant ingen EPUB-filer.";
    return;
  }
  let nextBatch = 0;
  let completedFiles = 0;
  let imported = 0;
  let skipped = 0;
  let metadataLookupFailures = 0;
  const errors = [];
  const worker = async () => {
    while (nextBatch < batches.length) {
      const batch = batches[nextBatch++];
      try {
        const form = new FormData();
        batch.forEach(file => form.append("files", file, file.name));
        const result = await api("/api/import/files", { method: "POST", body: form });
        imported += result.imported;
        skipped += result.skipped || 0;
        metadataLookupFailures += result.metadataLookupFailures || 0;
      } catch (error) {
        errors.push(error);
      } finally {
        completedFiles += batch.length;
        status.textContent = `Behandlet ${completedFiles} av ${epubFiles.length} EPUB-filer …`;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, batches.length) }, worker));
  if (errors.length)
    throw new Error(`${imported} EPUB-filer importert, ${skipped} duplikater hoppet over, ${errors.length} opplastingsbatch(er) feilet: ${errors[0].message}`);
  const details = [
    skipped ? `${skipped} duplikater hoppet over` : "",
    metadataLookupFailures ? `metadataoppslag feilet for ${metadataLookupFailures}; EPUB-metadata ble brukt` : ""
  ].filter(Boolean);
  status.textContent = `${imported} ${describeImport} lagt til godkjenning${details.length ? ` (${details.join("; ")})` : ""}.`;
}
byId("lookupButton").addEventListener("click", async () => {
  try { await lookup(byId("lookupQuery").value); } catch (error) { reportError(error); }
});
byId("lookupQuery").addEventListener("keydown", event => { if (event.key === "Enter") { event.preventDefault(); byId("lookupButton").click(); } });
byId("bookSeries").addEventListener("input", () => {
  if (byId("bookSeries").value.trim())
    byId("bookNoSeries").checked = false;
});
byId("bookRead").addEventListener("change", event => {
  const yearField = byId("bookReadYear");
  if (event.currentTarget.checked && !yearField.value)
    yearField.value = new Date().getFullYear();
  if (event.currentTarget.checked && !byId("bookReadMonth").value)
    byId("bookReadMonth").value = new Date().getMonth() + 1;
  byId("readYearField").classList.toggle("hidden", !event.currentTarget.checked);
});
byId("bookReadYear").addEventListener("change", () => {
  const now = new Date();
  if (Number(byId("bookReadYear").value) !== now.getFullYear()
    && Number(byId("bookReadMonth").value) === now.getMonth() + 1)
    byId("bookReadMonth").value = "";
});
["bookRead", "bookNotInteresting"].forEach(id => byId(id).addEventListener("change", () => {
  const current = byId("bookCurrentlyReading");
  current.disabled = byId("bookRead").checked || byId("bookNotInteresting").checked
    || pendingApprovalBooks.some(book => book.id === byId("bookId").value);
  if (current.disabled) current.checked = false;
  byId("currentPageField").classList.toggle("hidden", !current.checked);
}));
byId("bookCurrentlyReading").addEventListener("change", event =>
  byId("currentPageField").classList.toggle("hidden", !event.currentTarget.checked));
byId("bookForm").addEventListener("submit", async event => {
  event.preventDefault();
  const id = byId("bookId").value;
  const book = {
    id, title: byId("bookTitle").value.trim(),
    authors: byId("bookAuthors").value.split(";").map(value => value.trim()).filter(Boolean),
    genre: byId("bookGenre").value.trim(), isbn: byId("bookIsbn").value.trim(),
    series: byId("bookSeries").value.trim(), noSeries: byId("bookNoSeries").checked,
    pageCount: Number(byId("bookPages").value) || null,
    rating: byId("bookRating").value === "" ? null : Number(byId("bookRating").value),
    format: byId("bookFormat").value, coverUrl: byId("bookCover").value.trim(),
    isKindle: byId("bookIsKindle").value === "true", amazonAsin: byId("bookAmazonAsin").value,
    read: byId("bookRead").checked,
    isCurrentlyReading: byId("bookCurrentlyReading").checked,
    currentPage: byId("bookCurrentlyReading").checked ? Number(byId("bookCurrentPage").value) || null : null,
    notInteresting: byId("bookNotInteresting").checked,
    readYear: byId("bookRead").checked && byId("bookReadYear").value ? Number(byId("bookReadYear").value) : null,
    readMonth: byId("bookRead").checked && byId("bookReadMonth").value ? Number(byId("bookReadMonth").value) : null,
    loanedTo: byId("bookLoanedTo").value.trim() || null,
    loanedDate: byId("bookLoanedTo").value.trim() && byId("bookLoanedDate").value || null,
    loanDueDate: byId("bookLoanedTo").value.trim() && byId("bookLoanDueDate").value || null
  };
  try {
    if (wishlistBookMode) {
      await api(id ? `/api/wishlist-books/${encodeURIComponent(id)}` : "/api/wishlist-books", { method: id ? "PUT" : "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(book) });
      wishlistBookMode = false;
      byId("bookDialog").close(); await refresh(); toast("Boken er lagt til i ønskelisten."); return;
    }
    const send = suffix => api(id ? `/api/books/${encodeURIComponent(id)}` : `/api/books${suffix}`, { method: id ? "PUT" : "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(book) });
    let result;
    try { result = await send(""); }
    catch (error) {
      const existing = error.status === 409 ? error.problem?.existing : null;
      const formatNames = { Ebook: "e-bok", Physical: "fysisk", Both: "e-bok og fysisk" };
      if (!existing || !confirm(`«${existing.title}» finnes allerede i biblioteket (${formatNames[existing.format] || existing.format}). Legge til likevel?`)) {
        if (existing) return;
        throw error;
      }
      result = await send("?allowDuplicate=true");
    }
    byId("bookDialog").close(); await refresh(); toast(result.coverWarning || "Boken er lagret.");
  } catch (error) { reportError(error); }
});
byId("deleteBook").addEventListener("click", async () => {
  const id = byId("bookId").value;
  if (!id || !confirm("Slette boken fra biblioteket?")) return;
  try { await api(`/api/books/${encodeURIComponent(id)}`, { method: "DELETE" }); byId("bookDialog").close(); selected.delete(id); await refresh(); toast("Boken er slettet."); }
  catch (error) { reportError(error); }
});
byId("readAgain").addEventListener("click", async () => {
  const id = byId("bookId").value;
  const year = Number(prompt("Hvilket år leste du boken på nytt?", String(new Date().getFullYear())));
  if (!id || !Number.isInteger(year) || year < 1000 || year > 2100) return;
  const defaultMonth = year === new Date().getFullYear() ? String(new Date().getMonth() + 1) : "";
  const monthText = prompt("Hvilken måned? Skriv 1–12, eller la stå tom hvis du ikke vet.", defaultMonth);
  if (monthText === null) return;
  const month = monthText.trim() ? Number(monthText) : null;
  if (month !== null && (!Number.isInteger(month) || month < 1 || month > 12)) return toast("Måned må være mellom 1 og 12.");
  const monthQuery = month === null ? "" : `&month=${month}`;
  try { await api(`/api/books/${encodeURIComponent(id)}/read-again?year=${year}${monthQuery}`, { method: "POST" }); byId("bookDialog").close(); await refresh(); toast("Gjennomlesingen er registrert."); }
  catch (error) { reportError(error); }
});
byId("clearSelection").addEventListener("click", () => { selected.clear(); renderBooks(); });
byId("selectAllShown").addEventListener("click", () => { filteredBooks().forEach(book => selected.add(book.id)); renderBooks(); });
byId("bulkApply").addEventListener("click", async event => {
  const action = byId("bulkAction").value;
  const chosen = books.filter(book => selected.has(book.id));
  if (!action || !chosen.length) return toast("Velg en handling og minst én bok.");
  let value = "";
  if (action === "format") {
    value = { e: "Ebook", f: "Physical", b: "Both" }[(prompt("Format: e = E-bok, f = Fysisk, b = Begge", "e") ?? "").trim().toLowerCase()];
    if (!value) return;
  } else if (["genre", "addGenre", "series"].includes(action)) {
    value = (prompt(action === "series" ? "Serienavn (tomt fjerner serie):" : "Sjanger:") ?? "").trim();
    if (!value && action !== "series") return;
  }
  const confirmText = action === "delete" ? `Slette ${chosen.length} bøker for godt?` : `Utføre handlingen på ${chosen.length} bøker?`;
  if (!confirm(confirmText)) return;
  const button = event.currentTarget;
  button.disabled = true;
  let failed = 0;
  for (const book of chosen) {
    try {
      if (action === "delete") { await api(`/api/books/${encodeURIComponent(book.id)}`, { method: "DELETE" }); continue; }
      const changes = {
        read: action === "read" ? { read: true, readYear: book.readYear || new Date().getFullYear(), readMonth: book.readYear === new Date().getFullYear() ? new Date().getMonth() + 1 : null, isCurrentlyReading: false } : undefined,
        unread: { read: false, readYear: null },
        format: { format: value },
        genre: { genre: value },
        addGenre: { genre: [...new Set([...genresOf(book), value])].join(", ") },
        series: { series: value, noSeries: !value && book.noSeries },
        notInteresting: { notInteresting: true, isCurrentlyReading: false }
      }[action];
      await api(`/api/books/${encodeURIComponent(book.id)}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...book, ...changes }) });
    } catch { failed++; }
  }
  button.disabled = false;
  selected.clear();
  byId("bulkAction").value = "";
  await refresh();
  toast(failed ? `${chosen.length - failed} bøker oppdatert, ${failed} feilet.` : `${chosen.length} bøker oppdatert.`);
});
byId("exportButton").addEventListener("click", () => {
  if (!libraryBooks().length) return toast("Biblioteket er tomt.");
  const link = document.createElement("a");
  link.href = `/api/books/export?ids=${encodeURIComponent(selected.size ? [...selected].join(",") : libraryBooks().map(book => book.id).join(","))}`;
  link.download = "bokhvelv-eksport.csv";
  link.click();
});
byId("backupDownloadButton").addEventListener("click", () => {
  const link = document.createElement("a");
  link.href = "/api/backup";
  link.click();
});
byId("backupRestoreButton").addEventListener("click", () => byId("backupRestoreFile").click());
byId("backupRestoreFile").addEventListener("change", async event => {
  const input = event.target;
  const files = [...input.files];
  input.value = "";
  if (!files.length) return;
  if (!confirm("Dette erstatter eksisterende data med innholdet i sikkerhetskopien. Vil du fortsette?")) return;
  const form = new FormData();
  files.forEach(file => form.append("files", file, file.name));
  try {
    const result = await api("/api/backup/restore", { method: "POST", body: form });
    await refresh();
    toast(`Gjenopprettet: ${result.restored.join(", ")}.`);
  } catch (error) { reportError(error); }
});
byId("sendButton").addEventListener("click", () => {
  byId("sendStatus").classList.add("hidden");
  byId("sendDialog").showModal();
});
byId("sendForm").addEventListener("submit", async event => {
  event.preventDefault();
  try {
    const result = await api("/api/kindle/send", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ recipient: byId("sendRecipient").value, bookIds: books.filter(book => selected.has(book.id) && (book.ebookPath || book.additionalEbookPaths?.length)).map(book => book.id) }) });
    byId("sendDialog").close(); toast(`${result.books} bøker sendt i ${result.batches} e-post(er).`);
  } catch (error) { reportError(error, byId("sendStatus")); }
});
byId("addWishlistBook").addEventListener("click", () => { openBook(); wishlistBookMode = true; byId("deleteBook").classList.add("hidden"); byId("bookDialogTitle").textContent = "Legg til i ønskelisten"; });
byId("createBookCollectionForm").addEventListener("submit", async event => {
  event.preventDefault();
  const input = byId("newBookCollectionName");
  const submit = event.currentTarget.querySelector("button[type=submit]");
  submit.disabled = true;
  try {
    const collection = await api("/api/book-collections", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: input.value.trim() }) });
    bookCollections = await api("/api/book-collections");
    selectedBookCollectionId = collection.id;
    input.value = ""; renderBookCollections();
    toast(`Samlingen «${collection.name}» er opprettet.`);
  } catch (error) { reportError(error, byId("bookCollectionsStatus")); }
  finally { submit.disabled = false; }
});
byId("renameBookCollection").addEventListener("click", async event => {
  const collection = bookCollections.find(item => item.id === selectedBookCollectionId);
  if (!collection) return;
  const button = event.currentTarget; button.disabled = true;
  try {
    await api(`/api/book-collections/${encodeURIComponent(collection.id)}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: byId("editBookCollectionName").value.trim() }) });
    bookCollections = await api("/api/book-collections"); renderBookCollections(); toast("Samlingen er oppdatert.");
  } catch (error) { reportError(error, byId("bookCollectionsStatus")); }
  finally { button.disabled = false; }
});
byId("deleteBookCollection").addEventListener("click", async event => {
  const collection = bookCollections.find(item => item.id === selectedBookCollectionId);
  if (!collection || !confirm(`Slette samlingen «${collection.name}»? Bøkene beholdes i biblioteket.`)) return;
  const button = event.currentTarget; button.disabled = true;
  try {
    await api(`/api/book-collections/${encodeURIComponent(collection.id)}`, { method: "DELETE" });
    bookCollections = await api("/api/book-collections");
    selectedBookCollectionId = bookCollections[0]?.id ?? null;
    renderBookCollections(); toast("Samlingen er slettet.");
  } catch (error) { reportError(error, byId("bookCollectionsStatus")); }
  finally { button.disabled = false; }
});
byId("findSeriesBooks").addEventListener("click", async event => {
  const button = event.currentTarget; button.disabled = true; seriesBooksScanActive = true; renderSeriesBooksProgress();
  const poll = setInterval(async () => {
    try {
      seriesBooksScan = await api("/api/series-books-scan");
      const latestRecommendations = await api("/api/recommended-books");
      const oldIds = recommendedBooks.map(item => item.book.id).join("|");
      const newIds = latestRecommendations.map(item => item.book.id).join("|");
      if (oldIds !== newIds) { recommendedBooks = latestRecommendations; renderWishlistBooks(true); }
      renderSeriesBooksProgress();
    }
    catch (error) { console.debug("Kunne ikke hente søkefremdrift", error); }
  }, 1000);
  try {
    const result = await api("/api/books/fetch-series-books", { method: "POST" });
    seriesBooksScan = result.state;
    await refresh();
    toast(`Søket undersøkte ${seriesBooksScan.total} serier og fant ${result.count} forslag.`);
  } catch (error) {
    try { seriesBooksScan = await api("/api/series-books-scan"); } catch { /* Vis siste kjente fremdrift. */ }
    reportError(error);
  } finally {
    clearInterval(poll); seriesBooksScanActive = false; button.disabled = false; renderSeriesBooksProgress();
  }
});
byId("epubFiles").addEventListener("change", async event => {
  const files = [...event.target.files];
  if (!files.length) return;
  const status = byId("importStatus");
  status.classList.remove("hidden", "error");
  status.textContent = "Importerer EPUB-filer …";
  try {
    await uploadEpubFiles(files, status, "EPUB-filer importert");
    await refresh();
    cacheRemoteCovers();
  } catch (error) { reportError(error, status); }
  event.target.value = "";
});
byId("csvFile").addEventListener("change", async event => {
  const file = event.target.files[0];
  if (!file) return;
  const status = byId("importStatus");
  status.classList.remove("hidden", "error");
  status.textContent = "Leser CSV-filen …";
  try {
    const result = await api("/api/import/csv", { method: "POST", headers: { "Content-Type": "text/csv; charset=utf-8" }, body: await file.text() });
    status.textContent = `${result.imported} bøker lagt til godkjenning fra CSV${result.merged ? `, ${result.merged} duplikater slått sammen med eksisterende` : ""}${result.skipped ? `, ${result.skipped} duplikater hoppet over` : ""}.`;
    await refresh();
    cacheRemoteCovers();
  } catch (error) { reportError(error, status); }
  event.target.value = "";
});
byId("kindleFile").addEventListener("change", async event => {
  const file = event.target.files[0];
  if (!file) return;
  const status = byId("importStatus");
  status.classList.remove("hidden", "error");
  status.textContent = "Leser Kindle-listen …";
  try {
    const result = await api("/api/import/kindle", {
      method: "POST",
      headers: { "Content-Type": "text/csv; charset=utf-8" },
      body: await file.text()
    });
    status.textContent = `${result.imported} Kindle-bøker lagt til godkjenning, ${result.alreadyInLibrary} koblet til bøker som allerede finnes${result.skipped ? `, ${result.skipped} duplikater hoppet over` : ""}.`;
    await refresh();
    cacheRemoteCovers();
  } catch (error) { reportError(error, status); }
  event.target.value = "";
});
let googleIdentityLibrary;
function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    script.onload = resolve;
    script.onerror = () => reject(new Error(`Kunne ikke laste Google-bibliotek: ${src}`));
    document.head.append(script);
  });
}
async function ensureGoogleIdentity() {
  if (!googleIdentityLibrary) {
    googleIdentityLibrary = loadScript("https://accounts.google.com/gsi/client");
  }
  return googleIdentityLibrary;
}
let googleDriveConfig;
let googleDriveSetupError;
let googleDriveSetupReady = false;
api("/api/config/public")
  .then(async config => {
    await ensureGoogleIdentity();
    googleDriveConfig = config;
    googleDriveSetupReady = true;
  })
  .catch(error => { googleDriveSetupError = error; });
function requestDriveAccessToken(clientId) {
  return new Promise((resolve, reject) => {
    const tokenClient = window.google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: "https://www.googleapis.com/auth/drive.readonly",
      callback: response => {
        if (response.error) reject(new Error(`Google Drive-innlogging feilet: ${response.error}`));
        else resolve(response.access_token);
      },
      error_callback: error => reject(new Error(`Google-innlogging feilet: ${error.message || error.type}`))
    });
    tokenClient.requestAccessToken({ prompt: "consent" });
  });
}
async function listDriveFolder(folderId, accessToken) {
  const files = [];
  let pageToken = "";
  do {
    const parameters = new URLSearchParams({
      q: `'${folderId.replaceAll("'", "\\'")}' in parents and trashed = false`,
      pageSize: "1000",
      orderBy: "folder,name",
      fields: "nextPageToken,files(id,name,mimeType,size,shortcutDetails(targetId,targetMimeType))",
      supportsAllDrives: "true",
      includeItemsFromAllDrives: "true"
    });
    if (pageToken) parameters.set("pageToken", pageToken);
    const response = await fetch(`https://www.googleapis.com/drive/v3/files?${parameters}`, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    if (!response.ok) throw new Error(`Google Drive kunne ikke lese mappen (HTTP ${response.status}): ${await response.text()}`);
    const result = await response.json();
    files.push(...(result.files || []));
    pageToken = result.nextPageToken || "";
  } while (pageToken);
  return files;
}
let driveBrowserStack = [];
let driveSelectedFolders = new Map();
let driveAccessToken = "";
const isDriveFolder = file => (file.shortcutDetails?.targetMimeType || file.mimeType) === "application/vnd.google-apps.folder";
const driveTargetId = file => file.shortcutDetails?.targetId || file.id;
function updateDriveSelection() {
  const count = driveSelectedFolders.size;
  byId("driveSelectedCount").textContent = count ? `${count} ${count === 1 ? "mappe" : "mapper"} valgt` : "Ingen mapper valgt";
  byId("driveImportSelected").disabled = count === 0;
}
function renderDriveBreadcrumbs() {
  const breadcrumbs = byId("driveBreadcrumbs");
  breadcrumbs.replaceChildren();
  driveBrowserStack.forEach((folder, index) => {
    if (index) {
      const separator = document.createElement("span");
      separator.textContent = "›";
      breadcrumbs.append(separator);
    }
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = folder.name;
    button.addEventListener("click", () => openDriveFolder(index));
    breadcrumbs.append(button);
  });
  byId("driveUpButton").disabled = driveBrowserStack.length <= 1;
}
async function openDriveFolder(index) {
  driveBrowserStack = driveBrowserStack.slice(0, index + 1);
  renderDriveBreadcrumbs();
  const entries = byId("driveBrowserEntries");
  const status = byId("driveBrowserStatus");
  status.classList.remove("hidden", "error");
  status.textContent = "Laster mappeinnhold …";
  entries.replaceChildren();
  try {
    const files = await listDriveFolder(driveBrowserStack.at(-1).id, driveAccessToken);
    files.sort((a, b) => Number(isDriveFolder(b)) - Number(isDriveFolder(a)) || bookCollator.compare(a.name || "", b.name || ""));
    for (const file of files) {
      const folder = isDriveFolder(file);
      const row = document.createElement("div");
      row.className = "drive-browser-entry";
      const icon = document.createElement("span");
      icon.className = "drive-entry-icon";
      icon.textContent = folder ? "▰" : file.name?.toLowerCase().endsWith(".epub") ? "▣" : "▤";
      row.append(icon);
      if (folder) {
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.setAttribute("aria-label", `Velg mappen ${file.name}`);
        checkbox.checked = driveSelectedFolders.has(driveTargetId(file));
        checkbox.addEventListener("change", () => {
          const id = driveTargetId(file);
          if (checkbox.checked) driveSelectedFolders.set(id, { id, name: file.name });
          else driveSelectedFolders.delete(id);
          updateDriveSelection();
        });
        row.append(checkbox);
      }
      const open = document.createElement("button");
      open.type = "button";
      open.className = `drive-entry-open${folder ? " folder" : ""}`;
      open.textContent = file.name || "(navnløs fil)";
      open.title = file.name || "";
      if (folder) open.addEventListener("click", () => {
        driveBrowserStack.push({ id: driveTargetId(file), name: file.name || "Mappe" });
        openDriveFolder(driveBrowserStack.length - 1);
      });
      else open.disabled = true;
      row.append(open);
      if (folder || file.name?.toLowerCase().endsWith(".epub")) {
        const type = document.createElement("span");
        type.className = "drive-entry-type";
        type.textContent = folder ? "Mappe" : "EPUB";
        row.append(type);
      }
      entries.append(row);
    }
    status.textContent = files.length ? `${files.length} elementer` : "Denne mappen er tom.";
  } catch (error) {
    reportError(error, status);
  }
}
function showDriveBrowser() {
  driveBrowserStack = [{ id: "root", name: "Min disk" }];
  driveSelectedFolders = new Map();
  byId("importOptions").classList.add("hidden");
  byId("driveBrowser").classList.remove("hidden");
  updateDriveSelection();
  openDriveFolder(0);
}
function hideDriveBrowser() {
  byId("driveBrowser").classList.add("hidden");
  byId("importOptions").classList.remove("hidden");
}
async function importDriveFolders(folders, accessToken) {
  const status = byId("importStatus");
  status.classList.remove("hidden", "error");
  status.textContent = `Leter etter EPUB-filer i ${folders.length} ${folders.length === 1 ? "mappe" : "mapper"} …`;
  const pending = [...folders];
  const seenFolders = new Set();
  const seenFiles = new Set();
  const epubFiles = [];
  while (pending.length) {
    const folderId = pending.pop().id;
    if (seenFolders.has(folderId)) continue;
    seenFolders.add(folderId);
    if (seenFolders.size > 2000) throw new Error("Mappen inneholder for mange undermapper til å importeres trygt.");
    const files = await listDriveFolder(folderId, accessToken);
    for (const file of files) {
      const fileId = driveTargetId(file);
      if (isDriveFolder(file)) pending.push({ id: fileId, name: file.name });
      else if (file.name?.toLowerCase().endsWith(".epub") && !seenFiles.has(fileId)) {
        seenFiles.add(fileId);
        epubFiles.push({ ...file, id: fileId });
      }
    }
    if (epubFiles.length > 5000) throw new Error("Mappen inneholder over 5000 EPUB-filer. Velg en mindre mappe.");
  }
  if (!epubFiles.length) {
    status.textContent = `Fant ingen EPUB-filer i de ${folders.length} valgte ${folders.length === 1 ? "mappen" : "mappene"}.`;
    return;
  }

  const batches = createEpubBatches(epubFiles);

  let nextBatch = 0;
  let completedFiles = 0;
  let imported = 0;
  let skipped = 0;
  let merged = 0;
  let metadataLookupFailures = 0;
  const errors = [];
  const processBatches = async () => {
    while (nextBatch < batches.length) {
      const batch = batches[nextBatch++];
      try {
        const downloads = await Promise.all(batch.map(async file => {
          const response = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}?alt=media`, {
            headers: { Authorization: "Bearer " + accessToken }
          });
          if (!response.ok) throw new Error(`Kunne ikke laste ned «${file.name}» fra Drive (HTTP ${response.status}).`);
          return { file, blob: await response.blob() };
        }));
        const form = new FormData();
        downloads.forEach(({ file, blob }) => form.append("files", blob, file.name));
        const result = await api("/api/import/files", { method: "POST", body: form });
        imported += result.imported;
        skipped += result.skipped || 0;
        merged += result.merged || 0;
        metadataLookupFailures += result.metadataLookupFailures || 0;
      } catch (error) {
        errors.push(error);
      } finally {
        completedFiles += batch.length;
        status.textContent = `Behandlet ${completedFiles} av ${epubFiles.length} EPUB-filer …`;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, batches.length) }, processBatches));
  await refresh();
  if (errors.length)
    throw new Error(`${imported} importert, ${skipped} duplikater hoppet over. ${errors.length} filbatch(er) feilet: ${errors[0].message}`);
  const details = [
    merged ? `${merged} koblet til eksisterende bøker` : "",
    skipped ? `${skipped} duplikater hoppet over` : "",
    metadataLookupFailures ? `metadataoppslag feilet for ${metadataLookupFailures}; EPUB-metadata ble brukt` : ""
  ].filter(Boolean);
  status.textContent = `${imported} EPUB-filer lagt til godkjenning fra ${folders.length} ${folders.length === 1 ? "valgte mappe" : "valgte mapper"}${details.length ? ` (${details.join("; ")})` : ""}.`;
  cacheRemoteCovers();
}
byId("driveImportButton").addEventListener("click", () => {
  const button = byId("driveImportButton");
  if (!googleDriveSetupReady) {
    reportError(googleDriveSetupError || new Error("Google Drive-oppsettet lastes ennå. Prøv igjen om et øyeblikk."), byId("importStatus"));
    return;
  }
  button.disabled = true;
  requestDriveAccessToken(googleDriveConfig.googleDriveClientId)
    .then(token => {
      driveAccessToken = token;
      showDriveBrowser();
    })
    .catch(error => reportError(error, byId("importStatus")))
    .finally(() => { button.disabled = false; });
});
byId("driveRootButton").addEventListener("click", () => openDriveFolder(0));
byId("driveUpButton").addEventListener("click", () => {
  if (driveBrowserStack.length > 1) openDriveFolder(driveBrowserStack.length - 2);
});
byId("driveSelectCurrent").addEventListener("click", () => {
  const folder = driveBrowserStack.at(-1);
  driveSelectedFolders.set(folder.id, folder);
  updateDriveSelection();
});
byId("driveBrowserCancel").addEventListener("click", hideDriveBrowser);
byId("driveImportSelected").addEventListener("click", async event => {
  const button = event.currentTarget;
  const folders = [...driveSelectedFolders.values()];
  if (!folders.length) return;
  button.disabled = true;
  try {
    await importDriveFolders(folders, driveAccessToken);
    hideDriveBrowser();
  } catch (error) {
    reportError(error, byId("importStatus"));
  } finally {
    updateDriveSelection();
  }
});
let detector;
byId("scanButton").addEventListener("click", async () => {
  const dialog = byId("scanDialog");
  byId("scanMessage").textContent = "";
  dialog.showModal();
  if (!("BarcodeDetector" in window)) {
    byId("scanMessage").textContent = "Strekkodeskanning støttes ikke her. Bruk ISBN-feltet nedenfor.";
    return;
  }
  try {
    detector = new BarcodeDetector({ formats: ["ean_13"] });
    scannerStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
    const video = byId("scannerVideo");
    video.srcObject = scannerStream; video.style.display = "block"; await video.play();
    scanTimer = setInterval(async () => {
      try {
        const codes = await detector.detect(video);
        if (codes.length) {
          stopScanner();
          dialog.close();
          openBook(null, "all", "Physical");
          byId("lookupQuery").value = codes[0].rawValue;
          try { await lookup(codes[0].rawValue); }
          catch (error) { reportError(error); }
        }
      } catch (error) { console.debug("Bokhvelv: kunne ikke lese strekkode fra denne kameraruten.", error); }
    }, 500);
  } catch (error) { reportError(new Error(`Kunne ikke åpne kameraet: ${error.message}`, { cause: error }), byId("scanMessage")); }
});
function stopScanner() {
  clearInterval(scanTimer);
  scannerStream?.getTracks().forEach(track => track.stop());
  scannerStream = null;
  byId("scannerVideo").srcObject = null;
  byId("scannerVideo").style.display = "none";
}
byId("scanDialog").addEventListener("close", stopScanner);
byId("manualLookup").addEventListener("click", async () => {
  const isbn = byId("manualIsbn").value.trim();
  if (!isbn) return toast("Skriv inn ISBN først.");
  byId("scanDialog").close();
  openBook(null, "all", "Physical");
  byId("lookupQuery").value = isbn;
  try { await lookup(isbn); } catch (error) { reportError(error); }
});
async function cacheRemoteCovers(bookIds = null) {
  try {
    const query = bookIds ? `?${bookIds.map(id => `ids=${encodeURIComponent(id)}`).join("&")}` : "";
    const result = await api(`/api/books/cache-covers${query}`, { method: "POST" });
    if (result.cached > 0) {
      await refresh();
      toast(`${result.cached} coverbilder lagret lokalt.`);
    }
    if (result.failed > 0)
      toast(`${result.failed} coverbilder kunne ikke lastes ned akkurat nå.`);
  } catch (error) {
    reportError(error);
  }
}
let isAuthed = false;
async function initAuth() {
  let me = { authenticated: false, loginAvailable: false };
  try { me = await api("/api/me"); } catch { /* Uten svar behandles brukeren som utlogget. */ }
  isAuthed = !!me.authenticated;
  document.body.classList.toggle("readonly", !isAuthed);
  const button = byId("authButton");
  button.querySelector("b").textContent = isAuthed ? `Logg ut (${me.email})` : "Logg inn med Google";
  button.addEventListener("click", async () => {
    if (!isAuthed && !me.loginAvailable) { toast("Google-innlogging er ikke konfigurert. Sett Authentication:Google:ClientId og ClientSecret."); return; }
    if (!isAuthed) { location.href = "/auth/login"; return; }
    await fetch("/auth/logout", { method: "POST" });
    location.reload();
  });
  if (new URLSearchParams(location.search).get("login") === "denied") {
    history.replaceState(null, "", "/");
    toast("Denne Google-kontoen har ikke tilgang til å logge inn.");
  }
}
initAuth()
  .then(() => refresh())
  .then(() => { if (isAuthed) return cacheRemoteCovers(); })
  .catch(error => reportError(error));
