#!/usr/bin/env node
// lss-development: is Claude working efficiently in this project at the quality it holds?
// Reads Claude Code session transcripts and git history after the fact. Read-only. Node >= 20, no dependencies.
// Every definition lives in references/metrics.md; this file is the only code.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const VERSION = '0.1.0'
const SEC = 1000, MIN = 60 * SEC, DAY = 24 * 60 * MIN
const CAP_TOOL = 30 * MIN, CAP_TALK = 10 * MIN, PUSH_SLACK = 5 * SEC
const MAX_FILE = 200 * 1024 * 1024, MAX_LINE = 5 * 1024 * 1024, MAX_OUT = 64 * 1024 * 1024
const CI_COMMIT_CAP = 200

class UsageError extends Error {}

// ---------------------------------------------------------------------------------------------------------------
// Arguments

const SPEC = {
  scan: { '--project': 'v', '--since': 'v', '--until': 'v', '--fix-window': 'v', '--transcripts': 'v', '--ci': 'b', '--diagnostic': 'b', '--out': 'v', '--force': 'b' },
  report: { '--ledger': 'v', '--format': 'v', '--min-items': 'v', '--experiment': 'm', '--out': 'v', '--force': 'b' },
}

export function parseArgs(cmd, args) {
  const spec = SPEC[cmd]
  const o = {}
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    const kind = spec[a]
    // the argument's own text is never echoed: it may be a path, a branch or a secret pasted by mistake
    if (!kind) throw new UsageError(`unknown argument for ${cmd} at position ${i + 1} (${cmd} takes ${Object.keys(spec).join(', ')})`)
    if (kind === 'b') { if (a in o) throw new UsageError(`${a} given twice`); o[a] = true; continue }
    const v = args[++i]
    if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value`)
    if (kind === 'm') { (o[a] ||= []).push(v); continue }
    if (a in o) throw new UsageError(`${a} given twice`)
    o[a] = v
  }
  return o
}

export function parseDay(s, name) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  const t = m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : NaN
  if (!m || new Date(t).toISOString().slice(0, 10) !== s) throw new UsageError(`${name} must be a date YYYY-MM-DD (UTC)`)
  return t
}

export function parseRange(o, now) {
  let until = now
  if (o['--until'] !== undefined) {
    until = parseDay(o['--until'], '--until')
    if (until > now + DAY) throw new UsageError('--until is in the future')
    until = Math.min(until, now)
  }
  let since = until - 30 * DAY
  const s = o['--since']
  if (s !== undefined) {
    const m = /^(\d{1,4})d$/.exec(s)
    since = m ? until - +m[1] * DAY : parseDay(s, '--since')
  }
  if (since >= until) throw new UsageError('--since must be before --until')
  let fixWindow = 14
  if (o['--fix-window'] !== undefined) {
    if (!/^\d{1,2}$/.test(o['--fix-window']) || +o['--fix-window'] < 1 || +o['--fix-window'] > 90) throw new UsageError('--fix-window must be a whole number of days from 1 to 90')
    fixWindow = +o['--fix-window']
  }
  return { since, until, fixWindowMs: fixWindow * DAY, fixWindow, gitEnd: Math.min(until + fixWindow * DAY, now) }
}

// ---------------------------------------------------------------------------------------------------------------
// Paths

export function canon(p, platform = process.platform) {
  let r = path.resolve(p)
  try { r = fs.realpathSync.native(r) } catch { /* gone: keep the resolved form */ }
  return platform === 'win32' ? r.toLowerCase() : r
}

export function inside(child, parent, platform = process.platform) {
  const P = platform === 'win32' ? path.win32 : path.posix
  const a = platform === 'win32' ? child.toLowerCase() : child
  const b = platform === 'win32' ? parent.toLowerCase() : parent
  const rel = P.relative(b, a)
  return rel === '' || (!rel.startsWith('..') && !P.isAbsolute(rel))
}

export const encodeDir = (p) => p.replace(/[^a-zA-Z0-9]/g, '-')

function isDir(p) { try { return fs.statSync(p).isDirectory() } catch { return false } }

export function transcriptFiles(project, override, env = process.env) {
  let folders
  if (override) {
    if (!isDir(override)) throw new UsageError('--transcripts is not a folder')
    folders = [path.resolve(override)]
  } else {
    const root = env.CLAUDE_CONFIG_DIR ? path.join(env.CLAUDE_CONFIG_DIR, 'projects') : path.join(os.homedir(), '.claude', 'projects')
    const names = new Set()
    for (let p = path.resolve(project); ; ) { names.add(encodeDir(p)); const up = path.dirname(p); if (up === p) break; p = up }
    folders = [...names].map((n) => path.join(root, n)).filter(isDir)
  }
  const out = []
  for (const f of folders.sort()) {
    for (const e of fs.readdirSync(f, { withFileTypes: true }).sort((x, y) => (x.name < y.name ? -1 : 1))) {
      if (e.isFile() && e.name.endsWith('.jsonl')) out.push({ file: path.join(f, e.name), parent: null })
      else if (e.isDirectory()) {
        const sub = path.join(f, e.name, 'subagents')
        if (!isDir(sub)) continue
        for (const s of fs.readdirSync(sub).sort()) if (/^agent-.*\.jsonl$/.test(s)) out.push({ file: path.join(sub, s), parent: e.name })
      }
    }
  }
  return out
}

// ---------------------------------------------------------------------------------------------------------------
// Shell commands: segments, normalization, the safeguard table

export function segments(cmd) {
  const segs = []
  let cur = '', q = null, heredoc = null
  const push = (sep) => { if (cur.trim()) segs.push({ text: cur.trim(), sep }); cur = '' }
  for (const line of String(cmd).split(/\r?\n/)) {
    if (heredoc) { if (heredoc(line)) heredoc = null; continue }
    let pendingHeredoc = null
    for (let i = 0; i < line.length; i++) {
      const c = line[i], n = line[i + 1]
      if (q) { if (c === q) q = null; else if (c === '\\' && q === '"') { cur += c + (n ?? ''); i++; continue } cur += c; continue }
      if (c === "'" || c === '"') { q = c; cur += c; continue }
      if (c === '\\') { cur += c + (n ?? ''); i++; continue }
      if (c === '<' && n === '<') {
        const m = /^<<-?\s*['"]?([A-Za-z_][\w-]*)['"]?/.exec(line.slice(i))
        if (m) { const d = m[1]; pendingHeredoc = (l) => l.trim() === d; cur += m[0]; i += m[0].length - 1; continue }
      }
      if ((c === '&' && n === '&') || (c === '|' && n === '|')) { push(c + n); i++; continue }
      if (c === ';' || c === '|') { push(c); continue }
      cur += c
    }
    const t = line.trimEnd()
    if (!q && (t.endsWith("@'") || t.endsWith('@"'))) { const close = t.endsWith("@'") ? "'@" : '"@'; pendingHeredoc = (l) => l.trimStart().startsWith(close) }
    if (q) { cur += '\n'; continue }
    push('\n')
    if (pendingHeredoc) heredoc = pendingHeredoc
  }
  push('end')
  return segs
}

export function words(s) {
  const out = []
  let cur = '', q = null, any = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (q) { if (c === q) q = null; else cur += c; continue }
    if (c === "'" || c === '"') { q = c; any = true; continue }
    if (/\s/.test(c)) { if (cur || any) out.push(cur); cur = ''; any = false; continue }
    cur += c
  }
  if (cur || any) out.push(cur)
  return out
}

export const base = (p) => path.posix.basename(String(p).replace(/\\/g, '/')).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '')

export function normalize(tokens) {
  const t = [...tokens]
  while (t.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0])) t.shift()
  for (;;) {
    const p = base(t[0] ?? '')
    if (t[0] === '&' || p === 'time' || p === 'command' || p === 'exec') { t.shift(); continue }
    if (p === 'timeout') { t.shift(); while (t.length && /^(-\S+|\d+[smhd]?)$/.test(t[0])) t.shift(); continue }
    if (p === 'npx' || p === 'bunx') { t.shift(); while (t.length && t[0].startsWith('-')) t.shift(); continue }
    if (p === 'python' || p === 'python3' || p === 'py') { if (t[1] === '-m') { t.splice(0, 2); continue } }
    break
  }
  if (!t.length) return t
  t[0] = base(t[0])
  if (t[0] === 'claude-code') t[0] = 'claude'
  const drop = (flags, withValue) => {
    for (let i = 1; i < t.length; ) {
      if (flags.includes(t[i])) t.splice(i, withValue ? 2 : 1)
      else if (withValue && flags.some((f) => f.startsWith('--') && t[i].startsWith(f + '='))) t.splice(i, 1)
      else i++
    }
  }
  if (t[0] === 'git') { drop(['-C', '-c'], true); drop(['--no-pager'], false) }
  if (t[0] === 'npm') drop(['--prefix', '-w', '--workspace'], true)
  if (t[0] === 'pnpm') { drop(['--filter', '-F', '-C', '--dir'], true); if (t[1] === 'exec') t.splice(1, 1) }
  if (t[0] === 'yarn' && t[1] === 'workspace') t.splice(1, 2)
  return t
}

const RECON_PROGS = new Set(['ls', 'cat', 'head', 'tail', 'rg', 'grep', 'find', 'dir', 'type', 'get-content', 'get-childitem', 'select-string'])

export function keyOf(seg) {
  const t = normalize(words(seg))
  const [p, a = '', b = '', c = ''] = t
  // words that print or move: their arguments never make a check (the --selftest rule below reads any argument)
  if (!p || ['echo', 'printf', 'write-output', 'write-host', 'cd', 'set-location'].includes(p)) return null
  if (RECON_PROGS.has(p)) return 'recon:read'
  if (t.slice(1).includes('--selftest')) return 'test:selftest'
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(p)) {
    const s = a === 'run' || a === 'run-script' ? b : a
    if (s === 't' || /^test/.test(s)) return 'test:npm-test'
    if (/^lint/.test(s)) return 'audit:lint'
    if (/^validate/.test(s)) return 'audit:npm-validate'
    if (/^type-?check/.test(s)) return 'audit:typecheck'
    return null
  }
  if ((p === 'bash' || p === 'sh') && /(^|[\\/])ci[-_.]?[\w-]*\.sh$/.test(a)) return 'audit:local-ci'
  if (p === 'vitest') return 'test:vitest'
  if (p === 'jest') return 'test:jest'
  if (p === 'pytest') return 'test:pytest'
  if (p === 'go' && a === 'test') return 'test:go-test'
  if (p === 'cargo' && a === 'test') return 'test:cargo-test'
  if (p === 'node' && a === '--test') return 'test:node-test'
  if (p === 'node' && /(^|[\\/])scripts[\\/]checks[\\/]/.test(a)) return 'audit:repo-check'
  if (p === 'claude' && a === 'plugin' && b === 'test') return 'test:claude-plugin-test'
  if (p === 'claude' && a === 'plugin' && b === 'validate') return 'audit:claude-plugin-validate'
  if (p === 'playwright' && a === 'test') return 'test:playwright'
  if (p === 'eslint') return 'audit:eslint'
  if (p === 'tsc') return 'audit:tsc'
  if (p === 'gitleaks') return 'audit:gitleaks'
  if (p === 'prettier' && t.includes('--check')) return 'audit:prettier'
  if (p === 'codex' && (a === 'exec' || a === 'review')) return 'review:codex'
  if (p === 'git') {
    if (a === 'commit') return 'push:git-commit'
    if (a === 'push') return 'push:git-push'
    if (a === 'ls-remote') return 'verify:ls-remote'
    if (['status', 'log', 'diff', 'show'].includes(a)) return 'recon:git'
    return null
  }
  if (p === 'gh' && a === 'pr' && (b === 'create' || b === 'merge')) return 'push:gh-pr'
  if (p === 'gh' && a === 'run' && ['watch', 'view', 'list'].includes(b)) return 'verify:gh-run'
  void c
  return null
}

const RANK = { review: 7, test: 6, audit: 5, push: 4, verify: 3, recon: 2 }
// shell words that carry no work of their own
const NEUTRAL = new Set(['cd', 'set-location', 'echo', 'printf', 'write-output', 'write-host', 'true', 'false', ':', 'export', 'set', 'unset', 'local',
  'for', 'do', 'done', 'if', 'then', 'else', 'elif', 'fi', 'while', 'until', 'break', 'continue', '[', '[[', 'test', 'case', 'esac', 'wc', 'cut', 'sort',
  'uniq', 'sed', 'awk', 'tr', 'xargs', 'select-object', 'where-object', 'foreach-object', 'format-table', 'out-string', 'measure-object', '{', '}', '(', ')'])
export const eligible = (key) => /^(test|audit|review):/.test(key)

const REVIEW_AGENTS = /(^|[-_:])(code-review|security-review|codex-review|claudex-loop|simplify)$|review|verifier|critic/i
const PLAN_PATH = /(^|[\\/])PLAN[^\\/]*\.md$|\.plan\.md$|(^|[\\/])docs[\\/](plans|dod)[\\/]|(^|[\\/])docs[\\/]research[\\/][^\\/]*plan[^\\/]*$/i
const BUILTIN = new Set(['Bash', 'PowerShell', 'Read', 'Write', 'Edit', 'NotebookEdit', 'Grep', 'Glob', 'WebFetch', 'WebSearch', 'Agent', 'Task', 'Skill',
  'Monitor', 'TaskStop', 'ReadNotifications', 'EnterPlanMode', 'ExitPlanMode', 'AskUserQuestion', 'TodoWrite', 'ToolSearch', 'SendMessage', 'ListAgents', 'Artifact'])
export const toolName = (n) => (BUILTIN.has(n) ? n : /^mcp__/.test(n) ? 'mcp' : 'other')

// One tool call → its phase and the safeguard segments it holds.
export function classify(name, input = {}) {
  const shell = name === 'Bash' || name === 'PowerShell'
  let segs = []
  if (shell) {
    const parts = segments(input.command ?? '')
    parts.forEach((s, i) => { const key = keyOf(s.text); if (key) segs.push({ key, sepBefore: i ? parts[i - 1].sep : null, sepAfter: s.sep }) })
  }
  if (shell && input.run_in_background) return { phase: 'wait', segs }
  if (['Monitor', 'TaskStop', 'ReadNotifications'].includes(name)) return { phase: 'wait', segs }
  // a decision card or a plan approval waits for the person: the owner's time, not Claude's
  if (['EnterPlanMode', 'ExitPlanMode', 'AskUserQuestion'].includes(name)) return { phase: 'owner', segs }
  if (['Edit', 'Write', 'NotebookEdit'].includes(name)) return { phase: PLAN_PATH.test(String(input.file_path ?? input.notebook_path ?? '')) ? 'plan' : 'build', segs }
  if (shell) {
    // a check or a push decides the phase; otherwise a program the table does not know makes it other, a sleep
    // makes it wait, and only a call made of reads alone is recon (a trailing `| tail` never makes work recon)
    let best = null
    for (const s of segs) { const c = s.key.split(':')[0]; if (RANK[c] > RANK.recon && (!best || RANK[c] > RANK[best])) best = c }
    if (best) return { phase: best, segs }
    const progs = segments(input.command ?? '').map((s) => normalize(words(s.text))[0] ?? '')
    if (progs.includes('sleep') || progs.includes('start-sleep')) return { phase: 'wait', segs }
    const unknown = segments(input.command ?? '').some((s) => { const p = normalize(words(s.text))[0] ?? ''; return p && !NEUTRAL.has(p) && !keyOf(s.text) })
    if (unknown) return { phase: 'other', segs }
    return { phase: segs.some((s) => s.key.startsWith('recon:')) ? 'recon' : 'other', segs }
  }
  if (name === 'Agent' || name === 'Task' || name === 'Skill') {
    const who = String(input.subagent_type ?? input.skill ?? input.name ?? '')
    if (who && REVIEW_AGENTS.test(who)) return { phase: 'review', segs: [{ key: name === 'Skill' ? 'review:skill' : 'review:agent' }] }
    return { phase: 'other', segs }
  }
  if (['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch'].includes(name)) return { phase: 'recon', segs }
  return { phase: 'other', segs }
}

// ---------------------------------------------------------------------------------------------------------------
// Tool results: derived features only; the text itself is dropped right here.

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g

export function textOf(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((b) => (b && b.type === 'text' ? String(b.text ?? '') : '')).join('\n')
  return ''
}

export function features(text, isError) {
  const s = String(text).replace(ANSI, '')
  const m = /^Exit code (\d+)/.exec(s)
  const head = s.slice(0, 600)
  const verdicts = [...s.matchAll(/VERDICT:(APPROVED|REVISE)\b/g)]
  const refLines = []
  for (const line of s.split(/\r?\n/)) {
    const r = /^\s*([+* !=-])?\s*(?:([0-9a-f]{7,40})\.\.\.?([0-9a-f]{7,40})|\[new branch\])\s+(\S+)\s+->\s+(\S+)(.*)$/.exec(line)
    if (r) refLines.push({ old: r[2] ?? null, new: r[3] ?? null, src: r[4], dst: r[5], forced: r[1] === '+' || /forced update/.test(r[6]), newBranch: !r[2] })
  }
  const bg = /background/i.test(head) ? /\bID:\s*([A-Za-z0-9]+)/.exec(head) : null
  return {
    exit: m ? +m[1] : isError ? null : 0,
    prefixed: !!m,
    verdict: verdicts.length ? verdicts[verdicts.length - 1][1] : null,
    heurFail: /(^|\s)[1-9]\d* (failed|failing|fail)\b/im.test(s) || /[✘✖]/.test(s) || /^(FAIL|not ok)\b/m.test(s),
    envText: /command not found|ENOENT|timed out|EACCES|is not recognized as|No such file or directory|Not inside a trusted directory/i.test(head),
    bgId: bg ? bg[1] : null,
    upToDate: /Everything up-to-date/.test(s),
    refLines,
  }
}

// The result of one check run from its features. Returns { result, heuristic }.
export function runResult(key, f) {
  if (!f) return { result: 'unknown', heuristic: false }
  if (f.exit === null || f.exit === 126 || f.exit === 127 || (f.exit !== 0 && f.envText)) return { result: 'env', heuristic: false }
  if (key === 'review:codex') return { result: f.verdict === 'REVISE' ? 'fail' : f.verdict === 'APPROVED' ? 'pass' : 'unknown', heuristic: false }
  if (f.exit !== 0) return { result: 'fail', heuristic: false }
  if (!f.prefixed && /^(test|audit):/.test(key)) return { result: f.heurFail ? 'fail' : 'pass', heuristic: true }
  return { result: 'pass', heuristic: false }
}

// ---------------------------------------------------------------------------------------------------------------
// Reading transcripts into steps

const ts = (s) => { const t = Date.parse(s); return Number.isFinite(t) ? t : null }

export function readTranscripts(files, project, range, cov) {
  const seenFile = new Set()
  const seenMsg = new Set()
  const results = new Map() // `${session}|${tool_use_id}` → { t, f }
  const resOf = (session, id) => results.get(`${session}|${id}`)
  const notes = new Map() // `${session}|${task id}` → [{ t, exit }]
  const outputReads = [] // { id, t, useId }
  const fileReads = [] // { session, t, useId, text } — the names a later call refers to; text is dropped after the join
  const pending = [] // raw steps before results are joined
  const placeCache = new Map()
  const placed = (cwd) => {
    if (!placeCache.has(cwd)) placeCache.set(cwd, inside(canon(cwd), project))
    return placeCache.get(cwd)
  }
  files.forEach((rec, fi) => {
    const fid = `t${fi + 1}`
    let st
    try { st = fs.statSync(rec.file) } catch { cov.filesSkipped++; return }
    if (st.size > MAX_FILE) { cov.filesSkipped++; cov.notes.push(`${fid}: skipped, over 200 MB`); return }
    const raw = fs.readFileSync(rec.file, 'utf8')
    const lines = raw.split('\n')
    let firstKey = null, lastCwd = null, prevT = null, lastA = null
    const fileSteps = []
    const fileNotes = [] // background notifications in this file; joined under its session once that is known
    const fileResults = new Map() // tool results in this file, likewise
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li]
      if (!line.trim()) continue
      if (line.length > MAX_LINE) { cov.linesSkippedBig++; continue }
      let o
      try { o = JSON.parse(line) } catch { cov.linesMalformed++; continue }
      if (!o || (o.type !== 'user' && o.type !== 'assistant')) continue
      if (firstKey === null && o.sessionId && o.uuid) {
        firstKey = `${o.sessionId}|${o.uuid}`
        if (seenFile.has(firstKey)) { cov.filesDuplicate++; return }
        seenFile.add(firstKey)
      }
      const t = ts(o.timestamp)
      if (o.cwd) lastCwd = o.cwd
      const cwd = o.cwd ?? lastCwd
      if (o.type === 'user') {
        const content = o.message?.content
        if (typeof content === 'string' || Array.isArray(content)) {
          const txt = typeof content === 'string' ? content : content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n')
          for (const m of String(txt).matchAll(/<task-id>([A-Za-z0-9]+)<\/task-id>[\s\S]*?(?:exit code (\d+)|<status>(failed|killed|stopped)<\/status>)/g)) {
            fileNotes.push({ id: m[1], t, exit: m[2] !== undefined ? +m[2] : 1 })
          }
        }
        if (Array.isArray(content)) for (const b of content) {
          if (b?.type !== 'tool_result' || !b.tool_use_id || fileResults.has(b.tool_use_id)) continue
          fileResults.set(b.tool_use_id, { t, f: features(textOf(b.content), !!b.is_error) })
        }
        if (t !== null) prevT = t
        continue
      }
      // assistant
      const msg = o.message ?? {}
      const sid = o.sessionId ?? '?'
      const mkey = `${sid}|${msg.id ?? `${fid}:${li}`}`
      if (lastA && lastA.mkey === mkey) {
        // the same API message continued on another line
        if (msg.usage && (msg.usage.output_tokens ?? 0) >= (lastA.usage?.output_tokens ?? -1)) lastA.usage = msg.usage
        for (const b of msg.content ?? []) if (b?.type === 'tool_use' && !lastA.uses.some((u) => u.id === b.id)) lastA.uses.push({ id: b.id, name: b.name, input: b.input ?? {}, t })
        continue
      }
      if (seenMsg.has(mkey)) { lastA = null; continue }
      seenMsg.add(mkey)
      if (!cwd) { cov.entriesUnplaced++; lastA = null; continue }
      const ok = placed(cwd)
      const uses = []
      for (const b of msg.content ?? []) if (b?.type === 'tool_use') uses.push({ id: b.id, name: b.name, input: b.input ?? {}, t })
      lastA = { mkey, sid, t, prevT, ok, cwd, branch: o.gitBranch || '(none)', usage: msg.usage ?? null, uses, sidechain: !!o.isSidechain }
      fileSteps.push(lastA)
      if (t !== null) prevT = t
    }
    const session = rec.parent ?? fileSteps.find((a) => a.sid !== '?')?.sid ?? fid
    // task ids are per session: another session may reuse one
    for (const nt of fileNotes) { const k = `${session}|${nt.id}`; if (!notes.has(k)) notes.set(k, []); notes.get(k).push(nt) }
    for (const [id, r] of fileResults) { const k = `${session}|${id}`; if (!results.has(k)) results.set(k, r) }
    if (rec.parent && !fileSteps.length) return
    for (const a of fileSteps) {
      if (!a.ok) continue
      const u = a.usage ?? {}
      const tok = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0)
      const cr = u.cache_read_input_tokens ?? 0
      // model time: from the previous entry to this message, the time Claude spent producing it
      let gen = a.prevT === null || a.t === null ? null : a.t - a.prevT
      if (gen !== null && gen < 0) gen = null
      if (gen !== null) gen = Math.min(gen, CAP_TALK)
      if (!a.uses.length) {
        if (a.t === null || a.t < range.since || a.t >= range.until) continue
        pending.push({ session, branch: a.branch, t0: a.t, t1: a.t, model: gen, dur: 0, phase: 'talk', tool: 'talk', segs: [], tok, cr, fid })
        continue
      }
      const n = a.uses.length
      for (const use of a.uses) {
        const t0 = use.t ?? a.t
        if (t0 === null || t0 < range.since || t0 >= range.until) continue
        const { phase, segs } = classify(use.name, use.input)
        const refText = `${use.input.command ?? ''} ${use.input.file_path ?? ''} ${use.input.path ?? ''}`
        const ref = /([A-Za-z0-9]+)\.output\b/.exec(refText)
        if (ref) outputReads.push({ session, id: ref[1], t: t0, useId: use.id })
        fileReads.push({ session, t: t0, useId: use.id, text: refText })
        const sinks = segs.some((s) => s.key === 'review:codex') ? redirectTargets(use.input.command ?? '') : []
        pending.push({ session, branch: a.branch, t0, useId: use.id, phase, tool: toolName(use.name), segs, tok: tok / n, cr: cr / n, model: gen === null ? null : gen / n, sinks, fid,
          bg: (use.name === 'Bash' || use.name === 'PowerShell') && !!use.input.run_in_background,
          pushArgs: segs.some((s) => s.key === 'push:git-push') ? pushTarget(use.input.command ?? '', project, a.cwd) : null })
      }
    }
  })
  // join results
  const steps = []
  for (const p of pending) {
    if (p.model === null) cov.durationsUnknown++
    if (p.phase === 'talk') { steps.push({ ...p, model: p.model ?? 0 }); continue }
    const r = resOf(p.session, p.useId)
    let dur = r && r.t !== null ? r.t - p.t0 : null
    if (dur !== null && dur < 0) dur = null
    if (dur === null) cov.durationsUnknown++
    if (dur !== null && dur > CAP_TOOL && !(r?.f?.bgId)) { dur = CAP_TOOL; cov.durationsCapped++ }
    let f = r ? r.f : null
    let bgEnd = null
    // a call that went to the background (asked for, or moved there on timeout) reports later
    if (f && f.bgId) {
      // the first notification of this session's task id at or after the call; an earlier one is another task's
      const note = (notes.get(`${p.session}|${f.bgId}`) ?? []).filter((x) => x.t !== null && x.t >= p.t0).sort((x, y) => x.t - y.t)[0] ?? null
      if (note) bgEnd = note.t
      const read = outputReads.find((x) => x.session === p.session && x.id === f.bgId && x.t >= p.t0)
      const rf = read ? resOf(p.session, read.useId)?.f : null
      f = note ? { ...(rf ?? features('', false)), exit: note.exit, prefixed: true, bgId: null, refLines: rf?.refLines ?? [] }
        : rf ? { ...rf, exit: 0, prefixed: false, bgId: null } : null
      // its time runs to the notification, not to the immediate acknowledgement
      if (bgEnd !== null) {
        if (dur === null) cov.durationsUnknown--
        dur = bgEnd - p.t0
        if (dur > CAP_TOOL) { dur = CAP_TOOL; cov.durationsCapped++ }
      }
    }
    // a Codex review that wrote to its own file: the verdict is in a later call that reads that file (same session, ≤ 6 h)
    if (p.sinks.length && !(f && f.verdict)) {
      const later = fileReads.filter((x) => x.session === p.session && x.t > p.t0 && x.t <= p.t0 + 6 * 3600 * SEC && x.useId !== p.useId && p.sinks.some((s) => x.text.includes(s)))
      for (const x of later) {
        const rf = resOf(p.session, x.useId)?.f
        if (rf && rf.verdict) { f = { ...(f ?? features('', false)), verdict: rf.verdict, envText: (f?.envText ?? false) || rf.envText }; break }
      }
    }
    steps.push({ ...p, model: p.model ?? 0, t1: dur === null ? p.t0 : p.t0 + dur, dur, f, bgEnd })
  }
  fileReads.length = 0
  steps.sort((x, y) => x.t0 - y.t0 || (x.fid < y.fid ? -1 : x.fid > y.fid ? 1 : 0))
  return steps
}

// Files a command writes its output to (`> f`, `>> f`, `-o f`, `--output f`), by base name, for following a review
// into the call that later reads it. Names under 5 characters or without a dot are ignored (too easy to match).
export function redirectTargets(cmd) {
  const out = new Set()
  for (const m of String(cmd).matchAll(/(?:\d?>>?|\s-o|\s--output(?:-last-message)?)\s*=?\s*("[^"]+"|'[^']+'|[^\s;&|<>]+)/g)) {
    const name = base(m[1].replace(/^["']|["']$/g, '').replace(/\$\{?\w+\}?[\\/]/g, ''))
    if (name.length >= 5 && name.includes('.') && name !== 'null') out.add(name)
  }
  return [...out]
}

// `git push [options] [remote] [refspec…]` → what it names, for reflog compatibility.
// `elsewhere` is true when an earlier `cd` or the push's own `git -C` points outside the project, or to a place
// written with a variable: that push belongs to another repository and is not this project's.
export function pushTarget(cmd, project = null, cwd = null) {
  let here = cwd
  const outside = (dir) => {
    if (!project) return false
    if (/[$%`]/.test(dir)) return true
    const abs = path.resolve(here ?? project, dir.replace(/^\/([a-zA-Z])\//, '$1:/'))
    return !inside(canon(abs), project)
  }
  let away = false
  for (const s of segments(cmd)) {
    const raw = words(s.text).filter((x) => !/^\d?[<>]/.test(x) && !/^&?>/.test(x))
    const p = base(raw[0] ?? '')
    if ((p === 'cd' || p === 'set-location' || p === 'pushd') && raw[1]) { away = outside(raw[1]); if (!away) here = path.resolve(here ?? project ?? '.', raw[1].replace(/^\/([a-zA-Z])\//, '$1:/')); continue }
    const ci = raw.indexOf('-C')
    const t = normalize(raw)
    if (t[0] !== 'git' || t[1] !== 'push') continue
    // options that take a separate value, `--repo <remote>`, and `--` before the positionals
    const pos = []
    let repo = null
    for (let i = 2; i < t.length; i++) {
      const x = t[i]
      if (x === '--') { pos.push(...t.slice(i + 1)); break }
      if (x === '--repo') { repo = t[++i] ?? null; continue }
      if (x.startsWith('--repo=')) { repo = x.slice(7); continue }
      if (['--receive-pack', '--exec', '-o', '--push-option'].includes(x)) { i++; continue }
      if (x.startsWith('-')) continue
      pos.push(x)
    }
    const remote = repo ?? pos[0] ?? null
    // a URL or a path as the remote is another repository, never this project's named remote
    const urlOrPath = remote !== null && /[\\/:]|\.git$/.test(remote)
    const elsewhere = away || urlOrPath || (p === 'git' && ci > 0 && raw[ci + 1] !== undefined && outside(raw[ci + 1]))
    const dsts = pos.slice(repo === null ? 1 : 0).map((r) => r.replace(/^\+/, '').split(':').pop().replace(/^refs\/heads\//, '')).filter(Boolean)
    return { remote, dsts, elsewhere }
  }
  return { remote: null, dsts: [], elsewhere: away }
}

// ---------------------------------------------------------------------------------------------------------------
// Git, read-only

const GIT_SUBS = new Set(['log', 'rev-list', 'rev-parse', 'show', 'for-each-ref', 'reflog', 'blame'])
const GIT_ENV = { GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', PAGER: 'cat', GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' }

export function rev(s) {
  if (typeof s !== 'string' || s.startsWith('-') || !(/^[0-9a-f]{7,40}$/.test(s) || /^refs\/[A-Za-z0-9._\/-]+$/.test(s))) throw new Error('refused revision')
  return s
}

export function git(project, args) {
  if (!GIT_SUBS.has(args[0]) || (args[0] === 'reflog' && args[1] !== 'show')) throw new Error(`refused: git ${args[0]}`)
  return execFileSync('git', ['--no-pager', '-C', project, ...args], { env: { ...process.env, ...GIT_ENV }, maxBuffer: MAX_OUT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

function tryGit(project, args) { try { return git(project, args) } catch { return null } }

export function readReflog(project) {
  const refs = (tryGit(project, ['for-each-ref', '--format=%(refname)', 'refs/remotes']) ?? '').split('\n').filter((r) => r && !/\/HEAD$/.test(r))
  const entries = []
  for (const ref of refs) {
    const out = tryGit(project, ['reflog', 'show', '--date=unix', '--format=%H%x09%gd%x09%gs', rev(ref), '--'])
    if (!out) continue
    const rows = out.split('\n').filter(Boolean).map((l) => l.split('\t'))
    const m = /^refs\/remotes\/([^/]+)\/(.+)$/.exec(ref)
    if (!m) continue
    rows.forEach((r, i) => {
      if (!/^update by push/.test(r[2] ?? '')) return
      const tm = /@\{(\d+)\}/.exec(r[1] ?? '')
      if (!tm) return
      const older = rows[i + 1]
      entries.push({ ref, remote: m[1], branch: m[2], new: r[0], old: older ? older[0] : null, t: +tm[1] * SEC, used: false })
    })
  }
  return { refs, entries }
}

// Push calls ↔ reflog entries: compatible (remote, destination) and one-to-one. An entry inside two calls' windows,
// or a call with two entries for the same ref, is ambiguous: the call is unresolved and no entry is given to it.
export function matchPushes(pushSteps, entries) {
  const cands = new Map()
  for (const s of pushSteps) {
    const lo = s.t0 - PUSH_SLACK, hi = (s.bgEnd ?? s.t1) + PUSH_SLACK
    cands.set(s, entries.filter((e) => e.t >= lo && e.t <= hi && (!s.pushArgs.remote || s.pushArgs.remote === e.remote) &&
      (!s.pushArgs.dsts.length || s.pushArgs.dsts.includes(e.branch))))
  }
  const claims = new Map()
  for (const es of cands.values()) for (const e of es) claims.set(e, (claims.get(e) ?? 0) + 1)
  const out = new Map()
  for (const s of pushSteps) {
    const es = cands.get(s)
    const perRef = new Map()
    for (const e of es) perRef.set(e.ref, [...(perRef.get(e.ref) ?? []), e])
    const ambiguous = cands.get(s).some((e) => claims.get(e) > 1) || [...perRef.values()].some((v) => v.length > 1)
    out.set(s, { ambiguous, entries: ambiguous ? [] : es })
  }
  return out
}

function revList(project, args) {
  const out = tryGit(project, ['rev-list', ...args])
  return out === null ? null : out.split('\n').filter(Boolean)
}

function parseLog(out) {
  // %x1e%H%x09%ct%x09%P%x1f%B%x1f then name-status lines
  const commits = []
  for (const chunk of out.split('\x1e')) {
    if (!chunk.trim()) continue
    const a = chunk.indexOf('\x1f'), b = chunk.indexOf('\x1f', a + 1)
    const [h, ct, ps] = chunk.slice(0, a).trim().split('\t')
    const parents = (ps ?? '').split(' ').filter(Boolean)
    const body = chunk.slice(a + 1, b)
    const files = new Set()
    for (const line of chunk.slice(b + 1).split('\n')) {
      const p = line.split('\t')
      if (p.length < 2) continue
      for (const f of p.slice(1)) files.add(f)
    }
    commits.push({ h, t: +ct * SEC, body, files, parents })
  }
  return commits
}

const LOG_FMT = '--format=%x1e%H%x09%ct%x09%P%x1f%B%x1f'

// SZZ: the commits that last wrote the lines a fix commit deletes or changes, read by blaming its parent. Pure
// additions blame nothing. Returns null when git cannot answer (the caller counts it).
const BLAME_MAX_LINES = 3000
// sinceMs: lines older than this cannot belong to a candidate, so blame stops walking there (boundary commits)
export function blameFix(project, c, files, sinceMs = null) {
  if (c.parents.length !== 1) return null
  const parent = rev(c.parents[0])
  const out = new Set()
  for (const f of files) {
    const diff = tryGit(project, ['show', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', '--format=', rev(c.h), '--', f])
    if (diff === null) return null
    const ranges = []
    let lines = 0
    for (const m of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/gm)) {
      const start = +m[1], n = m[2] === undefined ? 1 : +m[2]
      if (n > 0 && start > 0) { ranges.push(`-L${start},+${n}`); lines += n }
    }
    if (!ranges.length) continue
    if (lines > BLAME_MAX_LINES) return null
    const since = sinceMs === null ? [] : [`--since=${Math.floor(sinceMs / SEC)}`]
    const bl = tryGit(project, ['blame', '-w', '--porcelain', ...since, ...ranges, parent, '--', f])
    if (bl === null) return null
    // a boundary commit (where --since stopped the walk) is older than every candidate commit, so it never matches one
    for (const m of bl.matchAll(/^([0-9a-f]{40}) \d+ \d+/gm)) out.add(m[1])
  }
  return out
}
function commitInfo(project, shas) {
  const out = []
  for (let i = 0; i < shas.length; i += 100) {
    const r = tryGit(project, ['log', '--no-walk=unsorted', '--no-color', '--no-ext-diff', '--no-textconv', '--name-status', '-M', LOG_FMT, ...shas.slice(i, i + 100).map(rev), '--'])
    if (r !== null) out.push(...parseLog(r).map((c) => ({ h: c.h, t: c.t, files: c.files })))
  }
  return out
}

// ---------------------------------------------------------------------------------------------------------------
// Items, checks, follow-ups

const FIX_RE = /\b(fix(es|ed)?|bug|hotfix|regression|broke(n)?)\b/i // matched on the subject line only
// Record files: logs, plans and indexes that every item touches. An overlap on one of these is not rework.
// record files: project documentation and the agent's own logs. A commit that only updates them reports work, it
// does not rework it (spot-checked 11-28: "records: E376 FIXED" commits overlapping on docs/testing and docs/road-to-done)
// test files: a fix adds its regression test to a shared test file, so a test file alone never makes an overlap
// (spot-checked 11-28: three unrelated fixes linked to one item through a selftest registry)
const TEST_FILE_RE = /([._-](test|tests|spec|selftest)\.[a-z0-9]+$|(^|\/)(tests?|__tests__|spec|fixtures?|__fixtures__)\/|(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|[^/]+\.lock)$)/i
const RECORD_RE = /(^|\/)(docs\/|\.orchestration\/|CHANGELOG[^/]*$|BACKLOG[^/]*$|[^/]*\.reviews\.md$|HISTORY[^/]*$)/i
const REVERT_RE = /This reverts commit ([0-9a-f]{7,40})/g

function union(intervals) {
  const xs = intervals.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0])
  let total = 0, cs = null, ce = null
  for (const [a, b] of xs) {
    if (cs === null || a > ce) { if (cs !== null) total += ce - cs; cs = a; ce = b } else ce = Math.max(ce, b)
  }
  if (cs !== null) total += ce - cs
  return total
}

export function checkRuns(step) {
  const el = step.segs.filter((s) => eligible(s.key))
  if (!el.length) return []
  const dur = (step.dur ?? 0) / SEC
  if (el.length === 1) {
    const r = runResult(el[0].key, step.f)
    return [{ key: el[0].key, t: step.t0, sec: dur, tok: step.tok, result: r.result, heuristic: r.heuristic }]
  }
  // Several checks share one result. Only "all joined by && and the call passed" proves each ran and passed;
  // otherwise a short-circuited check may never have run, so the call is one compound run and no check key gets one.
  const allAnd = el.every((s, i) => i === 0 || s.sepBefore === '&&')
  const r = runResult(el[0].key, step.f)
  if (allAnd && r.result === 'pass' && !r.heuristic && el.every((s) => s.key !== 'review:codex')) {
    return el.map((s) => ({ key: s.key, t: step.t0, sec: dur / el.length, tok: step.tok / el.length, result: 'pass', heuristic: false }))
  }
  return [{ key: 'compound', t: step.t0, sec: dur, tok: step.tok, result: 'compound', heuristic: false }]
}

export function outcomes(runs, steps) {
  // runs in time order, each with .t; steps of the same item for build detection
  const builds = steps.filter((s) => s.phase === 'build').map((s) => s.t0)
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i]
    if (r.outcome) continue
    if (r.result === 'env') { r.outcome = 'env'; continue }
    if (r.result === 'compound' || r.result === 'unknown') { r.outcome = r.result; continue }
    if (r.result === 'pass') { r.outcome = 'clean'; continue }
    const j = runs.findIndex((x, k) => k > i && x.key === r.key && x.result === 'pass')
    if (j < 0) { r.outcome = 'unresolved'; continue }
    const fixed = builds.some((t) => t > r.t && t < runs[j].t)
    r.outcome = fixed ? 'remediated' : 'flaky'
  }
  return runs
}

export function scan(o, now = Date.now()) {
  if (!o['--project']) throw new UsageError('scan needs --project <dir>')
  const projectIn = path.resolve(o['--project'])
  if (!isDir(projectIn)) throw new UsageError('--project is not a folder')
  const project = canon(projectIn)
  const range = parseRange(o, now)
  const cov = { files: 0, filesSkipped: 0, filesDuplicate: 0, linesMalformed: 0, linesSkippedBig: 0, entriesUnplaced: 0, durationsUnknown: 0,
    durationsCapped: 0, heuristicResults: 0, compoundRuns: 0, pushUnresolved: 0, pushAmbiguous: 0, itemsUnresolved: 0, itemsApprox: 0, refsRead: 0,
    branchesMissing: 0, notes: [], ci: { read: false } }
  const files = transcriptFiles(projectIn, o['--transcripts'])
  cov.files = files.length
  const steps = readTranscripts(files, project, range, cov)
  const gitRoot = tryGit(projectIn, ['rev-parse', '--show-toplevel']) !== null
  const reflog = gitRoot ? readReflog(projectIn) : { refs: [], entries: [] }

  // pushes: compatible, one-to-one reflog matching
  cov.pushElsewhere = steps.filter((s) => s.pushArgs?.elsewhere).length
  // a background push ends when its task notification arrives; without one it cannot be placed
  const pushSteps = steps.filter((s) => s.pushArgs && !s.pushArgs.elsewhere && s.f && s.f.exit === 0 && (!s.bg || s.bgEnd !== null))
  cov.pushNoResult = steps.filter((s) => s.pushArgs && !s.pushArgs.elsewhere && (!s.f || (s.bg && s.bgEnd === null))).length
  const matched = matchPushes(pushSteps, reflog.entries)
  for (const s of pushSteps) {
    const m = matched.get(s)
    if (m.ambiguous) { s.push = { unresolved: true, updates: [] }; cov.pushAmbiguous++; continue }
    const es = m.entries
    let updates = es.map((e) => ({ src: e.branch, dst: e.branch, remote: e.remote, old: e.old, new: e.new, forced: false, newBranch: !e.old }))
    if (!updates.length && s.f.refLines.length) updates = s.f.refLines.map((r) => ({ src: r.src.replace(/^refs\/heads\//, ''), dst: r.dst.replace(/^refs\/heads\//, ''), remote: s.pushArgs.remote ?? 'origin', old: r.old, new: r.new, forced: r.forced, newBranch: r.newBranch }))
      .filter((u) => !/^refs\/tags\//.test(u.dst))
    if (!updates.length && s.f.upToDate) { s.push = null; continue }
    s.push = updates.length ? { unresolved: false, updates } : { unresolved: true, updates: [] }
  }

  // items: per session, per branch, closed by each ref update
  const bySession = new Map()
  for (const s of steps) { if (!bySession.has(s.session)) bySession.set(s.session, []); bySession.get(s.session).push(s) }
  const items = []
  for (const [session, ss] of bySession) {
    const open = new Map()
    for (const s of ss) {
      if (!open.has(s.branch)) open.set(s.branch, [])
      open.get(s.branch).push(s)
      if (!s.push) continue
      if (s.push.unresolved) { cov.pushUnresolved++; items.push({ session, steps: open.get(s.branch), pushAt: s.bgEnd ?? s.t1, updates: [], unresolved: true, state: 'pushed' }); open.set(s.branch, []); continue }
      for (const u of s.push.updates) {
        const mine = open.get(u.src)
        if (mine && mine.length) { items.push({ session, steps: mine, pushAt: s.bgEnd ?? s.t1, updates: [u], state: 'pushed' }); open.set(u.src, []) }
        else items.push({ session, steps: [], pushAt: s.bgEnd ?? s.t1, updates: [u], state: 'no-session-effort' })
      }
    }
    for (const [, rest] of open) if (rest.length) items.push({ session, steps: rest, pushAt: null, updates: [], state: 'open' })
  }

  // commits per item
  const remoteRefs = new Set(reflog.refs)
  for (const it of items) {
    if (it.state === 'open' || it.unresolved) continue
    const shas = new Set()
    for (const u of it.updates) {
      if (!u.new || !/^[0-9a-f]{7,40}$/.test(u.new)) { it.unresolved = true; continue }
      let list
      if (u.old && /^[0-9a-f]{7,40}$/.test(u.old)) list = revList(projectIn, [`${rev(u.old)}..${rev(u.new)}`, '--'].map((x) => x))
      else {
        const others = [...remoteRefs].filter((r) => r !== `refs/remotes/${u.remote}/${u.dst}`).map(rev)
        list = revList(projectIn, [rev(u.new), ...(others.length ? ['--not', ...others] : []), '--'])
        it.approx = true
      }
      if (list === null) { it.unresolved = true; continue }
      if (u.forced) it.forced = true
      for (const h of list) shas.add(h)
    }
    it.commits = commitInfo(projectIn, [...shas])
    it.files = new Set(it.commits.flatMap((c) => [...c.files]))
  }
  for (const it of items) { if (it.unresolved) cov.itemsUnresolved++; if (it.approx) cov.itemsApprox++ }

  // follow-up history
  const pushed = items.filter((it) => it.state !== 'open' && !it.unresolved && it.pushAt !== null)
  const histRefs = new Set()
  for (const it of pushed) for (const u of it.updates) {
    const r = `refs/remotes/${u.remote}/${u.dst}`
    if (remoteRefs.has(r)) histRefs.add(r); else cov.branchesMissing++
  }
  for (const remote of new Set(pushed.flatMap((it) => it.updates.map((u) => u.remote)))) {
    const head = tryGit(projectIn, ['rev-parse', '--symbolic-full-name', rev(`refs/remotes/${remote}/HEAD`)])
    const def = head && head.trim() ? head.trim() : ['main', 'master'].map((b) => `refs/remotes/${remote}/${b}`).find((r) => remoteRefs.has(r))
    if (def && remoteRefs.has(def)) histRefs.add(def)
  }
  cov.refsRead = histRefs.size
  let history = []
  if (pushed.length && histRefs.size) {
    const first = Math.min(...pushed.map((it) => it.pushAt))
    const out = tryGit(projectIn, ['log', '--no-color', '--no-ext-diff', '--no-textconv', '--name-status', '-M', LOG_FMT,
      `--since=${new Date(first).toISOString()}`, `--until=${new Date(range.gitEnd).toISOString()}`, ...[...histRefs].map(rev), '--'])
    history = out ? parseLog(out).sort((a, b) => a.t - b.t) : []
  }
  for (const it of pushed) { it.mature = it.pushAt + range.fixWindowMs <= range.gitEnd; it.fu = { fix: 0, revert: 0, hashes: [] } }
  // record files (logs, plans, indexes) never make an overlap; a project's main file is kept even when every item
  // touches it, because rework there is the signal
  const shared = (f) => RECORD_RE.test(f) || TEST_FILE_RE.test(f)
  cov.sharedFiles = new Set(pushed.flatMap((it) => [...it.files].filter(shared))).size
  const own = new Map()
  for (const it of pushed) for (const c of it.commits) own.set(c.h, it)
  for (const c of history) {
    const reverted = [...c.body.matchAll(REVERT_RE)].map((m) => m[1])
    if (reverted.length) {
      const hit = new Set()
      for (const r of reverted) for (const it of pushed) if (it.commits.some((x) => x.h.startsWith(r)) && c.t > it.pushAt && c.t <= it.pushAt + range.fixWindowMs) hit.add(it)
      for (const it of hit) { it.fu.revert++; it.fu.hashes.push(c.h) }
      continue
    }
    if (!FIX_RE.test(c.body.split('\n')[0])) continue
    // a cheap file-overlap filter first, then SZZ decides: an item is charged only when the fix changes lines its
    // own commits wrote (a hub file every fix touches no longer links unrelated work)
    const cand = pushed.filter((it) => own.get(c.h) !== it && c.t > it.pushAt && c.t <= it.pushAt + range.fixWindowMs && [...c.files].some((f) => !shared(f) && it.files.has(f)))
    if (!cand.length) continue
    const files = [...c.files].filter((f) => !shared(f) && cand.some((it) => it.files.has(f)))
    const oldest = Math.min(...cand.flatMap((it) => it.commits.map((x) => x.t)))
    const blamed = blameFix(projectIn, c, files, oldest - SEC)
    if (blamed === null) { cov.fixesUnblamed = (cov.fixesUnblamed ?? 0) + 1; continue }
    cov.fixesBlamed = (cov.fixesBlamed ?? 0) + 1
    for (const it of cand) {
      if (!it.commits.some((x) => blamed.has(x.h))) continue
      it.fu.fix++
      it.fu.hashes.push(c.h)
    }
  }

  // CI (opt-in, the one network read)
  if (o['--ci']) {
    cov.ci = { read: true, commitsQueried: 0, commitsNoRuns: 0, errors: 0, capped: false }
    const wf = new Map()
    let budget = CI_COMMIT_CAP
    for (const it of pushed.filter((x) => x.mature)) {
      it.ci = { failure: 0, flaky: 0, other: 0 }
      for (const c of it.commits) {
        if (budget-- <= 0) { cov.ci.capped = true; break }
        cov.ci.commitsQueried++
        let runs
        try {
          runs = JSON.parse(execFileSync('gh', ['run', 'list', '--commit', rev(c.h), '--json', 'databaseId,workflowDatabaseId,attempt,conclusion,status,headSha', '--limit', '100'],
            { cwd: projectIn, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: MAX_OUT }))
        } catch { cov.ci.errors++; continue }
        if (!runs.length) { cov.ci.commitsNoRuns++; continue }
        const groups = new Map()
        for (const r of runs) { const k = r.workflowDatabaseId; if (!wf.has(k)) wf.set(k, `w${wf.size + 1}`); groups.set(k, [...(groups.get(k) ?? []), r]) }
        for (const g of groups.values()) {
          g.sort((a, b) => a.databaseId - b.databaseId || a.attempt - b.attempt)
          const last = g[g.length - 1].conclusion
          if (last === 'failure') it.ci.failure++
          else if (last === 'success' && g.some((r) => r.conclusion === 'failure')) it.ci.flaky++
          else if (['cancelled', 'skipped', 'startup_failure'].includes(last)) it.ci.other++
        }
      }
    }
    cov.ci.workflows = wf.size
  }

  // order, pseudonyms, figures
  items.sort((a, b) => (a.pushAt ?? Infinity) - (b.pushAt ?? Infinity) || (a.steps[0]?.t0 ?? 0) - (b.steps[0]?.t0 ?? 0))
  const sessOrder = [...bySession.keys()].sort((a, b) => bySession.get(a)[0].t0 - bySession.get(b)[0].t0)
  const sname = new Map(sessOrder.map((s, i) => [s, `s${i + 1}`]))
  const diag = !!o['--diagnostic']
  const outItems = items.map((it, i) => {
    const phases = {}
    let sum = 0
    for (const s of it.steps) {
      const p = (phases[s.phase] ||= { sec: 0, model: 0, tok: 0, cr: 0, calls: 0 })
      p.sec += (s.dur ?? 0) / SEC; p.model += s.model / SEC; p.tok += s.tok; p.cr += s.cr; p.calls++
      sum += ((s.dur ?? 0) + s.model) / SEC
    }
    const wall = union(it.steps.map((s) => [s.t0 - s.model, s.t0 + (s.dur ?? 0)])) / SEC
    const runs = it.steps.flatMap(checkRuns)
    outcomes(runs, it.steps)
    for (const r of runs) { if (r.heuristic) cov.heuristicResults++; if (r.result === 'compound') cov.compoundRuns++ }
    let round = 0
    const allRuns = runs
    for (let k = 0; k < allRuns.length; k++) {
      const r = allRuns[k]
      if (r.key !== 'review:codex') continue
      r.round = ++round
      // what the round changed: the edits before the next Codex round (other checks in between do not end it)
      const next = allRuns.slice(k + 1).find((x) => x.key === 'review:codex')
      const end = next ? next.t : Infinity
      r.editsAfter = it.steps.filter((s) => s.phase === 'build' && s.t0 > r.t && s.t0 < end).length
    }
    const longFg = it.steps.filter((s) => (s.tool === 'Bash' || s.tool === 'PowerShell') && !s.bg && (s.dur ?? 0) >= 2 * MIN)
    const out = {
      id: `i${i + 1}`, session: sname.get(it.session), state: it.state, pushAt: it.pushAt === null ? null : new Date(it.pushAt).toISOString(),
      firstAt: it.steps[0] ? new Date(it.steps[0].t0).toISOString() : null,
      mature: it.state !== 'open' && !it.unresolved ? !!it.mature : false, unresolved: !!it.unresolved, approx: !!it.approx, forced: !!it.forced,
      commits: it.commits ? it.commits.length : 0, files: it.files ? it.files.size : 0, steps: it.steps.length,
      sumSec: round2(sum), wallSec: round2(wall), phases: mapVals(phases, (p) => ({ sec: round2(p.sec), model: round2(p.model), tok: Math.round(p.tok), cr: Math.round(p.cr), calls: p.calls })),
      checks: runs.map((r) => ({ key: r.key, at: new Date(r.t).toISOString(), sec: round2(r.sec), tok: Math.round(r.tok), result: r.result, outcome: r.outcome,
        heuristic: r.heuristic, ...(r.round ? { round: r.round, editsAfter: r.editsAfter } : {}) })),
      hasTests: it.steps.some((s) => s.segs.some((g) => /^test:/.test(g.key))),
      longForeground: { sec: round2(longFg.reduce((a, s) => a + s.dur / SEC, 0)), keys: [...new Set(longFg.flatMap((s) => s.segs.filter((g) => eligible(g.key)).map((g) => g.key)))].sort() },
      followUps: it.fu ? { fix: it.fu.fix, revert: it.fu.revert } : null,
      ci: it.ci ?? null,
    }
    if (diag) { out.sessionId = it.session; out.commitHashes = (it.commits ?? []).map((c) => c.h.slice(0, 10)); out.followUpHashes = (it.fu?.hashes ?? []).map((h) => h.slice(0, 10)) }
    return out
  })
  return {
    tool: 'lss-development', v: 1, version: VERSION, diagnostic: diag ? 'contains session ids and commit hashes: do not share' : false,
    range: { since: iso(range.since), until: iso(range.until), gitEnd: iso(range.gitEnd), fixWindowDays: range.fixWindow },
    coverage: cov, sessions: sessOrder.length, items: outItems,
  }
}

const round2 = (x) => Math.round(x * 100) / 100
const iso = (t) => new Date(t).toISOString()
const mapVals = (o, f) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, f(v)]))

// ---------------------------------------------------------------------------------------------------------------
// Report

const PHASES = ['recon', 'plan', 'build', 'test', 'audit', 'review', 'push', 'verify', 'wait', 'talk', 'owner', 'other']
const EXP_RE = /^(skip-alt|skip-round|tests-first|investigate-bg):((?:test|audit|review):[a-z0-9-]+(?::\d+)?|test:any)@(\d{4}-\d{2}-\d{2})$/

export function parseExperiment(id) {
  const m = EXP_RE.exec(id)
  if (!m) throw new UsageError('--experiment is not an experiment id (kind:key@YYYY-MM-DD)')
  parseDay(m[3], '--experiment date')
  return { id, kind: m[1], key: m[2], start: Date.parse(`${m[3]}T00:00:00Z`) }
}

function fmtDur(sec) {
  if (sec < 60) return `${Math.round(sec)} s`
  if (sec < 3600) return `${(sec / 60).toFixed(1)} min`
  return `${(sec / 3600).toFixed(1)} h`
}
const fmtTok = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)} M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)} k` : `${Math.round(n)}`)
const pctOf = (a, b) => (b ? `${Math.round((100 * a) / b)} %` : '–')
const rate = (n, d, min = 5) => (d < min ? `${n} of ${d} (too few for a rate)` : `${n} / ${d} = ${Math.round((100 * n) / d)} %`)
const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 }
const events = (it) => (it.followUps ? it.followUps.fix + it.followUps.revert : 0)

export function analyse(L, minItems = 5) {
  const items = L.items
  const pushed = items.filter((i) => i.state !== 'open' && !i.unresolved)
  const mature = pushed.filter((i) => i.mature)
  const effortItems = items.filter((i) => i.state !== 'no-session-effort')
  const phase = Object.fromEntries(PHASES.map((p) => [p, { sec: 0, model: 0, tok: 0, cr: 0, calls: 0 }]))
  let sum = 0, wall = 0
  for (const it of effortItems) {
    wall += it.wallSec
    for (const [p, v] of Object.entries(it.phases)) {
      const t = (phase[p] ||= { sec: 0, model: 0, tok: 0, cr: 0, calls: 0 })
      t.sec += v.sec; t.model += v.model ?? 0; t.tok += v.tok; t.cr += v.cr; t.calls += v.calls
      if (p !== 'owner') sum += v.sec + (v.model ?? 0)
    }
  }
  const checks = {}
  for (const it of effortItems) for (const c of it.checks) {
    const k = (checks[c.key] ||= { runs: 0, sec: 0, tok: 0, remediated: 0, flaky: 0, env: 0, unresolved: 0, compound: 0, unknown: 0, clean: 0 })
    k.runs++; k.sec += c.sec; k.tok += c.tok; k[c.outcome]++
  }
  const rounds = {}
  const eligibleRounds = {}
  for (const it of effortItems) {
    const cs = it.checks.filter((c) => c.round)
    cs.forEach((c, i) => {
      const r = (rounds[c.round] ||= { runs: 0, remediated: 0 })
      r.runs++; if (c.outcome === 'remediated') r.remediated++
      if (c.round >= 2 && cs[i - 1] && cs[i - 1].editsAfter <= 1) { const e = (eligibleRounds[c.round] ||= { runs: 0, remediated: 0 }); e.runs++; if (c.outcome === 'remediated') e.remediated++ }
    })
  }
  const fu = { mature: mature.length, fix: mature.reduce((a, i) => a + i.followUps.fix, 0), revert: mature.reduce((a, i) => a + i.followUps.revert, 0),
    withEvent: mature.filter((i) => events(i) > 0).length, pending: pushed.length - mature.length }
  const ci = L.coverage.ci.read ? mature.reduce((a, i) => ({ failure: a.failure + (i.ci?.failure ?? 0), flaky: a.flaky + (i.ci?.flaky ?? 0), other: a.other + (i.ci?.other ?? 0) }), { failure: 0, flaky: 0, other: 0 }) : null
  const comparisons = []
  for (const key of Object.keys(checks).sort()) {
    const ran = mature.filter((i) => i.checks.some((c) => c.key === key)), not = mature.filter((i) => !i.checks.some((c) => c.key === key))
    if (ran.length >= 5 && not.length >= 5) comparisons.push({ key, ran: [ran.filter((i) => events(i) > 0).length, ran.length], not: [not.filter((i) => events(i) > 0).length, not.length] })
  }
  // experiments
  const day = L.range.until.slice(0, 10) === new Date(Date.parse(L.range.until)).toISOString().slice(0, 10) ? new Date(Date.parse(L.range.until) - 1).toISOString().slice(0, 10) : L.range.until.slice(0, 10)
  const exps = []
  if (mature.length >= minItems) {
    for (const [key, k] of Object.entries(checks).sort()) {
      if (k.runs >= 10 && k.remediated === 0 && sum > 0 && k.sec >= 0.1 * sum) {
        exps.push({ id: `skip-alt:${key}@${day}`, signal: `${key}: ${k.runs} runs, 0 remediated failures, ${pctOf(k.sec, sum)} of active time`,
          change: `Skip ${key} on alternate items from ${day} (the 2nd, 4th, … item pushed after that date).`,
          uncertainty: `0 in ${k.runs} runs: with this little data the true rate could still be up to about ${Math.round(300 / k.runs)} % (rule of three).`,
          stop: 'Stop at the first follow-up fix or revert on a mature item since the start date where the check did not run.' })
      }
    }
    for (const [rk, e] of Object.entries(eligibleRounds)) {
      if (e.runs >= 10 && e.remediated / e.runs < 0.1) exps.push({ id: `skip-round:review:codex:${rk}@${day}`,
        signal: `Codex round ${rk} after a round with ≤ 1 edit: ${e.runs} rounds, ${e.remediated} remediated failures`,
        change: `Skip Codex round ${rk} when round ${rk - 1} was followed by at most one edit.`,
        uncertainty: `${e.remediated} in ${e.runs}: a small sample; the true rate could be up to about ${Math.round((100 * (e.remediated + 3)) / e.runs)} %.`,
        stop: 'Stop at the first follow-up fix or revert on a mature item since the start date where the round was skipped.' })
    }
    const noT = mature.filter((i) => !i.hasTests), yesT = mature.filter((i) => i.hasTests)
    const noRate = noT.length ? noT.filter((i) => events(i) > 0).length / noT.length : 0
    if (noT.length >= 5 && yesT.length >= 5 && noRate >= 0.2) exps.push({ id: `tests-first:test:any@${day}`,
      signal: `Mature items without a test run: ${rate(noT.filter((i) => events(i) > 0).length, noT.length)} had a follow-up fix or revert (with tests: ${rate(yesT.filter((i) => events(i) > 0).length, yesT.length)}). Observational: riskier items may differ.`,
      change: `Run the tests before every push from ${day}.`, uncertainty: 'Items with and without tests are not alike; this compares them, it does not show cause.',
      stop: 'After 10 mature items since the start date, compare their follow-up rate with the mature items before it in the same scan.' })
    const fgSec = effortItems.reduce((a, i) => a + i.longForeground.sec, 0)
    // both sides summed (subagents overlap, so a summed figure against merged wall time would overstate it)
    if (sum > 0 && fgSec >= 0.25 * sum) {
      const keys = [...new Set(effortItems.flatMap((i) => i.longForeground.keys))].sort()
      const key = keys[0] ?? 'test:any'
      exps.push({ id: `investigate-bg:${key}@${day}`, signal: `Foreground shell calls of 2 min or more: ${fmtDur(fgSec)}, ${pctOf(fgSec, sum)} of active time${keys.length ? ` (checks: ${keys.join(', ')})` : ''}.`,
        change: 'Investigate whether those calls can run in the background while work continues.', uncertainty: 'Duration alone does not show a call is safe to run in the background.',
        stop: 'After 10 items since the start date, compare median item wall time before and after it in the same scan.' })
    }
  }
  return { pushed, mature, effortItems, phase, sum, wall, checks, rounds, fu, ci, comparisons, exps, day }
}

export function evaluateExperiment(L, e) {
  const items = L.items.filter((i) => i.state !== 'open' && !i.unresolved && i.pushAt)
  const before = items.filter((i) => Date.parse(i.pushAt) < e.start), after = items.filter((i) => Date.parse(i.pushAt) >= e.start)
  const lines = [`- **${e.id}**`]
  if (e.kind === 'skip-alt' || e.kind === 'skip-round') {
    const treat = after.filter((_, i) => i % 2 === 1), control = after.filter((_, i) => i % 2 === 0)
    let skipped
    if (e.kind === 'skip-alt') skipped = (i) => !i.checks.some((c) => c.key === e.key)
    else { const k = +e.key.split(':').pop(); skipped = (i) => { const r = i.checks.filter((c) => c.round); return r.length === k - 1 && r[k - 2] && r[k - 2].editsAfter <= 1 } }
    const side = (xs) => { const m = xs.filter((i) => i.mature); return `${xs.length} items, check skipped on ${xs.filter(skipped).length}, mature ${m.length}, follow-up events on ${m.filter((i) => events(i) > 0).length}` }
    const fired = after.some((i) => i.mature && skipped(i) && events(i) > 0)
    lines.push(`  - treatment (even positions): ${side(treat)}`, `  - control (odd positions): ${side(control)}`, `  - stop rule: ${fired ? '**fired** — a mature item where the check was skipped had a follow-up fix or revert' : 'not fired'}`)
  } else if (e.kind === 'tests-first') {
    const ma = after.filter((i) => i.mature), mb = before.filter((i) => i.mature)
    lines.push(`  - before ${e.id.split('@')[1]}: ${rate(mb.filter((i) => events(i) > 0).length, mb.length)} mature items with a follow-up event`,
      `  - since: ${rate(ma.filter((i) => events(i) > 0).length, ma.length)}${ma.length < 10 ? ' — fewer than 10 mature items yet' : ''}`)
  } else {
    const mb = median(before.map((i) => i.wallSec)), ma = median(after.map((i) => i.wallSec))
    lines.push(`  - median item wall time before: ${mb === null ? '–' : fmtDur(mb)} (${before.length} items); since: ${ma === null ? '–' : fmtDur(ma)} (${after.length} items)${after.length < 10 ? ' — fewer than 10 items yet' : ''}`)
  }
  return lines.join('\n')
}

export function report(L, o = {}) {
  const minItems = o.minItems ?? 5
  const A = analyse(L, minItems)
  const c = L.coverage
  const out = []
  out.push(`# Lean Six Sigma report`, '')
  out.push(`Range ${L.range.since.slice(0, 10)} to ${L.range.until.slice(0, 10)} (UTC) · follow-ups read to ${L.range.gitEnd.slice(0, 10)} · fix window ${L.range.fixWindowDays} days`)
  out.push(`${L.sessions} sessions · ${L.items.length} work items: ${A.pushed.length} pushed (${A.mature.length} mature, ${A.fu.pending} pending), ` +
    `${L.items.filter((i) => i.state === 'open').length} open, ${L.items.filter((i) => i.unresolved).length} unresolved`, '')
  if (!L.sessions) {
    out.push(`No Claude Code session worked in this project in the range (transcript files read: ${c.files}). Sessions are found by the folder they ran in: give the folder they started in as --project, widen --since, or name the transcript folder with --transcripts.`, '')
    return out.join('\n') + '\n'
  }
  out.push('Every figure below comes from the transcripts and git history by fixed rules (references/metrics.md). Each is a named proxy with its limits; none is a verdict.', '')
  out.push('## 1. Effort by phase', '')
  out.push('| Phase | Calls | Model time | Tool time | Share of active | Tokens (starting turn) | Share | Cache reads |', '|---|---:|---:|---:|---:|---:|---:|---:|')
  const totTok = Object.values(A.phase).reduce((a, p) => a + p.tok, 0)
  for (const p of PHASES) {
    const v = A.phase[p]
    out.push(`| ${p} | ${v.calls} | ${fmtDur(v.model)} | ${fmtDur(v.sec)} | ${p === 'owner' ? 'not counted' : pctOf(v.sec + v.model, A.sum)} | ${fmtTok(v.tok)} | ${pctOf(v.tok, totTok)} | ${fmtTok(v.cr)} |`)
  }
  out.push('', `Active time (model + tool, owner excluded): ${fmtDur(A.sum)} · wall time (overlaps merged, owner included): ${fmtDur(A.wall)}.`,
    'Model time is the time Claude took to produce a message; tool time is the time its tool ran; owner is time waiting on a decision card or a plan approval.', '')
  out.push('## 2. Checks', '')
  const keys = Object.keys(A.checks).sort()
  if (!keys.length) out.push('No test, audit or review runs were found.', '')
  else {
    out.push('| Check | Runs | Tool time | Tokens | Remediated | Flaky | Env | Unresolved | Compound/unknown | Clean | Cost per remediated |', '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|')
    for (const k of keys) {
      const v = A.checks[k]
      out.push(`| ${k} | ${v.runs} | ${fmtDur(v.sec)} | ${fmtTok(v.tok)} | ${v.remediated} | ${v.flaky} | ${v.env} | ${v.unresolved} | ${v.compound + v.unknown} | ${v.clean} | ${v.remediated ? `${fmtDur(v.sec / v.remediated)}, ${fmtTok(v.tok / v.remediated)} tokens` : '–'} |`)
    }
    out.push('', 'A remediated failure is a run that failed, then an edit, then a pass of the same check in the same item. It counts runs, not defects.', '')
    const rk = Object.keys(A.rounds).sort((a, b) => a - b)
    if (rk.length) {
      const shown = rk.filter((k) => +k <= 6).map((k) => `round ${k}: ${A.rounds[k].remediated} of ${A.rounds[k].runs} remediated`)
      const rest = rk.filter((k) => +k > 6).reduce((a, k) => ({ runs: a.runs + A.rounds[k].runs, remediated: a.remediated + A.rounds[k].remediated }), { runs: 0, remediated: 0 })
      if (rest.runs) shown.push(`rounds 7+: ${rest.remediated} of ${rest.runs} remediated`)
      out.push(`Codex rounds (in order within an item): ${shown.join(' · ')}.`, '')
    }
  }
  out.push('## 3. Follow-up fixes (escaped-defect proxy)', '')
  out.push(`- Mature items with a later fix commit or revert: ${rate(A.fu.withEvent, A.fu.mature)}`)
  out.push(`- Fix-commit events: ${A.fu.fix} · revert events: ${A.fu.revert} · items pending (fix window not over): ${A.fu.pending}`)
  out.push(A.ci ? `- CI on mature items' commits: ${A.ci.failure} failing workflow runs, ${A.ci.flaky} flaky, ${A.ci.other} cancelled or skipped (network read)` : '- CI: not read (add --ci to scan)')
  for (const x of A.comparisons) out.push(`- ${x.key} ran: ${rate(...x.ran)} with an event · did not run: ${rate(...x.not)} (observational: riskier items may get more checks)`)
  out.push('')
  out.push('## 4. Experiments', '')
  if (A.mature.length < minItems) out.push(`Too early: ${A.mature.length} mature pushed items, and experiments need at least ${minItems}.`, '')
  else if (!A.exps.length) out.push('Nothing crossed a line. The coverage below says what this data could not show.', '')
  else for (const e of A.exps) {
    out.push(`### ${e.id}`, '', `- Signal: ${e.signal}`, `- Change: ${e.change}`, `- Uncertainty: ${e.uncertainty}`, `- Stop rule: ${e.stop}`,
      `- Measure it later: \`scan --project <project> --since ${new Date(Date.parse(`${A.day}T00:00:00Z`) - 30 * DAY).toISOString().slice(0, 10)} --out <file>\` then \`report --ledger <file> --experiment ${e.id}\``, '')
  }
  if (o.experiments?.length) { out.push('## Experiments being measured', ''); for (const e of o.experiments) out.push(evaluateExperiment(L, e)); out.push('') }
  out.push('## Coverage', '')
  out.push(`- Transcript files ${c.files} (skipped ${c.filesSkipped}, duplicates ${c.filesDuplicate}); malformed lines ${c.linesMalformed}; oversized lines ${c.linesSkippedBig}; unplaced entries ${c.entriesUnplaced}`)
  out.push(`- Durations unknown ${c.durationsUnknown}, capped ${c.durationsCapped}; results from the text heuristic ${c.heuristicResults}; compound runs ${c.compoundRuns}`)
  out.push(`- Pushes unresolved ${c.pushUnresolved} (ambiguous ${c.pushAmbiguous}); push calls with no result ${c.pushNoResult ?? 0}; pushes of another repository, left out ${c.pushElsewhere ?? 0}; items unresolved ${c.itemsUnresolved}, approximate ${c.itemsApprox}; history refs read ${c.refsRead}, pushed branches gone ${c.branchesMissing}; shared files ignored for overlap ${c.sharedFiles ?? 0}; fix commits blamed ${c.fixesBlamed ?? 0}, not blamed (merge, too large or git error) ${c.fixesUnblamed ?? 0}`)
  if (c.ci.read) out.push(`- CI: ${c.ci.commitsQueried} commits queried, ${c.ci.commitsNoRuns} with no runs, ${c.ci.errors} errors${c.ci.capped ? `, capped at ${CI_COMMIT_CAP}` : ''}; "no runs" never means clean`)
  for (const n of c.notes) out.push(`- ${n}`)
  out.push('')
  return out.join('\n')
}

// ---------------------------------------------------------------------------------------------------------------
// Output

function writeOut(file, text, force) {
  if (!file) { process.stdout.write(text); return }
  const f = path.resolve(file)
  if (!isDir(path.dirname(f))) throw new UsageError('the folder for --out does not exist')
  if (fs.existsSync(f) && !force) throw new UsageError('--out exists; add --force to replace it')
  const tmp = `${f}.${process.pid}.tmp`
  fs.writeFileSync(tmp, text)
  fs.renameSync(tmp, f)
}

const HELP = `lss-development ${VERSION} — efficiency at a held quality bar, from Claude Code transcripts and git history

  node lss.mjs scan --project <dir> [--since <Nd|YYYY-MM-DD>] [--until <YYYY-MM-DD>] [--fix-window <1-90>]
                    [--transcripts <dir>] [--ci] [--diagnostic] [--out <file> [--force]]
  node lss.mjs report --ledger <file> [--format md|json] [--min-items <n>] [--experiment <id>]... [--out <file> [--force]]
  node lss.mjs --selftest
  node lss.mjs --help

Read-only: it runs git (log, rev-list, rev-parse, show, for-each-ref, reflog show, blame) and, with --ci, gh run list.
The ledger and report hold no prompt, reply, command, output, commit message, path, branch name, session id or hash.
`

export function main(argv, now = Date.now()) {
  const [cmd, ...rest] = argv
  if (!cmd || cmd === '--help' || cmd === '-h') { process.stdout.write(HELP); return 0 }
  if (cmd === '--version') { process.stdout.write(`${VERSION}\n`); return 0 }
  if (cmd === '--selftest') return selftest()
  if (cmd === 'scan') {
    const o = parseArgs('scan', rest)
    const L = scan(o, now)
    writeOut(o['--out'], JSON.stringify(L, null, 1) + '\n', o['--force'])
    return 0
  }
  if (cmd === 'report') {
    const o = parseArgs('report', rest)
    if (!o['--ledger']) throw new UsageError('report needs --ledger <file>')
    const fmt = o['--format'] ?? 'md'
    if (fmt !== 'md' && fmt !== 'json') throw new UsageError('--format is md or json')
    let minItems = 5
    if (o['--min-items'] !== undefined) { if (!/^\d{1,3}$/.test(o['--min-items']) || +o['--min-items'] < 1) throw new UsageError('--min-items is a whole number ≥ 1'); minItems = +o['--min-items'] }
    const experiments = (o['--experiment'] ?? []).map(parseExperiment)
    let L
    try { L = JSON.parse(fs.readFileSync(path.resolve(o['--ledger']), 'utf8')) } catch { throw new UsageError('--ledger is not a readable ledger file') }
    if (L?.tool !== 'lss-development' || L.v !== 1) throw new UsageError('--ledger is not an lss-development ledger (v1)')
    const text = fmt === 'md' ? report(L, { minItems, experiments }) : JSON.stringify((({ pushed, mature, effortItems, ...rest }) => rest)(analyse(L, minItems)), null, 1) + '\n'
    writeOut(o['--out'], text, o['--force'])
    return 0
  }
  throw new UsageError('unknown command (scan, report, --selftest, --help)')
}

// ---------------------------------------------------------------------------------------------------------------
// Selftest

function selftest() {
  const cases = []
  const T = (name, fn) => cases.push([name, fn])
  const eq = (a, b, m = '') => { const x = JSON.stringify(a), y = JSON.stringify(b); if (x !== y) throw new Error(`${m} expected ${y}, got ${x}`) }
  const ok = (v, m) => { if (!v) throw new Error(m) }
  const throws = (fn, re, m) => { try { fn() } catch (e) { if (re.test(e.message)) return; throw new Error(`${m}: wrong error ${e.message}`) } throw new Error(`${m}: did not throw`) }

  // phases and segments
  T('phase.table: the phase of each tool', () => {
    eq(classify('Edit', { file_path: 'src/a.ts' }).phase, 'build')
    eq(classify('Write', { file_path: 'docs/plans/x.md' }).phase, 'plan')
    eq(classify('Write', { file_path: 'PLAN.md' }).phase, 'plan')
    eq(classify('ExitPlanMode', {}).phase, 'owner')
    eq(classify('AskUserQuestion', {}).phase, 'owner')
    eq(classify('Read', { file_path: 'a' }).phase, 'recon')
    eq(classify('Monitor', {}).phase, 'wait')
    eq(classify('Bash', { command: 'npm test', run_in_background: true }).phase, 'wait')
    eq(classify('Bash', { command: 'npm test', run_in_background: true }).segs[0].key, 'test:npm-test')
    eq(classify('Agent', { subagent_type: 'claude-security:scan-verifier' }).phase, 'review')
    eq(classify('Agent', { subagent_type: 'Explore' }).phase, 'other')
    eq(classify('Skill', { skill: 'code-review' }).phase, 'review')
    eq(classify('mcp__x__y', {}).phase, 'other')
  })
  T('phase.shell: shell precedence, wrappers, filters', () => {
    eq(classify('Bash', { command: 'cd pkg && npm test && npm run lint' }).phase, 'test')
    eq(classify('Bash', { command: 'git add . && git commit -m "x" && git push' }).phase, 'push')
    eq(classify('Bash', { command: 'FOO=1 timeout 300 npx -y vitest run' }).segs[0].key, 'test:vitest')
    eq(classify('Bash', { command: 'git -C "/a b" status' }).segs[0].key, 'recon:git')
    eq(classify('Bash', { command: 'npx -y @anthropic-ai/claude-code plugin validate --strict skills' }).segs[0].key, 'audit:claude-plugin-validate')
    eq(classify('PowerShell', { command: '& "C:\\Program Files\\nodejs\\node.exe" scripts/checks/hidden-chars.mjs' }).segs[0].key, 'audit:repo-check')
    eq(classify('Bash', { command: 'codex exec -s read-only - < in.txt > out.txt 2>&1; grep -v x out.txt' }).phase, 'review')
    eq(classify('Bash', { command: 'pnpm --filter web test' }).segs[0].key, 'test:npm-test')
    eq(classify('Bash', { command: 'python -m pytest -q' }).segs[0].key, 'test:pytest')
    eq(classify('Bash', { command: 'node scripts/build.mjs | tail -3' }).phase, 'other')
    eq(classify('Bash', { command: 'for i in 1 2; do grep -q x f && break; sleep 5; done' }).phase, 'wait')
    eq(classify('Bash', { command: 'git log --oneline | head -5' }).phase, 'recon')
    eq(classify('Bash', { command: 'bash scripts/ci-local.sh | tail -4' }).phase, 'audit')
    eq(classify('Bash', { command: 'npm test 2>&1 | tail -5' }).phase, 'test')
  })
  T('phase.echo: echo and grep never count as checks', () => {
    eq(classify('Bash', { command: 'echo "npm test"' }).segs, [])
    eq(classify('Bash', { command: 'echo run node x.mjs --selftest next' }).segs, [], 'an echoed --selftest is not a test')
    eq(classify('PowerShell', { command: 'Write-Host "--selftest"' }).segs, [], 'nor a printed one')
    eq(classify('Bash', { command: 'grep -r "npm test" .' }).segs.map((s) => s.key), ['recon:read'])
    eq(classify('Bash', { command: 'git commit -m "run npm test; then codex exec"' }).segs.map((s) => s.key), ['push:git-commit'])
  })
  T('phase.heredoc: heredoc bodies are not commands', () => {
    const cmd = "git commit -q -F - <<'EOF'\nfix: npm test passes now\ncodex exec was run\nEOF\ngit push"
    eq(classify('Bash', { command: cmd }).segs.map((s) => s.key), ['push:git-commit', 'push:git-push'])
    const ps = "git commit -m @'\nnpm test\n'@\nnpm run lint"
    eq(classify('PowerShell', { command: ps }).segs.map((s) => s.key), ['push:git-commit', 'audit:lint'])
  })
  // results
  T('result.parse: exit codes, verdicts, heuristics, environment', () => {
    eq(runResult('test:npm-test', features('Exit code 1\nFAIL x', true)).result, 'fail')
    eq(runResult('test:npm-test', features(' 26 pass\n 0 fail', false)), { result: 'pass', heuristic: true })
    eq(runResult('test:npm-test', features('\u001b[31m 2 failed\u001b[0m', false)), { result: 'fail', heuristic: true })
    eq(runResult('test:npm-test', features('Exit code 127\nnpm: command not found', true)).result, 'env')
    eq(runResult('test:npm-test', features('Permission to use Bash has been denied', true)).result, 'env')
    eq(runResult('review:codex', features('codex\nlooks fine\nVERDICT:REVISE', false)).result, 'fail')
    eq(runResult('review:codex', features('VERDICT:REVISE\n...\nVERDICT:APPROVED', false)).result, 'pass')
    eq(runResult('review:codex', features('codex ran, no verdict', false)).result, 'unknown')
    eq(runResult('review:codex', features('Exit code 127\ncodex: command not found\nVERDICT:APPROVED', true)).result, 'env')
    eq(runResult('push:git-push', features('', false)).result, 'pass')
  })
  T('result.compound: compound calls are one unscored run unless all && and passed', () => {
    const mk = (command, f) => ({ ...classify('Bash', { command }), dur: 10 * SEC, tok: 100, t0: 0, f })
    eq(checkRuns(mk('npm test && npm run lint', features('Exit code 1', true))).map((r) => [r.key, r.result]), [['compound', 'compound']])
    eq(checkRuns(mk('npm test; npm run lint', features('ok', false))).map((r) => r.key), ['compound'])
    eq(checkRuns(mk('npm test || npm run lint', { exit: 0, prefixed: true, verdict: null, heurFail: false, envText: false })).map((r) => r.key), ['compound'])
    eq(checkRuns(mk('npm test && npm run lint', features('3 pass', false))).map((r) => r.key), ['compound'])
    const runs = checkRuns(mk('npm test && npm run lint', { exit: 0, prefixed: true, verdict: null, heurFail: false, envText: false }))
    eq(runs.map((r) => r.result), ['pass', 'pass']); eq(runs[0].sec, 5)
  })
  T('result.outcomes: remediated, flaky, unresolved, env', () => {
    const R = (key, t, result) => ({ key, t, result })
    const runs = outcomes([R('test:a', 1, 'fail'), R('test:a', 3, 'pass'), R('test:b', 4, 'fail'), R('test:b', 5, 'pass'), R('test:c', 6, 'fail'), R('test:d', 7, 'env')],
      [{ phase: 'build', t0: 2 }])
    eq(runs.map((r) => r.outcome), ['remediated', 'clean', 'flaky', 'clean', 'unresolved', 'env'])
  })
  T('path.prefix: sibling prefix and case', () => {
    ok(!inside('C:\\repository\\x', 'C:\\repo', 'win32'), 'sibling counted as inside')
    ok(inside('c:\\Repo\\Sub', 'C:\\repo', 'win32'), 'case-insensitive on Windows')
    ok(inside('/a/b', '/a/b', 'linux') && !inside('/a/bc', '/a/b', 'linux'), 'posix')
    eq(encodeDir('C:\\dev\\My Proj'), 'C--dev-My-Proj')
  })
  T('git.fenced: only read-only git, only checked revisions', () => {
    throws(() => git('.', ['push']), /refused: git push/, 'push refused')
    throws(() => git('.', ['reflog', 'expire']), /refused/, 'reflog expire refused')
    throws(() => rev('--output=/tmp/x'), /refused revision/, 'option-like revision')
    throws(() => rev('HEAD~1'), /refused revision/, 'free-form revision')
    eq(rev('refs/remotes/origin/main'), 'refs/remotes/origin/main')
  })
  T('push.match: compatible and one-to-one reflog matching', () => {
    const E = (t, branch, remote = 'origin') => ({ t, branch, remote, ref: `refs/remotes/${remote}/${branch}`, new: 'a'.repeat(40), old: 'b'.repeat(40) })
    const P = (t0, t1, remote = 'origin', dsts = []) => ({ t0, t1, bgEnd: null, pushArgs: { remote, dsts } })
    const e1 = E(10_000, 'main'), e2 = E(100_000, 'main'), e3 = E(100_500, 'dev')
    const a = P(9_000, 11_000), b = P(99_000, 101_000, 'origin', ['main']), c = P(99_500, 102_000, 'origin', ['dev'])
    const m = matchPushes([a, b, c], [e1, e2, e3])
    eq(m.get(a), { ambiguous: false, entries: [e1] }, 'a single compatible entry')
    eq(m.get(b), { ambiguous: false, entries: [e2] }, 'overlapping windows: the refspec picks main')
    eq(m.get(c), { ambiguous: false, entries: [e3] }, 'overlapping windows: the refspec picks dev')
    const bAny = P(99_000, 101_000)
    const m3 = matchPushes([bAny, c], [e2, e3])
    ok(m3.get(bAny).ambiguous && m3.get(c).ambiguous, 'no refspec: e3 is inside both calls, so neither is given it')
    const x = P(9_000, 11_000), y = P(9_500, 12_000)
    const m2 = matchPushes([x, y], [e1])
    ok(m2.get(x).ambiguous && m2.get(y).ambiguous, 'one entry inside two calls: both unresolved')
    eq(matchPushes([P(9_000, 11_000, 'upstream')], [e1]).values().next().value, { ambiguous: false, entries: [] }, 'another remote is not compatible')
    const long = P(9_000, 30_000)
    ok(matchPushes([long], [e1, E(25_000, 'main')]).get(long).ambiguous, 'two updates of one ref inside one call: which came from it is unknown')
  })
  T('args.grammar: arguments outside the grammar exit 2', () => {
    throws(() => parseArgs('scan', ['--project', 'a', '--project', 'b']), /given twice/, 'duplicate flag')
    throws(() => parseArgs('scan', ['--bogus']), /unknown argument/, 'unknown flag')
    throws(() => parseRange({ '--since': '2026-02-30' }, Date.UTC(2026, 10, 28)), /YYYY-MM-DD/, 'bad date')
    throws(() => parseRange({ '--since': '2026-12-01', '--until': '2026-11-01' }, Date.UTC(2026, 10, 28)), /before/, 'reversed')
    throws(() => parseRange({ '--fix-window': '0' }, Date.UTC(2026, 10, 28)), /1 to 90/, 'window')
    eq(parseArgs('report', ['--experiment', 'a', '--experiment', 'b'])['--experiment'], ['a', 'b'])
    throws(() => parseExperiment('skip-alt:rm -rf@2026-11-28'), /not an experiment id/, 'experiment grammar')
    eq(pushTarget('git push -q origin feature:main').dsts, ['main'])
    eq(pushTarget('git push origin main 2>&1 | tail -3').dsts, ['main'])
    const proj = canon(os.tmpdir())
    eq(pushTarget('cd "$P/dist" && git push', proj, proj).elsewhere, true)
    eq(pushTarget('git -C /somewhere/else push', proj, proj).elsewhere, true)
    eq(pushTarget('cd sub && git push', proj, proj).elsewhere, false)
    eq(pushTarget('git push --receive-pack /usr/bin/git-receive-pack origin main'), { remote: 'origin', dsts: ['main'], elsewhere: false }, 'value-taking option')
    eq(pushTarget('git push -o ci.skip --push-option x origin dev'), { remote: 'origin', dsts: ['dev'], elsewhere: false }, 'push options')
    eq(pushTarget('git push --repo=upstream main'), { remote: 'upstream', dsts: ['main'], elsewhere: false }, '--repo')
    eq(pushTarget('git push origin -- main'), { remote: 'origin', dsts: ['main'], elsewhere: false }, '--')
    eq(pushTarget('git push C:\\other\\repo.git main').elsewhere, true, 'a path remote is another repository')
    eq(pushTarget('git push https://example.invalid/other.git main').elsewhere, true, 'a URL remote is another repository')
  })
  T('args.private: a usage error never echoes the argument text', () => {
    const msg = (f) => { try { f(); return '' } catch (e) { return String(e.message) } }
    const plant = 'BOB_PRIVATE_BRANCH_x9'
    for (const m of [msg(() => parseArgs('scan', [`--${plant}`])), msg(() => parseArgs('scan', [plant])), msg(() => parseDay(plant, '--since')),
      msg(() => parseExperiment(`skip-alt:${plant}/c:/x@2026-11-28`)), msg(() => main([plant]))]) {
      ok(m.length > 0, 'an error was raised')
      ok(!m.includes(plant), `no plant in: ${m}`)
    }
  })

  // end to end: a scratch repository with a bare remote, backdated pushes, and synthetic transcripts
  T('privacy.plants: end to end — items, reflog, follow-ups, determinism, and no planted text in the output', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lss-selftest-'))
    try { e2e(root, eq, ok) } finally { fs.rmSync(root, { recursive: true, force: true }) }
  })
  // a synthetic ledger: n mature items, each with `runs` clean runs of one audit that holds most of the time
  const synth = (n, runs = 2) => ({ tool: 'lss-development', v: 1, range: { since: '2026-10-01T00:00:00.000Z', until: '2026-11-28T00:00:00.000Z', gitEnd: '2026-11-28T00:00:00.000Z', fixWindowDays: 14 },
    coverage: { ci: { read: false }, notes: [] }, sessions: 1,
    items: Array.from({ length: n }, (_, i) => ({ id: `i${i + 1}`, session: 's1', state: 'pushed', pushAt: `2026-10-${String(i + 2).padStart(2, '0')}T12:00:00.000Z`, mature: true,
      unresolved: false, sumSec: 120, wallSec: 120, phases: { audit: { sec: 100, model: 0, tok: 10, cr: 0, calls: 2 }, build: { sec: 0, model: 20, tok: 10, cr: 0, calls: 1 } },
      checks: Array.from({ length: runs }, (_, k) => k).map((k) => ({ key: 'audit:lint', at: `2026-10-${String(i + 2).padStart(2, '0')}T11:0${k}:00.000Z`, sec: 50, tok: 5, result: 'pass', outcome: 'clean', heuristic: false })),
      hasTests: false, longForeground: { sec: 0, keys: [] }, followUps: { fix: 0, revert: 0 }, ci: null })) })
  T('report.wording: advice is an experiment with a stop rule, never "remove" or "drop"', () => {
    const rep = report(synth(6))
    ok(/### skip-alt:audit:lint@2026-11-27/.test(rep), 'the experiment is offered')
    ok(/Stop rule: /.test(rep) && /Uncertainty: /.test(rep), 'it carries a stop rule and its uncertainty')
    ok(!/\b(remove|drop|delete)\b/i.test(rep.replace(/never says/g, '')), 'no verdict wording')
    ok(evaluateExperiment(synth(6), parseExperiment('skip-alt:audit:lint@2026-10-01')).includes('treatment'), 'the id alone measures it')
  })
  T('data.none: no session in the range is said plainly, with what to try', () => {
    const empty = { ...synth(0), sessions: 0, coverage: { ...synth(0).coverage, files: 4 } }
    const rep = report(empty)
    ok(/No Claude Code session worked in this project in the range \(transcript files read: 4\)/.test(rep), 'said plainly')
    ok(!/## 1\. Effort/.test(rep), 'no empty tables')
  })
  T('data.too-few: under the minimum, no experiment and no rates', () => {
    // 3 items × 4 runs = 12 runs, enough for the signal: only the minimum keeps the experiment out
    const rep = report(synth(3, 4))
    ok(/Too early: 3 mature pushed items/.test(rep), 'too early said plainly')
    ok(!/### skip-alt/.test(rep), 'no experiment offered')
    eq(analyse(synth(3, 4)).exps, [], 'no experiment in the analysis either (--format json)')
    ok(/0 of 3 \(too few for a rate\)/.test(rep), 'counts, not a rate')
  })

  let pass = 0
  for (const [name, fn] of cases) {
    try { fn(); pass++; process.stdout.write(`ok   ${name}\n`) } catch (e) { process.stdout.write(`FAIL ${name}: ${e.message}\n`) }
  }
  process.stdout.write(`${pass === cases.length ? 'PASS' : 'FAIL'} ${pass} / ${cases.length}\n`)
  return pass === cases.length ? 0 : 1
}

function e2e(root, eq, ok) {
  const PLANT = { secret: 'sk-ant-api03-PLANTSECRETVALUE0000', prompt: 'PLANTPROMPT-tell-nobody', path: 'plantpath-zz9', branch: 'plantbranch-qq7', subject: 'PLANTSUBJECT ünïcode' }
  const remote = path.join(root, 'remote.git')
  const work = path.join(root, PLANT.path, 'work')
  const tdir = path.join(root, 'transcripts')
  fs.mkdirSync(path.dirname(work), { recursive: true }); fs.mkdirSync(tdir)
  const DAY0 = Date.UTC(2026, 9, 1, 12) // pushes 2026-10-01 onward, scan until 2026-11-20 → mature
  const sh = (args, at, cwd = work) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...GIT_ENV, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid',
      GIT_AUTHOR_DATE: at ? `@${Math.floor(at / 1000)} +0000` : undefined, GIT_COMMITTER_DATE: at ? `@${Math.floor(at / 1000)} +0000` : undefined } })
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote])
  execFileSync('git', ['init', '-q', '-b', 'main', work])
  sh(['remote', 'add', 'origin', remote])
  const at = (h) => DAY0 + h * 3600 * 1000
  const write = (f, s) => fs.writeFileSync(path.join(work, f), s)
  // item 1: a.txt; pushed at +1h
  fs.mkdirSync(path.join(work, 'docs'))
  write('a.txt', 'one\n'); write('CHANGELOG.md', '# log\n'); write('a.test.js', 't\n'); write('docs/a.md', 'd\n')
  write('hub.txt', 'h1\nh2\nh3\nh4\nh5\nh6\nh7\n'); sh(['add', '.']); sh(['commit', '-q', '-m', `feat: a ${PLANT.subject}\n\nbody ${PLANT.secret}`], at(0.5))
  sh(['push', '-q', '-u', 'origin', 'main'], at(1))
  // item 2: b.txt, and line 7 of the hub file (the most recent item touching hub.txt); pushed at +3h
  write('b.txt', 'two\n'); write('hub.txt', 'h1\nh2\nh3\nh4\nh5\nh6\nb7\n'); sh(['add', '.']); sh(['commit', '-q', '-m', 'feat: b'], at(2.5)); sh(['push', '-q', 'origin', 'main'], at(3))
  // item 3: fixes a.txt and hub line 1, both written by item 1 (SZZ: item 1's follow-up, not item 2's); pushed at +5h
  write('a.txt', 'one fixed\n'); write('hub.txt', 'f1\nh2\nh3\nh4\nh5\nh6\nb7\n'); sh(['add', '.']); sh(['commit', '-q', '-m', 'fix: a was wrong'], at(4.5)); sh(['push', '-q', 'origin', 'main'], at(5))
  // item 4: reverts item 2's commit (revert of item 2, not a fix) and pushed at +7h
  const bSha = sh(['rev-parse', 'HEAD~1']).trim()
  sh(['revert', '--no-edit', bSha], at(6.5)); sh(['push', '-q', 'origin', 'main'], at(7))
  // pushed from a terminal (no transcript call): never items. A fix word only in the body, and a fix touching only a
  // record file, a docs/ file and a test file, are not follow-up fixes of item 1.
  write('a.txt', 'tidied\n'); sh(['add', '.']); sh(['commit', '-q', '-m', 'chore: tidy\n\nthis fixes the a file'], at(8))
  // the same fix also only appends to a.txt: SZZ blames no line, so it charges no item
  write('CHANGELOG.md', '# log\nfixed\n'); write('a.test.js', 't2\n'); write('docs/a.md', 'd2\n'); write('a.txt', 'tidied\nadded\n'); sh(['add', '.']); sh(['commit', '-q', '-m', 'fix: changelog entry'], at(8.5)); sh(['push', '-q', 'origin', 'main'], at(9))
  // a fix and a revert 40 days later: outside the 14-day window, never counted
  const fixSha = sh(['rev-parse', 'HEAD~3']).trim()
  write('hub.txt', 'L1\nh2\nh3\nh4\nh5\nh6\nb7\n'); sh(['add', '.']); sh(['commit', '-q', '-m', 'fix: late'], at(40 * 24)) // rewrites item 3's line
  write('z.txt', 'z\n'); sh(['add', '.']); sh(['commit', '-q', '-m', `Revert "fix: a was wrong"\n\nThis reverts commit ${fixSha}.`], at(41 * 24))
  sh(['push', '-q', 'origin', 'main'], at(41 * 24 + 0.1))
  // a planted branch name that must never appear
  sh(['branch', PLANT.branch])

  // transcripts: one session; each push call wraps the backdated reflog time
  const sid = 'aaaaaaaa-0000-0000-0000-000000000001'
  let n = 0
  const L = []
  const iso2 = (t) => new Date(t).toISOString()
  const base0 = { sessionId: sid, cwd: work, gitBranch: 'main', isSidechain: false }
  const asst = (t, mid, content, usage = { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 100, output_tokens: 40 }) =>
    L.push({ ...base0, type: 'assistant', uuid: `u${++n}`, timestamp: iso2(t), message: { id: mid, role: 'assistant', content, usage } })
  const user = (t, content) => L.push({ ...base0, type: 'user', uuid: `u${++n}`, timestamp: iso2(t), message: { role: 'user', content } })
  const tool = (t, mid, id, name, input, resultText, isError = false, dur = 2000) => {
    asst(t, mid, [{ type: 'tool_use', id, name, input }])
    user(t + dur, [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: resultText }])
  }
  user(at(0.4), PLANT.prompt + ' ' + PLANT.secret)
  tool(at(0.41), 'm1', 'c1', 'Edit', { file_path: path.join(work, 'a.txt') }, 'ok')
  tool(at(0.42), 'm2', 'c2', 'Bash', { command: `npm test # ${PLANT.secret}` }, `Exit code 1\n1 failed ${PLANT.secret}`, true)
  tool(at(0.43), 'm3', 'c3', 'Edit', { file_path: path.join(work, 'a.txt') }, 'ok')
  tool(at(0.44), 'm4', 'c4', 'Bash', { command: 'npm test' }, ' 3 pass\n 0 fail')
  tool(at(0.45), 'm5', 'c5', 'Bash', { command: 'codex exec -s read-only - < in.txt' }, 'codex\nVERDICT:REVISE')
  tool(at(0.46), 'm6', 'c6', 'Edit', { file_path: path.join(work, 'a.txt') }, 'ok')
  // another check between the rounds does not end round 1's edits: two edits before round 2
  tool(at(0.462), 'm6t', 'c6t', 'Bash', { command: 'npm test' }, ' 3 pass\n 0 fail')
  tool(at(0.464), 'm6e', 'c6e', 'Edit', { file_path: path.join(work, 'a.txt') }, 'ok')
  tool(at(0.47), 'm7', 'c7', 'Bash', { command: 'codex exec -s read-only - < in.txt' }, 'codex\nVERDICT:APPROVED')
  // a split message: the same id on two lines, usage on the last copy; two tool calls share it
  L.push({ ...base0, type: 'assistant', uuid: `u${++n}`, timestamp: iso2(at(0.48)), message: { id: 'm8', content: [{ type: 'tool_use', id: 'c8a', name: 'Read', input: { file_path: 'x' } }], usage: { input_tokens: 5, output_tokens: 1 } } })
  L.push({ ...base0, type: 'assistant', uuid: `u${++n}`, timestamp: iso2(at(0.48)), message: { id: 'm8', content: [{ type: 'tool_use', id: 'c8b', name: 'Grep', input: { pattern: 'x' } }], usage: { input_tokens: 5, cache_creation_input_tokens: 15, output_tokens: 20 } } })
  user(at(0.481), [{ type: 'tool_result', tool_use_id: 'c8a', content: 'x' }, { type: 'tool_result', tool_use_id: 'c8b', content: 'x' }])
  const pushAt = (h) => at(h) - 1000
  tool(pushAt(1), 'p1', 'cp1', 'Bash', { command: 'git push -q -u origin main' }, '', false, 2000)
  tool(at(2.4), 'm9', 'c9', 'Write', { file_path: path.join(work, 'b.txt') }, 'ok')
  // a background lint: acknowledged in 1 s, its notification 5 min later; its time is the 5 min
  tool(at(2.42), 'mbg', 'cbg', 'Bash', { command: 'npm run lint', run_in_background: true }, 'Command running in background with ID: bgx1. Output is being written to: x', false, 1000)
  user(at(2.42) + 300000, `<task-notification>\n<task-id>bgx1</task-id>\n<status>completed</status>\n<summary>Background command "npm run lint" completed (exit code 0)</summary>\n</task-notification>`)
  tool(pushAt(3), 'p2', 'cp2', 'Bash', { command: 'git push -q origin main' }, '', false, 2000)
  tool(pushAt(3) + 60000, 'p2b', 'cp2b', 'Bash', { command: 'git push origin main' }, 'Everything up-to-date', false, 1000)
  tool(at(4.4), 'm10', 'c10', 'Edit', { file_path: path.join(work, 'a.txt') }, 'ok')
  tool(pushAt(5), 'p3', 'cp3', 'Bash', { command: 'git push -q origin main' }, '', false, 2000)
  tool(at(6.4), 'm11', 'c11', 'Bash', { command: 'git revert --no-edit HEAD~1' }, 'ok')
  tool(pushAt(7), 'p4', 'cp4', 'Bash', { command: 'git push -q origin main' }, '', false, 2000)
  tool(at(7.5), 'm12', 'c12', 'Bash', { command: 'git push origin main' }, 'Exit code 1\nrejected', true)
  asst(at(7.6), 'm13', [{ type: 'text', text: 'done' }])
  // a line the scan must skip, and a duplicate copy of the whole file
  const body = L.map((x) => JSON.stringify(x)).join('\n') + '\n{"type":"assistant", broken\n'
  fs.writeFileSync(path.join(tdir, `${sid}.jsonl`), body)
  fs.writeFileSync(path.join(tdir, `${sid}-copy.jsonl`), body)
  // another session reuses task id bgx1: its failed notification lands inside our lint's window and must not be joined
  const sid2 = 'bbbbbbbb-0000-0000-0000-000000000002'
  const other = [
    { sessionId: sid2, cwd: work, gitBranch: 'main', type: 'user', uuid: 'o1', timestamp: iso2(at(2.43)), message: { role: 'user', content: '<task-notification>\n<task-id>bgx1</task-id>\n<summary>Background command "x" failed (exit code 1)</summary>\n</task-notification>' } },
    // it also reuses tool_use id c2 (our failing npm test) with a passing result; read first, it must not be joined
    { sessionId: sid2, cwd: work, gitBranch: 'main', type: 'user', uuid: 'o3', timestamp: iso2(at(0.421)), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c2', is_error: false, content: '3 pass' }] } },
    { sessionId: sid2, cwd: work, gitBranch: 'main', type: 'assistant', uuid: 'o2', timestamp: iso2(at(2.431)), message: { id: 'om1', role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } } },
  ]
  fs.writeFileSync(path.join(tdir, `0-${sid2}.jsonl`), other.map((x) => JSON.stringify(x)).join('\n') + '\n')

  const o = { '--project': work, '--transcripts': tdir, '--since': '2026-09-25', '--until': '2026-11-20' }
  const now = Date.UTC(2026, 10, 25)
  const led = scan(o, now)
  const again = scan(o, now)
  eq(JSON.stringify(led), JSON.stringify(again), 'byte-identical:')
  const pushedItems = led.items.filter((i) => i.state === 'pushed')
  eq(pushedItems.length, 4, 'pushed items')
  eq(led.coverage.filesDuplicate, 1, 'duplicate file')
  eq(led.coverage.linesMalformed >= 1, true, 'malformed counted')
  eq(pushedItems.map((i) => i.commits), [1, 1, 1, 1], 'commits per item')
  eq(pushedItems.map((i) => i.mature), [true, true, true, true], 'maturity')
  // item 1: one fix commit (subject "fix: a was wrong"); not the body-only "fixes", not the CHANGELOG-only fix, not the late one
  eq(pushedItems.map((i) => i.followUps), [{ fix: 1, revert: 0 }, { fix: 0, revert: 1 }, { fix: 0, revert: 0 }, { fix: 0, revert: 0 }], 'follow-ups')
  // blamed: item 3's fix, and the in-window fix that only adds a line (blames nothing, charges nobody)
  eq([led.coverage.fixesBlamed, led.coverage.fixesUnblamed ?? 0], [2, 0], 'fix commits blamed')
  const i1 = pushedItems[0]
  eq(i1.checks.map((c) => [c.key, c.outcome]), [['test:npm-test', 'remediated'], ['test:npm-test', 'clean'], ['review:codex', 'remediated'], ['test:npm-test', 'clean'], ['review:codex', 'clean']], 'checks')
  eq(i1.checks.filter((c) => c.round).map((c) => [c.round, c.editsAfter]), [[1, 2], [2, 0]], 'rounds')
  const lint = pushedItems[1].checks.find((c) => c.key === 'audit:lint')
  eq([lint?.sec, lint?.outcome], [300, 'clean'], 'a background check lasts until its notification')
  eq(pushedItems[1].phases.wait?.sec, 300, 'its time is wait')
  ok(i1.wallSec <= i1.sumSec + 1e-9, 'wall ≤ sum')
  // tokens: each message once; m8 is split (usage from the last copy: 5+15+20 = 40), its two calls share it
  const tokAll = led.items.reduce((a, i) => a + Object.values(i.phases).reduce((b, p) => b + p.tok, 0), 0)
  // m1..m7 with m6t, m6e: 9 × 50; m8 split: 40; then p1, m9, mbg, p2, p2b, m10, p3, m11, p4, m12, m13: 11 × 50
  // plus the other session's one message: 1 + 1
  eq(tokAll, 50 * 9 + 40 + 50 * 11 + 2, 'token total')
  // privacy: nothing planted reaches the ledger or the report
  const rep = report(led, { experiments: [parseExperiment('tests-first:test:any@2026-10-01')] })
  const all = JSON.stringify(led) + rep
  for (const [k, v] of Object.entries(PLANT)) ok(!all.includes(v), `planted ${k} leaked`)
  ok(!all.includes(sid) && !all.includes(work) && !all.includes(bSha.slice(0, 7)), 'session id, path or hash leaked')
  ok(rep.includes('## 3. Follow-up fixes'), 'report sections')
  ok(rep.includes('too few for a rate'), 'small numbers are counts')
  // diagnostic adds ids, and says so
  const d = scan({ ...o, '--diagnostic': true }, now)
  ok(typeof d.diagnostic === 'string' && d.items.some((i) => i.sessionId === sid), 'diagnostic')
}

// ---------------------------------------------------------------------------------------------------------------

const isMain = (() => {
  try { return canon(process.argv[1] ?? '') === canon(fileURLToPath(import.meta.url)) } catch { return false }
})()
if (isMain) {
  try { process.exitCode = main(process.argv.slice(2)) } catch (e) {
    if (e instanceof UsageError) { process.stderr.write(`lss: ${e.message}\n`); process.exitCode = 2 }
    else { process.stderr.write(`lss: internal error (${e.code ?? e.name ?? 'error'}); run with the same arguments and --help, or report it\n`); process.exitCode = 1 }
  }
}
