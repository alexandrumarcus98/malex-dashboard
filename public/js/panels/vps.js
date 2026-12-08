// @ts-check

import { esc, fmtAgeMin, fmtTime, meter, sparkline, stateLabel } from "../format.js";
import { THRESHOLDS } from "../issues.js";
import { getConfig, state } from "../state.js";

/** @typedef {import("../api-types.d.ts").HistoryResponse} HistoryResponse */
/** @typedef {import("../api-types.d.ts").OverviewResponse} OverviewResponse */
/** @typedef {import("../api-types.d.ts").Tone} Tone */

/**
 * @param {OverviewResponse} ov
 * @param {HistoryResponse | null} hist
 */
export function renderVps(ov, hist) {
  const cfg = getConfig(ov);
  const v = ov.vps;
  const note = document.getElementById("vps-note");
  const el = document.getElementById("vps-content");
  if (!note || !el) return;
  if (!v) {
    note.textContent = "No reports yet";
    el.innerHTML = `<p class="muted">Waiting for the first push from your host watchdog agent.</p>`;
    return;
  }
  note.textContent = `${v.hostname || v.nodeId || "host"} · ${v.stale ? "stale, " : ""}${fmtAgeMin(v.ageMinutes)}`;

  /** @type {Tone} */
  const diskT =
    v.diskPct == null
      ? "muted"
      : v.diskPct >= THRESHOLDS.diskFail
        ? "fail"
        : v.diskPct >= THRESHOLDS.diskWarn
          ? "warn"
          : "ok";
  const memUsedPct =
    v.memAvailMb != null && v.memTotalMb ? Math.round(((v.memTotalMb - v.memAvailMb) / v.memTotalMb) * 100) : 0;
  /** @type {Tone} */
  const memT = v.memAvailMb == null ? "muted" : v.memAvailMb < THRESHOLDS.memAvailWarnMb ? "warn" : "ok";

  const portsList = v.ports || [];
  const openPorts = portsList.filter((p) => p.open).length;
  const mem = (hist?.vpsSeries || [])
    .map((x) => x.memAvailMb)
    .filter(/** @returns {n is number} */ (n) => typeof n === "number" && Number.isFinite(n));

  const containers = (v.containers || [])
    .map(
      (c) =>
        `<div class="row"><span class="k mono">${esc(c.name)}</span>${stateLabel(c.healthy ? "ok" : "fail", c.healthy ? "Healthy" : c.status)}</div>`,
    )
    .join("");
  const auxBlock =
    v.auxTotal != null
      ? `<div class="row"><span class="k mono">${esc(cfg.auxContainersLabel)}</span><span class="muted">${v.auxRunning ?? 0}/${v.auxTotal} running</span></div>`
      : "";
  const containerBlock =
    containers || auxBlock
      ? `<div class="list-2">${containers}${auxBlock}</div>`
      : `<p class="muted">No container status reported.</p>`;

  const portsBlock = portsList.length
    ? `<div class="row ports-row">
        ${stateLabel(openPorts === portsList.length ? "ok" : "fail", `${openPorts}/${portsList.length} ports open`)}
        <span class="ports mono">${portsList.map((p) => `<span class="${p.open ? "" : "text-fail"}">${p.port}&nbsp;${esc(p.label)}</span>`).join(" ")}</span>
      </div>`
    : `<p class="muted">No tunnel ports reported.</p>`;

  const memLabel =
    v.memAvailMb != null && v.memTotalMb
      ? `${v.memAvailMb.toLocaleString()} of ${v.memTotalMb.toLocaleString()} MiB free`
      : v.memAvailMb != null
        ? `${v.memAvailMb.toLocaleString()} MiB free`
        : "—";

  const memRangeLabel = mem.length
    ? `${Math.min(...mem).toLocaleString()}–${Math.max(...mem).toLocaleString()} MiB`
    : "—";
  const memTotalHint = v.memTotalMb ? ` (of ${v.memTotalMb.toLocaleString()} MiB)` : "";

  el.innerHTML = `
    <div class="meter-row">
      <div class="row"><span class="k">Root disk</span><span class="${diskT === "ok" || diskT === "muted" ? "" : `text-${diskT}`}">${v.diskPct != null ? `${v.diskPct}% used` : "—"}</span></div>
      ${meter(v.diskPct ?? 0, diskT)}
    </div>
    <div class="meter-row">
      <div class="row"><span class="k">Memory</span><span class="${memT === "ok" || memT === "muted" ? "" : `text-${memT}`}">${memLabel}</span></div>
      ${meter(memUsedPct, memT)}
    </div>
    <div class="row"><span class="k">Swap</span><span>${v.swapUsedMb ?? 0} MiB <span class="meta">${v.swapUsedPct ?? 0}%</span></span></div>

    <div class="subhead">Containers</div>
    ${containerBlock}

    <div class="subhead">Tunnel &amp; forwarded ports</div>
    ${portsBlock}

    <div class="chart-head"><span>Available memory, ${esc(state.range)}${memTotalHint}</span><span>${memRangeLabel}</span></div>
    ${sparkline(mem, { large: true, area: true, t: memT, lo: 0, hi: v.memTotalMb || undefined })}

    ${v.summary ? `<details><summary>Raw watchdog summary · ${fmtTime(v.createdAt)}</summary><pre>${esc(v.summary)}</pre></details>` : ""}
  `;
}
