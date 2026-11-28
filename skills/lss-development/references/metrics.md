# lss-development metrics

Every figure the report prints, how it is computed, and its limits. The script (`scripts/lss.mjs`) is the
authority; this file describes it. Each figure is a named proxy: it is reported with what it cannot see.

## Contents

- Which sessions and entries are read
- Time and tokens
- Phases
- The safeguard table
- Check results and outcomes
- Work items and pushes
- Follow-up fixes (the escaped-defect proxy)
- CI (optional)
- Rates and comparisons
- Experiments
- Privacy contract
- Coverage lines

## Which sessions and entries are read

- Transcript folders under `~/.claude/projects` whose names encode the project folder or one of its ancestors
  (every non-alphanumeric character of the path becomes `-`), so a session started in a parent folder counts.
  Subagent files (`<folder>/<parent session>/subagents/agent-*.jsonl`) join their parent session.
  `--transcripts <dir>` replaces the default.
- An entry counts when its working folder is inside the project (paths compared by component, case-insensitively
  on Windows). An entry with no folder takes the last one seen in its file; one that cannot be placed is counted
  as unplaced.
- Files over 200 MB and lines over 5 MB are skipped and counted. Malformed lines and duplicate files are counted.
- Raw text (prompts, replies, commands, output) is read in memory only and never written anywhere.

## Time and tokens

- **Tool time:** a call's `tool_use` timestamp to its `tool_result`, capped at 30 min (counted as capped). No
  result or a negative span: unknown, counted.
- **Model time:** the previous entry to an assistant message, capped at 10 min, split evenly across that message's
  tool calls. A message with no tool call is `talk`.
- **Background calls** end at their task notification; their time is placed in `wait`.
- **Active time** = model + tool time summed, `owner` excluded. **Wall time** merges overlapping intervals per
  session (subagents run in parallel, so wall time can be less than active time).
- **Tokens:** each assistant message once (input + cache creation + output; cache reads shown beside), given to
  the turn that started its tool calls and split between them. They are "tokens of the starting turn", not a
  check's own cost. Codex's own tokens are not visible.

## Phases

The first matching rule wins:

1. A shell call with `run_in_background`, or `Monitor`, `TaskStop`, `ReadNotifications` → `wait`.
2. `EnterPlanMode`, `ExitPlanMode`, `AskUserQuestion` → `owner` (shown, not counted in active time).
3. `Edit`/`Write`/`NotebookEdit` on a plan path (`PLAN*.md`, `*.plan.md`, `docs/plans/`, `docs/dod/`,
   `docs/research/*plan*`) → `plan`; any other path → `build`.
4. Shell (`Bash`, `PowerShell`): split into segments on `&&`, `||`, `;`, `|` and newlines (quotes, heredocs and
   here-strings respected), each normalized (leading `VAR=x`, `timeout N`, `npx`, `python -m`, `git -C`,
   workspace selectors dropped). Then:
   - the highest check or push segment decides: review > test > audit > push > verify;
   - else a `sleep` → `wait`;
   - else any program the table does not know (outside the neutral words `cd`, `echo`, `sed`, `wc`, …) → `other`;
   - else reads only (`ls`, `cat`, `grep`, `git status|log|diff|show`, …) → `recon`.
5. `Agent`/`Task`/`Skill` whose name contains `review`, `verifier`, `critic`, or is `code-review`,
   `security-review`, `codex-review`, `claudex-loop`, `simplify` → `review`; others → `other`.
6. `Read`, `Grep`, `Glob`, `WebFetch`, `WebSearch` → `recon`. Everything else → `other`.

## The safeguard table

Keys are fixed, so no project text becomes a key. `echo`, `printf`, `Write-Host`, `cd` never make a check from
their arguments.

