---
name: ci-cd-and-automation
description: Explains videodeck's CI checks, the shift-left local gate and the failure feedback loop for any change to build or pipeline config. Use when modifying CI workflows, Docker files or the verification scripts.
user-invocable: true
---

# CI/CD and Automation

> Adapted from [addyosmani/agent-skills](https://github.com/addyosmani/agent-skills) (MIT), rewritten for videodeck conventions.

## Overview

Shift left: everything CI checks runs locally first, so CI is the last
confirmation, not the first discovery. The pipeline in
`.github/workflows/ci.yml` mirrors the `AGENTS.md` gate one-liner, plus
the supply-chain and security jobs.

## The checks

| Check | What it proves |
| --- | --- |
| Format check | biome format has nothing to fix |
| Lint | biome check, hardcoded-Polish scan, test hygiene scan, tsconfig strictness pin, ESLint, scripts typecheck and tests, knip, dependency-cruiser, humanizer prose gate |
| Typecheck | strict TS in server, client and extension (integration config included) |
| Unit tests (server) | vitest, deep server integration included |
| Unit tests (client) | vitest, the full client unit suite |
| Unit tests (chrome-extension) | vitest |
| Client integration | real `<App />` against the real backend in-process |
| Server integration | the yt-dlp version the server image pins accepts the argument lists the download queue builds (checked offline); the server's Elasticsearch code works against a real cluster |
| Coverage ratchet | coverage never falls below the committed floor |
| Playwright E2E | the thin mocked-API browser layer |
| Playwright E2E (production bundle) | the same end-to-end suite against the production build, served by `vite preview` |
| Build | production bundles build |
| Docker images | the server and client images build, start and pass a smoke test: a few real requests against each running container |
| pnpm audit (moderate+) | dependency vulnerabilities |
| CI ok | every job above passed, or skipped for a documentation-only change |
| dependency-review, Analyze (javascript-typescript) | supply chain and static security: dependency-review fails a PR that adds a dependency with a moderate or worse advisory, and Analyze is the CodeQL scan; the ruleset requires both by name |
| OSV Scanner | known vulnerabilities in the lockfiles: weekly and on main, and on a PR that changes `pnpm-lock.yaml`, where it reports new findings without blocking |

How these checks decide whether a pull request can merge:

```mermaid
flowchart TD
  pr["Pull request"] --> changes{"changes job: anything besides documentation?"}
  pr --> always["lint and the unit-test matrix, on every pull request"]
  changes -->|yes| heavy["format, audit, typecheck, both integration suites, coverage, build, Docker images, both Playwright jobs"]
  changes -->|"no, documentation only"| skipped["those jobs are skipped"]
  always --> ciok{"ci-ok: every job passed, or skipped for documentation only?"}
  heavy --> ciok
  skipped --> ciok
  ciok -->|yes| passed["CI ok passes"]
  ciok -->|"no, or the changes job failed"| blocked["CI ok fails, and the pull request cannot merge"]
  passed --> canmerge["the pull request can merge once dependency-review and CodeQL pass too"]
```

## The local gate

Run the full one-liner from `AGENTS.md` before pushing. Run it in order;
a red step is a stop (see `debugging-and-error-recovery`), not a queue for
later.

## Failure feedback

When CI fails, read the failing job log before re-running anything. The
job name says which layer broke. Fix locally with the matching command,
then push again. Do not "retry" a job to make it green; retries are for
infrastructure flakiness, and a flaky infra failure is itself a finding.

## Changing the pipeline

- A new check must have a local command equivalent; CI-only checks drift
  and surprise contributors.
- Keep job and matrix names stable: `gh pr checks` output references them,
  and so does every check that the GitHub ruleset on `main` (the rules a
  pull request must meet before it can merge) still requires by name.
- A new job goes into the `needs` list of `ci-ok`. That job, shown as
  `CI ok`, is the one check of ci.yml that the ruleset requires. It passes
  only when every job in its list passed or was skipped for a
  documentation-only change, so it blocks a merge whenever any ci.yml job
  fails. A job left out of the list could fail without blocking the merge,
  so `scripts/check-ci-gate.test.mjs` fails until the job is listed. `needs`
  cannot point at jobs in other workflows, so the ruleset still requires the
  dependency-review and CodeQL checks by their own names.
- Workflow changes are code: review them like code (`code-review-and-quality`),
  and watch `actions/` dependency bumps through Dependabot PRs.
- A documentation-only pull request runs `lint` and the unit-test matrix, and
  skips the rest. That skip lives inside the workflow, in the `changes` job,
  never in a `paths-ignore` on the trigger: a trigger that never fires leaves
  the required checks pending, so the pull request could not merge at all.
  `ci-ok` accepts those skips only when the `changes` job found nothing but
  documentation in the diff. When the `changes` job itself fails, every job
  that needs it is skipped as well, and `ci-ok` then fails. `lint` runs on
  every pull request because it carries the prose check
  (`pnpm run humanizer:gate`). The unit-test matrix runs too: a skipped
  matrix job reports its raw name, `Unit tests (${{ matrix.package }})`,
  instead of its three real names, which the ruleset on `main` required
  until `CI ok` replaced them.

## Rationalizations

| Rationalization | Reality |
| --- | --- |
| "CI will catch it" | The local gate is minutes; a CI round trip plus review is hours. |
| "That job is flaky, retry it" | A flaky job is a test bug, not a button. |
| "This check is too strict" | The ratchet only moves when a decision moves it, not when a PR wants it moved. |

## Red Flags

- Skipping the local gate because "CI runs anyway"
- Retrying a red job without a code change
- Editing a workflow without running its local equivalent

## Verification

- [ ] The local one-liner is green before push
- [ ] Any workflow change has a local command equivalent documented
- [ ] CI failures were fixed in code, not retried away
