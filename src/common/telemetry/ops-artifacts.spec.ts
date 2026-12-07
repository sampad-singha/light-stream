/**
 * The alert rules (ops/alerts) and the dashboard (ops/dashboards) use the metric catalog's
 * names, carry what ADR 026 requires, and cover every `ALERT` log line.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { METRIC_DEFINITIONS, seriesNames } from './metric-catalog.js';

interface Rule {
  alert: string;
  expr: string;
  for?: string;
  labels: Record<string, string>;
  annotations: Record<string, string>;
}

const rules: Rule[] = readdirSync('ops/alerts')
  .filter((f) => f.endsWith('.yml'))
  .flatMap((f) =>
    (
      parse(readFileSync(join('ops/alerts', f), 'utf8')) as {
        groups: { rules: Rule[] }[];
      }
    ).groups.flatMap((g) => g.rules),
  );

const dashboard = JSON.parse(
  readFileSync('ops/dashboards/streaming-overview.json', 'utf8'),
) as {
  uid: string;
  panels: { type: string; targets?: { expr: string }[] }[];
};

const KNOWN_SERIES = new Set([
  ...METRIC_DEFINITIONS.flatMap(seriesNames),
  // Prometheus' own scrape health series.
  'up',
]);
const metricNames = (expr: string) => expr.match(/\bstreaming_[a-z_]+/g) ?? [];

/** Every `ALERT …` log line in the service's code. */
function alertLogLines(dir = 'src'): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return alertLogLines(path);
    if (!entry.name.endsWith('.ts') || entry.name.endsWith('.spec.ts'))
      return [];
    return readFileSync(path, 'utf8').match(/`ALERT [^`$]*/g) ?? [];
  });
}

describe('alert rules (ADR 026 §4)', () => {
  it.each(rules.map((r) => [r.alert, r] as const))(
    '%s: severity page or ticket, a one-line runbook, known metrics only',
    (_name, rule) => {
      expect(['page', 'ticket']).toContain(rule.labels.severity);
      expect(rule.annotations.summary).toBeTruthy();
      expect(rule.annotations.runbook).toMatch(/^[^\n]{10,300}$/);
      const names = metricNames(rule.expr);
      expect(names.length).toBeGreaterThan(0);
      for (const name of names) expect(KNOWN_SERIES).toContain(name);
    },
  );

  it('covers every ALERT log line with a rule naming it', () => {
    const lines = alertLogLines();
    const mirrored = rules.filter((r) => r.annotations.log_line);

    expect(lines).toHaveLength(7);
    expect(mirrored).toHaveLength(lines.length);
  });

  const byName = (name: string) => {
    const rule = rules.find((r) => r.alert === name);
    if (!rule) throw new Error(`No rule ${name}`);
    return rule;
  };

  it.each([
    ['StreamingQueueWaitHigh', 'ticket', ['document|image', '> 600']],
    ['StreamingVideoQueueWaitHigh', 'ticket', ['queue="video"', '> 3600']],
    [
      'StreamingProcessingFailureSpike',
      'page',
      ['failed_transient|failed_lost', '[15m]', '> 0.05', '>= 5'],
    ],
    [
      'StreamingOutboxLag',
      'page',
      ['streaming_outbox_oldest_due_seconds', '> 600'],
    ],
    ['StreamingWebhookDeadEvents', 'ticket', ['status="dead"', '> 0']],
    ['StreamingWebhookEndpointRefusing', 'page', ['[10m]', '>= 10']],
    ['StreamingObjectEventsDeadLetters', 'ticket', ['dlq', '> 0']],
    [
      'StreamingProcessingLost',
      'ticket',
      ['streaming_processing_lost_total', '> 0'],
    ],
    ['StreamingWorkerDiskLow', 'ticket', ['< 0.20']],
    ['StreamingWorkerDiskCritical', 'page', ['< 0.10']],
    ['StreamingWorkerNotReady', 'page', ['streaming_ready', 'up{']],
    ['StreamingMaintenanceJobOverdue', 'ticket', ['3 * max by (job)']],
  ] as const)(
    '%s is a %s with the agreed threshold',
    (name, severity, parts) => {
      const rule = byName(name);
      expect(rule.labels.severity).toBe(severity);
      for (const part of parts) expect(rule.expr).toContain(part);
    },
  );

  it('waits 5 minutes before paging on a worker that is not ready', () => {
    expect(byName('StreamingWorkerNotReady').for).toBe('5m');
  });
});

describe('the overview dashboard (ADR 026 §7)', () => {
  const exprs = dashboard.panels.flatMap(
    (p) => p.targets?.map((t) => t.expr) ?? [],
  );

  it('queries only metrics from the catalog', () => {
    expect(exprs.length).toBeGreaterThan(10);
    for (const expr of exprs) {
      for (const name of metricNames(expr))
        expect(KNOWN_SERIES).toContain(name);
    }
  });

  it('shows every metric in the catalog somewhere', () => {
    const used = new Set(exprs.flatMap(metricNames));
    for (const definition of METRIC_DEFINITIONS) {
      expect(seriesNames(definition).some((s) => used.has(s))).toBe(true);
    }
  });

  it('has the uid the local Grafana opens by default', () => {
    expect(dashboard.uid).toBe('streaming-overview');
  });
});
