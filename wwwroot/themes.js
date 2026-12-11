(() => {
  const storageKey = "bokhvelv.theme";
  const choices = ["original", "midnight", "future", "bookbinder", "popart"];
  const colorByTheme = { original: "#5b4bc4", midnight: "#bca2f6", future: "#43eaff", bookbinder: "#7e3d32", popart: "#ec4e43" };
  const root = document.documentElement;
  const dialog = document.getElementById("themeDialog");
  const currentTheme = () => root.dataset.theme || "original";

  function applyTheme(theme) {
    if (!choices.includes(theme)) theme = "original";
    if (theme === "original") delete root.dataset.theme;
    else root.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", colorByTheme[theme]);
    try { localStorage.setItem(storageKey, theme); } catch { /* Utseendet virker også uten lokal lagring. */ }
    dialog?.querySelectorAll("[data-theme-choice]").forEach(button => {
      const selected = button.dataset.themeChoice === theme;
      button.setAttribute("aria-pressed", String(selected));
      button.classList.toggle("selected", selected);
    });
  }

  document.getElementById("themeOpen")?.addEventListener("click", () => {
    applyTheme(currentTheme());
    dialog?.showModal();
  });
  dialog?.querySelectorAll("[data-theme-choice]").forEach(button => button.addEventListener("click", () => {
    applyTheme(button.dataset.themeChoice);
    dialog.close();
  }));
  dialog?.querySelector("[data-theme-close]")?.addEventListener("click", () => dialog.close());
  dialog?.addEventListener("click", event => { if (event.target === dialog) dialog.close(); });
  applyTheme(currentTheme());
})();
