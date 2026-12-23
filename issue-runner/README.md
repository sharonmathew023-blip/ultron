# ULTRON local GitHub Issues reader

This Windows PowerShell 5.1 runner polls only `sharonmathew023-blip/ultron` for
open issues with the exact `codex-task` label. It accepts an issue only when the
GitHub API response reports `author.login` as `sharonmathew023-blip`. The issue
body is task data; it is passed to Codex over stdin and is never used as shell or
PowerShell syntax.

## Repository inventory

Before Codex starts, `RepositoryInventory.ps1` generates bounded JSON from the
detached worktree. It includes top-level names, a bounded tree, extension
counts, test paths, likely entry points, and README/CI test-reference line
locations. It never includes file contents. It skips inaccessible files,
reparse points (including symbolic links and junctions), generated/dependency
directories, environment and credential-like names, and common binary types.
Traversal is limited to depth 5 and 2,000 files; JSON output is capped at 64
KiB during generation. The inventory is labelled trusted repository context in
the prompt, separately from the explicitly untrusted issue JSON. The existing
read-only sandbox and disabled network setting remain in force.

## Run one polling cycle

From the ULTRON repository in Windows PowerShell:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\issue-runner\Invoke-UltronIssueRunner.ps1
```

To keep polling, explicitly opt in:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\issue-runner\Invoke-UltronIssueRunner.ps1 -Watch -PollSeconds 60
```

## Explicitly retry a pre-execution failure

