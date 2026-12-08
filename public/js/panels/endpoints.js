// @ts-check

import { esc, fmtAgeMin, fmtDuration, probeName, probeSubUrl, sparkline, stateLabel, tone } from "../format.js";
import { THRESHOLDS } from "../issues.js";
import { getConfig } from "../state.js";

/** @typedef {import("../api-types.d.ts").OverviewResponse} OverviewResponse */

/**
 * @param {OverviewResponse} ov
 */
export function renderEndpoints(ov) {
  const container = document.getElementById("endpoints-content");
  if (!container) return;
  const probes = ov.probes || [];
  if (!probes.length) {
    container.innerHTML = `<p class="muted">No endpoint probes configured yet.</p>`;
    return;
  }

  const rows = probes
    .map((p) => {
      const l = p.latest;
      const slow = Boolean(l?.ok && l.latencyMs > THRESHOLDS.latencyWarnMs);
      const t = !l ? "muted" : !l.ok ? "fail" : slow ? "warn" : "ok";
      const statusText = !l ? "Pending" : l.ok ? `${l.statusCode}` : `${l.statusCode || "Error"}`;
      const baseUrl = probeSubUrl(p);
      const parts = [baseUrl];
      if (l?.detail && typeof l.detail.db_ok === "boolean") parts.push(`db_ok=${l.detail.db_ok}`);
      if (l && !l.ok && l.error) parts.push(l.error);
      const sub = parts.filter(Boolean).join(" · ");
      const u24 = p.uptime24h != null ? `${p.uptime24h}%` : "—";
      const u7d = p.uptime7d != null ? `${p.uptime7d}%` : "—";
      const sparkTone = !l ? "" : !l.ok ? "fail" : slow ? "warn" : "";
      const series = (p.recentSeries || []).map((x) => x.ms);

      return `<tr>
        <td><span class="ep-name">${esc(probeName(p))}</span><span class="ep-sub mono">${esc(sub)}</span></td>
        <td>${stateLabel(t, statusText)}</td>
        <td class="num${slow ? " text-warn" : ""}">${l ? `${l.latencyMs} ms` : "—"}</td>
        <td class="num">${u24}</td>
        <td class="num hide-sm">${u7d}</td>
        <td class="trend hide-sm">${sparkline(series, { t: sparkTone, lo: 0, hi: 120 })}</td>
      </tr>`;
    })
    .join("");

  const primaryNodeId = getConfig(ov).primaryNodeId;
  const nodes = (ov.nodes || [])
    .filter((n) => n.nodeId !== primaryNodeId)
    .map((n) => {
      const t = n.stale ? "warn" : tone(n.status);
      return `<div class="ext-probe">
        <strong>External probe: ${esc(n.nodeId)}</strong>
        ${stateLabel(t, n.stale ? "Stale" : n.status)}
        <span class="muted">heartbeat ${fmtAgeMin(n.ageMinutes)}</span>
        ${n.summary ? `<span class="mono muted">${esc(n.summary)}</span>` : ""}
      </div>`;
    })
    .join("");

  // recentSeries is the last N samples, not a fixed window, so label it from the data.
  const seriesSpan = Math.max(
    0,
    ...probes.map((p) => {
      const s = p.recentSeries || [];
      return s.length > 1 ? s[s.length - 1].t - s[0].t : 0;
    }),
  );
  const trendLabel = seriesSpan >= 60 ? `Latency, last ${fmtDuration(seriesSpan)}` : "Recent latency";

  container.innerHTML = `<div class="table-wrap"><table class="table">
      <thead><tr>
        <th>Endpoint</th><th>Status</th><th class="num">Latency</th><th class="num">24h</th>
        <th class="num hide-sm">7d</th><th class="trend hide-sm">${esc(trendLabel)}</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table></div>${nodes}`;
}
