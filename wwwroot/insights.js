(() => {
let readingGoals = {};
let readingGoalsLoaded = false;
const nf = (value, digits = 0) => Number(value).toLocaleString("no", { maximumFractionDigits: digits });
const hasPages = (book) => Number.isFinite(book.pageCount) && book.pageCount > 0;
const pagesOf = (book) => hasPages(book) ? book.pageCount : 0;

function loadGoals() {
  return readingGoals;
}
async function loadReadingGoals() {
  if (readingGoalsLoaded) return;
  const serverGoals = await api("/api/reading-goals");
  readingGoals = Object.fromEntries(serverGoals.map(goal => [goal.year, { books: goal.books, pages: goal.pages }]));
  if (!serverGoals.length) {
    try {
      const legacy = JSON.parse(localStorage.getItem("bokhvelv.readingGoal") || "{}");
      for (const [year, goal] of Object.entries(legacy)) {
        if (Number.isInteger(Number(year)) && goal?.books > 0) {
          await api(`/api/reading-goals/${year}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ year: Number(year), books: goal.books, pages: goal.pages || 0 }) });
          readingGoals[year] = goal;
        }
      }
      if (Object.keys(readingGoals).length) localStorage.removeItem("bokhvelv.readingGoal");
    } catch (error) { reportError(error); }
  }
  readingGoalsLoaded = true;
}
async function saveGoal(year, goal) {
  if (goal) {
    await api(`/api/reading-goals/${year}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ year, books: goal.books, pages: goal.pages || 0 }) });
    readingGoals[year] = goal;
  } else {
    await api(`/api/reading-goals/${year}`, { method: "DELETE" });
    delete readingGoals[year];
  }
}

function insightsContainer(id, anchor, where) {
  let container = byId(id);
  if (!container) {
    container = document.createElement("div");
    container.id = id;
    anchor[where](container);
  }
  return container;
}

function ratioToPercent(value, goal) {
  return goal > 0 ? Math.min(100, Math.round(value / goal * 100)) : 0;
}

function renderGoalCard(container, readBooks) {
  const year = new Date().getFullYear();
  const goal = loadGoals()[year];
  const yearBooks = readBooks.filter(book => book.readYear === year);
  const readCount = yearBooks.length;
  const readPages = yearBooks.reduce((sum, book) => sum + pagesOf(book), 0);
  const card = document.createElement("article");
  card.className = "statistics-panel goal-card";
  if (!goal || !(goal.books > 0)) {
    card.innerHTML = `<div class="goal-empty"><div><h3>Lesemål for ${year}</h3><p>Sett deg et mål for hvor mange bøker du vil lese i år, og følg fremdriften her.</p></div><button type="button" class="primary-button" data-goal-edit>Sett lesemål</button></div>`;
    card.querySelector("[data-goal-edit]").addEventListener("click", () => openGoalDialog(year));
    container.append(card);
    return;
  }
  const now = new Date();
  const dayOfYear = Math.floor((now - new Date(year, 0, 1)) / 86400000) + 1;
  const daysInYear = Math.round((new Date(year + 1, 0, 1) - new Date(year, 0, 1)) / 86400000);
  const expected = goal.books * dayOfYear / daysInYear;
  const difference = readCount - expected;
  const percent = ratioToPercent(readCount, goal.books);
  const remaining = Math.max(0, goal.books - readCount);
  const monthsLeft = Math.max(1, (daysInYear - dayOfYear) / (daysInYear / 12));
  let pace;
  let paceClass = "on-track";
  if (remaining === 0) pace = "Målet er nådd — flott jobbet!";
  else if (difference >= 1) pace = `Du ligger ${nf(Math.floor(difference))} ${Math.floor(difference) === 1 ? "bok" : "bøker"} foran skjema.`;
  else if (difference <= -1) { pace = `Du ligger ${nf(Math.ceil(-difference))} ${Math.ceil(-difference) === 1 ? "bok" : "bøker"} bak skjema.`; paceClass = "behind"; }
  else pace = "Du ligger omtrent på skjema.";
  const perMonth = remaining === 0 ? "" : `Du må lese ca. ${nf(remaining / monthsLeft, 1)} bøker per måned for å nå målet.`;
  const circumference = 2 * Math.PI * 42;
  const pagesLine = goal.pages > 0
    ? `<div class="goal-pages"><div class="goal-line"><span style="width:${ratioToPercent(readPages, goal.pages)}%"></span></div><small>${nf(readPages)} av ${nf(goal.pages)} sider (${ratioToPercent(readPages, goal.pages)}%)</small></div>`
    : "";
  card.innerHTML = `<div class="goal-body">
    <div class="goal-ring" role="img" aria-label="${percent}% av lesemålet er nådd"><svg viewBox="0 0 100 100" aria-hidden="true"><circle class="goal-ring-track" cx="50" cy="50" r="42"/><circle class="goal-ring-fill" cx="50" cy="50" r="42" stroke-dasharray="${circumference.toFixed(2)}" stroke-dashoffset="${(circumference * (1 - percent / 100)).toFixed(2)}"/></svg><b>${percent}%</b></div>
    <div class="goal-text"><h3>Lesemål for ${year}</h3><strong>${nf(readCount)} av ${nf(goal.books)} bøker</strong><p class="goal-pace ${paceClass}">${pace}</p>${perMonth ? `<p>${perMonth}</p>` : ""}${pagesLine}</div>
    <button type="button" class="quiet-button" data-goal-edit>Endre mål</button></div>`;
  card.querySelector("[data-goal-edit]").addEventListener("click", () => openGoalDialog(year));
  container.append(card);
}

function openGoalDialog(year) {
  const goal = loadGoals()[year] || {};
  const dialog = document.createElement("dialog");
  dialog.className = "dialog goal-dialog";
  dialog.innerHTML = `<form method="dialog">
    <div class="dialog-head"><div><div class="eyebrow">LESEMÅL</div><h2>Mål for ${year}</h2></div><button type="button" class="close-button" data-close aria-label="Lukk">×</button></div>
    <div class="form-grid">
      <label class="field">Antall bøker<input id="goalBooks" type="number" min="1" max="1000" step="1" required value="${goal.books || ""}"></label>
      <label class="field">Antall sider (valgfritt)<input id="goalPages" type="number" min="0" max="1000000" step="100" value="${goal.pages || ""}"></label>
    </div>
    <div class="dialog-actions"><button type="button" class="quiet-button" data-remove ${goal.books ? "" : "hidden"}>Fjern mål</button><button type="button" class="quiet-button" data-close>Avbryt</button><button type="submit" class="primary-button">Lagre mål</button></div>
  </form>`;
  const close = () => { dialog.close(); dialog.remove(); };
  dialog.querySelectorAll("[data-close]").forEach(button => button.addEventListener("click", close));
  dialog.addEventListener("cancel", () => setTimeout(() => dialog.remove()));
  dialog.querySelector("[data-remove]").addEventListener("click", async () => {
    try { await saveGoal(year, null); close(); renderInsights(); }
    catch (error) { reportError(error); }
  });
  dialog.querySelector("form").addEventListener("submit", event => {
    event.preventDefault();
    const books = Math.floor(Number(dialog.querySelector("#goalBooks").value));
    const pages = Math.floor(Number(dialog.querySelector("#goalPages").value)) || 0;
    if (!(books > 0)) { toast("Oppgi et gyldig antall bøker."); return; }
    saveGoal(year, { books, pages: Math.max(0, pages) }).then(() => { close(); renderInsights(); }).catch(reportError);
  });
  document.body.append(dialog);
  dialog.showModal();
  dialog.querySelector("#goalBooks").focus();
}

function yearStats(readBooks) {
  const years = new Map();
  readBooks.forEach(book => {
    if (!Number.isInteger(book.readYear)) return;
    const entry = years.get(book.readYear) || { year: book.readYear, books: 0, pages: 0 };
    entry.books++;
    entry.pages += pagesOf(book);
    years.set(book.readYear, entry);
  });
  return [...years.values()].sort((a, b) => a.year - b.year);
}

function topBy(books, keysOf, valueOf, limit = 8) {
  const groups = new Map();
  books.forEach(book => keysOf(book).forEach(label => {
    const key = groupKey(label);
    if (!key) return;
    const group = groups.get(key) || { label, count: 0, sum: 0 };
    group.count++;
    group.sum += valueOf(book);
    groups.set(key, group);
  }));
  return [...groups.values()];
}

function barChart(entries, valueKey, unit) {
  if (!entries.length) return '<p class="statistics-empty">Ingen leste bøker har et registrert leseår.</p>';
  const max = Math.max(1, ...entries.map(entry => entry[valueKey]));
  return `<div class="insight-bars" role="list">${entries.map(entry => `<div class="insight-bar" role="listitem" title="${entry.year}: ${nf(entry[valueKey])} ${unit}"><b>${nf(entry[valueKey])}</b><span style="height:${Math.max(3, entry[valueKey] / max * 100)}%"></span><small>${entry.year}</small></div>`).join("")}</div>`;
}

function rowList(entries, valueText, maxValue) {
  if (!entries.length) return '<p class="statistics-empty">Ingen data ennå.</p>';
  return entries.map(entry => `<div class="statistics-row"><div class="statistics-row-header"><span>${escapeText(entry.label)}</span><b>${valueText(entry)}</b></div><div class="statistics-track"><span style="width:${Math.max(5, entry.value / maxValue * 100)}%"></span></div></div>`).join("");
}

function completedSeries(activeBooks) {
  const series = new Map();
  activeBooks.forEach(book => {
    const key = groupKey(book.series);
    if (!key) return;
    const entry = series.get(key) || { label: book.series, total: 0, read: 0 };
    entry.total++;
    if (book.read) entry.read++;
    series.set(key, entry);
  });
  return [...series.values()].filter(entry => entry.total >= 2 && entry.read === entry.total)
    .sort((a, b) => b.total - a.total || bookCollator.compare(a.label, b.label));
}

function renderInsightsPanel(container, activeBooks, readBooks) {
  const panel = document.createElement("div");
  panel.className = "insights-grid";
  const section = (title, body, wide = false) => {
    const article = document.createElement("article");
    article.className = `statistics-panel${wide ? " insights-wide" : ""}`;
    article.innerHTML = `<h3>${title}</h3>${body}`;
    panel.append(article);
  };
  const rated = readBooks.filter(book => book.rating > 0);
  const genreEntries = topBy(rated, genresOf, book => book.rating)
    .map(group => ({ label: group.label, value: group.sum / group.count, count: group.count }))
    .sort((a, b) => b.value - a.value || b.count - a.count || bookCollator.compare(a.label, b.label)).slice(0, 8);
  section("Snittvurdering per sjanger", rowList(genreEntries, entry => `${nf(entry.value, 1)} ★ <small>(${entry.count})</small>`, 5));

  const authorEntries = topBy(readBooks, authorsOf, () => 1)
    .map(group => ({ label: group.label, value: group.count }))
    .sort((a, b) => b.value - a.value || bookCollator.compare(a.label, b.label)).slice(0, 8);
  section("Mest leste forfattere", rowList(authorEntries, entry => `${nf(entry.value)} ${entry.value === 1 ? "bok" : "bøker"}`, Math.max(1, ...authorEntries.map(entry => entry.value))));

  const ratingCounts = [5, 4, 3, 2, 1].map(stars => ({ label: "★".repeat(stars), value: rated.filter(book => Math.round(book.rating) === stars).length }));
  const ratingMax = Math.max(1, ...ratingCounts.map(entry => entry.value));
  section("Fordeling av vurderinger", rated.length ? rowList(ratingCounts, entry => nf(entry.value), ratingMax) : '<p class="statistics-empty">Ingen leste bøker har vurdering ennå.</p>');

  const withPages = readBooks.filter(hasPages);
  const longest = withPages.reduce((best, book) => !best || book.pageCount > best.pageCount ? book : best, null);
  const shortest = withPages.reduce((best, book) => !best || book.pageCount < best.pageCount ? book : best, null);
  const average = withPages.length ? withPages.reduce((sum, book) => sum + book.pageCount, 0) / withPages.length : 0;
  const bookLine = (label, book) => book
    ? `<div class="insight-fact"><small>${label}</small><strong>${escapeText(book.title)}</strong><span>${nf(book.pageCount)} sider</span></div>`
    : `<div class="insight-fact"><small>${label}</small><strong>—</strong></div>`;
  section("Lengde", `<div class="insight-facts">${bookLine("Lengste leste bok", longest)}${bookLine("Korteste leste bok", shortest)}<div class="insight-fact"><small>Snittlengde</small><strong>${withPages.length ? `${nf(average)} sider` : "—"}</strong><span>${nf(withPages.length)} bøker med sidetall</span></div></div>`);

  const done = completedSeries(activeBooks);
  section("Fullførte serier", done.length
    ? `<ul class="insight-chips">${done.map(entry => `<li>${escapeText(entry.label)} <small>${entry.total} bind</small></li>`).join("")}</ul>`
    : '<p class="statistics-empty">Ingen serier er fullført ennå. En serie regnes som fullført når alle bind i samlingen er lest.</p>');

  const note = document.createElement("p");
  note.className = "statistics-footnote";
  note.textContent = "Bokhylle lagrer bare leseår, ikke dato for fullført lesing, så månedsoppdeling er ikke tilgjengelig. Statistikken vises på årsnivå.";
  container.replaceChildren(panel, note);
}

function renderInsights() {
  const summary = byId("statisticsSummary");
  if (!summary) return;
  const activeBooks = libraryBooks();
  const readBooks = readInstancesOf(activeBooks);
  const goalContainer = insightsContainer("insightsGoal", summary, "before");
  goalContainer.replaceChildren();
  renderGoalCard(goalContainer, readBooks);
  const toolbar = insightsContainer("insightsToolbar", summary, "after");
  const wrappedYears = wrappedYearsOf(readBooks);
  toolbar.className = "insights-toolbar";
  toolbar.replaceChildren();
  if (wrappedYears.length) {
    const select = document.createElement("select");
    select.setAttribute("aria-label", "Velg år for årsoppsummering");
    wrappedYears.forEach(year => select.add(new Option(String(year), String(year))));
    const button = document.createElement("button");
    button.type = "button";
    button.className = "primary-button";
    button.textContent = "✦ Årsoppsummering";
    button.addEventListener("click", () => openWrapped(Number(select.value)));
    toolbar.append(select, button);
    const imageButton = document.createElement("button");
    imageButton.type = "button";
    imageButton.textContent = "⬇ Last ned som bilde";
    imageButton.addEventListener("click", () => downloadWrappedImage(Number(select.value), imageButton));
    toolbar.append(imageButton);
  }
  const panel = insightsContainer("insightsPanel", toolbar, "after");
  renderInsightsPanel(panel, activeBooks, readBooks);
}

function wrappedYearsOf(readBooks) {
  const years = [...new Set(readBooks.filter(book => Number.isInteger(book.readYear)).map(book => book.readYear))].sort((a, b) => b - a);
  const current = new Date().getFullYear();
  return years.includes(current) ? [current, ...years.filter(year => year !== current)] : years;
}

function wrappedSlides(year) {
  const activeBooks = libraryBooks();
  const readBooks = readInstancesOf(activeBooks);
  const yearBooks = readBooks.filter(book => book.readYear === year);
  const pages = yearBooks.reduce((sum, book) => sum + pagesOf(book), 0);
  const authorTop = topBy(yearBooks, authorsOf, () => 1).sort((a, b) => b.count - a.count || bookCollator.compare(a.label, b.label))[0];
  const genreTop = topBy(yearBooks, genresOf, () => 1).sort((a, b) => b.count - a.count || bookCollator.compare(a.label, b.label))[0];
  const best = yearBooks.filter(book => book.rating > 0)
    .sort((a, b) => b.rating - a.rating || pagesOf(b) - pagesOf(a) || bookCollator.compare(a.title, b.title))[0];
  const longest = yearBooks.filter(hasPages).sort((a, b) => b.pageCount - a.pageCount)[0];
  const earlier = new Set(readBooks.filter(book => Number.isInteger(book.readYear) && book.readYear < year).map(book => groupKey(book.series)).filter(Boolean));
  const newSeries = new Map();
  yearBooks.forEach(book => {
    const key = groupKey(book.series);
    if (key && !earlier.has(key) && !newSeries.has(key)) newSeries.set(key, book.series);
  });
  const cover = (book) => book.coverUrl
    ? `<img class="wrapped-cover" src="${escapeText(book.coverUrl)}" alt="Omslag til ${escapeText(book.title)}" onerror="this.remove()">`
    : `<div class="wrapped-cover wrapped-cover-empty">${escapeText(book.title)}</div>`;
  const mosaic = wrappedCovers(year, 15);
  const mosaicHtml = mosaic.map(book => `<img class="wrapped-mosaic-cover" src="${escapeText(book.coverUrl)}" alt="" onerror="this.remove()">`).join("");
  const row = (books, limit = 5) => {
    const items = books.filter(book => book.coverUrl).slice(0, limit);
    return items.length ? `<div class="wrapped-row">${items.map(book => `<img class="wrapped-row-cover" src="${escapeText(book.coverUrl)}" alt="Omslag til ${escapeText(book.title)}" onerror="this.remove()">`).join("")}</div>` : "";
  };
  const byRating = (books) => [...books].sort((a, b) => (b.rating || 0) - (a.rating || 0));
  const authorBooks = authorTop ? byRating(yearBooks.filter(book => authorsOf(book).includes(authorTop.label))) : [];
  const genreBooks = genreTop ? byRating(yearBooks.filter(book => genresOf(book).includes(genreTop.label))) : [];
  const seriesBooks = [...newSeries.keys()].map(key => yearBooks.find(book => groupKey(book.series) === key)).filter(Boolean);
  const slides = [
    { tone: 0, html: `<p class="wrapped-kicker">Ditt leseår</p><h2 class="wrapped-big">${year}</h2><p class="wrapped-lead">Her er året ditt i bøker.</p>${row(byRating(yearBooks), 5)}` },
    { tone: 1, html: `<p class="wrapped-kicker">Du leste</p><h2 class="wrapped-big">${nf(yearBooks.length)}</h2><p class="wrapped-lead">${yearBooks.length === 1 ? "bok" : "bøker"}${pages ? ` og <b>${nf(pages)}</b> sider` : ""}</p>` }
  ];
  if (mosaic.length >= 3) slides.push({ tone: 3, html: `<p class="wrapped-kicker">Årets bøker</p><div class="wrapped-mosaic">${mosaicHtml}</div>` });
  if (authorTop) slides.push({ tone: 2, html: `<p class="wrapped-kicker">Mest leste forfatter</p><h2 class="wrapped-title">${escapeText(authorTop.label)}</h2><p class="wrapped-lead">${nf(authorTop.count)} ${authorTop.count === 1 ? "bok" : "bøker"} i ${year}</p>${row(authorBooks, 5)}` });
  if (genreTop) slides.push({ tone: 3, html: `<p class="wrapped-kicker">Favorittsjanger</p><h2 class="wrapped-title">${escapeText(genreTop.label)}</h2><p class="wrapped-lead">${nf(genreTop.count)} ${genreTop.count === 1 ? "bok" : "bøker"} fra denne sjangeren</p>${row(genreBooks, 5)}` });
  if (best) slides.push({ tone: 4, html: `<p class="wrapped-kicker">Høyest vurderte bok</p>${cover(best)}<h2 class="wrapped-title">${escapeText(best.title)}</h2><p class="wrapped-lead">${escapeText(authorsOf(best).join(", ") || "Ukjent forfatter")} · ${"★".repeat(Math.round(best.rating))}</p>` });
  if (longest) slides.push({ tone: 1, html: `<p class="wrapped-kicker">Lengste bok</p>${cover(longest)}<h2 class="wrapped-title">${escapeText(longest.title)}</h2><p class="wrapped-lead"><b>${nf(longest.pageCount)}</b> sider</p>` });
  if (newSeries.size) slides.push({ tone: 2, html: `<p class="wrapped-kicker">Nye serier påbegynt</p><h2 class="wrapped-big">${nf(newSeries.size)}</h2><p class="wrapped-lead">${[...newSeries.values()].slice(0, 5).map(escapeText).join(", ")}${newSeries.size > 5 ? " m.fl." : ""}</p>${row(seriesBooks, 5)}` });
  slides.push({ tone: 0, html: `<p class="wrapped-kicker">Oppsummert · ${year}</p>${row(byRating(yearBooks), 6)}<div class="wrapped-summary"><div><b>${nf(yearBooks.length)}</b><span>bøker</span></div><div><b>${nf(pages)}</b><span>sider</span></div><div><b>${authorTop ? escapeText(authorTop.label) : "—"}</b><span>forfatter</span></div><div><b>${genreTop ? escapeText(genreTop.label) : "—"}</b><span>sjanger</span></div></div><p class="wrapped-lead">Takk for et godt leseår!</p>` });
  return slides;
}

function openWrapped(year) {
  const slides = wrappedSlides(year);
  const dialog = document.createElement("dialog");
  dialog.className = "wrapped-dialog";
  dialog.setAttribute("aria-label", `Årsoppsummering ${year}`);
  dialog.innerHTML = `<div class="wrapped-collage" aria-hidden="true"></div>
    <div class="wrapped-stage" aria-live="polite"></div>
    <button type="button" class="wrapped-play" aria-label="Pause">❚❚</button>
    <button type="button" class="wrapped-save">⬇ Last ned som bilde</button>
    <button type="button" class="wrapped-close" aria-label="Lukk">×</button>
    <button type="button" class="wrapped-nav wrapped-prev" aria-label="Forrige">‹</button>
    <button type="button" class="wrapped-nav wrapped-next" aria-label="Neste">›</button>
    <div class="wrapped-dots">${slides.map((_, index) => `<button type="button" aria-label="Gå til side ${index + 1}"></button>`).join("")}</div>`;
  const stage = dialog.querySelector(".wrapped-stage");
  const dots = [...dialog.querySelectorAll(".wrapped-dots button")];
  let index = 0;
  let playing = true;
  let timer = 0;
  const playButton = dialog.querySelector(".wrapped-play");
  const schedule = () => {
    clearTimeout(timer);
    if (playing && index < slides.length - 1) timer = setTimeout(() => show(index + 1), 6000);
  };
  const setPlaying = (value) => {
    playing = value;
    playButton.textContent = playing ? "❚❚" : "▶";
    playButton.setAttribute("aria-label", playing ? "Pause" : "Spill av");
    schedule();
  };
  const pool = wrappedCovers(year, 40);
  const collage = dialog.querySelector(".wrapped-collage");
  const swapCollage = () => {
    const picks = pool.length ? Array.from({ length: Math.min(4, pool.length) }, (_, k) => pool[(index * 4 + k) % pool.length]) : [];
    collage.replaceChildren(...picks.map((book, k) => {
      const image = document.createElement("img");
      image.src = book.coverUrl;
      image.alt = "";
      image.className = `pos-${k}`;
      image.onerror = () => image.remove();
      return image;
    }));
  };
  const show = (next) => {
    index = Math.min(slides.length - 1, Math.max(0, next));
    swapCollage();
    if (index === slides.length - 1 && playing) { playing = false; playButton.textContent = "▶"; playButton.setAttribute("aria-label", "Spill av på nytt"); }
    schedule();
    dialog.dataset.tone = String(slides[index].tone);
    const slide = document.createElement("section");
    slide.className = "wrapped-slide";
    slide.innerHTML = slides[index].html;
    stage.replaceChildren(slide);
    dots.forEach((dot, dotIndex) => dot.classList.toggle("active", dotIndex === index));
    dialog.querySelector(".wrapped-prev").disabled = index === 0;
    dialog.querySelector(".wrapped-next").disabled = index === slides.length - 1;
  };
  const close = () => dialog.close();
  playButton.addEventListener("click", () => {
    if (!playing && index === slides.length - 1) { playing = true; show(0); setPlaying(true); }
    else setPlaying(!playing);
  });
  dialog.addEventListener("close", () => { clearTimeout(timer); dialog.remove(); });
  dialog.addEventListener("keydown", event => {
    if (event.key === " ") { event.preventDefault(); playButton.click(); }
    else if (event.key === "ArrowRight") { event.preventDefault(); show(index + 1); }
    else if (event.key === "ArrowLeft") { event.preventDefault(); show(index - 1); }
  });
  dialog.addEventListener("click", event => { if (event.target === dialog) close(); });
  dialog.querySelector(".wrapped-close").addEventListener("click", close);
  const saveButton = dialog.querySelector(".wrapped-save");
  saveButton.addEventListener("click", () => downloadWrappedImage(year, saveButton));
  dialog.querySelector(".wrapped-prev").addEventListener("click", () => show(index - 1));
  dialog.querySelector(".wrapped-next").addEventListener("click", () => show(index + 1));
  dots.forEach((dot, dotIndex) => dot.addEventListener("click", () => show(dotIndex)));
  document.body.append(dialog);
  dialog.showModal();
  show(0);
}
function wrappedCovers(year, limit) {
  const books = libraryBooks().filter(book => book.read && book.readYear === year && book.coverUrl);
  return books.sort((a, b) => (b.rating || 0) - (a.rating || 0) || bookCollator.compare(a.title, b.title)).slice(0, limit);
}

function loadCoverImage(url) {
  return new Promise(resolve => {
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.onload = () => resolve(image);
    image.onerror = () => resolve(null);
    image.src = url;
  });
}

function fitText(ctx, text, maxWidth) {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let cut = text;
  while (cut.length > 1 && ctx.measureText(`${cut}…`).width > maxWidth) cut = cut.slice(0, -1);
  return `${cut.trimEnd()}…`;
}

function roundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

async function renderWrappedImage(year) {
  const readBooks = readInstancesOf(libraryBooks());
  const yearBooks = readBooks.filter(book => book.readYear === year);
  const pages = yearBooks.reduce((sum, book) => sum + pagesOf(book), 0);
  const rank = (items) => items.sort((a, b) => b.count - a.count || bookCollator.compare(a.label, b.label))[0];
  const authorTop = rank(topBy(yearBooks, authorsOf, () => 1));
  const genreTop = rank(topBy(yearBooks, genresOf, () => 1));
  const covers = wrappedCovers(year, 12);
  const images = await Promise.all(covers.map(book => loadCoverImage(book.coverUrl)));
  const width = 1080, height = 1920;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  const gradient = ctx.createLinearGradient(0, 0, width, height);
  gradient.addColorStop(0, "#3b2a78");
  gradient.addColorStop(.55, "#8a4f9a");
  gradient.addColorStop(1, "#e08a8a");
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, width, height);
  const glow = ctx.createRadialGradient(width * .85, height * .1, 0, width * .85, height * .1, 800);
  glow.addColorStop(0, "#ffffff33");
  glow.addColorStop(1, "#ffffff00");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, width, height);
  const font = "'DM Sans','Segoe UI',sans-serif";
  ctx.fillStyle = "#fff";
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  ctx.globalAlpha = .8;
  ctx.font = `700 34px ${font}`;
  ctx.letterSpacing = "8px";
  ctx.fillText("MITT LESEÅR", width / 2, 140);
  ctx.letterSpacing = "0px";
  ctx.globalAlpha = 1;
  ctx.font = `800 260px ${font}`;
  ctx.fillText(String(year), width / 2, 390);
  const loaded = images.map((image, index) => ({ image, book: covers[index] })).filter(item => item.image);
  const cols = 4, cw = 220, ch = 330, gap = 20;
  const rows = Math.ceil(loaded.length / cols);
  const gridTop = 470;
  loaded.forEach(({ image }, index) => {
    const row = Math.floor(index / cols);
    const inRow = row === rows - 1 ? loaded.length - row * cols : cols;
    const startX = (width - (inRow * cw + (inRow - 1) * gap)) / 2;
    const x = startX + (index % cols) * (cw + gap);
    const y = gridTop + row * (ch + gap);
    ctx.save();
    ctx.shadowColor = "#00000066";
    ctx.shadowBlur = 30;
    ctx.shadowOffsetY = 14;
    roundedRect(ctx, x, y, cw, ch, 14);
    ctx.fillStyle = "#000";
    ctx.fill();
    ctx.restore();
    ctx.save();
    roundedRect(ctx, x, y, cw, ch, 14);
    ctx.clip();
    const scale = Math.max(cw / image.width, ch / image.height);
    const dw = image.width * scale, dh = image.height * scale;
    ctx.drawImage(image, x + (cw - dw) / 2, y + (ch - dh) / 2, dw, dh);
    ctx.restore();
  });
  const statsTop = gridTop + Math.max(rows, 1) * (ch + gap) + 30;
  const cards = [
    [nf(yearBooks.length), yearBooks.length === 1 ? "bok" : "bøker"],
    [nf(pages), "sider"]
  ];
  cards.forEach(([value, label], index) => {
    const x = 70 + index * 480, w = 460;
    roundedRect(ctx, x, statsTop, w, 150, 28);
    ctx.fillStyle = "#ffffff26";
    ctx.fill();
    ctx.fillStyle = "#fff";
    ctx.font = `800 72px ${font}`;
    ctx.fillText(value, x + w / 2, statsTop + 82);
    ctx.globalAlpha = .8;
    ctx.font = `600 26px ${font}`;
    ctx.fillText(label.toUpperCase(), x + w / 2, statsTop + 125);
    ctx.globalAlpha = 1;
  });
  const lines = [["Mest leste forfatter", authorTop?.label], ["Favorittsjanger", genreTop?.label]].filter(line => line[1]);
  lines.forEach(([label, value], index) => {
    const y = statsTop + 230 + index * 120;
    ctx.globalAlpha = .75;
    ctx.font = `600 24px ${font}`;
    ctx.fillText(label.toUpperCase(), width / 2, y);
    ctx.globalAlpha = 1;
    ctx.font = `800 46px ${font}`;
    ctx.fillText(fitText(ctx, value, width - 140), width / 2, y + 52);
  });
  ctx.globalAlpha = .7;
  ctx.font = `700 28px ${font}`;
  ctx.fillText("BOKHYLLE", width / 2, height - 60);
  ctx.globalAlpha = 1;
  return new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("Kunne ikke lage bildet")), "image/png"));
}

async function downloadWrappedImage(year, button) {
  const label = button.textContent;
  button.disabled = true;
  button.textContent = "Lager bilde …";
  try {
    const blob = await renderWrappedImage(year);
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `bokhvelv-leseaar-${year}.png`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 4000);
  } catch (error) {
    reportError(error);
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

window.renderInsights = renderInsights;
window.loadReadingGoals = loadReadingGoals;
})();
