'use strict';
/**
 * Pure audit logic: given workflow runs + their jobs, classify billed
 * minutes and waste. No network, no GitHub SDK — unit-testable.
 *
 * Billing model (GitHub, verified 2026-12-24): each job is billed
 * ceil(duration minutes) x runner unit price. Queue time is not billed.
 * Public repos on standard runners are free; amounts here are GROSS
 * cost / allowance consumption, never promised cash savings.
 */

// Standard runner unit prices USD/min, GitHub pricing as of 2026-12.
const PRICE_TABLE = [
  { match: /^macos/i, sku: 'macOS standard', price: 0.062 },
  { match: /^windows/i, sku: 'Windows standard', price: 0.010 },
  { match: /^ubuntu.*arm/i, sku: 'Linux arm64 standard', price: 0.005 },
  { match: /^ubuntu/i, sku: 'Linux standard', price: 0.006 },
];

function priceForLabels(labels) {
  const list = Array.isArray(labels) ? labels : [];
  for (const label of list) {
    for (const row of PRICE_TABLE) {
      if (row.match.test(String(label))) return row;
    }
  }
  return { sku: 'unpriced (larger/self-hosted/unknown)', price: null };
}

function jobMinutes(job) {
  if (!job.started_at || !job.completed_at) return 0;
  const ms = Date.parse(job.completed_at) - Date.parse(job.started_at);
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return ms / 60000;
}

function billedMinutes(job) {
  const m = jobMinutes(job);
  return m > 0 ? Math.ceil(m) : 0;
}

function jobCost(job, priceTable) {
  const billed = billedMinutes(job);
  const { sku, price } = priceForLabels(job.labels);
  const override = priceTable && Object.prototype.hasOwnProperty.call(priceTable, sku)
    ? Number(priceTable[sku]) : price;
  return { billed, sku, price: override, cost: override == null ? null : billed * override };
}

const round2 = (n) => Math.round(n * 100) / 100;

/**
 * runs: [{id, name, event, head_branch, head_sha, run_attempt, status, conclusion, created_at, jobs:[...]}]
 * A run may carry attemptJobs: {attemptNumber: [jobs]} for run_attempt > 1 history.
 */
