async function loadHistory() {
  try {
    const response = await fetch('.quality-history.jsonl');
    const text = await response.text();
    return text
      .split('\n')
      .filter(line => line.trim())
      .map(line => JSON.parse(line));
  } catch (err) {
    console.warn('Failed to load history:', err);
    return [];
  }
}

async function loadReport() {
  try {
    const response = await fetch('quality-report.json');
    return await response.json();
  } catch (err) {
    console.warn('Failed to load report:', err);
    return null;
  }
}

/** #609 §15: the SLO panel data written by `retro --write-slo`. */
async function loadSlo() {
  try {
    // Root-absolute: serve.js maps '/' to repo root, and --write-slo writes
    // `.quality-slo.json` there. A relative fetch from /dashboard/index.html
    // would resolve to /dashboard/.quality-slo.json and miss the file (AR-01).
    const response = await fetch('/.quality-slo.json');
    if (!response.ok) return null; // fail closed: a failed fetch is not a clean report
    return await response.json();
  } catch (err) {
    console.warn('Failed to load SLO report:', err);
    return null;
  }
}

/** Render the SLO panel; fail closed to "not measured" when data is absent. */
function renderSlo(slo) {
  const el = document.getElementById('slo-panel');
  if (!el) return;
  const renderer = globalThis.XpGateSloPanel;
  if (!renderer || typeof renderer.renderSloPanel !== 'function') {
    el.innerHTML = '<p class="slo-empty">SLO panel unavailable (slo-panel.cjs not loaded).</p>';
    return;
  }
  // AR-02: a failed fetch returns null — pass it through; the renderer is
  // contract-bound to fail closed ("not measured") for null/malformed input.
  el.innerHTML = renderer.renderSloPanel(slo);
}

/** A run's score, or null when it was skipped rather than measured. */
function numericScore(run) {
  return typeof run.score === 'number' ? run.score : null;
}

/**
 * The average over runs that actually SCORED.
 *
 * `null || 0` used to drag SKIP-ALL runs in as fake zeros, which made a dashboard of
 * unmeasured runs look like a failing one (#507 Delphi round-1 A-MAJOR-3).
 */
function averageScore(history) {
  const scored = history.map(numericScore).filter((score) => score !== null);
  if (scored.length === 0) return 'N/A';
  return (scored.reduce((sum, score) => sum + score, 0) / scored.length).toFixed(1);
}

/**
 * The CSS class for a score, and the thresholds are the contract.
 *
 * A null score is `skip`, NOT `fail`: "all gates skipped" is unmeasured, and painting
 * it red is the same false verdict the average fix above removed.
 */
function scoreClass(score) {
  if (score === null) return 'skip';
  if (score >= PASS_SCORE_MIN) return 'pass';
  if (score >= SKIP_SCORE_MIN) return 'skip';
  return 'fail';
}

function renderSummary(history) {
  if (!history.length) return;

  const latest = history[history.length - 1];
  const totalRuns = history.length;
  // #507 S3 made `score` a number-or-null (SKIP-ALL -> null) and added
  // `effectiveTotal`/`skipCount`. Average and display over numeric scores
  // only -- `null || 0` used to drag SKIP-ALL runs in as fake zeros, and a
  // null latest score rendered as a red "fail" (#507 Delphi round-1 A-MAJOR-3).
  const avgScore = averageScore(history);
  const latestScore = numericScore(latest);
  const latestClass = scoreClass(latestScore);
  const latestText = latestScore === null ? 'N/A (all gates skipped)' : `${latestScore}/10`;

  document.getElementById('summary-cards').innerHTML = `
    <div class="card">
      <h3>Total Runs</h3>
      <div class="value">${totalRuns}</div>
    </div>
    <div class="card">
      <h3>Average Score</h3>
      <div class="value">${avgScore}${typeof avgScore === 'number' || avgScore === 'N/A' ? '' : '/10'}</div>
    </div>
    <div class="card">
      <h3>Latest Score</h3>
      <div class="value ${latestClass}">${latestText}</div>
    </div>
    <div class="card">
      <h3>Gates Passed</h3>
      <div class="value">${latest.passed}/${latest.effectiveTotal ?? latest.total}${latest.skipCount ? ' <small>(' + latest.skipCount + ' skipped)</small>' : ''}</div>
    </div>
  `;
}

