// @ts-check

import { esc, fmtAgeMin, fmtRelIso, nowSec, stateLabel, tone } from "../format.js";
import { THRESHOLDS } from "../issues.js";
import { getConfig } from "../state.js";

/** @typedef {import("../api-types.d.ts").OverviewResponse} OverviewResponse */

/**
 * @param {OverviewResponse} ov
 */
export function renderBackups(ov) {
  const cfg = getConfig(ov);
  const v = ov.vps;
  const hc = ov.healthchecks;
  const now = nowSec();
  const note = document.getElementById("hc-note");
  if (note) {
    note.textContent = hc?.updatedAt ? `Synced ${fmtAgeMin(Math.max(0, (now - hc.updatedAt) / 60))}` : "Not synced yet";
  }

  /**
   * @param {string} label
   * @param {number | null} h
   * @param {number} limit
   * @returns {string}
   */
  const age = (label, h, limit) => {
    if (h == null) return `<div class="row"><span class="k">${esc(label)}</span><span class="muted">—</span></div>`;
    const t = h > limit ? "warn" : "ok";
    return `<div class="row"><span class="k">${esc(label)}</span><span class="${t === "ok" ? "" : "text-warn"}">${fmtAgeMin(h * 60)}<span class="meta">limit ${limit}h</span></span></div>`;
  };
  const ages =
    age(cfg.backupLabels.primary, v?.backupPrimaryAgeH ?? null, THRESHOLDS.backupPrimaryWarnH) +
    age(cfg.backupLabels.app, v?.backupAppAgeH ?? null, THRESHOLDS.backupAppWarnH) +
    age(cfg.backupLabels.sync, v?.backupSyncAgeH ?? null, THRESHOLDS.backupSyncWarnH);

  const checks = (hc?.checks || [])
    .map((c) => {
      const t = tone(c.status);
      const rawStatus = String(c.status || "unknown");
      const statusText = rawStatus === "up" ? "Up" : rawStatus[0].toUpperCase() + rawStatus.slice(1);
      return `<div class="row">
        <span class="k mono">${esc(c.name)}</span>
        <span><span class="${t === "ok" ? "muted" : `text-${t}`}">${esc(fmtRelIso(c.lastPing))}</span>
        <span class="meta">${stateLabel(t, statusText)}</span></span>
      </div>`;
    })
    .join("");

  const el = document.getElementById("backups-content");
  if (el) {
    el.innerHTML = `
    <div class="rows">${ages}</div>
    <div class="subhead">Healthchecks.io</div>
    <div class="rows">${checks || `<p class="muted">No Healthchecks checks cached yet.</p>`}</div>`;
  }
}
