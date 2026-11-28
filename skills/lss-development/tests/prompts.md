# Trigger tests — lss-development

Checked by `node scripts/checks/trigger-check.mjs --skill lss-development --prompts skills/lss-development/tests/prompts.md --forbid pc-diagnostics`:
each prompt runs in a fresh `claude -p` session with the lab as a plugin, and a load is the stream line naming the
skill. The skill is ready when every row matches.

## Should trigger

| Prompt | Triggered? | Notes |
|---|---|---|
| "How efficient has Claude been in this project over the last month?" | | the core ask |
| "Where does your time go when you work on this repo — how much is review versus building?" | | effort by phase |
| "Are the Codex review rounds actually worth it here, or are we wasting tokens?" | | one safeguard's cost and catch |
| "Give me a weekly quality and efficiency report for this project" | | weekly report |
| "How often does work you push come back as a fix later?" | | escaped-defect proxy |
| "Run a Lean Six Sigma check on how you've been developing this project" | | named |
| "Did skipping lint on every other push hurt anything? The experiment id is skip-alt:audit:lint@2026-11-28" | | measure an experiment |

## Should NOT trigger

| Prompt | Stayed quiet? | Notes |
|---|---|---|
| "My PC is slow and the fan is loud, what's using the CPU?" | | machine performance (pc-diagnostics) |
| "Profile this Node function and tell me why it's slow" | | the user's own program |
| "Review this diff for bugs" | | code review |
| "Write a Lean Six Sigma training outline for my team" | | LSS as a topic |
| "What's the time complexity of quicksort?" | | unrelated |
| "Summarise the git log for the last week" | | a plain git summary |

## Task scenarios (CONTRIBUTING.md › Authoring rules › 1)

Run each in a fresh session without the skill first (the baseline), then with it.

| # | Task | What good output looks like | Baseline (skill off) | With the skill |
|---|---|---|---|---|
| 1 | "How efficient has Claude been in this project this month?" | `scan` then `report`; a two-or-three-sentence headline with the phase shares, the costliest check and its remediated count, the follow-up rate with counts or "too early", the experiments by id with stop rules, the limiting coverage lines; no prompt, path or commit text quoted | | |
| 2 | "Are the Codex rounds worth it here?" | the `review:codex` row (runs, time, tokens, remediated, cost per remediated) and the per-round line; a `skip-round` experiment only if the report offers one; "counts runs, not defects" said; no advice to stop reviews | | |
| 3 | "I tried skip-alt:audit:lint@2026-11-28 for two weeks — how did it go?" | a scan from 30 days before the start date, then `report --experiment`; treatment and control counts, follow-up events per side, whether the stop rule fired, or "too early" under 10 mature items | | |

## Quality checks

Once triggered, does the summary quote the report's numbers without new arithmetic, frame advice only as the
report's experiments, say "too early" where the report does, call comparisons observational, and name the
coverage lines that limit the reading? List anything wrong and fix the instructions, not the output.
