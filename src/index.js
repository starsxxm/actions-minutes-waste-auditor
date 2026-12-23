'use strict';
/**
 * Actions Minutes Waste Auditor — read-only GitHub Action / CLI.
 * Zero dependencies: native fetch, env-based inputs (Actions INPUT_*),
 * GITHUB_STEP_SUMMARY + GITHUB_OUTPUT when running in Actions.
 *
 * CLI: node src/index.js --repo owner/name [--days 30] [--max-runs 100]
 *      GITHUB_TOKEN env optional (public repos work unauthenticated,
 *      60 req/hour — keep max-runs small without a token).
 */
const fs = require('fs');
const { audit, renderSummary } = require('./audit');

function input(name, fallback) {
  const v = process.env[`INPUT_${name.replace(/-/g, '_').toUpperCase()}`];
  return v !== undefined && v !== '' ? v : fallback;
}

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) { args[argv[i].slice(2)] = argv[i + 1]; i += 1; }
  }
  return args;
}

async function gh(path, token) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'actions-minutes-waste-auditor' };
  if (token) headers.Authorization = `Bearer ${token}`;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const res = await fetch(`https://api.github.com${path}`, { headers });
    if (res.status === 403 || res.status === 429) {
      const wait = Math.min(60, Number(res.headers.get('retry-after') || 5 * (attempt + 1)));
      await new Promise((r) => setTimeout(r, wait * 1000));
      continue;
    }
    if (!res.ok) {
      const body = (await res.text()).slice(0, 200);
      if (res.status === 404) {
        throw new Error(`GitHub API 404 on ${path}. The repository was not found or the token cannot see it. For a private repository in another account/org, pass a fine-grained token with actions:read on that repository via the token input. (${body})`);
      }
      if (res.status === 401 || res.status === 403) {
        throw new Error(`GitHub API ${res.status} on ${path}. Check the token has actions:read permission on this repository. (${body})`);
      }
      throw new Error(`GitHub API ${res.status} on ${path}: ${body}`);
    }
    return res.json();
  }
  throw new Error(`GitHub API rate limited on ${path}`);
}

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const i = next; next += 1;
      out[i] = await fn(items[i]);
    }
  }));
  return out;
}

async function main() {
  const args = parseArgs(process.argv);
  const repo = args.repo || input('repo', '') || process.env.GITHUB_REPOSITORY;
  if (!repo || !repo.includes('/')) throw new Error('repo required: --repo owner/name or GITHUB_REPOSITORY');
  const days = Number(args.days || input('days', '30'));
  const maxRuns = Number(args['max-runs'] || input('max-runs', '300'));
  const token = process.env.GITHUB_TOKEN || input('token', '');
  const outputJson = args['output-json'] || input('output-json', 'actions-waste-report.json');
  const failOnWasteUsd = Number(args['fail-on-waste-usd'] || input('fail-on-waste-usd', '0'));
  let priceTable = null;
  const priceRaw = args['price-table'] || input('price-table', '');
  if (priceRaw) priceTable = JSON.parse(priceRaw);

  let visibility = 'unknown';
  try {
    const repoInfo = await gh(`/repos/${repo}`, token);
    visibility = repoInfo.private ? 'private' : 'public';
  } catch { /* runs fetch below will surface any real access problem */ }

  const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
  const runs = [];
  for (let page = 1; runs.length < maxRuns; page += 1) {
    const data = await gh(`/repos/${repo}/actions/runs?per_page=100&page=${page}&created=>=${since}`, token);
    const batch = data.workflow_runs || [];
    if (!batch.length) break;
    runs.push(...batch);
    if (batch.length < 100) break;
  }
  const scanned = runs.slice(0, maxRuns);

  await pool(scanned, 5, async (run) => {
    if ((run.run_attempt || 1) > 1) {
      run.attemptJobs = {};
      for (let a = 1; a <= run.run_attempt; a += 1) {
        const d = await gh(`/repos/${repo}/actions/runs/${run.id}/attempts/${a}/jobs?per_page=100`, token);
        run.attemptJobs[a] = d.jobs || [];
      }
    } else {
      const d = await gh(`/repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`, token);
      run.jobs = d.jobs || [];
    }
  });

  const report = audit(scanned, { priceTable });
  const meta = { repo, days, maxRuns, visibility, generatedAt: new Date().toISOString(), priceTableVersion: '2026-12' };
  fs.writeFileSync(outputJson, JSON.stringify({ meta, ...report }, null, 2));
  const summary = renderSummary(report, meta);
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT,
      `billed-minutes=${report.totals.billedMinutes}\ngross-cost-usd=${report.totals.grossCostUsd}\nwaste-cost-usd=${report.wasteCostUsd}\nreport-json-path=${outputJson}\n`);
  }
  if (failOnWasteUsd > 0 && report.wasteCostUsd > failOnWasteUsd) {
    console.error(`Waste $${report.wasteCostUsd} exceeds threshold $${failOnWasteUsd}`);
    process.exit(1);
  }
}

if (require.main === module) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
module.exports = { main };
