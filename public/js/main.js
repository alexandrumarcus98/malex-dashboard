// @ts-check

import {
  fetchHistory,
  isAbortError,
  nextHistoryController,
  postManualProbe,
  readErrorMessage,
  startDashboardFetch,
} from "./api.js";
import { esc, fmtAgeMin, isSafeHttpUrl, nowSec } from "./format.js";
import { collectIssues } from "./issues.js";
import { renderBackupsPage } from "./pages/backups.js";
import { renderDbPage } from "./pages/db.js";
import { renderIncidentsPage } from "./pages/incidents.js";
import { renderInfraPage } from "./pages/infra.js";
import { renderBackups } from "./panels/backups.js";
import { renderEndpoints } from "./panels/endpoints.js";
import { renderIncidents } from "./panels/incidents.js";
import { renderTraffic } from "./panels/traffic.js";
import { renderVps } from "./panels/vps.js";
import { getConfig, normalizeRoute, state } from "./state.js";

/** @typedef {import("./api-types.d.ts").HistoryResponse} HistoryResponse */
/** @typedef {import("./api-types.d.ts").IssueItem} IssueItem */
/** @typedef {import("./api-types.d.ts").OverviewResponse} OverviewResponse */

/**
 * @param {string} message
 */
function showError(message) {
  const banner = document.getElementById("error-banner");
  if (banner) {
    banner.textContent = message;
    banner.hidden = false;
  }
  const updated = document.getElementById("last-updated");
  if (updated) {
    updated.textContent = "sync error";
  }
  if (!state.overview) {
    const title = document.getElementById("status-title");
    if (title) {
      title.className = "fail";
      title.textContent = "Unable to load telemetry";
    }
    const dot = document.getElementById("overall-dot");
    if (dot) dot.className = "dot fail";
  }
}

function clearError() {
  const banner = document.getElementById("error-banner");
  if (banner) {
    banner.textContent = "";
    banner.hidden = true;
  }
}

/**
 * @param {OverviewResponse} ov
 */
function renderChrome(ov) {
  const cfg = getConfig(ov);
  const brandEl = document.getElementById("brand-name");
  if (brandEl) brandEl.textContent = cfg.dashboardName;
  const linksEl = document.getElementById("ext-links");
  if (linksEl) {
    linksEl.innerHTML = cfg.links
      .filter((l) => l?.label && isSafeHttpUrl(l.url))
      .map((l) => `<a href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label)}</a>`)
      .join("");
  }
}

/**
 * @param {OverviewResponse} ov
 * @param {IssueItem[]} issues
 */
function renderStatus(ov, issues) {
  const worst = issues[0]?.t ?? "ok";
  const title = document.getElementById("status-title");
  if (title) {
    title.className = worst === "ok" ? "" : worst;
    title.textContent =
      worst === "ok"
        ? "All systems OK"
        : issues.length === 1
          ? "1 thing needs attention"
          : `${issues.length} things need attention`;
  }
  const dot = document.getElementById("overall-dot");
  if (dot) dot.className = `dot ${worst}`;

  const probes = ov.probes || [];
  const up = probes.filter((p) => p.latest?.ok).length;
  const lastBackupH = ov.vps ? Math.min(ov.vps.backupPrimaryAgeH ?? Infinity, ov.vps.backupAppAgeH ?? Infinity) : null;
  const open = (ov.incidents || []).filter((i) => i.status === "open").length;
  const facts = [
    `${up}/${probes.length} endpoints up`,
    ov.vps ? `host reported ${fmtAgeMin(ov.vps.ageMinutes)}` : "no host report yet",
    lastBackupH != null && Number.isFinite(lastBackupH) ? `last backup ${fmtAgeMin(lastBackupH * 60)}` : null,
    open ? `${open} open incident${open > 1 ? "s" : ""}` : "no open incidents",
  ].filter(Boolean);
  const factsEl = document.getElementById("status-facts");
  if (factsEl) factsEl.textContent = facts.join(" · ");

  const emailEl = document.getElementById("user-email");
  if (emailEl) emailEl.textContent = ov.userEmail || "Access verified";
  const updatedTs = ov.generatedAt || state.updatedAt || nowSec();
  const updatedEl = document.getElementById("last-updated");
  if (updatedEl) {
    updatedEl.textContent = `updated ${fmtAgeMin(Math.max(0, (nowSec() - updatedTs) / 60))}`;
  }

  const box = document.getElementById("attention");
  if (box) {
    box.hidden = issues.length === 0;
    box.className = `attention${worst === "fail" ? " fail" : ""}`;
  }
  const listEl = document.getElementById("attention-list");
  if (listEl) {
    listEl.innerHTML = issues
      .map(
        (i) =>
          `<li><a href="${esc(i.href)}"><span class="dot ${esc(i.t)}"></span><span>${esc(i.text)}</span><span class="go">View</span></a></li>`,
      )
      .join("");
  }
}

