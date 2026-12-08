// @ts-check

import { fetchIncidents, isAbortError, nextIncidentsController } from "../api.js";
import { esc, fmtDuration, fmtTime, stateLabel, tone } from "../format.js";
import { state } from "../state.js";

/**
 * @param {"all" | "open" | "resolved"} filter
 * @param {(message: string) => void} onError
 */
export async function loadIncidentsPage(filter, onError) {
  const controller = nextIncidentsController();
  state.incidentsLoading = true;
  state.incidentsError = null;
  try {
    state.incidentsList = await fetchIncidents(filter, controller.signal);
    state.incidentsLoading = false;
    const pageEl = document.getElementById("page-view");
    if (state.route === "/incidents" && pageEl) {
      renderIncidentsPage(pageEl, onError);
    }
  } catch (err) {
    if (isAbortError(err)) return;
    state.incidentsLoading = false;
    state.incidentsError = err instanceof Error ? err.message : "Failed to load incidents";
    onError(state.incidentsError);
    const pageEl = document.getElementById("page-view");
    if (state.route === "/incidents" && pageEl) {
      renderIncidentsPage(pageEl, onError);
    }
  }
}

/**
 * @param {HTMLElement} container
 * @param {(message: string) => void} onError
 */
export function renderIncidentsPage(container, onError) {
  const filters = /** @type {const} */ (["all", "open", "resolved"])
    .map((f) => {
      const active = state.incidentsFilter === f;
      return `<button type="button" class="seg-btn${active ? " active" : ""}" data-inc-filter="${f}" aria-pressed="${active}">${f}</button>`;
    })
    .join("");

  if (!state.incidentsList) {
    if (state.incidentsError) {
      container.innerHTML = `<section class="panel"><div class="panel-head"><h2>Incident History</h2></div><p class="muted">${esc(state.incidentsError)}</p><p><button type="button" class="btn" id="retry-inc-btn">Retry</button></p></section>`;
      container.querySelector("#retry-inc-btn")?.addEventListener("click", () => {
        void loadIncidentsPage(state.incidentsFilter, onError);
        renderIncidentsPage(container, onError);
      });
      return;
    }
    container.innerHTML = `<section class="panel"><div class="panel-head"><h2>Incident History</h2></div><p class="muted">Loading incidents…</p></section>`;
    if (!state.incidentsLoading) void loadIncidentsPage(state.incidentsFilter, onError);
    return;
  }

  const list = state.incidentsList.incidents ?? [];
  const rowsHtml = list.length
    ? list
        .map((inc) => {
          const dur = inc.resolved_at ? fmtDuration(inc.resolved_at - inc.opened_at) : "ongoing";
          return `
          <tr>
            <td>${stateLabel(inc.status === "open" ? tone(inc.severity) : "ok", inc.status)}</td>
            <td class="ep-name">${esc(inc.title)}<span class="ep-sub">${esc(inc.source)}${inc.detail ? ` · ${esc(inc.detail)}` : ""}</span></td>
            <td class="mono">${esc(fmtTime(inc.opened_at))}</td>
            <td class="mono">${esc(inc.resolved_at ? fmtTime(inc.resolved_at) : "—")}</td>
            <td class="num mono">${esc(dur)}</td>
          </tr>`;
        })
        .join("")
    : `<tr><td colspan="5" class="muted">No incidents matching filter.</td></tr>`;

  container.innerHTML = `
    <section class="panel">
      <div class="panel-head">
        <h2>Incident History</h2>
        <div class="segmented" role="group" aria-label="Filter incidents">${filters}</div>
      </div>
      <div class="table-wrap">
        <table class="table">
          <thead><tr><th>Status</th><th>Incident</th><th>Opened</th><th>Resolved</th><th class="num">Duration</th></tr></thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
    </section>`;

  for (const btn of container.querySelectorAll("[data-inc-filter]")) {
    btn.addEventListener("click", () => {
      const nextFilter = /** @type {HTMLElement} */ (btn).dataset.incFilter;
      if (nextFilter !== "all" && nextFilter !== "open" && nextFilter !== "resolved") return;
      state.incidentsFilter = nextFilter;
      state.incidentsList = null;
      loadIncidentsPage(state.incidentsFilter, onError).catch((err) =>
        onError(err instanceof Error ? err.message : "Failed to load incidents"),
      );
    });
  }
}
