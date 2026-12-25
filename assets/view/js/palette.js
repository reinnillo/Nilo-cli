// Paleta de comandos (P1, 22.3.0): Ctrl+K (⌘K) abre un buscador que salta a una vista, unit, delegación, run o
// fichero del modelo cargado. Es un combobox con su lista: se usa entero con teclado (flechas, Inicio, Fin, Intro,
// Escape) y un lector de pantalla oye la opción activa por `aria-activedescendant`. Al cerrar, el foco vuelve a
// donde estaba.

const PALETTE_KINDS = { view: t("Vista"), unit: t("Unit"), delegation: t("Delegación"), run: t("Run"), file: t("Fichero") };
const PALETTE_LIMIT = 60;

/** Lo que se puede buscar, sacado del modelo cargado; `files` es el inventario si ya se pidió. */
function paletteEntries({ routes, view, files = [] }) {
  const entries = routes.map((entry) => ({ kind: "view", label: entry.label, hint: "", href: `#/${entry.id}` }));
  if (!view) return entries;
  for (const unit of allUnits(view.work)) {
    // Se busca por su id y por su referencia, que es la que se escribe en los comandos.
    const ref = unit.id && unit.id !== unit.ref ? `${unit.ref} · ` : "";
    entries.push({ kind: "unit", label: unit.id ?? unit.ref, hint: `${ref}${unit.title} · ${meta(UNIT_STATUS, unit.status).label}`, href: `#/trabajo?unit=${encodeURIComponent(unit.ref)}` });
    if (unit.code_run) entries.push({ kind: "run", label: t`Ciclo de código de ${unit.id ?? unit.ref}`, hint: meta(RUN_STATE, unit.code_run.state).label, href: `#/trabajo?unit=${encodeURIComponent(unit.ref)}` });
  }
  for (const delegation of view.agents.delegations) {
    const target = delegation.unit ?? delegation.block ?? delegation.planning_context ?? t("el proyecto");
    entries.push({ kind: "delegation", label: `${roleLabel(delegation.role)} · ${target}`, hint: `${delegation.id} · ${meta(DELEGATION_STATUS, delegation.status).label}${delegation.objective ? ` · ${delegation.objective}` : ""}`,
      href: delegation.unit ? `#/trabajo?unit=${encodeURIComponent(delegation.unit)}` : "#/agentes" });
  }
  for (const run of view.agents.external_runs ?? []) {
    entries.push({ kind: "run", label: `${run.provider} · ${run.unit ?? run.initiative ?? run.run_id}`, hint: `${run.run_id ?? ""} · ${meta(EXTERNAL_RUN_STATUS, run.status).label}`,
      href: `#/ficheros?path=${encodeURIComponent(run.source)}` });
  }
  for (const file of files) entries.push({ kind: "file", label: file.path.split("/").at(-1), hint: file.path, href: `#/ficheros?path=${encodeURIComponent(file.path)}` });
  return entries;
}

/** Las entradas que contienen todas las palabras de `query`, primero las que lo tienen en el nombre. */
function paletteMatches(entries, query) {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return entries.slice(0, PALETTE_LIMIT);
  return entries.map((entry) => ({ entry, label: entry.label.toLowerCase(), text: `${entry.label} ${entry.hint} ${PALETTE_KINDS[entry.kind]}`.toLowerCase() }))
    .filter(({ text }) => words.every((word) => text.includes(word)))
    .sort((left, right) => Number(right.label.includes(words[0])) - Number(left.label.includes(words[0])))
    .slice(0, PALETTE_LIMIT).map(({ entry }) => entry);
}

const palette = (() => {
  let dialog = null;
  let entries = [];
  let shown = [];
  let active = 0;
  let returnTo = null;

  function build() {
    dialog = document.createElement("div");
    dialog.className = "palette";
    dialog.hidden = true;
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    dialog.setAttribute("aria-label", t("Ir a"));
    dialog.innerHTML = `<div class="palette-box">
        <input class="palette-input" type="text" role="combobox" aria-expanded="true" aria-controls="palette-list" aria-autocomplete="list"
          aria-label="${t("Ir a una vista, unit, delegación, run o fichero")}" placeholder="${t("Ir a una vista, unit, delegación, run o fichero…")}" autocomplete="off" spellcheck="false">
        <ul class="palette-list" id="palette-list" role="listbox" aria-label="${t("Resultados")}"></ul>
        <p class="palette-help muted small"><kbd>↑</kbd><kbd>↓</kbd> ${t("elegir ·")} <kbd>${t("Intro")}</kbd> ${t("ir ·")} <kbd>${"Esc"}</kbd> ${t("cerrar")}</p>
      </div>`;
    document.body.append(dialog);
    const input = $(".palette-input", dialog);
    input.addEventListener("input", () => { active = 0; paint(); });
    input.addEventListener("keydown", key);
    dialog.addEventListener("click", (event) => {
      const option = event.target.closest("[role=option]");
      if (option) choose(Number(option.dataset.index));
      else if (event.target === dialog) close();
    });
  }

  function paint() {
    const input = $(".palette-input", dialog);
    shown = paletteMatches(entries, input.value);
    active = Math.max(0, Math.min(active, shown.length - 1));
    const list = $(".palette-list", dialog);
    list.innerHTML = shown.length ? shown.map((entry, index) => `<li role="option" id="palette-option-${index}" data-index="${index}" aria-selected="${index === active}" class="palette-option">
        <span class="chip plain">${esc(PALETTE_KINDS[entry.kind])}</span><span class="palette-label">${esc(entry.label)}</span><span class="palette-hint muted small ellipsis">${esc(entry.hint)}</span>
      </li>`).join("") : t('<li class="palette-empty muted" role="presentation">Nada coincide</li>');
    if (shown.length) input.setAttribute("aria-activedescendant", `palette-option-${active}`); else input.removeAttribute("aria-activedescendant");
    $(`#palette-option-${active}`, dialog)?.scrollIntoView({ block: "nearest" });
  }

  function key(event) {
    const moves = { ArrowDown: active + 1, ArrowUp: active - 1, Home: 0, End: shown.length - 1, PageDown: active + 8, PageUp: active - 8 };
    if (event.key in moves) {
      event.preventDefault();
      active = (moves[event.key] + shown.length) % Math.max(shown.length, 1);
      if (event.key.startsWith("Page")) active = Math.max(0, Math.min(moves[event.key], shown.length - 1));
      paint();
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (shown.length) choose(active);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === "Tab") {
      event.preventDefault();
    }
  }

  function choose(index) {
    const entry = shown[index];
    close({ restore: false });
    if (entry) location.hash = entry.href;
    $("#main")?.focus();
  }

  function close({ restore = true } = {}) {
    if (!dialog || dialog.hidden) return;
    dialog.hidden = true;
    if (restore) returnTo?.focus?.();
    returnTo = null;
  }

  return {
    get isOpen() { return Boolean(dialog && !dialog.hidden); },
    /** Abre la paleta con lo que hay cargado; el inventario de ficheros se pide si todavía no estaba. */
    async open({ routes, view, files, loadFiles }) {
      if (!dialog) build();
      returnTo = document.activeElement;
      entries = paletteEntries({ routes, view, files: files ?? [] });
      dialog.hidden = false;
      const input = $(".palette-input", dialog);
      input.value = "";
      active = 0;
      paint();
      input.focus();
      if (!files && loadFiles) {
        const loaded = await loadFiles().catch(() => null);
        if (loaded && !dialog.hidden) { entries = paletteEntries({ routes, view, files: loaded }); paint(); }
      }
    },
    close,
  };
})();
