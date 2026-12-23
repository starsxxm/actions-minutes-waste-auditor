# Actions Minutes Waste Auditor

Read-only GitHub Action that audits your repository's recent GitHub Actions runs and shows where billed minutes actually went — duplicate triggers, reruns and failures, cancelled jobs, long jobs, and the sub-minute rounding tax — each priced in estimated USD in the job summary, plus a machine-readable JSON report.

GitHub's own usage metrics show minutes by workflow but do not price them or attribute waste. This fills that gap, inside your repo, with no backend and no data leaving GitHub.

## Usage

```yaml
name: Actions waste audit
on:
  schedule:
    - cron: '0 6 * * 1'   # weekly
  workflow_dispatch:

permissions:
  actions: read
  contents: read

jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: starsxxm/actions-minutes-waste-auditor@v1
        with:
          days: '30'
          max-runs: '300'
```

The report appears in the job summary. `actions-waste-report.json` is written to the workspace (upload it as an artifact if you want to keep it).

Example summary (real run against a public repo, 50 runs scanned; public-repo figures are equivalent value at standard rates, not cash):

| Metric | Value |
|---|---|
| Billed minutes (ceil per job) | 410 |
| Equivalent value at standard rates (not cash) | $8.04 |
| Waste equivalent value (5 categories) | $4.46 |

| Category | Jobs | Billed min | Est. cost | Typical fix |
|---|---:|---:|---:|---|
| Duplicate trigger (same SHA) | 5 | 12 | $0.20 | Avoid push+PR double triggers |
| Reruns & failures | 85 | 190 | $2.70 | Fix flaky jobs; fail fast; cache |
| Cancelled after consuming | 5 | 10 | $0.19 | concurrency cancel-in-progress |
| Long jobs (>30 min) | 0 | 0 | $0.00 | Split, cache, timeout-minutes |
| Sub-minute rounding tax | 535* | — | $15.93* | Merge tiny matrix jobs |

\* From a larger 238-run scan of the same repo; sub-minute jobs each bill a full minute, so merging tiny matrix jobs was the biggest single lever. Your numbers will differ; private repos see gross cost / allowance consumption instead of equivalent value.

## What it counts

| Category | How it is detected |
|---|---|
| Duplicate trigger | Same workflow + same commit SHA ran more than once (classic push + pull_request double trigger); later runs count as waste |
| Reruns & failures | Jobs from superseded attempts, plus failure / timed_out conclusions |
| Cancelled | Jobs cancelled after already consuming minutes |
| Long jobs | Jobs over 30 minutes |
| Rounding tax | Sub-minute jobs still bill a full minute; the rounded-up fraction is priced |

Billed minutes = `ceil(job duration)` per job, queue time excluded — GitHub's billing model. Amounts use standard runner unit prices (Linux $0.006, Windows $0.010, macOS $0.062 per minute, GitHub pricing 2026-12; override with `price-table`).

## Honest limits

- Amounts are **gross cost / allowance consumption estimates**, not promised cash savings. Public repos on standard runners are free; private repos consume plan allowance first, so waste inside your allowance costs $0 cash and only eats quota.
- Larger and self-hosted runners are reported as unpriced rather than guessed.
- Runs data is retained by GitHub for about 90 days by default; older waste is invisible.
- Read-only: `actions: read` (+ `contents: read`). It never modifies workflows, never cancels runs, never touches secrets, and sends nothing to any third party.

## Inputs

| Input | Default | Description |
|---|---|---|
| `token` | `${{ github.token }}` | Token with actions read permission |
| `days` | `30` | Audit window |
| `max-runs` | `300` | Maximum runs to scan (1 jobs request per run; GITHUB_TOKEN allows 1,000 req/hour/repo) |
| `output-json` | `actions-waste-report.json` | JSON report path |
| `fail-on-waste-usd` | `0` | Fail the step if estimated waste exceeds this (0 = never) |
| `price-table` | | JSON override of unit prices by SKU |

Outputs: `billed-minutes`, `gross-cost-usd`, `waste-cost-usd`, `report-json-path`.

## CLI

```bash
GITHUB_TOKEN=... node src/index.js --repo owner/name --days 30 --max-runs 300
```

## Need the fix, not just the audit?

The free audit shows the waste and the typical fix for each category. If your report shows serious monthly waste and you want a ready-to-merge fix pack — workflow YAML diffs, a 30-day historical replay estimating the saving before you merge, and a 14/30-day re-audit to verify — that is a paid one-off service. Open an issue with your report summary (no secrets, no private code) and we will quote honestly; if the numbers do not justify the fee, we will say so.

## License

MIT
