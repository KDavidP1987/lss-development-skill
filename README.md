# lss-development

**In development.** An Agent Skill by [SkillEra](https://skillera.io) for Claude Code and any agent that reads
SKILL.md.

Lean Six Sigma for AI-assisted development: is your agent working efficiently, at the quality you need?

Careful AI development stacks up safeguards: plans, audits, cross-model reviews, control tests, post-release
checks. Each one costs time and tokens. Cut one, and you might ship faster with the same quality, or you might pay
later in rework. You rarely know which. lss-development measures it instead of guessing.

- **Tracks each work item end to end and per phase** (plan, audit, build, test, review, release, verify), per
  session and per project, from the agent's own session transcripts and the git history. Nothing runs while you
  work.
- **Measures quality as escaped defects:** rework after a release, reverts, CI failures, bugs found in production.
  It sets those against what each safeguard cost and what it actually caught.
- **Recommends trims as measured experiments**, for example "skip the second review round when the first found at
  most one issue". It checks them on the next items, so efficiency never quietly costs quality.
- On demand, or as a weekly report per project.

License: MIT © SkillEra IO, LLC