| Key | Matches |
|---|---|
| `test:npm-test` | `npm|pnpm|yarn|bun test`, `t`, `run test*` |
| `test:selftest` | any command with a `--selftest` argument |
| `test:vitest`, `test:jest`, `test:pytest`, `test:go-test`, `test:cargo-test` | the runner by name |
| `test:node-test` | `node --test` |
| `test:claude-plugin-test` | `claude plugin test` |
| `test:playwright` | `playwright test` |
| `audit:lint` | `npm run lint*` |
| `audit:npm-validate` | `npm run validate*` |
| `audit:typecheck` | `npm run typecheck`, `type-check` |
| `audit:local-ci` | `bash|sh scripts/ci*.sh` |
| `audit:repo-check` | `node scripts/checks/*` |
| `audit:claude-plugin-validate` | `claude plugin validate` |
| `audit:eslint`, `audit:tsc`, `audit:gitleaks` | the tool by name |
| `audit:prettier` | `prettier --check` |
| `review:codex` | `codex exec`, `codex review` |
| `review:agent`, `review:skill` | the review agents and skills above |
| `push:git-commit`, `push:git-push`, `push:gh-pr` | `git commit`, `git push`, `gh pr create|merge` |
| `verify:ls-remote`, `verify:gh-run` | `git ls-remote`, `gh run watch|view|list` |
| `recon:read`, `recon:git` | the reads above |

Only `test:*`, `audit:*` and `review:*` are checks: they get cost, outcomes and experiments.

## Check results and outcomes

- **Result of a run**, in order:
  1. Environment (`env`): no exit code with a tool error, exit 126/127, or a failure whose output starts with
     `command not found`, `ENOENT`, `timed out`, `EACCES`, `is not recognized as`, `No such file or directory`,
     `Not inside a trusted directory`.
  2. `review:codex`: the last `VERDICT:APPROVED|REVISE` line (REVISE = fail); no verdict = `unknown`, never a pass.
     Output redirected to a file is read from that file when the transcript reads it later.
  3. A non-zero `Exit code N` prefix = fail.
  4. A `test:*`/`audit:*` run with no prefix: the text heuristic (`N failed` with N > 0, `✘`, `✖`, `FAIL` or
     `not ok` at a line start) decides, counted as heuristic.
- **Compound call:** two or more checks in one call share one result, so it is one run of the row `compound`;
  the exception is a call whose checks are all joined by `&&` and which passed: each check gets a pass.
- **Outcomes**, per check key within one work item:
  - remediated: a failure, then at least one build step, then a pass;
  - flaky: a failure, then a pass with no build step between;
  - unresolved: a failure with no later pass in the item;
  - env, unknown, compound: never remediated;
  - clean: a pass.
- **Cost per remediated** = the key's tool time and starting-turn tokens divided by its remediated count.
- **Codex rounds:** successive `review:codex` runs in one item, numbered in time order; rounds past 6 are summed.
  *Edits after a round* (a proxy for what the round changed) = build steps between it and the next Codex round;
  other checks in between do not end the count.

## Work items and pushes

- A **push** is a `git push` call with exit 0 whose working folder is the project (a `cd` elsewhere, a variable
  path, or a URL or path given as the remote is another repository: left out and counted). Options that take a
  value (`--receive-pack`, `--exec`, `-o`, `--push-option`), `--repo` and `--` are read before the remote and
  refspecs. It is matched to the local reflog's `update by push` entries of
  `refs/remotes/<remote>/<branch>` inside the call's window (start − 5 s to end + 5 s; a background push ends at
  its notification), compatible with the remote and refspec the command names, one entry to one call. An entry in
  two windows, or two updates of one ref in one window, leaves the call unresolved. Fallback: the ref lines in
  the push output.
- Each matched ref update closes the session's open **work item** on that branch; its commits are
  `git rev-list <old>..<new>` (a new branch: approximate, marked). A push of a branch the session did not work on
  makes an item with no effort.
- Steps after the last push form an **open** item (effort only). Unresolved items stay out of every rate.
- An item is **mature** when pushed at least the fix window before the end of the git read.

## Follow-up fixes (the escaped-defect proxy)

History searched: commits reachable from the remote-tracking refs the items pushed and the remote's default
branch, within the fix window after each push.

