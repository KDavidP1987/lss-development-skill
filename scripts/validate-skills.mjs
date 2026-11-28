#!/usr/bin/env node
// Validate every skill under skills/ against the Agent Skills conventions.
//
//   npm run validate            exit 1 on any error, prints warnings
//   npm run validate -- --table print the README table and exit
//   node scripts/validate-skills.mjs --check-versions [--plugin 0.3.0] [--skill dod=0.1.4 ...]
//                               compare the declared versions in .claude-plugin/plugin.json, the marketplace
//                               plugin entry and each skill's SKILL.md metadata.version; print `versions ok` or the
//                               mismatches and exit 1
//   node scripts/validate-skills.mjs --selftest
//                               the rules-near-top (autonomy-hooks D30) and rules-audit (D31) checks, real and planted
//
// No dependencies. The frontmatter parser handles the subset of YAML a SKILL.md
// actually uses: `key: value`, quoted strings, and `>-` / `|` block scalars.
// Helper scripts under skills/<name>/scripts/ that support --selftest are run with it; a failing selftest fails the skill.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const skillsDir = join(root, "skills");
const wantTable = process.argv.includes("--table");

if (process.argv.includes("--check-versions")) process.exit(checkVersions(process.argv.slice(2)));

// Each version has exactly one source of truth: .claude-plugin/plugin.json for the
// plugin version, and each skill's SKILL.md for its own. Everywhere else that number
// appears is checked against its source, so no version is ever typed twice. Run bare
// (what CI does) this needs no arguments and so cannot itself drift. The optional
// --plugin / --skill arguments additionally assert exact numbers, for a release script
// that knows what it is releasing.
export function checkVersions(args, base = root) {
  const opt = (name) => { const k = args.indexOf(name); return k === -1 ? undefined : args[k + 1]; };
  const want = { plugin: opt("--plugin"), skills: args.flatMap((a, i) => (a === "--skill" ? [args[i + 1]] : [])).map((x) => x.split("=")) };
  if (want.skills.some((x) => x.length !== 2)) { console.error("usage: --check-versions [--plugin <v>] [--skill <name>=<v> ...]"); return 1; }
  const mismatches = [];
  const read = (p) => readFileSync(join(base, p), "utf8");
  const has = (p) => existsSync(join(base, p));

  // --- the plugin version, and everywhere it is repeated ------------------
  const plugin = JSON.parse(read(join(".claude-plugin", "plugin.json"))).version;
  const entry = JSON.parse(read(join(".claude-plugin", "marketplace.json"))).plugins?.find((p) => p.source === "./")?.version;
  if (entry !== plugin) mismatches.push(`.claude-plugin/marketplace.json plugin entry version ${entry ?? "(none)"} ≠ plugin.json ${plugin}`);
  if (has("README.md")) {
    // [![plugin 0.3.0](https://img.shields.io/badge/plugin-0.3.0-1F3A5F)](...) — the
    // number appears twice in one line, and both must agree with plugin.json.
    const badge = read("README.md").match(/\[!\[plugin ([^\]]+)\]\(https:\/\/img\.shields\.io\/badge\/plugin-([^-]+)-/);
    if (!badge) mismatches.push("README.md has no plugin version badge to check");
    else if (badge[1] !== plugin || badge[2] !== plugin) {
      mismatches.push(`README.md plugin badge ${badge[1]}/${badge[2]} ≠ plugin.json ${plugin}`);
    }
  }
  if (want.plugin !== undefined && plugin !== want.plugin) {
    mismatches.push(`.claude-plugin/plugin.json version ${plugin} ≠ ${want.plugin}`);
  }

  // --- each skill's own version, and its README line ----------------------
  const skills = has("skills")
    ? readdirSync(join(base, "skills"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
    : [];
  const skillVersion = (name) => {
    const p = `skills/${name}/SKILL.md`;
    if (!has(p)) return null;
    return read(p).match(/^ {2}version:\s*"?([^"\r\n]+)"?\s*$/m)?.[1] ?? null;
  };
  for (const name of skills) {
    const have = skillVersion(name);
    if (have === null) continue;                    // no SKILL.md version; the main validator reports that
    const rp = `skills/${name}/README.md`;
    if (!has(rp)) continue;                          // a skill need not ship a README
    // "Version 0.1.0 · MIT · an Agent Skill by …" — the first such line in the file.
    const line = read(rp).match(/^Version\s+(\S+)/m);
    if (!line) mismatches.push(`${rp} has no "Version <v>" line to check`);
    else if (line[1] !== have) mismatches.push(`${rp} Version ${line[1]} ≠ ${name}/SKILL.md ${have}`);
  }
  for (const [name, v] of want.skills) {
    const p = `skills/${name}/SKILL.md`;
    if (!has(p)) { mismatches.push(`${p} missing`); continue; }
    const have = skillVersion(name);
    if (have !== v) mismatches.push(`${p} metadata.version ${have ?? "(none)"} ≠ ${v}`);
  }

  for (const m of mismatches) console.log(m);
  if (!mismatches.length) console.log("versions ok");
  return mismatches.length ? 1 : 0;
}

const NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_NAME = 64;
const MAX_DESC = 1024;
const SOFT_MAX_LINES = 500;
const TEMPLATE_MARKERS = ["__NAME__", "__TITLE__", "__DESCRIPTION__", "__TRIGGER__", "<the words a user would actually type>", "<the nearby request it must leave alone>", "- <rule> — <why>."];

function parseFrontmatter(text) {
  text = text.replace(/\r/g, ""); // a CRLF file (its last frontmatter line keeps the CR before \n---) parses like LF
  if (!text.startsWith("---")) return { error: "SKILL.md must start with a `---` frontmatter block" };
  const end = text.indexOf("\n---", 3);
  if (end === -1) return { error: "frontmatter block is not closed with `---`" };
  const block = text.slice(text.indexOf("\n") + 1, end);
  const body = text.slice(end + 4);
  const data = {};
  const lines = block.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (/^\s/.test(line)) continue; // nested keys (metadata:) — ignored, but allowed
    const m = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!m) return { error: `cannot parse frontmatter line ${i + 1}: ${line}` };
    const [, key, rawVal] = m;
    let val = rawVal.trim();
    if (val === ">-" || val === ">" || val === "|" || val === "|-") {
      const parts = [];
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || lines[i + 1].trim() === "")) {
        parts.push(lines[++i].trim());
      }
      val = val.startsWith(">") ? parts.join(" ").trim() : parts.join("\n").trim();
    } else if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    data[key] = val;
  }
  return { data, body };
}

