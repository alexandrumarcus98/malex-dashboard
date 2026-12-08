// @ts-check

import { fetchDbTables, isAbortError, nextDbController } from "../api.js";
import { esc } from "../format.js";
import { state } from "../state.js";

/**
 * @param {string} tableName
 * @param {(message: string) => void} onError
 */
export async function loadDbPage(tableName, onError) {
  const controller = nextDbController();
  state.dbLoading = true;
  state.dbError = null;
  try {
    state.dbInfo = await fetchDbTables(tableName, controller.signal);
    state.dbLoading = false;
    const pageEl = document.getElementById("page-view");
    if (state.route === "/db" && pageEl) {
      renderDbPage(pageEl, onError);
    }
  } catch (err) {
    if (isAbortError(err)) return;
    state.dbLoading = false;
    state.dbError = err instanceof Error ? err.message : "Failed to load D1 tables";
    onError(state.dbError);
    const pageEl = document.getElementById("page-view");
    if (state.route === "/db" && pageEl) {
      renderDbPage(pageEl, onError);
    }
  }
}

/**
 * @param {HTMLElement} container
 * @param {(message: string) => void} onError
 */
export function renderDbPage(container, onError) {
  if (!state.dbInfo) {
    if (state.dbError) {
      container.innerHTML = `<section class="panel"><div class="panel-head"><h2>D1 Database</h2></div><p class="muted">${esc(state.dbError)}</p><p><button type="button" class="btn" id="retry-db-btn">Retry</button></p></section>`;
      container.querySelector("#retry-db-btn")?.addEventListener("click", () => {
        void loadDbPage(state.dbTable, onError);
        renderDbPage(container, onError);
      });
      return;
    }
    container.innerHTML = `<section class="panel"><div class="panel-head"><h2>D1 Database</h2></div><p class="muted">Loading tables…</p></section>`;
    if (!state.dbLoading) void loadDbPage(state.dbTable, onError);
    return;
  }
  const tables = state.dbInfo.tables ?? [];
  const rows = state.dbInfo.rows ?? [];
  const cols = rows.length ? Object.keys(rows[0]) : [];

  const buttons = tables
    .map((t) => {
      const active = t.name === state.dbTable;
      return `<button type="button" class="seg-btn${active ? " active" : ""}" data-db-table="${esc(t.name)}" aria-pressed="${active}">${esc(t.name)} (${t.count})</button>`;
    })
    .join("");

  const headHtml = cols.map((c) => `<th>${esc(c)}</th>`).join("");
  const bodyHtml = rows.length
    ? rows.map((r) => `<tr>${cols.map((c) => `<td class="cell-mono">${esc(r[c] ?? "—")}</td>`).join("")}</tr>`).join("")
    : `<tr><td class="muted">No rows in ${esc(state.dbTable)}.</td></tr>`;

  container.innerHTML = `
    <section class="panel">
      <div class="panel-head">
        <h2>D1 Tables</h2>
        <span class="panel-note">Read-only · latest 40 rows</span>
      </div>
      <div class="page-toolbar">
        <div class="segmented" role="group" aria-label="Select D1 table">${buttons}</div>
      </div>
      <div class="table-wrap">
        <table class="table">
          <thead><tr>${headHtml}</tr></thead>
          <tbody>${bodyHtml}</tbody>
        </table>
      </div>
    </section>`;

  for (const btn of container.querySelectorAll("[data-db-table]")) {
    btn.addEventListener("click", () => {
      const nextTable = /** @type {HTMLElement} */ (btn).dataset.dbTable;
      if (!nextTable) return;
      state.dbTable = nextTable;
      loadDbPage(state.dbTable, onError).catch((err) =>
        onError(err instanceof Error ? err.message : "Failed to load D1 tables"),
      );
    });
  }
}
