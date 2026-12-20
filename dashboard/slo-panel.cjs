/**
 * #609 §15: SLO panel renderer, shared by the browser dashboard and Node tests.
 *
 * Plain script: defines `XpGateSloPanel` on globalThis for the browser, and also
 * exports via CommonJS when required in Node (for unit tests). No DOM dependency.
 * Fail-closed: a missing/malformed SLO report renders "not measured", never a
 * fake PASS — the same three-state contract as src/npm-package/lib/slo.js.
 */
'use strict';

const VALID_STATES = ['PASS', 'MISS', 'UNKNOWN'];

/** Escape HTML so a reason string from a report cannot inject markup. */
function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/**
 * Render the six SLO rows as an HTML table. Returns a string; the caller
 * injects it into a container. `null`/malformed input yields a clear
 * "not measured" notice instead of six green rows.
 */
function validMetrics(report) {
  if (!report || !Array.isArray(report.metrics)) return null;
  return report.metrics.length === 0 ? null : report.metrics;
}

function metricValue(m) {
  return m.value == null ? 'not measured' : `${esc(m.value)}${esc(m.unit || '')}`;
}

function metricTarget(m) {
  return `${esc(m.direction === 'max' ? '≤' : '≥')}${esc(m.target)}${esc(m.unit || '')}`;
}

function metricRow(m) {
  return [
    `<tr class="slo-${esc(m.state.toLowerCase())}">`,
    `<td>${esc(m.label || m.id)}</td>`,
    `<td><span class="slo-badge slo-badge-${esc(m.state.toLowerCase())}">${esc(m.state)}</span></td>`,
    `<td>${metricValue(m)}</td>`,
    `<td>${metricTarget(m)}</td>`,
    `<td>${esc(m.source || '')}</td>`,
    '</tr>',
  ];
}

function renderSloPanel(report) {
  const metrics = validMetrics(report);
  if (!metrics) {
    return '<p class="slo-empty">SLO not measured — run <code>xp-gate retro --json --write-slo</code>.</p>';
  }
  const rows = metrics.filter(m => m && VALID_STATES.includes(m.state));
  if (rows.length === 0) {
    return '<p class="slo-empty">SLO not measured — no valid metric rows.</p>';
  }
  const lines = [
    '<table class="slo-table"><thead><tr>',
    '<th>Metric</th><th>State</th><th>Value</th><th>Target</th><th>Evidence</th>',
    '</tr></thead><tbody>',
  ];
  for (const m of rows) lines.push(...metricRow(m));
  lines.push('</tbody></table>');
  return lines.join('');
}

if (typeof globalThis !== 'undefined') globalThis.XpGateSloPanel = { renderSloPanel };
if (typeof module !== 'undefined' && module.exports) module.exports = { renderSloPanel };