- **Fix commit** (SZZ method):
  1. its subject matches `\b(fix(es|ed)?|bug|hotfix|regression|broke(n)?)\b` (case-insensitive; subject only);
  2. it touches a file of a candidate item pushed before it within the window; **record files** (`docs/`,
     `.orchestration/`, `CHANGELOG*`, `BACKLOG*`, `HISTORY*`, `*.reviews.md`) and **test files** (`*.test.*`,
     `*.spec.*`, `*.selftest.*`, `tests/`, `__tests__/`, `fixtures/`, lockfiles) never count;
  3. `git blame -w` on the fix's parent, over the lines the fix deletes or changes in those files, names the
     commits that wrote them; each candidate item owning one gets one event. A fix that only adds lines charges
     nobody. Merges, a diff over 3,000 changed lines in one file, and git errors are counted as not blamed.
- **Revert:** a commit within the window whose body says `This reverts commit <sha>` of the item's commits. One
  event per reverted item; never also a fix commit.
- Limits: a fix whose subject does not say so is missed; a generated file every change rewrites can still link
  an unrelated fix; commits from another machine are seen only once pushed.

## CI (optional)

With `--ci` only (the one network read): `gh run list --commit <sha>` per pushed commit, capped at 200 commits.
Runs are grouped by commit and workflow id (shown as `w1, w2, …`); a group whose latest run failed is a CI
failure, an earlier failure then success is CI flaky. Shown on its own line, never merged into the fix rate.
"No runs" never means clean. Without `--ci` the report says `CI: not read`.

## Rates and comparisons

- A rate is printed with its numerator and denominator; under 5 items it is counts only.
- "Ran / did not run" comparisons for a check are printed only when each side has at least 5 mature items, and
  are labelled observational.

## Experiments

Offered only with at least `--min-items` (default 5) mature pushed items. Ids carry their whole specification:
`<kind>:<key>@<start date>`; the start date is the report's run date.

| Kind | Signal | Change | Stop rule |
|---|---|---|---|
| `skip-alt` | a check with ≥ 10 runs, 0 remediated, its tool time ≥ 10 % of active time | skip it on alternate items (even positions after the start date) | the first follow-up event on a mature item since the start where the check did not run |
| `skip-round` | ≥ 10 Codex rounds k ≥ 2 after a round followed by ≤ 1 edit, < 10 % remediated | skip round k in that case | as above |
| `tests-first` | items with no test run have ≥ 20 % follow-up events, both sides ≥ 5 | run tests before every push | after 10 mature items since the start, compare with the items before it |
| `investigate-bg` | foreground shell calls of ≥ 2 min hold ≥ 25 % of active time | investigate running them in the background | after 10 items, compare median item wall time before and after |

- Uncertainty is stated with the rule of three: 0 in n runs means the true rate could be up to about 3/n.
- `report --experiment <id>` evaluates an id against a new scan whose range starts 30 days before the start date:
  treatment and control items, whether the check ran, follow-up events per side, whether the stop rule fired.
  No state file is kept; the id is the state.
- The report never says remove or drop, and never claims a check would have caught something.

## Privacy contract

The ledger and the report hold phases, durations, token counts, built-in tool names (others become `mcp` or
`other`), safeguard keys, counts, ISO times and pseudonyms (`s1…` sessions, `i1…` items, `t1…` transcript files,
`w1…` workflows). No prompt, reply, command, output, commit message, path, branch name, session id or hash.
`--diagnostic` adds session ids, short commit hashes and follow-up hashes to the ledger only, for hand checks,
and says so in its `diagnostic` field. A selftest plants a secret, a prompt, a path, a branch and a commit subject
and checks none appears in the ledger, the report, stdout or stderr.

## Coverage lines

The report ends with what it could not read: transcript files skipped or duplicated; malformed, oversized and
unplaced entries; unknown and capped durations; results from the text heuristic; compound runs; pushes
unresolved, ambiguous, with no result, or of another repository; items unresolved or approximate; history refs
read and pushed branches gone; files ignored for overlap; fix commits blamed and not blamed.
