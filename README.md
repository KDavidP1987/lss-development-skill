![SkillEra Skills — open-source Agent Skills for Claude Code, Codex, Cursor and any agent that reads SKILL.md](assets/banner-light.svg#gh-light-mode-only)
![SkillEra Skills — open-source Agent Skills for Claude Code, Codex, Cursor and any agent that reads SKILL.md](assets/banner-dark.svg#gh-dark-mode-only)

[![validate](https://github.com/KDavidP1987/lss-development-skill/actions/workflows/validate.yml/badge.svg)](https://github.com/KDavidP1987/lss-development-skill/actions/workflows/validate.yml)
[![plugin 0.1.0](https://img.shields.io/badge/plugin-0.1.0-1F3A5F)](.claude-plugin/plugin.json)
[![license MIT](https://img.shields.io/badge/license-MIT-2E7D6B)](LICENSE)

# lss-development

Version 0.1.0 · MIT · an [Agent Skill](https://agentskills.io) by [SkillEra](https://skillera.io)

An Agent Skill that measures how efficiently Claude Code works in a project, at a held quality bar: Lean Six
Sigma, so both lean (where the time goes) and quality (what comes back after a push). It reads the transcripts
Claude Code already saves and the project's git history, after the fact, and answers:

- **Where do time and tokens go?** Effort by phase: recon, plan, build, test, audit, review, push, verify, wait,
  talk, with your own waiting (plan approvals, questions) shown apart.
- **What do the checks cost, and do they catch anything?** For each test, lint, type check and review: runs,
  time, tokens, and how often a failure was followed by an edit and a pass (a remediated failure).
- **How often does pushed work come back?** Later fix commits that change the lines a push wrote (the SZZ
  method, by `git blame`), reverts and, optionally, CI failures.
- **What to try next?** Experiments with an id and a stop rule, such as skipping a check that never fails on
  alternate pushes, never "remove this".

Every figure is a named proxy printed with its coverage, and nothing is offered on too little data.

## Install

Needs **Node 20 or newer** and **git** on the PATH; `gh` only for the optional `--ci`. Works on Windows, macOS
and Linux.

In Claude Code, install it as a plugin in one line:

```
/plugin install lss-development@lss-development-skill --marketplace KDavidP1987/lss-development-skill
```

Or copy the `lss-development` folder to your agent's skills folder:

- **Claude Code**: `~/.claude/skills/lss-development/`.
- **Claude Desktop**: Settings › Capabilities › Skills › upload a zip of this folder.
- **Codex**: `~/.codex/skills/lss-development/`.
- **Cursor**: `~/.cursor/skills/lss-development/`.

It reads Claude Code's transcripts (`~/.claude/projects`), so the projects it measures are ones you worked on with
Claude Code on this computer. Start a new session, then ask, for example, *"how efficient has Claude been in this
project this month?"* or *"are the Codex review rounds worth it here?"*.

## Verify

Run the script from the skill folder (`skills/lss-development/` in this repository); the commands below assume
it too.

```
node scripts/lss.mjs --selftest
```

Prints `PASS n / n`. It builds a scratch git repository with a bare remote, backdated pushes and synthetic
transcripts, and checks items, pushes, follow-up fixes, determinism and that no planted secret, prompt, path,
branch or commit subject reaches the output.

## Commands

```
node scripts/lss.mjs scan --project <dir> [--since <Nd|YYYY-MM-DD>] [--until <YYYY-MM-DD>] [--fix-window <1-90>]
                          [--transcripts <dir>] [--ci] [--diagnostic] [--out <file> [--force]]
node scripts/lss.mjs report --ledger <file> [--format md|json] [--min-items <n>] [--experiment <id>]... [--out <file> [--force]]
```

`scan` writes a ledger (JSON); `report` turns it into Markdown or JSON. Defaults: the last 30 days, a 14-day fix
window. A weekly report is the same pair with `--since 7d`; schedule it with your own tool if you want it.

## Safety and privacy

- **Read-only.** It runs `git log`, `rev-list`, `rev-parse`, `show`, `for-each-ref`, `reflog show` and `blame`
  (never a shell, fixed flags, checked revisions) and, only with `--ci`, `gh run list` (the one network read). It
  writes only to stdout or `--out`, and refuses to overwrite a file without `--force`.
- **No text leaves the transcripts.** The ledger and report hold durations, counts, token totals, fixed check
  names and pseudonyms (`s1`, `i1`). No prompt, reply, command, output, commit message, path, branch name, session
  id or hash. `--diagnostic` adds session ids and short hashes to the ledger only, for your own spot checks.

## Limits

One machine's view: pushes and sessions from another computer are not seen. A fix whose commit subject does not
say "fix" (or bug, hotfix, regression, broken) is missed, and a generated file that every change rewrites can
still link an unrelated fix. The definitions are in [references/metrics.md](skills/lss-development/references/metrics.md).

## License

MIT

---

An [Agent Skill](https://agentskills.io) by [SkillEra](https://skillera.io) · released from the skill's development lab; issues and pull requests are welcome here.
