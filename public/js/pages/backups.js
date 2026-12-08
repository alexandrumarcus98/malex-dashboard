// @ts-check

import { esc, fmtFutureIso, fmtRelIso, fmtTime, stateLabel, tone } from "../format.js";
import { THRESHOLDS } from "../issues.js";
import { getConfig } from "../state.js";

/** @typedef {import("../api-types.d.ts").OverviewResponse} OverviewResponse */
/** @typedef {import("../api-types.d.ts").Tone} Tone */

/**
 * @param {OverviewResponse} ov
 * @param {HTMLElement} container
 */
export function renderBackupsPage(ov, container) {
  const cfg = getConfig(ov);
  const vps = ov.vps;
  const checks = ov.healthchecks?.checks ?? [];

  /**
   * @param {string} label
   * @param {number | null | undefined} hours
   * @param {number} warnH
   * @returns {string}
   */
  const ageRow = (label, hours, warnH) => {
    const val = hours == null ? "—" : `${Number(hours).toFixed(1)}h ago`;
    /** @type {Tone} */
    const t = hours == null ? "muted" : hours > warnH ? "warn" : "ok";
    return `<tr><td>${esc(label)}</td><td>${stateLabel(t, val)}</td></tr>`;
  };

  const hcRows = checks.length
    ? checks
        .map(
          (c) => `
        <tr>
          <td class="ep-name">${esc(c.name)}</td>
          <td>${stateLabel(tone(c.status), c.status)}</td>
          <td class="mono">${esc(fmtRelIso(c.lastPing))}</td>
          <td class="mono">${esc(fmtFutureIso(c.nextPing))}</td>
          <td class="num mono">${esc(c.nPings ?? 0)}</td>
        </tr>`,
        )
        .join("")
    : `<tr><td colspan="5" class="muted">No Healthchecks.io monitors configured.</td></tr>`;

  container.innerHTML = `
    <section class="panel">
      <div class="panel-head">
        <h2>Host Backups &amp; Sync</h2>
        <span class="panel-note">${vps ? `Snapshot ${esc(fmtTime(vps.createdAt))}` : "No snapshot"}</span>
      </div>
      <div class="table-wrap">
        <table class="table">
          <thead><tr><th>Backup job</th><th>Last verified</th></tr></thead>
          <tbody>
            ${ageRow(cfg.backupLabels.primary, vps?.backupPrimaryAgeH, THRESHOLDS.backupPrimaryWarnH)}
            ${ageRow(cfg.backupLabels.app, vps?.backupAppAgeH, THRESHOLDS.backupAppWarnH)}
            ${ageRow(cfg.backupLabels.sync, vps?.backupSyncAgeH, THRESHOLDS.backupSyncWarnH)}
          </tbody>
        </table>
      </div>
    </section>
    <section class="panel">
      <div class="panel-head">
        <h2>Healthchecks.io Monitors</h2>
        <span class="panel-note">${ov.healthchecks?.updatedAt ? `Synced ${esc(fmtTime(ov.healthchecks.updatedAt))}` : ""}</span>
      </div>
      <div class="table-wrap">
        <table class="table">
          <thead><tr><th>Check</th><th>Status</th><th>Last ping</th><th>Next ping</th><th class="num">Pings</th></tr></thead>
          <tbody>${hcRows}</tbody>
        </table>
      </div>
    </section>`;
}
