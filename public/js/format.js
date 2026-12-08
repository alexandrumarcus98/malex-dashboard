// @ts-check

/** @typedef {import("./api-types.d.ts").ProbeSummary} ProbeSummary */
/** @typedef {import("./api-types.d.ts").Tone} Tone */

export const HOUR = 3600;

/** @returns {number} */
export function nowSec() {
  return Math.floor(Date.now() / 1000);
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * @param {unknown} raw
 * @returns {boolean}
 */
export function isSafeHttpUrl(raw) {
  try {
    const u = new URL(String(raw ?? ""));
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * @param {number | null | undefined} epochSec
 * @returns {string}
 */
export function fmtTime(epochSec) {
  if (!epochSec) return "—";
  return new Date(epochSec * 1000).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * @param {number} min
 * @returns {string}
 */
export function fmtAgeMin(min) {
  if (!Number.isFinite(min) || min < 1) return "just now";
  if (min < 60) return `${Math.round(min)}m ago`;
  const h = min / 60;
  if (h < 48) return `${h < 10 ? h.toFixed(1).replace(/\.0$/, "") : Math.round(h)}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

/**
 * @param {string | null | undefined} isoStr
 * @returns {string}
 */
export function fmtRelIso(isoStr) {
  if (!isoStr) return "never";
  const parsed = Date.parse(isoStr);
  if (!Number.isFinite(parsed)) return "unknown";
  return fmtAgeMin(Math.max(0, (Date.now() - parsed) / 60000));
}

/**
 * @param {string | null | undefined} isoStr
 * @returns {string}
 */
export function fmtFutureIso(isoStr) {
  if (!isoStr) return "—";
  const parsed = Date.parse(isoStr);
  if (!Number.isFinite(parsed)) return "unknown";
  const deltaMin = (parsed - Date.now()) / 60000;
  /** @param {number} min */
  const fmtSpan = (min) => {
    if (min < 1) return "<1m";
    if (min < 60) return `${Math.round(min)}m`;
    const h = min / 60;
    if (h < 48) return `${h < 10 ? h.toFixed(1).replace(/\.0$/, "") : Math.round(h)}h`;
    return `${Math.round(h / 24)}d`;
  };
  return deltaMin >= 0 ? `in ${fmtSpan(deltaMin)}` : `overdue ${fmtSpan(-deltaMin)}`;
}

/**
 * @param {number} sec
 * @returns {string}
 */
export function fmtDuration(sec) {
  if (!Number.isFinite(sec) || sec < 0) return "—";
  if (sec < 90) return `${Math.max(1, Math.round(sec / 60))}m`;
  if (sec < 2 * HOUR) return `${Math.round(sec / 60)}m`;
  return `${Math.round(sec / HOUR)}h`;
}

/**
 * @param {number} bytes
 * @returns {string}
 */
export function fmtBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const exp = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** exp).toFixed(exp === 0 ? 0 : 1)} ${units[exp]}`;
}

/**
 * @param {Partial<ProbeSummary> | null | undefined} p
 * @returns {string}
 */
export function probeName(p) {
  return String(p?.label ?? "").split("/")[0] || "Endpoint";
}

/**
 * @param {Partial<ProbeSummary> | null | undefined} p
 * @returns {string}
 */
export function probeSubUrl(p) {
  const raw = String(p?.url ?? "");
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    if (parsed.pathname && parsed.pathname !== "/") {
      return parsed.pathname;
    }
  } catch {
    // Fall back to raw URL string when not parseable.
  }
  return raw.replace(/\/$/, "");
}

/**
 * Map any status word to ok | warn | fail | muted.
 * @param {unknown} status
 * @returns {Tone}
 */
export function tone(status) {
  const s = String(status ?? "").toLowerCase();
  if (["ok", "up", "healthy", "resolved", "new"].includes(s)) return "ok";
  if (["warn", "grace", "late"].includes(s)) return "warn";
  if (["fail", "down", "open", "critical", "error"].includes(s)) return "fail";
  return "muted";
}

/**
 * @param {Tone} t
 * @param {unknown} text
 * @returns {string}
 */
export function stateLabel(t, text) {
  const cls = t === "ok" ? "" : ` text-${t}`;
  return `<span class="state${cls}"><span class="dot ${t}"></span>${esc(text)}</span>`;
}

/**
 * @param {number} pct
 * @returns {string}
 */
export function widthClass(pct) {
  const safe = Number.isFinite(pct) ? pct : 0;
  const step = Math.max(0, Math.min(100, Math.round(safe / 5) * 5));
  return `w-${step}`;
}

/**
 * @param {number} pct
 * @param {Tone} t
 * @returns {string}
 */
export function meter(pct, t) {
  const cls = t === "warn" || t === "fail" ? ` ${t}` : "";
  return `<div class="meter"><span class="meter-fill ${widthClass(pct)}${cls}"></span></div>`;
}

/**
 * lo/hi fix the y-axis so normal jitter stays flat and real changes stand out.
 * Values outside [lo, hi] are pinned to the edge, so one spike can't rescale the
 * whole line (the row's status and tone already call out a slow endpoint).
 *
 * @param {Array<number | null | undefined>} values
 * @param {{ large?: boolean, t?: string, area?: boolean, lo?: number, hi?: number }} [opts]
 * @returns {string}
 */
export function sparkline(values, { large = false, t = "", area = false, lo, hi } = {}) {
  const nums = (values || []).filter(/** @returns {v is number} */ (v) => typeof v === "number" && Number.isFinite(v));
  if (nums.length < 2) return `<div class="muted">Collecting samples…</div>`;
  const w = 300;
  const h = large ? 64 : 28;
  const min = lo ?? Math.min(...nums);
  const max = hi ?? Math.max(...nums);
  const span = max - min || 1;
  /** @param {number} v */
  const clamp = (v) => Math.min(max, Math.max(min, v));
  const pts = nums.map((v, i) => [
    ((i / (nums.length - 1)) * w).toFixed(1),
    (h - 3 - ((clamp(v) - min) / span) * (h - 6)).toFixed(1),
  ]);
  const line = pts.map((p) => p.join(",")).join(" ");
  const areaPath = area ? `<polygon class="area" points="0,${h} ${line} ${w},${h}" />` : "";
  const cls = ["spark", large ? "spark-lg" : "", t === "warn" || t === "fail" ? t : ""].filter(Boolean).join(" ");
  return `<svg class="${cls}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">${areaPath}<polyline points="${line}" /></svg>`;
}