function syncNav() {
  for (const link of document.querySelectorAll("[data-route]")) {
    const el = /** @type {HTMLElement} */ (link);
    const active = el.dataset.route === state.route;
    if (active) el.setAttribute("aria-current", "page");
    else el.removeAttribute("aria-current");
  }
}

function applyRouteVisibility() {
  const isOverview = state.route === "/";
  syncNav();

  const statusEl = document.getElementById("status-section");
  const rangeEl = document.getElementById("history-range-group");
  const attentionEl = document.getElementById("attention");
  const overviewEl = document.getElementById("overview-view");
  const pageEl = document.getElementById("page-view");

  if (statusEl) statusEl.hidden = !isOverview;
  if (rangeEl) rangeEl.hidden = !isOverview;
  if (!isOverview && attentionEl) attentionEl.hidden = true;
  if (overviewEl) overviewEl.hidden = !isOverview;
  if (pageEl) pageEl.hidden = isOverview;

  const name = getConfig(state.overview).dashboardName;
  /** @type {Record<string, string>} */
  const titles = {
    "/": name,
    "/infra": `${name} · Infra`,
    "/backups": `${name} · Backups`,
    "/db": `${name} · DB`,
    "/incidents": `${name} · Incidents`,
  };
  document.title = titles[state.route] || name;
}

export function renderAll() {
  applyRouteVisibility();
  const isOverview = state.route === "/";
  const pageEl = document.getElementById("page-view");
  const ov = state.overview;
  if (ov) renderChrome(ov);

  if (isOverview) {
    if (!ov) return;
    const issues = collectIssues(ov);
    renderStatus(ov, issues);
    renderEndpoints(ov);
    renderVps(ov, state.history);
    renderBackups(ov);
    renderTraffic(ov);
    renderIncidents(ov);
    return;
  }

  if (!pageEl) return;
  if (state.route === "/infra") {
    if (ov) renderInfraPage(ov, pageEl);
    else
      pageEl.innerHTML = `<section class="panel"><div class="panel-head"><h2>Infrastructure</h2></div><p class="muted">Loading nodes…</p></section>`;
  } else if (state.route === "/backups") {
    if (ov) renderBackupsPage(ov, pageEl);
    else
      pageEl.innerHTML = `<section class="panel"><div class="panel-head"><h2>Backups</h2></div><p class="muted">Loading backups…</p></section>`;
  } else if (state.route === "/db") {
    renderDbPage(pageEl, showError);
  } else if (state.route === "/incidents") {
    renderIncidentsPage(pageEl, showError);
  }
}

async function loadDashboard() {
  const needHistory = state.route === "/";
  const requestedRange = state.range;
  const { controller, histController, ovPromise, histPromise } = startDashboardFetch(needHistory, requestedRange);

  const [ovRes, histRes] = await Promise.all([ovPromise, histPromise]);
  if (controller.signal.aborted) return;
  if (!ovRes.ok) {
    throw new Error(await readErrorMessage(ovRes, "Overview"));
  }
  const overviewData = /** @type {OverviewResponse} */ (await ovRes.json());
  if (controller.signal.aborted) return;
  state.overview = overviewData;
  state.updatedAt = nowSec();
  if (histRes && !histController?.signal.aborted && state.range === requestedRange) {
    if (!histRes.ok) {
      renderAll();
      throw new Error(await readErrorMessage(histRes, "History"));
    }
    const historyData = /** @type {HistoryResponse} */ (await histRes.json());
    if (controller.signal.aborted || histController?.signal.aborted || state.range !== requestedRange) {
      renderAll();
      return;
    }
    state.history = historyData;
  }
  if (!histController?.signal.aborted) {
    clearError();
  }
  renderAll();
}

