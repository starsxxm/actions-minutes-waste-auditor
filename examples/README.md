# Example output (sample)

This is **sample output** from a real audit run against a public repository
(octokit/rest.js, 50 runs scanned, 2026-12-24), shown so you can see the
format before installing. It is not a customer case study. Public-repo
figures are equivalent value at standard rates, not cash spent or savable.

## Workflow

See [audit-workflow.yml](audit-workflow.yml) — copy it into
`.github/workflows/` in your repository.

## Sample summary

Window: last 30 days · Runs scanned: 50 · Jobs: 250 · Repository visibility: public

| Metric | Value |
|---|---|
| Billed minutes (ceil per job) | 410 |
| Equivalent value at standard rates (not cash) | $8.04 |
| Waste equivalent value (5 categories, not cash) | $4.46 |
| p90 job duration | 3 min |

In a larger 238-run scan of the same repo, sub-minute matrix jobs were the
largest waste category: 535 jobs each billed a full minute. Merging tiny
matrix jobs, adding `concurrency: cancel-in-progress` to PR workflows, and
avoiding push+PR double triggers are the usual fixes, in that order.

## Sample JSON

See [sample-report.json](sample-report.json) for the machine-readable shape
(values trimmed for readability).

## What cannot be priced

Larger and self-hosted runners are reported as unpriced rather than
guessed. Private-repo figures are gross cost / allowance consumption;
waste inside your plan allowance costs $0 cash and only eats quota.