An operator may authorize one retry for a specific issue by number:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\issue-runner\Invoke-UltronIssueRunner.ps1 -RetryIssueNumber 123
```

This is a separate, one-issue operation, not a polling mode. It fetches that
issue again from the pinned repository and checks the API author, open state,
exact repository, and `codex-task` label. It proceeds only when persistent state
and the saved original report both show `pre-execution-failed`, with
`executionStarted` false. A failure after the runner records the Codex launch
boundary is not eligible, even if Codex returns a nonzero exit status. The
retry count is persisted before preparation begins, so interruption or another
failure cannot authorize a second retry. The original report is retained
unchanged as `issue-N-report.json`; retry output is saved separately as
`issue-N-retry-1-report.json`. Normal polling continues to treat the issue as a
duplicate and never retries it automatically.

The runner derives the installed executable paths from `%ProgramFiles%\GitHub CLI\gh.exe`
and the current Windows user’s `%APPDATA%\npm\codex.cmd`. Both are invoked by their
full paths; no PATH changes or package installation are needed. GitHub CLI must
already be authenticated as `sharonmathew023-blip`, and Codex CLI must already be
logged in. The runner checks that the local Git origin and the GitHub API both
identify the exact allowed repository before polling.

## Read-only task boundary

- Codex runs non-interactively with the installed CLI's root options
  `--sandbox read-only` and `--ask-for-approval never` **before** `exec`. The
  exec call also sets `approval_policy="never"` explicitly, ignores user config,
  and is ephemeral. This avoids inheriting a saved human-approval reviewer,
  which would make non-interactive read commands fail. The CLI's read-only
  sandbox denies writes; sandbox network access is explicitly disabled.
- Each task uses a detached worktree at the source checkout's committed `HEAD`.
  **All uncommitted source-checkout changes are excluded from Codex's view and
  remain untouched.** The worktree is retained under `%LOCALAPPDATA%` for review.
- Issue text is serialized as JSON in the prompt and sent through stdin. It is
  never interpolated into a command line, passed to PowerShell for evaluation,
  or used to choose a command. Codex is instructed to return analysis only.
- The runner does not ask Codex to run tests. The read-only boundary also
  forbids file edits, commits, pushes, deployments, dependency installation,
  GitHub operations, and device actions. It removes GitHub-token and Android/ADB
  environment variables from the Codex child and gives it an empty
  `GH_CONFIG_DIR`.
- The runner itself uses GitHub CLI only to list allowed issues and post report
  comments. The local GitHub credential is not passed to Codex.

Issue content remains untrusted even when the API author is allowlisted. The
author check is based solely on the API's `author.login`, never on text in the
title or body.

## Persistent state and failure handling

Claims, complete reports, and state live outside the checkout under
`%LOCALAPPDATA%\ULTRON\issue-runner`; detached worktrees live under
`%LOCALAPPDATA%\ULTRON\issue-worktrees`. An exclusive lock prevents overlapping
pollers. A claim is written atomically before worktree creation or Codex launch.
An existing claim is never executed again:

- Completed issues are skipped.
- If execution was interrupted before a complete report was saved, the next
  cycle reports the interruption without restarting Codex.
- If a GitHub comment fails, the complete local report remains in state and the
  next cycle retries only the comment. Stable markers prevent duplicate comment
  parts if GitHub accepted a comment but the response was lost.
- Reports larger than one comment are split into numbered comments. The complete
  output and Codex exit status remain in the local report regardless.
- Preparation failures before the Codex launch boundary are recorded distinctly
  from Codex execution failures. Nonzero exits and interrupted launches are
  never retried automatically; only the explicit command above can authorize a
  single retry when the saved state proves Codex was not invoked.

This mode is intentionally for read-only analysis. Implementation requests are
reported as unsupported by the current runner; Codex is not given write access.

## Structured issue analysis

Codex is asked to return exactly one JSON object: Markdown fences, surrounding
explanation, and multiple objects are rejected. The report contains `summary`,
`relevantModules`, `dependencies`, `likelyAffectedFiles`, `relevantTests`,
`securityRisks`, `compatibilityRisks`, `implementationPlan`, and `claims`. Each
claim supplies a statement, basis, proposed kind (`fact`, `inference`, or
`unverified`), and up to five evidence citations with a worktree-relative path
and positive line range; an optional symbol can name a function, class, or
module identifier to check in those lines. The plan has 1–10 sequentially
numbered steps with non-empty descriptions. The runner bounds report size,
strings, list lengths, plan steps, and citations before verification.

Codex's proposed claim kind is not trusted as a verification result. The runner
resolves every citation inside the detached worktree, rejects path traversal
and reparse points, reads cited files, checks positive ordered in-range line
ranges, and checks optional symbols in the cited text. It independently checks
recommended test paths. Valid evidence-backed facts appear under
`verifiedFacts`; explicitly marked inferences remain under
`reasonableInferences`; unsupported facts, affected-file paths, and missing test
paths appear under `unsupportedClaims`, `unsupportedAffectedFiles`, and
`unsupportedRecommendedTests`. Existing affected paths and tests appear under
`verifiedAffectedFiles` and `verifiedRecommendedTests`. No inference is promoted
to a fact. Evidence output contains paths and line numbers, not source contents.

Confidence is assigned deterministically: **high** requires at least two
verified facts and no unsupported claims, affected paths, or test paths; **medium** requires at
least one verified fact and no unsupported claims, affected paths, or test paths; **low** applies
otherwise. The report includes the reason for its level. The issue JSON remains
untrusted and separate from trusted inventory and evidence instructions.

The Codex process result is tracked separately from analysis validation. A
zero process exit with invalid or incomplete JSON is recorded as
`analysis-failed`; it does not count as a successful report. Since Codex has
already been launched, that task remains protected by the existing duplicate
claim and cannot use the pre-execution retry. Only failures proven to happen
before Codex execution remain eligible for the existing explicit retry.

## Local autopilot

From the repository root, run:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\ultron-autopilot.ps1 -Mode Full
```

Use `-InspectOnly` to preview the next phase prompt without launching Codex.
`-MaxRetries` accepts 0–5 and defaults to one retry. Phase plans and fixed test allowlist IDs live in
`docs/ultron-autopilot-phases.json`; the controller selects the earliest phase
whose independent completion checks are missing.

Autopilot state, reports, worktrees, and lock live under
`%LOCALAPPDATA%\ULTRON\autopilot`. Every attempt starts in a new detached
worktree based on the last successful checkpoint. Codex uses the restricted
`workspace-write` sandbox for that worktree only, approval prompts disabled,
network disabled, an empty GitHub CLI config, and credential-like environment
variables removed. Only fixed allowlisted PowerShell and JavaScript test suites
can run. Before checkpointing, the controller checks phase evidence, tests,
changed paths, reparse points, likely credential values, destructive commands,
and `git diff --check`. It creates a local commit and unique annotated tag only
after all checks pass; it never pushes or deploys. Failed attempts remain on
disk for inspection and retries start from the last checkpoint. A security or
evidence failure stops the run.

This is an early local automation controller. Its static completion markers and
diff scans are conservative safeguards, not a proof that generated code is
correct or that every destructive behavior can be recognized. Windows sandbox
behavior and Codex CLI availability depend on the installed host. Review each
local checkpoint before integrating it into the source checkout.