/**
 * Chart.js options for the dashboard's simple charts: responsive, one y scale,
 * no legend. Factored out because every chart here repeats it, and inlining it
 * is what pushed each renderer's nesting past the limit.
 */
function chartOptions(yAxis) {
  return {
    responsive: true,
    scales: { y: yAxis },
    plugins: { legend: { display: false } },
  };
}

/** A run's `M/D` label for a chart axis. */
function runLabel(timestamp) {
  const date = new Date(timestamp);
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

function renderScoreChart(history) {
  const ctx = document.getElementById('score-chart').getContext('2d');
  const labels = history.map((h) => runLabel(h.timestamp));

  new Chart(ctx, {
    type: 'line',
    data: {
      labels,
      datasets: [{
        label: 'Quality Score',
        data: history.map(numericScore),
        borderColor: '#3b82f6',
        backgroundColor: 'rgba(59, 130, 246, 0.1)',
        fill: true,
        tension: CHART_TENSION,
        pointRadius: LINE_POINT_RADIUS,
        pointHoverRadius: LINE_POINT_HOVER_RADIUS
      }]
    },
    options: chartOptions({ min: 0, max: 10, ticks: { stepSize: 2 } }),
  });
}

/** The chart's gate labels, in display order. */
const GATE_CHART_LABELS = ['Gate 1: Code Quality', 'Gate 2: Duplicate Code', 'Gate 3: Complexity',
  'Gate 4: Principles', 'Gate 5: Tests+Coverage', 'Gate 6: Architecture',
  'Gate 7: IaC Security', 'Gate 8: Secret Scanning', 'Gate 9: SAST Security'];

/**
 * Find the report key whose gate name best matches a chart label.
 *
 * The label and the reported name are both human text and differ slightly
 * ("Tests+Coverage" vs "Tests & Coverage"), so the match is "one contains the
 * other with '+' removed" rather than equality.
 *
 * @param {object} gates the gates object from the newest report
 * @param {string} label chart label
 * @returns {string|undefined} matching key, if any
 */
function findGateKey(gates, label) {
  return Object.keys(gates || {}).find((key) => {
    const gate = gates[key];
    return gate && gate.name && label.includes(gate.name.replace('+', ''));
  });
}

/**
 * Percentage of reports in which `gateKey` passed or was skipped.
 * A skipped gate is not a failure, so it counts as a pass here.
 *
 * @param {Array<object>} history reports, newest first
 * @param {string} gateKey gate key
 * @returns {number} 0-100
 */
/** The statuses that count toward a pass rate. A Set, so the test is a lookup. */
const COUNTED_STATUSES = new Set(['PASS', 'SKIP']);

/** Whether one report counted this gate as passing. */
function countedAsPass(report, gateKey) {
  const gate = (report.gates || {})[gateKey];
  return Boolean(gate) && COUNTED_STATUSES.has(gate.status);
}

function passRateFor(history, gateKey) {
  const passes = history.filter((report) => countedAsPass(report, gateKey)).length;
  return Math.round((passes / history.length) * 100);
}

/** Colour tiers for a pass rate: green at 90%+, amber at 50%+, red below. */
/** Score-class thresholds: pass at 8+, skip at 5+, otherwise fail. */
const PASS_SCORE_MIN = 8;
const SKIP_SCORE_MIN = 5;
/** Chart styling shared by the line and bar charts. */
const CHART_TENSION = 0.3;
const LINE_POINT_RADIUS = 4;
const LINE_POINT_HOVER_RADIUS = 6;
const BAR_BORDER_RADIUS = 4;
/** Pass-rate tiers (green at 90%+, amber at 50%+). */
const PASS_RATE_GREEN_MIN = 90;
const PASS_RATE_AMBER_MIN = 50;
/** Rows shown in the PDF score-history table. */
const HISTORY_WINDOW_ROWS = 20;
/** PDF layout values (points). */
const PDF_TITLE_FONT_SIZE = 20;
const PDF_TITLE_Y = 22;
const PDF_BODY_FONT_SIZE = 12;
const PDF_GENERATED_Y = 32;
const PDF_SUMMARY_Y = 40;
const PDF_GATE_TABLE_Y = 50;
const PDF_SCORE_HISTORY_GAP = 10;
const PDF_SCORE_TABLE_GAP = 5;
const PDF_TABLE_FONT_SIZE = 9;
const PDF_HEAD_FILL_RED = 59;
const PDF_HEAD_FILL_GREEN = 130;
const PDF_HEAD_FILL_BLUE = 246;

/** Left margin (pt) of every text line in the PDF report. */
const PDF_LEFT_MARGIN = 14;

const PASS_RATE_TIERS = [
  { min: PASS_RATE_GREEN_MIN, fill: 'rgba(34,197,94,0.7)', stroke: '#22c55e' },
  { min: PASS_RATE_AMBER_MIN, fill: 'rgba(234,179,8,0.7)', stroke: '#eab308' },
  { min: -Infinity, fill: 'rgba(239,68,68,0.7)', stroke: '#ef4444' },
];

/** The tier a pass rate falls into. */
function passRateTier(rate) {
  return PASS_RATE_TIERS.find((tier) => rate >= tier.min);
}

/**
 * Chart.js config for the gate pass-rate bars.
 *
 * Kept separate from the render call so the config literal is not nested inside
 * a function that also does lookups and DOM work — that combination is what made
 * the renderer hard to scan.
 */
function gatePassRateChartConfig(passRates) {
  return {
    type: 'bar',
    data: {
      labels: GATE_CHART_LABELS.map(n => n.split(': ')[0]),
      datasets: [{
        label: 'Pass Rate (%)',
        data: passRates,
        backgroundColor: passRates.map(r => passRateTier(r).fill),
        borderColor: passRates.map(r => passRateTier(r).stroke),
        borderWidth: 1,
        borderRadius: BAR_BORDER_RADIUS
      }]
    },
    options: chartOptions({ min: 0, max: 100, ticks: { callback: v => v + '%' } }),
  };
}

function renderGatePassRateChart(history) {
  if (!history.length) return;

  // Calculate pass rate per gate
  const passRates = GATE_CHART_LABELS.map(label => {
    const gateKey = findGateKey(history[0].gates, label);
    return gateKey ? passRateFor(history, gateKey) : 0;
  });

  const ctx = document.getElementById('gate-pass-chart').getContext('2d');
  new Chart(ctx, gatePassRateChartConfig(passRates));
}

/** One line dataset for the metrics chart. */
function metricsDataset(label, color, values) {
  return {
    label,
    data: values,
    borderColor: color,
    backgroundColor: `${color}1a`,
    fill: false,
    tension: CHART_TENSION,
    yAxisID: 'y',
  };
}

/**
 * Chart.js options for a multi-dataset chart: responsive, zero-based y,
 * top legend. Split from the config so neither object nests five levels deep.
 */
function metricsChartOptions() {
  const legend = { position: 'top' };
  return {
    responsive: true,
    scales: { y: { beginAtZero: true } },
    plugins: { legend },
  };
}

/** Chart.js config for the metrics chart. */
function metricsChartConfig(labels, datasets) {
  return {
    type: 'line',
    data: { labels, datasets },
    options: metricsChartOptions(),
  };
}

/** One metrics series, or null when every run reported zero for it. */
function metricsSeries(history, field, label, color) {
  if (!history.some((h) => h[field] > 0)) return null;
  return metricsDataset(label, color, history.map((h) => h[field] || 0));
}

/**
 * Render the complexity / Boy-Scout chart, or hide the section.
 *
 * The section is HIDDEN rather than drawn empty when no run reported either metric: an
 * axis of zeros claims the two metrics were measured and stayed at zero, which is a
 * different claim from "this history does not carry them".
 */
function renderMetricsChart(history) {
  if (!history.length) return;

  const datasets = [
    metricsSeries(history, 'complexityWarnings', 'Complexity Warnings', '#f97316'),
    metricsSeries(history, 'boyScoutBlocked', 'Boy Scout Blocked', '#ef4444'),
  ].filter(Boolean);

  if (datasets.length === 0) {
    document.getElementById('metrics-section').style.display = 'none';
    return;
  }
  const labels = history.map((h) => runLabel(h.timestamp));
  const ctx = document.getElementById('metrics-chart').getContext('2d');
  new Chart(ctx, metricsChartConfig(labels, datasets));
}

/**
 * Average and latest score for the PDF header.
 *
 * Same number-or-null contract as renderSummary (#507 S3): a null score means
 * SKIP-ALL. Only numeric scores enter the average (no fake zeros), a null latest
 * renders as N/A, and nothing calls a method on null.
 */
function pdfScoreSummary(history) {
  const scored = history.filter(h => typeof h.score === 'number');
  const avg = scored.length
    ? (scored.reduce((sum, h) => sum + h.score, 0) / scored.length).toFixed(1)
    : 'N/A';
  const latestScore = typeof history[history.length - 1].score === 'number'
    ? history[history.length - 1].score
    : null;
  return {
    avgText: avg === 'N/A' ? 'N/A' : `${avg}/10`,
    latestText: latestScore === null ? 'N/A' : `${latestScore}/10`,
  };
}

/** The [{ gate, status }] rows for the PDF gate table. */
function pdfGateRows(latest) {
  return GATE_CHART_LABELS.map(name => {
    const gateKey = findGateKey(latest.gates, name);
    const status = gateKey ? (latest.gates[gateKey]?.status || 'N/A') : 'N/A';
    return [name, status];
  });
}

/** The last 20 score rows for the PDF score-history table. */
function pdfScoreRows(history) {
  return history.slice(-HISTORY_WINDOW_ROWS).map(h => [
    new Date(h.timestamp).toLocaleDateString(),
    typeof h.score === 'number' ? String(h.score) : 'N/A',
    h.passed + '/' + (h.effectiveTotal ?? h.total) + ' gates'
  ]);
}

/** Shared table styling for both PDF tables. */
function pdfTableStyles() {
  return {
    theme: 'grid',
    headStyles: { fillColor: [PDF_HEAD_FILL_RED, PDF_HEAD_FILL_GREEN, PDF_HEAD_FILL_BLUE] },
    styles: { fontSize: PDF_TABLE_FONT_SIZE },
  };
}

async function exportPDF() {
  const { jsPDF } = window.jspdf;
  const autoTable = window.jspdfAutoTable;
  const doc = new jsPDF();
  const history = await loadHistory();
  if (!history.length) {
    alert('No data to export.');
    return;
  }

  const latest = history[history.length - 1];
  const { avgText, latestText } = pdfScoreSummary(history);

  doc.setFontSize(PDF_TITLE_FONT_SIZE);
  doc.text('XP-Gate Quality Report', PDF_LEFT_MARGIN, PDF_TITLE_Y);

  doc.setFontSize(PDF_BODY_FONT_SIZE);
  doc.text(`Generated: ${new Date().toLocaleDateString()}`, PDF_LEFT_MARGIN, PDF_GENERATED_Y);
  doc.text(`Total Runs: ${history.length} | Avg Score: ${avgText} | Latest: ${latestText}`, PDF_LEFT_MARGIN, PDF_SUMMARY_Y);

  // Same labels and same "which report key matches this label" lookup as the
  // pass-rate chart, so both reuse the shared table and findGateKey.
  autoTable(doc, {
    startY: PDF_GATE_TABLE_Y,
    head: [['Gate', 'Status']],
    body: pdfGateRows(latest),
    ...pdfTableStyles(),
  });

  const finalY = doc.lastAutoTable.finalY + PDF_SCORE_HISTORY_GAP;
  doc.text('Score History', PDF_LEFT_MARGIN, finalY);

  autoTable(doc, {
    startY: finalY + PDF_SCORE_TABLE_GAP,
    head: [['Date', 'Score', 'Gates']],
    body: pdfScoreRows(history),
    ...pdfTableStyles(),
  });

  doc.save(`xp-gate-quality-${latest.commit.slice(0,7)}.pdf`);
}

function setupExportButton() {
  const btn = document.getElementById('export-pdf');
  if (btn) btn.addEventListener('click', exportPDF);
}

async function init() {
  // #609 §15: SLO is independent of trend history — render it before the
  // history-dependent early return so an empty/failed history never hides it.
  const slo = await loadSlo();
  renderSlo(slo);
  const history = await loadHistory();

  if (!history.length) {
    document.getElementById('summary-cards').innerHTML = '<p>No history data available. Run some commits first.</p>';
    return;
  }

  renderSummary(history);
  renderScoreChart(history);
  renderGatePassRateChart(history);
  renderMetricsChart(history);
  setupExportButton();
}

init();