async function triggerManualProbe() {
  const btn = /** @type {HTMLButtonElement | null} */ (document.getElementById("run-probe-btn"));
  if (!btn) return;
  btn.disabled = true;
  btn.textContent = "Probing…";
  try {
    state.overview = await postManualProbe();
    state.updatedAt = nowSec();
    state.history = await fetchHistory(state.range);
    clearError();
    renderAll();
  } catch (err) {
    showError(err instanceof Error ? err.message : "Run probe failed");
  } finally {
    btn.disabled = false;
    btn.textContent = "Run probe";
  }
}

/* ---------------- wiring ---------------- */

let lastDashboardLoadAt = 0;

function refreshDashboard() {
  lastDashboardLoadAt = Date.now();
  return loadDashboard().catch((err) => {
    if (isAbortError(err)) return;
    showError(err instanceof Error ? err.message : "Refresh failed");
  });
}

document.getElementById("run-probe-btn")?.addEventListener("click", triggerManualProbe);

for (const link of document.querySelectorAll("[data-route]")) {
  link.addEventListener("click", (e) => {
    const me = /** @type {MouseEvent} */ (e);
    if (me.metaKey || me.ctrlKey || me.shiftKey || me.altKey) return;
    e.preventDefault();
    const el = /** @type {HTMLElement} */ (link);
    const next = normalizeRoute(el.dataset.route || "/");
    if (next !== state.route) {
      state.route = next;
      clearError();
      history.pushState({ route: next }, "", next);
      renderAll();
      if (next === "/" && !state.history) {
        void refreshDashboard();
      }
    }
  });
}

window.addEventListener("popstate", () => {
  state.route = normalizeRoute(location.pathname);
  clearError();
  renderAll();
  if (state.route === "/" && !state.history) {
    void refreshDashboard();
  }
});

const rangeButtons = () =>
  /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll("#history-range-group .seg-btn"));
for (const btn of rangeButtons()) {
  btn.addEventListener("click", async () => {
    const nextRange = btn.dataset.range;
    if ((nextRange !== "24h" && nextRange !== "7d") || nextRange === state.range) return;
    const prevRange = state.range;
    state.range = nextRange;
    for (const b of rangeButtons()) {
      b.classList.toggle("active", b === btn);
      b.setAttribute("aria-pressed", String(b === btn));
    }
    const controller = nextHistoryController();
    try {
      const historyData = await fetchHistory(nextRange, controller.signal);
      if (controller.signal.aborted || state.range !== nextRange) return;
      state.history = historyData;
      clearError();
      if (state.overview) {
        renderVps(state.overview, state.history);
      }
    } catch (err) {
      if (isAbortError(err)) return;
      state.range = prevRange;
      for (const b of rangeButtons()) {
        b.classList.toggle("active", b.dataset.range === prevRange);
        b.setAttribute("aria-pressed", String(b.dataset.range === prevRange));
      }
      showError(err instanceof Error ? err.message : "Failed to load history");
    }
  });
}

document.getElementById("theme-btn")?.addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  document.documentElement.classList.toggle("dark", next === "dark");
  try {
    localStorage.setItem("theme", next);
  } catch {}
});

applyRouteVisibility();
lastDashboardLoadAt = Date.now();
loadDashboard().catch((err) => {
  if (isAbortError(err)) return;
  showError(err instanceof Error ? err.message : "Failed to load dashboard");
});

setInterval(() => {
  if (!document.hidden) {
    void refreshDashboard();
  }
}, 60_000);

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && Date.now() - lastDashboardLoadAt >= 60_000) {
    void refreshDashboard();
  }
});
