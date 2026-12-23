'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { audit, renderSummary, billedMinutes, priceForLabels } = require('../src/audit');

const job = (name, mins, conclusion = 'success', labels = ['ubuntu-latest']) => ({
  name, status: 'completed', conclusion, labels,
  started_at: '2026-12-20T00:00:00Z',
  completed_at: new Date(Date.parse('2026-12-20T00:00:00Z') + mins * 60000).toISOString(),
});
const run = (id, event, sha, jobs, extra = {}) => ({
  id, name: 'CI', event, head_branch: 'main', head_sha: sha, run_attempt: 1,
  status: 'completed', conclusion: 'success', created_at: `2026-12-20T0${id}:00:00Z`, jobs, ...extra,
});

test('billed minutes ceil per job', () => {
  assert.strictEqual(billedMinutes(job('a', 0.2)), 1);
  assert.strictEqual(billedMinutes(job('a', 5.01)), 6);
  assert.strictEqual(billedMinutes(job('a', 0)), 0);
});

test('runner pricing by label', () => {
  assert.strictEqual(priceForLabels(['macos-latest']).price, 0.062);
  assert.strictEqual(priceForLabels(['windows-latest']).price, 0.010);
  assert.strictEqual(priceForLabels(['ubuntu-latest']).price, 0.006);
  assert.strictEqual(priceForLabels(['self-hosted']).price, null);
});

test('duplicate SHA across push and pull_request counts later run as waste', () => {
  const r = audit([
    run(1, 'push', 'abc', [job('test', 10)]),
    run(2, 'pull_request', 'abc', [job('test', 10)]),
    run(3, 'push', 'def', [job('test', 10)]),
  ]);
  assert.strictEqual(r.totals.billedMinutes, 30);
  assert.strictEqual(r.waste.duplicateTrigger.jobs, 1);
  assert.strictEqual(r.waste.duplicateTrigger.costUsd, 0.06);
});

test('failure, cancelled, long and sub-minute categories', () => {
  const r = audit([run(1, 'push', 'abc', [
    job('fail', 5, 'failure'),
    job('cancel', 3, 'cancelled'),
    job('long', 45),
    job('tiny', 0.25),
    job('mac', 10, 'success', ['macos-latest']),
  ])]);
  assert.strictEqual(r.waste.rerunAndFailure.jobs, 1);
  assert.strictEqual(r.waste.cancelled.jobs, 1);
  assert.strictEqual(r.waste.longJobs.jobs, 1);
  assert.strictEqual(r.waste.matrixRounding.jobs, 1);
  assert.strictEqual(r.totals.grossCostUsd, Math.round((5 + 3 + 45 + 1) * 0.006 * 100 + 10 * 0.062 * 100) / 100);
});

test('history attempts count as rerun waste, latest does not', () => {
  const r = audit([{
    id: 9, name: 'CI', event: 'push', head_sha: 'xyz', run_attempt: 2,
    created_at: '2026-12-20T01:00:00Z',
    attemptJobs: { 1: [job('test', 8, 'failure')], 2: [job('test', 8)] },
  }]);
  assert.strictEqual(r.totals.billedMinutes, 16);
  // attempt 1 job is both history and failure: counted once in bucket jobs?
  // addWaste called once per job for rerunAndFailure.
  assert.strictEqual(r.waste.rerunAndFailure.jobs, 1);
  assert.strictEqual(r.waste.rerunAndFailure.billedMinutes, 8);
});

test('cost semantics by visibility: public is equivalent value, private is gross', () => {
  const r = audit([run(1, 'push', 'abc', [job('test', 10)])]);
  const pub = renderSummary(r, { days: 30, visibility: 'public' });
  assert.match(pub, /Equivalent value at standard rates \(not cash/);
  assert.match(pub, /not cash spent or cash savable/);
  const priv = renderSummary(r, { days: 30, visibility: 'private' });
  assert.match(priv, /Gross cost estimate \(allowance consumed first/);
  const unk = renderSummary(r, { days: 30, visibility: 'unknown' });
  assert.match(unk, /visibility unknown/);
});

test('unpriced jobs counted, not guessed', () => {
  const r = audit([run(1, 'push', 'abc', [job('self', 20, 'success', ['self-hosted', 'linux'])])]);
  assert.strictEqual(r.totals.unpricedJobs, 1);
  assert.strictEqual(r.totals.grossCostUsd, 0);
  assert.strictEqual(r.totals.billedMinutes, 20);
});
