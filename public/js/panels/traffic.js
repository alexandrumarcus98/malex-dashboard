// @ts-check

import { esc, fmtBytes } from "../format.js";
import { getConfig } from "../state.js";

/** @typedef {import("../api-types.d.ts").CfDayPoint} CfDayPoint */
/** @typedef {import("../api-types.d.ts").OverviewResponse} OverviewResponse */

/**
 * @param {OverviewResponse} ov
 */
export function renderTraffic(ov) {
  const cfg = getConfig(ov);
  const days = (ov.cfAnalytics?.days || []).slice(-7);
  const note = document.getElementById("cf-note");
  if (note) note.textContent = `${cfg.dashboardName}, last 7 days`;
  const el = document.getElementById("traffic-content");
  if (!el) return;
  if (!days.length) {
    el.innerHTML = `<p class="muted">Analytics cache populates on the next cron sync (needs <code>CF_ANALYTICS_TOKEN</code>).</p>`;
    return;
  }

  /** @param {"requests" | "cachedRequests" | "bytes" | "threats"} k */
  const sum = (k) => days.reduce((a, d) => a + (d[k] || 0), 0);
  const reqs = sum("requests");
  const cached = sum("cachedRequests");
  const cachedPct = reqs > 0 ? ((cached / reqs) * 100).toFixed(1) : "0.0";
  const max = Math.max(1, ...days.map((d) => d.requests || 0));
  const W = 700;
  const H = 96;
  const slot = W / days.length;
  const bw = slot * 0.56;

  const bars = days
    .map((d, i) => {
      const x = (i * slot + (slot - bw) / 2).toFixed(1);
      const th = ((d.requests || 0) / max) * (H - 4);
      const ch = ((d.cachedRequests || 0) / max) * (H - 4);
      return `<rect class="total" x="${x}" y="${(H - th).toFixed(1)}" width="${bw.toFixed(1)}" height="${th.toFixed(1)}" rx="2" />
        <rect class="cached" x="${x}" y="${(H - ch).toFixed(1)}" width="${bw.toFixed(1)}" height="${ch.toFixed(1)}" rx="2" />`;
    })
    .join("");

  const labels = days
    .map((d) => `<span>${esc(new Date(`${d.date}T12:00:00`).toLocaleDateString([], { weekday: "short" }))}</span>`)
    .join("");

  el.innerHTML = `
    <div class="stats">
      <div><div class="stat-k">Requests</div><div class="stat-v">${reqs.toLocaleString()}</div></div>
      <div><div class="stat-k">Cached</div><div class="stat-v">${cachedPct}%</div></div>
      <div><div class="stat-k">Bandwidth</div><div class="stat-v">${fmtBytes(sum("bytes"))}</div></div>
      <div><div class="stat-k">Threats</div><div class="stat-v">${sum("threats").toLocaleString()}</div></div>
    </div>
    <div class="chart-head"><span>Requests per day</span>
      <span class="legend"><span><span class="swatch cached"></span>Cached</span><span><span class="swatch total"></span>Uncached</span></span>
    </div>
    <svg class="bars" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Daily requests, last 7 days">${bars}</svg>
    <div class="bar-labels">${labels}</div>`;
}