// Every helper's --selftest gets this long (plan-limits D9). It used to be 60 s, and the dod-index selftest —
// 15–22 s standalone — was killed under contention on a busy machine, which the old code reported as
// "failed (exit null)" and nobody could explain. DOD_VALIDATE_BUDGET_MS in the caller's environment replaces the
// budget and is then named on every line that prints it, so a run under a changed budget never reads as a
// default run.
export const DEFAULT_BUDGET_MS = 180_000;
export function helperBudget(env = process.env) {
  const override = Number(env.DOD_VALIDATE_BUDGET_MS);
  const ms = override > 0 ? Math.floor(override) : DEFAULT_BUDGET_MS;
  return { ms, overridden: override > 0, note: override > 0 ? `budget ${ms} ms from DOD_VALIDATE_BUDGET_MS` : `budget ${ms} ms` };
}

// The status line: every helper's elapsed, and the budget when it is not the default.
export function statusLine(r) {
  const status = r.errors.length ? "FAIL" : r.warnings.length ? "warn" : "ok  ";
  const parts = (r.timings ?? []).map((x) => `${x.file.replace(/\.(mjs|js|cjs)$/, "")} ${(x.ms / 1000).toFixed(1)} s`);
  if (r.budget?.overridden) parts.push(r.budget.note);
  return `${status}  ${r.name}${parts.length ? ` (${parts.join(" · ")})` : ""}`;
}

