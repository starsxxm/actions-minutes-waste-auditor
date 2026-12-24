# Actions Minutes Waste Auditor

Read-only GitHub Action that audits your repository's recent GitHub Actions runs and shows where billed minutes actually went — duplicate triggers, reruns and failures, cancelled jobs, long jobs, and the sub-minute rounding tax — each priced in estimated USD in the job summary, plus a machine-readable JSON report.

GitHub's own usage metrics show minutes by workflow but do not price them or attribute waste. This fills that gap, inside your repo, with no backend and no data leaving GitHub.

## Usage

Save the workflow below as `.github/workflows/actions-waste-audit.yml` in the repository you want to audit, then commit and push it. After that, either open the repository's **Actions** tab, select **Actions waste audit**, and click **Run workflow** to run it immediately, or wait for the weekly schedule (scheduled workflows run from the default branch).

A ready-to-copy version is in [`examples/audit-workflow.yml`](examples/audit-workflow.yml), and [`examples/sample-report.json`](examples/sample-report.json) shows the shape of the JSON report.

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
      - uses: actions/upload-artifact@v4
        with:
          name: actions-waste-report
          path: actions-waste-report.json
```

The report appears in the job summary, and the `actions/upload-artifact` step above keeps `actions-waste-report.json` (the default `output-json` path) as a downloadable artifact on the run. If you change `output-json`, update the artifact `path` to match.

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
| `repo` | `${{ github.repository }}` | Repository to audit, as `owner/name`. Defaults to the repository the workflow runs in; set it to audit a different repository (see the token note below) |
| `token` | `${{ github.token }}` | Token with actions read permission on the audited repository |
| `days` | `30` | Audit window |
| `max-runs` | `300` | Maximum runs to scan (1 jobs request per run; GITHUB_TOKEN allows 1,000 req/hour/repo) |
| `output-json` | `actions-waste-report.json` | JSON report path |
| `fail-on-waste-usd` | `0` | Fail the step if estimated waste exceeds this (0 = never) |
| `price-table` | | JSON override of unit prices by SKU |

Outputs: `billed-minutes`, `gross-cost-usd`, `waste-cost-usd`, `report-json-path`.

**Auditing another repository:** the default `GITHUB_TOKEN` only has access to the repository the workflow runs in, which is all you need for the normal same-repo setup. To audit a different repository via the `repo` input, create a fine-grained personal access token with **Actions: read** permission on that target repository, store it as a repository secret (for example `AUDIT_TOKEN`), and pass it through the `token` input:

```yaml
      - uses: starsxxm/actions-minutes-waste-auditor@v1
        with:
          repo: other-owner/other-repo
          token: ${{ secrets.AUDIT_TOKEN }}
```

## Version pinning

`@v1` is the convenient moving tag and picks up compatible fixes automatically. For production workflows where you want the exact code you reviewed, pin the full commit SHA instead, for example `uses: starsxxm/actions-minutes-waste-auditor@<full-commit-sha>`, and update the SHA deliberately when you choose to upgrade.

## Troubleshooting

- **Permission errors (401/403):** the token cannot read Actions data for the audited repository. For the same repository, make sure the workflow keeps `permissions: actions: read` (and that your repository/organization workflow-permission settings do not override it to none). For a different repository, the default `GITHUB_TOKEN` is not enough — use a fine-grained PAT with Actions: read on the target repository, as described above.
- **Repository not found (404):** GitHub returns 404 both when the repository does not exist and when the token cannot see it. Check the `repo` value is exactly `owner/name`, and for a private repository in another account or organization, that the PAT was granted access to that repository.
- **API rate limiting (403/429, "rate limited"):** each scanned run costs roughly one jobs request (more for rerun attempts). The default `GITHUB_TOKEN` allows 1,000 requests/hour/repository, so lower `max-runs` (for example to `100`) or narrow `days` if you hit the limit, and avoid running several audits against the same repository at once.
- **Configuration errors:** `repo` must be `owner/name`; `days`, `max-runs`, and `fail-on-waste-usd` must be numbers; `price-table`, if set, must be valid JSON. An invalid `price-table` fails the step with a JSON parse error — remove it to fall back to the built-in prices.

## CLI

You can also run the auditor locally. Clone this repository and use Node.js 20 (the action runtime; `package.json` requires Node >= 18). There are no dependencies to install.

```bash
git clone https://github.com/starsxxm/actions-minutes-waste-auditor.git
cd actions-minutes-waste-auditor
GITHUB_TOKEN=... node src/index.js --repo owner/name --days 30 --max-runs 300
```

The token is read from the `GITHUB_TOKEN` environment variable. It is optional for public repositories, but unauthenticated requests are limited to 60/hour, so keep `--max-runs` small without a token; a private repository needs a token with Actions: read on that repository. Optional flags mirror the action inputs: `--output-json <path>`, `--fail-on-waste-usd <amount>`, and `--price-table '<json>'`. The summary prints to stdout and the JSON report is written to `actions-waste-report.json` unless `--output-json` says otherwise.

## Is there a paid version?

No. This is a free, open-source action, and it is not currently an open paid product or service — there is nothing to buy and no payment to make. If the report is useful, or if a category looks wrong for your repository, open an issue with your report summary (no secrets, no private code) and that feedback will shape what gets built next.

## License

MIT