function audit(runs, options = {}) {
  const priceTable = options.priceTable || null;
  const longJobMinutes = options.longJobMinutes || 30;

  const totals = { runs: runs.length, jobs: 0, billedMinutes: 0, grossCostUsd: 0, unpricedJobs: 0 };
  const waste = {
    duplicateTrigger: { jobs: 0, billedMinutes: 0, costUsd: 0, examples: [] },
    rerunAndFailure: { jobs: 0, billedMinutes: 0, costUsd: 0, examples: [] },
    cancelled: { jobs: 0, billedMinutes: 0, costUsd: 0, examples: [] },
    longJobs: { jobs: 0, billedMinutes: 0, costUsd: 0, examples: [] },
    matrixRounding: { jobs: 0, billedMinutes: 0, costUsd: 0, examples: [] },
  };
  const byWorkflow = new Map();
  const durations = [];

  const addWaste = (bucket, job, run, cost, note) => {
    bucket.jobs += 1;
    bucket.billedMinutes += cost.billed;
    if (cost.cost != null) bucket.costUsd += cost.cost;
    if (bucket.examples.length < 5) {
      bucket.examples.push({ runId: run.id, workflow: run.name, job: job.name, billedMinutes: cost.billed, costUsd: cost.cost == null ? null : round2(cost.cost), note });
    }
  };

  // Duplicate detection: same workflow + head_sha seen under both push and
  // pull_request (or repeated same-event runs). The later run's jobs count
  // as duplicate waste; the first run is the keeper.
  const seenSha = new Map(); // workflow|sha -> first run id
  const duplicateRunIds = new Set();
  const sorted = [...runs].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  for (const run of sorted) {
    if (!run.head_sha) continue;
    const key = `${run.name}|${run.head_sha}`;
    if (seenSha.has(key) && seenSha.get(key) !== run.id) duplicateRunIds.add(run.id);
    else seenSha.set(key, run.id);
  }

  const processJobs = (run, jobs, isHistoryAttempt) => {
    for (const job of jobs || []) {
      if (job.status !== 'completed') continue;
      const cost = jobCost(job, priceTable);
      totals.jobs += 1;
      totals.billedMinutes += cost.billed;
      if (cost.cost == null) totals.unpricedJobs += 1;
      else totals.grossCostUsd += cost.cost;
      durations.push(jobMinutes(job));

      const wf = byWorkflow.get(run.name) || { workflow: run.name, runs: 0, billedMinutes: 0, costUsd: 0 };
      wf.billedMinutes += cost.billed;
      if (cost.cost != null) wf.costUsd += cost.cost;
      byWorkflow.set(run.name, wf);

      if (duplicateRunIds.has(run.id) && !isHistoryAttempt) {
        addWaste(waste.duplicateTrigger, job, run, cost, `same SHA already ran (${run.event})`);
      }
      if (isHistoryAttempt || job.conclusion === 'failure' || job.conclusion === 'timed_out') {
        addWaste(waste.rerunAndFailure, job, run, cost,
          isHistoryAttempt ? 'superseded attempt' : `conclusion=${job.conclusion}`);
      }
      if (job.conclusion === 'cancelled') {
        addWaste(waste.cancelled, job, run, cost, 'cancelled after consuming minutes');
      }
      if (jobMinutes(job) > longJobMinutes) {
        addWaste(waste.longJobs, job, run, cost, `${Math.round(jobMinutes(job))} min job`);
      }
      // Rounding tax: sub-minute jobs still bill a full minute. Only the
      // rounded-up fraction counts as waste, priced pro-rata.
      const mins = jobMinutes(job);
      if (mins > 0 && mins < 1 && cost.price != null) {
        const tax = { billed: 1 - mins, cost: (1 - mins) * cost.price };
        waste.matrixRounding.jobs += 1;
        waste.matrixRounding.billedMinutes += tax.billed;
        waste.matrixRounding.costUsd += tax.cost;
        if (waste.matrixRounding.examples.length < 5) {
          waste.matrixRounding.examples.push({ runId: run.id, workflow: run.name, job: job.name, billedMinutes: 1, costUsd: round2(tax.cost), note: `${Math.round(mins * 60)}s job billed as 1 min` });
        }
      }
    }
  };

  for (const run of runs) {
    const wf = byWorkflow.get(run.name) || { workflow: run.name, runs: 0, billedMinutes: 0, costUsd: 0 };
    wf.runs += 1;
    byWorkflow.set(run.name, wf);
    if (run.attemptJobs) {
      for (const [attempt, jobs] of Object.entries(run.attemptJobs)) {
        processJobs(run, jobs, Number(attempt) < (run.run_attempt || 1));
      }
    } else {
      processJobs(run, run.jobs, false);
    }
  }

  durations.sort((a, b) => a - b);
  const p90 = durations.length ? durations[Math.min(durations.length - 1, Math.floor(durations.length * 0.9))] : 0;

  for (const bucket of Object.values(waste)) {
    bucket.billedMinutes = round2(bucket.billedMinutes);
    bucket.costUsd = round2(bucket.costUsd);
  }
  const wasteCostUsd = round2(Object.values(waste).reduce((s, b) => s + b.costUsd, 0));
  totals.grossCostUsd = round2(totals.grossCostUsd);

  return {
    totals,
    waste,
    wasteCostUsd,
    p90JobMinutes: round2(p90),
    topWorkflows: [...byWorkflow.values()]
      .map((w) => ({ ...w, costUsd: round2(w.costUsd) }))
      .sort((a, b) => b.costUsd - a.costUsd)
      .slice(0, 5),
  };
}

