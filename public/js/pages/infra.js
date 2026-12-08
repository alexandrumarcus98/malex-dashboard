// @ts-check

import { esc, fmtAgeMin, stateLabel, tone } from "../format.js";
import { getConfig } from "../state.js";

/** @typedef {import("../api-types.d.ts").OverviewResponse} OverviewResponse */

/**
 * @param {OverviewResponse} ov
 * @param {HTMLElement} container
 */
export function renderInfraPage(ov, container) {
  const cfg = getConfig(ov);
  const nodes = ov.nodes ?? [];
  if (!nodes.length) {
    container.innerHTML = `<section class="panel"><div class="panel-head"><h2>Infrastructure</h2></div><p class="muted">No node snapshots recorded yet.</p></section>`;
    return;
  }
  container.innerHTML = nodes
    .map((node) => {
      const isExternalProbe = node.diskPct == null && node.memTotalMb == null;
      if (isExternalProbe) {
        return `
        <section class="panel">
          <div class="panel-head">
            <h2>Probe node: ${esc(node.nodeId)}</h2>
            <span class="panel-note">${stateLabel(node.stale ? "warn" : tone(node.status), node.stale ? "stale" : node.status)} · ${esc(fmtAgeMin(node.ageMinutes))}</span>
          </div>
          ${node.summary ? `<p class="muted">${esc(node.summary)}</p>` : `<p class="muted">External heartbeat probe.</p>`}
        </section>`;
      }

      const containers = node.containers ?? [];
      const ports = node.ports ?? [];
      const memUsed =
        node.memTotalMb != null && node.memAvailMb != null ? Math.max(0, node.memTotalMb - node.memAvailMb) : null;
      const memPct = node.memTotalMb && memUsed != null ? Math.round((memUsed / node.memTotalMb) * 100) : 0;
      const diskPct = Math.round(node.diskPct ?? 0);
      const swapPct = Math.round(node.swapUsedPct ?? 0);

      const contRows = containers.length
        ? containers
            .map(
              (c) => `
          <tr>
            <td class="mono">${esc(c.name)}</td>
            <td>${stateLabel(c.healthy ? "ok" : "fail", c.healthy ? "healthy" : "unhealthy")}</td>
            <td class="muted">${esc(c.status)}</td>
          </tr>`,
            )
            .join("")
        : `<tr><td colspan="3" class="muted">No container data reported.</td></tr>`;

      const portRows = ports.length
        ? ports
            .map(
              (p) => `
          <tr>
            <td class="mono">${esc(p.port)}</td>
            <td>${esc(p.label)}</td>
            <td>${stateLabel(p.open ? "ok" : "fail", p.open ? "open" : "closed")}</td>
          </tr>`,
            )
            .join("")
        : `<tr><td colspan="3" class="muted">No tunnel ports reported.</td></tr>`;

      return `
      <section class="panel">
        <div class="panel-head">
          <h2>Node: ${esc(node.nodeId)}</h2>
          <span class="panel-note">${stateLabel(node.stale ? "warn" : tone(node.status), node.stale ? "stale" : node.status)} · ${esc(fmtAgeMin(node.ageMinutes))}</span>
        </div>
        <div class="stats">
          <div><div class="stat-k">Disk</div><div class="stat-v">${diskPct}%</div></div>
          <div><div class="stat-k">Memory</div><div class="stat-v">${memPct}%</div></div>
          <div><div class="stat-k">Swap</div><div class="stat-v">${swapPct}%</div></div>
          <div><div class="stat-k">${esc(cfg.auxContainersLabel)}</div><div class="stat-v">${esc(node.auxRunning ?? 0)} / ${esc(node.auxTotal ?? 0)}</div></div>
        </div>
        <h3 class="subhead">Containers</h3>
        <div class="table-wrap">
          <table class="table">
            <thead><tr><th>Name</th><th>Health</th><th>Status</th></tr></thead>
            <tbody>${contRows}</tbody>
          </table>
        </div>
        <h3 class="subhead">Forwarded Ports</h3>
        <div class="table-wrap">
          <table class="table">
            <thead><tr><th>Port</th><th>Service</th><th>State</th></tr></thead>
            <tbody>${portRows}</tbody>
          </table>
        </div>
        ${node.summary ? `<details><summary>Watchdog summary</summary><pre>${esc(node.summary)}</pre></details>` : ""}
      </section>`;
    })
    .join("");
}
