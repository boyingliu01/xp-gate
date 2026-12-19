/**
 * @test REQ-609
 * @intent §15 dashboard SLO panel: a pure, testable renderer that fails closed
 *         (missing/malformed report => "not measured", never fake green), plus
 *         a retro writer that persists the SLO data the dashboard displays.
 * @covers AC-609-07, AC-609-08
 */
'use strict';

const path = require('node:path');
const { renderSloPanel } = require('../../dashboard/slo-panel.cjs');
const { buildSloReport, handleRetro } = require('../../src/npm-package/lib/retro.js');

const metric = (overrides = {}) => ({
  id: 'first_build_pass', label: 'First build pass', target: 90, unit: '%',
  direction: 'min', value: 92, state: 'PASS', reason: '', source: 'audit.jsonl',
  ...overrides,
});

describe('REQ-609 dashboard SLO panel renderer', () => {
  it('AC-609-07: renders six metric rows with three-state badges', () => {
    const report = { metrics: [
      metric(), metric({ id: 'final_build_pass', state: 'MISS', value: 95 }),
      metric({ id: 'flaky_rate', state: 'UNKNOWN', value: null }),
    ] };
    const html = renderSloPanel(report);
    expect(html).toContain('slo-table');
    expect(html).toContain('slo-badge-pass');
    expect(html).toContain('slo-badge-miss');
    expect(html).toContain('slo-badge-unknown');
    expect(html).toContain('not measured'); // UNKNOWN value
  });

  it('AC-609-07: missing/malformed report fails closed (no fake PASS)', () => {
    expect(renderSloPanel(null)).toMatch(/not measured/i);
    expect(renderSloPanel({})).toMatch(/not measured/i);
    expect(renderSloPanel({ metrics: [] })).toMatch(/not measured/i);
    expect(renderSloPanel({ metrics: [{ id: 'x', state: 'BOGUS' }] })).toMatch(/not measured/i);
    expect(renderSloPanel(null)).not.toContain('slo-badge-pass');
  });

  it('AC-609-07: escapes HTML in reason/source fields', () => {
    const html = renderSloPanel({ metrics: [metric({ source: '<img src=x onerror=alert(1)>' })] });
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
  });
});

describe('REQ-609 retro SLO report producer', () => {
  it('AC-609-08: buildSloReport returns six metrics with three-state contract', () => {
    const report = buildSloReport([], null);
    expect(report.metrics).toHaveLength(6);
    expect(report.states.total).toBe(6);
    for (const m of report.metrics) {
      expect(['PASS', 'MISS', 'UNKNOWN']).toContain(m.state);
      expect(m).toHaveProperty('source');
    }
    // no data => file_loss UNKNOWN, not a fake 0=PASS
    expect(report.metrics.find(m => m.id === 'file_loss').state).toBe('UNKNOWN');
  });

  it('AC-609-08: --write-slo persists the report the dashboard reads', async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retro-slo-'));
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(dir);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { handleRetro: runRetro } = require('../../src/npm-package/lib/retro.js');
      await runRetro(['--json', '--write-slo', 'custom-slo.json']);
      const written = JSON.parse(fs.readFileSync(path.join(dir, 'custom-slo.json'), 'utf8'));
      expect(written.metrics).toHaveLength(6);
      expect(written.states.total).toBe(6);
    } finally {
      logSpy.mockRestore();
      cwdSpy.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('AC-609-09: producer output renders through the panel (end-to-end contract)', () => {
    // AR-02: prove the renderer consumes the producer's report shape — six
    // metrics, three-state badges — not a hand-made fixture that could drift.
    const report = buildSloReport([], null);
    const html = renderSloPanel(report);
    expect(html).toContain('slo-table');
    expect(report.metrics).toHaveLength(6);
    for (const m of report.metrics) {
      expect(html).toContain(`slo-badge-${m.state.toLowerCase()}`);
    }
  });

  it('AC-609-10: dashboard fetch path aligns with --write-slo default (AR-01)', () => {
    // Structural contract: the URL the browser fetches must name the same file
    // retro writes. A relative fetch from /dashboard/index.html would miss it.
    const fs = require('node:fs');
    const root = path.join(__dirname, '..', '..');
    const dash = fs.readFileSync(path.join(root, 'dashboard', 'dashboard.js'), 'utf8');
    const retro = fs.readFileSync(path.join(root, 'src', 'npm-package', 'lib', 'retro.js'), 'utf8');
    expect(dash).toContain("fetch('/.quality-slo.json')"); // root-absolute
    expect(retro).toContain("'.quality-slo.json'"); // same filename, repo root
    // Wiring order: SLO renders before the no-history early return (AR-03).
    const sloAt = dash.indexOf('renderSlo(slo)');
    expect(sloAt).toBeGreaterThan(-1);
    // The SLO render must precede the history load and the early return.
    const loadAt = dash.indexOf('const history = await loadHistory()');
    expect(sloAt).toBeLessThan(loadAt);
    const earlyAt = dash.lastIndexOf('if (!history.length)');
    expect(sloAt).toBeLessThan(earlyAt);
  });
});