function renderSummary(report, meta) {
  // Cost semantics: public repos on standard runners are free, so dollar
  // figures there are an equivalent value at standard rates, NOT cash
  // spent or cash savable. Private repos consume plan allowance first;
  // figures are gross cost / allowance consumption. Self-hosted and
  // larger runners are unpriced, never guessed.
  const visibility = meta.visibility || 'unknown';
  const costLabel = visibility === 'public'
    ? 'Equivalent value at standard rates (not cash: public-repo standard runners are free)'
    : visibility === 'private'
      ? 'Gross cost estimate (allowance consumed first; cash only beyond allowance)'
      : 'Gross cost estimate (visibility unknown; public standard runners are free)';
  const wasteLabel = visibility === 'public'
    ? 'Waste equivalent value (5 categories, not cash)'
    : 'Waste cost estimate (5 categories)';
  const lines = [];
  lines.push('## Actions Minutes Waste Audit');
  lines.push('');
  lines.push(`Window: last ${meta.days} days · Runs scanned: ${report.totals.runs} · Jobs: ${report.totals.jobs} · Repository visibility: ${visibility}`);
  lines.push('');
  lines.push('| Metric | Value |');
  lines.push('|---|---|');
  lines.push(`| Billed minutes (ceil per job) | ${report.totals.billedMinutes} |`);
  lines.push(`| ${costLabel} | $${report.totals.grossCostUsd.toFixed(2)} |`);
  lines.push(`| ${wasteLabel} | $${report.wasteCostUsd.toFixed(2)} |`);
  lines.push(`| p90 job duration | ${report.p90JobMinutes} min |`);
  if (report.totals.unpricedJobs) lines.push(`| Unpriced jobs (larger/self-hosted) | ${report.totals.unpricedJobs} |`);
  lines.push('');
  lines.push('### Waste by category');
  lines.push('');
  lines.push('| Category | Jobs | Billed min | Est. cost | Typical fix |');
  lines.push('|---|---:|---:|---:|---|');
  const rows = [
    ['Duplicate trigger (same SHA)', report.waste.duplicateTrigger, 'Avoid push+PR double triggers; paths/branches filters'],
    ['Reruns & failures', report.waste.rerunAndFailure, 'Fix flaky jobs; fail fast; cache dependencies'],
    ['Cancelled after consuming', report.waste.cancelled, 'Add concurrency cancel-in-progress for PRs'],
    ['Long jobs (>30 min)', report.waste.longJobs, 'Split jobs, cache, set timeout-minutes'],
    ['Sub-minute rounding tax (billed min = rounded-up fraction)', report.waste.matrixRounding, 'Merge tiny matrix jobs; each bills a full minute'],
  ];
  for (const [name, b, fix] of rows) {
    lines.push(`| ${name} | ${b.jobs} | ${b.billedMinutes} | $${b.costUsd.toFixed(2)} | ${fix} |`);
  }
  lines.push('');
  lines.push('### Top workflows by gross cost');
  lines.push('');
  lines.push('| Workflow | Runs | Billed min | Est. cost |');
  lines.push('|---|---:|---:|---:|');
  for (const w of report.topWorkflows) {
    lines.push(`| ${w.workflow} | ${w.runs} | ${w.billedMinutes} | $${w.costUsd.toFixed(2)} |`);
  }
  lines.push('');
  lines.push('> Amounts are estimates: billed minutes = ceil(job duration) x standard runner unit price (Linux $0.006, Windows $0.010, macOS $0.062 per min, GitHub pricing 2026-12). Public repos on standard runners are free — dollar figures there are an equivalent value for efficiency comparison, not cash spent or cash savable. Private repos consume plan allowance first, so waste inside your allowance costs $0 cash and only eats quota. Larger and self-hosted runners are unpriced rather than guessed. Read-only: no workflow was modified, no secrets accessed.');
  return lines.join('\n');
}

module.exports = { audit, renderSummary, priceForLabels, billedMinutes, jobMinutes, PRICE_TABLE };
