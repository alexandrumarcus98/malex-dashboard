// @ts-check

import { esc, fmtDuration, fmtTime, nowSec, stateLabel, tone } from "../format.js";

/** @typedef {import("../api-types.d.ts").OverviewResponse} OverviewResponse */

/**
 * @param {OverviewResponse} ov
 */
export function renderIncidents(ov) {
  const list = ov.incidents || [];
  const open = list.filter((i) => i.status === "open").length;
  const note = document.getElementById("inc-note");
  if (note) note.textContent = open ? `${open} open` : "None open";
  const el = document.getElementById("incidents-content");
  if (!el) return;
  if (!list.length) {
    el.innerHTML = `<p class="muted">No incidents recorded.</p>`;
    return;
  }
  const now = nowSec();
  el.innerHTML = list
    .slice(0, 6)
    .map((i) => {
      const isOpen = i.status === "open";
      const t = isOpen ? tone(i.severity) : "muted";
      const lasted = i.resolved_at
        ? `lasted ${fmtDuration(i.resolved_at - i.opened_at)}`
        : `open for ${fmtDuration(Math.max(0, now - i.opened_at))}`;
      return `<div class="incident">
        <div class="incident-top">
          <span class="incident-title">${esc(i.title)}</span>
          ${isOpen ? stateLabel(t, "Open") : `<span class="muted">Resolved</span>`}
        </div>
        <div class="incident-meta"><span class="mono">${esc(i.source)}</span> · ${fmtTime(i.opened_at)} · ${lasted}</div>
        ${i.detail ? `<div class="incident-detail">${esc(i.detail)}</div>` : ""}
      </div>`;
    })
    .join("");
}
