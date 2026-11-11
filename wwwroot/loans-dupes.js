function loanIsOverdue(book) {
  if (!book.loanDueDate) return false;
  const today = new Date();
  const todayIso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  return book.loanDueDate < todayIso;
}

function formatLoanDate(value) {
  if (!value) return "";
  const [year, month, day] = value.split("-");
  return `${day}.${month}.${year}`;
}

async function markBookReturned(book) {
  try {
    await api(`/api/books/${encodeURIComponent(book.id)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...book, loanedTo: null, loanedDate: null, loanDueDate: null })
    });
    await refresh();
    toast(`«${book.title}» er markert som levert.`);
  } catch (error) { reportError(error); }
}

function renderLoans() {
  const list = byId("loansList");
  const loaned = libraryBooks().filter(book => book.loanedTo)
    .sort((a, b) => (loanIsOverdue(b) - loanIsOverdue(a)) || bookCollator.compare(a.title, b.title));
  list.replaceChildren();
  byId("loansEmpty").classList.toggle("hidden", loaned.length > 0);
  byId("loanCount").textContent = loaned.length;
  loaned.forEach(book => {
    const overdue = loanIsOverdue(book);
    const details = [
      `Utlånt til ${book.loanedTo}`,
      book.loanedDate ? `siden ${formatLoanDate(book.loanedDate)}` : "",
      book.loanDueDate ? `returneres innen ${formatLoanDate(book.loanDueDate)}` : "",
      overdue ? "FORFALT" : ""
    ].filter(Boolean).join(" · ");
    const card = document.createElement("div");
    card.className = `group-card loan-card${overdue ? " overdue" : ""}`;
    card.innerHTML = `<h3>${escapeText(book.title)}</h3><p>${escapeText(authorsOf(book).join(", ") || "Ukjent forfatter")}</p><div class="duplicate-row"><span>${escapeText(details)}</span><span class="duplicate-actions"><button type="button" class="quiet-button" data-act="open">Åpne</button><button type="button" class="primary-button" data-act="return">Marker som levert</button></span></div>`;
    card.querySelector('[data-act="open"]').addEventListener("click", () => openBook(book));
    card.querySelector('[data-act="return"]').addEventListener("click", () => markBookReturned(book));
    list.append(card);
  });
}

byId("fetchSeriesNumbersButton").addEventListener("click", async event => {
  const button = event.currentTarget;
  const status = byId("seriesStatus");
  status.classList.remove("hidden", "error");
  const retryBefore = Date.now() - 60 * 24 * 3600 * 1000;
  const missing = libraryBooks().filter(book => String(book.series ?? "").trim() && !book.noSeries
    && parseVolumeNumber(book.fullTitle ?? book.title) === null
    && !(book.seriesNumberCheckedAt && new Date(book.seriesNumberCheckedAt).getTime() > retryBefore));
  if (!missing.length) {
    status.textContent = "Alle bøker i serier har allerede bindnummer, eller er sjekket nylig.";
    return;
  }
  button.disabled = true;
  let updated = 0;
  let notFound = 0;
  let failed = 0;
  try {
    for (let start = 0; start < missing.length; start += 10) {
      const batch = missing.slice(start, start + 10);
      status.textContent = `Henter bindnummer … ${start} av ${missing.length} bøker behandlet (${updated} funnet).`;
      const result = await api("/api/books/fetch-series-numbers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(batch.map(book => book.id))
      });
      updated += result.updated;
      notFound += result.notFound;
      failed += result.failed;
    }
    await refresh();
    status.textContent = `Ferdig: ${updated} av ${missing.length} bøker fikk bindnummer i tittelen. Fant ikke nummer for ${notFound}${failed ? `, ${failed} oppslag feilet og prøves på nytt senere` : ""}.`;
  } catch (error) {
    reportError(error, status);
  } finally {
    button.disabled = false;
  }
});

byId("fetchSeriesButton").addEventListener("click", async event => {
  const button = event.currentTarget;
  const status = byId("seriesStatus");
  status.classList.remove("hidden", "error");
  let missing;
  try {
    const missingIds = new Set(await api("/api/books/missing-series"));
    missing = libraryBooks().filter(book => missingIds.has(book.id));
  } catch (error) { return reportError(error, status); }
  if (!missing.length) {
    status.textContent = "Ingen bøker mangler serie, eller de er sjekket nylig.";
    return;
  }
  button.disabled = true;
  let updated = 0;
  let notFound = 0;
  let failed = 0;
  try {
    for (let start = 0; start < missing.length; start += 10) {
      const batch = missing.slice(start, start + 10);
      status.textContent = `Henter serier … ${start} av ${missing.length} bøker behandlet (${updated} funnet).`;
      const result = await api("/api/books/fetch-series", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(batch.map(book => book.id))
      });
      updated += result.updated;
      notFound += result.notFound;
      failed += result.failed;
    }
    await refresh();
    status.textContent = `Ferdig: ${updated} av ${missing.length} bøker fikk serie. Fant ingen serie for ${notFound}${failed ? `, ${failed} oppslag feilet og prøves på nytt senere` : ""}.`;
  } catch (error) {
    reportError(error, status);
  } finally {
    button.disabled = false;
  }
});

byId("fetchPopularityButton").addEventListener("click", async event => {
  const button = event.currentTarget;
  const status = byId("popularityStatus");
  status.classList.remove("hidden", "error");
  let missing;
  try {
    const missingIds = new Set(await api("/api/books/missing-popularity"));
    missing = libraryBooks().filter(book => missingIds.has(book.id));
  } catch (error) { return reportError(error, status); }
  if (!missing.length) {
    status.textContent = "Ingen bøker mangler populæritet, eller de er sjekket nylig.";
    return;
  }
  button.disabled = true;
  let updated = 0;
  let notFound = 0;
  let failed = 0;
  try {
    for (let start = 0; start < missing.length; start += 10) {
      const batch = missing.slice(start, start + 10);
      status.textContent = `Henter populæritet … ${start} av ${missing.length} bøker behandlet.`;
      const result = await api("/api/books/fetch-popularity", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(batch.map(book => book.id))
      });
      updated += result.updated;
      notFound += result.notFound;
      failed += result.failed;
    }
    await refresh();
    status.textContent = `Ferdig: ${updated} av ${missing.length} bøker fikk populæritet. Fant ikke vurderinger for ${notFound}${failed ? `, ${failed} oppslag feilet og prøves på nytt senere` : ""}.`;
  } catch (error) {
    reportError(error, status);
  } finally {
    button.disabled = false;
  }
});