// The skill-authoring rules (CONTRIBUTING.md › Authoring rules), each from Anthropic's skill best-practices page or
// the Claude Code skills docs. The mechanical ones are errors; the ones that need judgment are warnings.
export const REF_TOC_LINES = 100;          // a reference file longer than this opens with a `## Contents` list
export const TOC_WINDOW = 25;              // … within its first lines
export const BODY_TOKEN_BUDGET = 5000;     // Claude Code keeps only the first 5,000 tokens of a skill after compaction
export const CHARS_PER_TOKEN = 4;          // a rough estimate; the warning says so
export const PORTABLE_KEYS = ["name", "description", "license", "compatibility", "metadata", "allowed-tools"];
const REASONING_ECHO_RE = /\b(show|write out|explain|echo|transcribe|narrate|output|include)\s+(all\s+)?(your|its|the model's)\s+(internal\s+)?(reasoning|thinking|thought process|chain of thought)\b|\bthink (step by step|out loud|aloud)\b/i;

export function authoringChecks(dir, data, body) {
  const errors = [];
  const warnings = [];
  const desc = data.description ?? "";

  // Third person throughout the description: it is injected into the system prompt.
  const person = desc.replace(/"[^"]*"/g, "").match(/\b(I|I'm|you|your|we|our)\b/);
  if (person) warnings.push(`description uses "${person[1]}" — write it in the third person ("the user", "it"); quoted user phrases are fine`);

  // Unknown frontmatter keys: claude.ai uploads and the Skills API refuse them, and Codex ignores them.
  const extra = Object.keys(data).filter((k) => !PORTABLE_KEYS.includes(k));
  if (extra.length) warnings.push(`frontmatter key(s) ${extra.join(", ")} work only in Claude Code — claude.ai and the Skills API refuse unknown keys; keep them out of a published skill`);

  // Compaction keeps the start of a skill: a long body must carry its must-hold rules near the top.
  const tokens = Math.round(body.length / CHARS_PER_TOKEN);
  if (tokens > BODY_TOKEN_BUDGET) warnings.push(`SKILL.md body is about ${tokens} tokens (chars / ${CHARS_PER_TOKEN}); Claude Code keeps only the first ${BODY_TOKEN_BUDGET} after compaction — shorten it, or move what remains below that point into references/`);

  // Asking for the model's reasoning as reply text invites reasoning_extraction declines on Fable 5 and the 5.5 models.
  const echo = body.match(REASONING_ECHO_RE);
  if (echo) warnings.push(`SKILL.md asks for the model's reasoning ("${echo[0]}") — ask for the answer and a short explanation instead`);

  // Skill-relative paths use forward slashes, or the skill breaks off Windows.
  const back = body.match(/\b(references|scripts|assets|tests)\\[\w.-]+/);
  if (back) errors.push(`SKILL.md path "${back[0]}" uses a backslash — use forward slashes`);

  // References: every file linked straight from SKILL.md (one level deep), and a contents list on long ones.
  const refDir = join(dir, "references");
  if (existsSync(refDir)) {
    for (const f of readdirSync(refDir).filter((f) => f.endsWith(".md")).sort()) {
      if (!body.includes(`references/${f}`)) errors.push(`references/${f} is not linked from SKILL.md — link it there (one level deep), or fold it into the file that uses it`);
      const lines = readFileSync(join(refDir, f), "utf8").split(/\r?\n/);
      // a file that opens with a data frontmatter block (dod's design.md) is judged from where its prose starts
      const start = lines[0] === "---" ? lines.indexOf("---", 1) + 1 : 0;
      if (lines.length > REF_TOC_LINES && !lines.slice(start, start + TOC_WINDOW).some((l) => /^#{2,3}\s+Contents\s*$/i.test(l))) {
        errors.push(`references/${f} is ${lines.length} lines with no "## Contents" list in its first ${TOC_WINDOW} lines`);
      }
    }
  }
  return { errors, warnings };
}

export function checkSkill(name, skillsRoot = skillsDir) {
  const dir = join(skillsRoot, name);
  const errors = [];
  const warnings = [];
  const timings = [];
  const budget = helperBudget();
  const skillFile = join(dir, "SKILL.md");

  if (!existsSync(skillFile)) return { name, errors: ["missing SKILL.md"], warnings, description: "", timings, budget };
  const text = readFileSync(skillFile, "utf8");
  const fm = parseFrontmatter(text);
  if (fm.error) return { name, errors: [fm.error], warnings, description: "", timings, budget };
  const { data, body } = fm;

  if (!NAME_RE.test(name) || name.length > MAX_NAME) errors.push(`folder name must be kebab-case, ≤ ${MAX_NAME} chars`);
  if (!data.name) errors.push("frontmatter is missing `name:`");
  else if (data.name !== name) errors.push(`frontmatter name "${data.name}" ≠ folder name "${name}"`);
  if (!data.description) errors.push("frontmatter is missing `description:`");
  else {
    if (data.description.length > MAX_DESC) errors.push(`description is ${data.description.length} chars (max ${MAX_DESC})`);
    if (data.description.length < 40) warnings.push("description is very short — say what it does AND when to use it");
    if (/^(I|You|We)\b/.test(data.description)) warnings.push("description should be third person (\"Generates…\", not \"I generate…\")");
  }
  for (const marker of TEMPLATE_MARKERS) {
    if (text.includes(marker)) errors.push(`template placeholder still present: ${marker}`);
  }
  const bodyLines = body.split(/\r?\n/).length;
  if (bodyLines > SOFT_MAX_LINES) warnings.push(`SKILL.md body is ${bodyLines} lines (aim for < ${SOFT_MAX_LINES}; move detail to references/)`);
  if (!existsSync(join(dir, "tests", "prompts.md"))) warnings.push("no tests/prompts.md — add should/should-not trigger prompts");
  for (const sub of ["scripts", "references", "assets"]) {
    const p = join(dir, sub);
    if (existsSync(p) && readdirSync(p).length === 0) warnings.push(`${sub}/ is empty — delete it or use it`);
  }
  if (/(sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/.test(text)) errors.push("looks like a secret in SKILL.md");
  const authoring = authoringChecks(dir, data, body);
  errors.push(...authoring.errors);
  warnings.push(...authoring.warnings);

  // Any helper script that advertises --selftest must pass it. A script with no selftest is only warned about.
  const scriptsDir = join(dir, "scripts");
  if (existsSync(scriptsDir)) {
    for (const f of readdirSync(scriptsDir).filter((f) => /\.(mjs|js|cjs)$/.test(f))) {
      const p = join(scriptsDir, f);
      if (!readFileSync(p, "utf8").includes("--selftest")) { warnings.push(`scripts/${f} has no --selftest — add one so CI can prove it works`); continue; }
      const t0 = performance.now();
      const r = spawnSync(process.execPath, [p, "--selftest"], { encoding: "utf8", timeout: budget.ms });
      const ms = Math.round(performance.now() - t0);
      timings.push({ file: f, ms });
      const out = ((r.stdout ?? "") + (r.stderr ?? "")).trim().split(/\r?\n/).at(-1) ?? "";
      // a kill is not a failed case: it says how long the helper ran and how much it was allowed
      if (r.error?.code === "ETIMEDOUT" || (r.status === null && r.signal)) errors.push(`scripts/${f} --selftest killed after ${ms} ms (${budget.note})`);
      else if (r.error) errors.push(`scripts/${f} --selftest could not start: ${r.error.message}`);
      else if (r.status !== 0) {
        // the failing cases themselves, so a red CI log names them (at most five, each cut to 300 characters)
        // pm-views A4: and the `<name> selftest: <p>/<t> cases (…)` summary line, where dod's helpers name theirs
        const summary = (r.stdout ?? "").split(/\r?\n/).filter((l) => / cases \(/.test(l) && !/\(all pass\)/.test(l)).slice(0, 2).map((l) => `\n          ${l.slice(0, 600)}`).join("");
        const failed = summary + (r.stdout ?? "").split(/\r?\n/).filter((l) => /^FAIL\b/.test(l)).slice(0, 5).map((l) => `\n          ${l.slice(0, 300)}`).join("");
        errors.push(`scripts/${f} --selftest failed (exit ${r.status}): ${out}${failed}`);
      }
    }
  }

  // autonomy-hooks D1: a skill with a hook carries the one shared core, byte for byte.
  errors.push(...hookLibCheck(dir, name));
  // autonomy-hooks D30: the must-hold rules come before the steps.
  errors.push(...rulesPlacement(body, { required: RULES_SKILLS.includes(name) }));

  return { name, errors, warnings, description: data.description || "", timings, budget };
}

// autonomy-hooks D1: templates/hook/hook-lib.mjs is the one source of the hooks' shared core; every skill that has a
// scripts/*-hook.mjs carries a byte-identical copy (scripts/sync-hook-lib.mjs writes them).
export function hookLibCheck(dir, name, template = join(root, "templates", "hook", "hook-lib.mjs")) {
  const scripts = join(dir, "scripts");
  if (!existsSync(scripts)) return [];
  const hooks = readdirSync(scripts).filter((f) => /-hook\.mjs$/.test(f));
  const copy = join(scripts, "hook-lib.mjs");
  if (!hooks.length && !existsSync(copy)) return [];
  if (!existsSync(copy)) return [`${name} has ${hooks[0]} but no scripts/hook-lib.mjs — run node scripts/sync-hook-lib.mjs`];
  if (!existsSync(template)) return ["templates/hook/hook-lib.mjs is missing"];
  return readFileSync(copy).equals(readFileSync(template)) ? [] : [`hook-lib.mjs in ${name} differs from templates/hook/hook-lib.mjs`];
}

// autonomy-hooks D30: a skill's must-hold rules come before its steps, so compaction keeps them.
export const STEPS_HEADING = /^## (Steps|The flow|Commands|`plan`)(?![\w-])/;
export const RULES_SKILLS = ["alignment", "dod", "event-watch", "file-organizer", "pc-diagnostics", "pc-updates"];
export function rulesPlacement(body, { required = false } = {}) {
  const lines = String(body).replace(/\r/g, "").split("\n");
  const rules = lines.findIndex((l) => l.trim() === "## Rules");
  const steps = lines.findIndex((l) => STEPS_HEADING.test(l));
  if (rules < 0) return required ? ["SKILL.md has no `## Rules` section — put the must-hold rules near the top"] : [];
  if (steps >= 0 && steps < rules) return [`SKILL.md's \`## Rules\` comes after "${lines[steps].trim()}" — move it above the steps so compaction keeps it`];
  return [];
}

// autonomy-hooks D31: every bullet of a skill's `## Rules`, named by its first 60 characters (`**` removed, spaces
// collapsed), so docs/hooks/rules-audit.md can say what holds each one.
export const RULE_KEY_CHARS = 60;
export function rulesOf(text) {
  const lines = String(text).replace(/\r/g, "").split("\n");
  const s = lines.findIndex((l) => l.trim() === "## Rules");
  if (s < 0) return [];
  const out = [];
  for (let i = s + 1; i < lines.length && !/^## /.test(lines[i]); i++) {
    if (/^- /.test(lines[i])) out.push(lines[i].slice(2));
    else if (/^\s+\S/.test(lines[i]) && out.length) out[out.length - 1] += " " + lines[i].trim();
  }
  return out.map((b) => b.replace(/\*\*/g, "").replace(/\s+/g, " ").trim().slice(0, RULE_KEY_CHARS).trimEnd());
}

const AUDIT_ROW = /^- ([a-z0-9-]+) · "(.*)" → (script|hook|instruction): (.*)$/;
const HOOK_EVENTS = ["SessionStart", "PreToolUse", "PostToolUse", "Stop"];
const caseRe = (c) => new RegExp(`["'\`]${c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=["'\`:\\s·])`);
function mjsUnder(dir, deep) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const n of readdirSync(dir)) {
    if (n === "node_modules" || n === "fixtures") continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) { if (deep) out.push(...mjsUnder(p, deep)); }
    else if (/\.(mjs|js)$/.test(n)) out.push(p);
  }
  return out;
}
// Returns { <skill>: [problem, …] } for the skills under skillsRoot that have a `## Rules` section, plus "*" for
// rows naming a skill that does not exist or that the file cannot parse.
export function rulesAuditProblems(skillsRoot, auditText, labScripts = join(root, "scripts")) {
  const probs = {};
  const add = (s, p) => (probs[s] ??= []).push(p);
  const skills = existsSync(skillsRoot) ? readdirSync(skillsRoot).filter((n) => existsSync(join(skillsRoot, n, "SKILL.md"))) : [];
  const bullets = Object.fromEntries(skills.map((s) => [s, rulesOf(readFileSync(join(skillsRoot, s, "SKILL.md"), "utf8"))]));
  if (auditText == null) {
    for (const s of skills) if (bullets[s].length) add(s, "rules-audit: docs/hooks/rules-audit.md is missing");
    return probs;
  }
  const rows = [];
  for (const l of String(auditText).replace(/\r/g, "").split("\n")) {
    if (!/^- [a-z0-9-]+ · "/.test(l)) continue;
    const m = l.match(AUDIT_ROW);
    if (!m) { add("*", `rules-audit: cannot read the row "${l.slice(0, 80)}"`); continue; }
    rows.push({ skill: m[1], key: m[2], kind: m[3], what: m[4].trim() });
  }
  const texts = {};
  const textOf = (files) => files.map((f) => (texts[f] ??= readFileSync(f, "utf8"))).join("\n");
  for (const r of rows) {
    if (!(r.skill in bullets)) { add("*", `rules-audit: a row names the skill ${r.skill}, which does not exist`); continue; }
    if (!bullets[r.skill].includes(r.key)) { add(r.skill, `rules-audit: ${r.skill} row "${r.key}" names no rule — its bullet is gone or reworded`); continue; }
    const scripts = join(skillsRoot, r.skill, "scripts");
    if (r.kind === "instruction") {
      if (r.what.length < 20) add(r.skill, `rules-audit: ${r.skill} rule "${r.key}" — an instruction: reason needs at least 20 characters`);
    } else if (r.kind === "hook") {
      const [ev, c] = r.what.split(/\s+/);
      const files = mjsUnder(scripts, false).filter((f) => /(-hook|hook-lib)\.mjs$/.test(f));
      if (!HOOK_EVENTS.includes(ev) || !c) add(r.skill, `rules-audit: ${r.skill} rule "${r.key}" — hook: needs <event> <case>, the event one of ${HOOK_EVENTS.join(", ")}`);
      else if (!files.length || !caseRe(c).test(textOf(files))) add(r.skill, `rules-audit: ${r.skill} rule "${r.key}" names the hook case ${c}, which does not exist`);
    } else {
      const c = r.what.split(/\s+/)[0];
      if (!c || !caseRe(c).test(textOf([...mjsUnder(scripts, false), ...mjsUnder(labScripts, true)]))) add(r.skill, `rules-audit: ${r.skill} rule "${r.key}" names the case ${c}, which does not exist`);
    }
  }
  for (const s of skills) for (const k of bullets[s]) if (!rows.some((r) => r.skill === s && r.key === k)) add(s, `rules-audit: ${s} rule "${k}" is not mapped`);
  return probs;
}

// --selftest: the D30 and D31 checks against the real skills and against planted ones in the temp folder.
export function selftest(log = console.log) {
  let pass = 0, total = 0;
  const ok = (name, cond, detail = "") => { total++; if (cond) pass++; log(`${cond ? "ok  " : "FAIL"} ${name}${!cond && detail ? ` — ${detail}` : ""}`); };
  // rules-near-top: the six skills, then planted failures
  const real = RULES_SKILLS.map((s) => {
    const f = parseFrontmatter(readFileSync(join(skillsDir, s, "SKILL.md"), "utf8"));
    return [s, rulesPlacement(f.body, { required: true }), Math.round(f.body.length / CHARS_PER_TOKEN)];
  });
  const bad = real.filter(([, p]) => p.length);
  ok("rules-near-top: each of the six skills has `## Rules` before its first steps heading", bad.length === 0, bad.map(([s, p]) => `${s}: ${p[0]}`).join("; "));
  const dodTokens = real.find(([s]) => s === "dod")[2];
  ok(`rules-near-top: dod's body is within ${BODY_TOKEN_BUDGET} tokens (${dodTokens})`, dodTokens <= BODY_TOKEN_BUDGET);
  ok("rules-near-top: a skill with no `## Rules` fails", rulesPlacement("# x\n## Steps\n", { required: true }).length === 1);
  ok("rules-near-top: `## Rules` after `## Steps` fails", rulesPlacement("# x\n## Steps\n1. a\n## Rules\n- b\n").length === 1);
  ok("rules-near-top: `## Rules` after `## The flow`, `## Commands` or `## \\`plan\\`` fails", ["## The flow", "## Commands", "## `plan` — the flow"].every((h) => rulesPlacement(`# x\n${h}\n## Rules\n- b\n`).length === 1));
  ok("rules-near-top: `## Rules` first passes", rulesPlacement("# x\n## Rules\n- a\n## Steps\n").length === 0);
  ok("rules-near-top: an empty body fails", rulesPlacement("", { required: true }).length === 1);
  // rules-audit: the real file maps every rule, then planted failures in a copy
  const audit = join(root, "docs", "hooks", "rules-audit.md");
  const realProbs = rulesAuditProblems(skillsDir, existsSync(audit) ? readFileSync(audit, "utf8") : null);
  ok("rules-audit: docs/hooks/rules-audit.md maps every rule of every skill", Object.keys(realProbs).length === 0, Object.values(realProbs).flat().slice(0, 5).join("; "));
  const tmp = mkdtempSync(join(tmpdir(), "validate-selftest-"));
  try {
    const sk = join(tmp, "skills", "demo");
    mkdirSync(join(sk, "scripts"), { recursive: true });
    writeFileSync(join(sk, "SKILL.md"), "---\nname: demo\ndescription: a demo skill for the selftest of the rules audit, nothing else\n---\n# Demo\n## Rules\n- **Held by a hook.** It is.\n- **Held by a script.** It is.\n- **A judgment.** It is.\n## Steps\n");
    writeFileSync(join(sk, "scripts", "demo-hook.mjs"), "ok(\"gate.apply: refused\");\n");
    writeFileSync(join(sk, "scripts", "demo.mjs"), "// --selftest\nconst cases = { \"plan.rename\": 1 };\n");
    const good = [
      "- demo · \"Held by a hook. It is.\" → hook: PreToolUse gate.apply",
      "- demo · \"Held by a script. It is.\" → script: plan.rename",
      "- demo · \"A judgment. It is.\" → instruction: a reading of meaning no matcher can make",
    ];
    const run = (rows) => Object.values(rulesAuditProblems(join(tmp, "skills"), rows.join("\n"), join(tmp, "none"))).flat();
    ok("rules-audit: a complete audit passes", run(good).length === 0, run(good).join("; "));
    const unm = run(good.slice(1));
    ok("rules-audit: an unmapped bullet fails, naming its first 60 characters", unm.length === 1 && unm[0] === "rules-audit: demo rule \"Held by a hook. It is.\" is not mapped", unm.join("; "));
    const orphan = run([...good, "- demo · \"A rule that was deleted.\" → instruction: a reading of meaning no matcher can make"]);
    ok("rules-audit: a row whose bullet is gone fails", orphan.length === 1 && /names no rule/.test(orphan[0]), orphan.join("; "));
    const missingHook = run([good[0].replace("gate.apply", "gate.nothing"), ...good.slice(1)]);
    ok("rules-audit: a hook row naming a missing case fails", missingHook.length === 1 && /hook case gate\.nothing/.test(missingHook[0]), missingHook.join("; "));
    const missingScript = run([good[0], good[1].replace("plan.rename", "plan.nothing"), good[2]]);
    ok("rules-audit: a script row naming a missing case fails", missingScript.length === 1 && /case plan\.nothing/.test(missingScript[0]), missingScript.join("; "));
    const short = run([...good.slice(0, 2), "- demo · \"A judgment. It is.\" → instruction: too short"]);
    ok("rules-audit: an instruction reason under 20 characters fails", short.length === 1 && /at least 20/.test(short[0]), short.join("; "));
    const badEvent = run([good[0].replace("PreToolUse", "BeforeTool"), ...good.slice(1)]);
    ok("rules-audit: a hook row with an unknown event fails", badEvent.length === 1 && /needs <event> <case>/.test(badEvent[0]), badEvent.join("; "));
    const missingFile = Object.values(rulesAuditProblems(join(tmp, "skills"), null)).flat();
    ok("rules-audit: a missing audit file fails", missingFile.length === 1 && /is missing/.test(missingFile[0]), missingFile.join("; "));
  } finally { rmSync(tmp, { recursive: true, force: true }); }
  log(`validate-skills selftest: ${pass}/${total} cases`);
  return pass === total ? 0 : 1;
}

// Everything below runs only when this file is the program. Imported (by
// scripts/tests/check-versions.test.mjs and scripts/tests/validate-budget.test.mjs) it is
// just a module, so importing it does not validate the repository as a side effect.
const invokedDirectly = process.argv[1] !== undefined
  && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (!invokedDirectly) { /* imported for its exports */ } else {

if (!existsSync(skillsDir)) {
  console.error("no skills/ directory");
  process.exit(1);
}
if (process.argv.includes("--selftest")) process.exit(selftest());
const names = readdirSync(skillsDir).filter((n) => !n.startsWith(".") && !n.startsWith("_") && statSync(join(skillsDir, n)).isDirectory()).sort();
const results = names.map((n) => checkSkill(n));
// autonomy-hooks D31: docs/hooks/rules-audit.md says what holds every rule. A skill's public repository (no
// release script, no audit file) is not audited: the audit is the lab's.
const audit = join(root, "docs", "hooks", "rules-audit.md");
if (existsSync(audit) || existsSync(join(root, "scripts", "release-skill.mjs"))) {
  const probs = rulesAuditProblems(skillsDir, existsSync(audit) ? readFileSync(audit, "utf8") : null);
  for (const r of results) r.errors.push(...(probs[r.name] ?? []));
  if (probs["*"]) results.push({ name: "rules-audit", errors: probs["*"], warnings: [], description: "", timings: [], budget: helperBudget() });
}

if (wantTable) {
  console.log("| Skill | What it does |");
  console.log("|---|---|");
  for (const r of results) console.log(`| \`${r.name}\` | ${r.description.split(/\.\s|\. Use when/)[0].replace(/\|/g, "\\|")}. |`);
  process.exit(0);
}

let failed = 0;
for (const r of results) {
  console.log(statusLine(r));
  for (const e of r.errors) console.log(`        error: ${e}`);
  for (const w of r.warnings) console.log(`        warn:  ${w}`);
  if (r.errors.length) failed++;
}
console.log(`\n${results.length} skill(s), ${failed} failing`);
process.exit(failed ? 1 : 0);

}
