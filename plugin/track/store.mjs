/**
 * The task record under `<workspace>/.skadi/`.
 *
 * `state.json` is the single source of truth. The Markdown files beside it
 * (frame.md, ledger.md, inbox.md, decisions.md) are regenerated views for
 * people; edits to them are not read back. `events.jsonl` is append-only and
 * written only by the plugin.
 *
 * A view file that the plugin did not write is never overwritten: before the
 * first write it is renamed to `<name>.legacy-<timestamp>.md`. If that rename
 * fails, the view is left stale and the failure is logged.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import * as fs from "node:fs"
import { join } from "node:path"

export const DIR = ".skadi"
const LEDGER_LINE_CAP = 200

function now() {
  const d = new Date()
  const pad = n => String(n).padStart(2, "0")
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? "+" : "-"
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
    + ` ${sign}${pad(Math.floor(Math.abs(off) / 60))}${pad(Math.abs(off) % 60)}`
}

export function emptyState() {
  return {
    version: 1,
    task: null,
    archived: [],
    seq: { M: 0, F: 0, D: 0, P: 0, I: 0, Q: 0 },
  }
}

export function emptyTask(slug) {
  return {
    slug,
    status: "active",
    createdAt: now(),
    origin: [],
    goal: "", done: "", outOfScope: "", constraints: "",
    milestones: [],
    changes: [],
    ledger: { status: "", next: "", questions: "", facts: [], decisions: [], pitfalls: [] },
    inbox: [],
    board: [],
  }
}

/** Ensure `.skadi/` exists and is excluded from git without touching .gitignore. */
export function ensureDir(root) {
  const dir = join(root, DIR)
  mkdirSync(join(dir, "results"), { recursive: true })
  mkdirSync(join(dir, "archive"), { recursive: true })
  const exclude = join(root, ".git", "info", "exclude")
  if (existsSync(join(root, ".git", "info")) || existsSync(join(root, ".git"))) {
    try {
      mkdirSync(join(root, ".git", "info"), { recursive: true })
      const text = existsSync(exclude) ? readFileSync(exclude, "utf8") : ""
      if (!text.split(/\r?\n/).includes(`${DIR}/`)) appendFileSync(exclude, `${text.endsWith("\n") || text === "" ? "" : "\n"}${DIR}/\n`)
    } catch {
      // A worktree whose .git is a file has no local info/; the guard exempts .skadi anyway.
    }
  }
  return dir
}

export function load(root) {
  const file = join(root, DIR, "state.json")
  if (!existsSync(file)) return emptyState()
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"))
    return { ...emptyState(), ...parsed, seq: { ...emptyState().seq, ...parsed.seq } }
  } catch {
    renameSync(file, `${file}.corrupt-${Date.now()}`)
    return emptyState()
  }
}

export function save(root, state) {
  const dir = ensureDir(root)
  const file = join(dir, "state.json")
  const previous = readPrevious(file)
  writeFileSync(`${file}.tmp`, JSON.stringify(state, null, 2), "utf8")
  renameSync(`${file}.tmp`, file)
  render(root, dir, state, previous)
}

/** The task as last saved, used to recognise views written before the marker existed. */
function readPrevious(file) {
  try { return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).task ?? null : null } catch { return null }
}

export function logEvent(root, type, data = {}) {
  const dir = ensureDir(root)
  appendFileSync(join(dir, "events.jsonl"), `${JSON.stringify({ t: now(), type, ...data })}\n`, "utf8")
}

export function nextId(state, kind) {
  state.seq[kind] = (state.seq[kind] ?? 0) + 1
  return `${kind}-${String(state.seq[kind]).padStart(3, "0")}`
}

export function stamp() { return now() }

// ---------------------------------------------------------------- views

function cell(s) { return String(s ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ") }

export function renderFrame(task) {
  const lines = [`# 目标框架：${task.slug}`, "", `状态：${task.status}`, "", "## 出发点"]
  for (const o of task.origin) lines.push(`- ${o.time}：${o.text}`)
  lines.push("", "## 目标", task.goal || "（未填）", "", "## 完成标准", task.done || "（未填）",
    "", "## 不做什么", task.outOfScope || "（未填）", "", "## 约束", task.constraints || "（未填）",
    "", "## 里程碑", "| ID | 名称 | 状态 | 验收方式 | 备注 |", "|---|---|---|---|---|")
  for (const m of task.milestones) lines.push(`| ${m.id} | ${cell(m.title)} | ${m.status} | ${cell(m.accept)} | ${cell(m.note)} |`)
  lines.push("", "## 变更记录")
  for (const c of task.changes.slice(-30)) lines.push(`- ${c.time} [${c.trigger}] ${c.what}：${c.reason}`)
  return `${lines.join("\n")}\n`
}

export function renderLedger(task) {
  const l = task.ledger
  const lines = [`# 台账：${task.slug}`, "", "## 当前状态", l.status || "（未填）", "", "## 下一步", l.next || "（未填）",
    "", "## 待问", l.questions || "（无）", "", "## 事实"]
  for (const f of l.facts) lines.push(`- ${f.id} | ${f.text} | ${f.source} | ${f.time} | ${f.milestone ?? ""}${f.void ? ` | 作废→${f.void}` : ""}`)
  lines.push("", "## 决定")
  for (const d of l.decisions) lines.push(`- ${d.id} | ${d.text} | ${d.reason} | ${d.rejected ?? ""} | ${d.milestone ?? ""}`)
  lines.push("", "## 坑")
  for (const p of l.pitfalls) lines.push(`- ${p.id} | ${p.symptom} | ${p.cause} | ${p.fix}`)
  if (lines.length > LEDGER_LINE_CAP) {
    lines.push("", `（超过 ${LEDGER_LINE_CAP} 行；已完成里程碑的条目见 state.json）`)
  }
  return `${lines.join("\n")}\n`
}

export function renderInbox(task) {
  const lines = [`# 待分拣：${task.slug}`, ""]
  for (const i of task.inbox) lines.push(`- ${i.id} | ${i.signal} | ${i.where} | ${i.excerpt.replace(/\n/g, " ⏎ ")} | ${i.time} | ${i.milestone ?? ""}`)
  if (task.inbox.length === 0) lines.push("（空）")
  return `${lines.join("\n")}\n`
}

export function renderBoard(task) {
  const lines = [`# 决策板：${task.slug}`, ""]
  const open = task.board.filter(q => q.state === "待拍板" || q.state === "复议中")
  const closed = task.board.filter(q => !(q.state === "待拍板" || q.state === "复议中"))
  lines.push("## 待拍板", "")
  if (open.length === 0) lines.push("（无）", "")
  for (const q of open.sort((a, b) => Number(b.blocking) - Number(a.blocking))) {
    lines.push(`### ${q.id}${q.blocking ? "（阻塞）" : ""}：${q.question}`, "",
      `- 为什么要你定：${q.why}`,
      ...q.options.map(o => `- ${o}`),
      `- 我的推荐：${q.recommend}`,
      `- 不回复时的默认：${q.fallback}`,
      `- 影响：${q.affects || "—"}`,
      `- 来源：${q.source || "—"}`,
      `- 状态：${q.state}${q.reopens ? `（复议 ${q.reopens}）` : ""}`, "")
  }
  lines.push("## 已拍板（冻结）", "")
  for (const q of closed) lines.push(`- ${q.id}：${q.question} → ${q.state}${q.ruling ? `：${q.ruling}` : ""}${q.rulingTime ? `（${q.rulingTime}）` : ""}`)
  return `${lines.join("\n")}\n`
}

/**
 * Last line of every generated view. An HTML comment does not show in rendered
 * Markdown; a file whose last non-empty line is not exactly this is treated as
 * written by someone else.
 */
export const MARKER = "<!-- generated by skadi-track; edits here are overwritten, the source is state.json -->"

/** File operations used for view writes; replaceable so tests can inject failures. */
export const io = {
  existsSync: (...a) => fs.existsSync(...a),
  readFileSync: (...a) => fs.readFileSync(...a),
  writeFileSync: (...a) => fs.writeFileSync(...a),
  renameSync: (...a) => fs.renameSync(...a),
}

const VIEWS = [["frame.md", renderFrame], ["ledger.md", renderLedger], ["inbox.md", renderInbox], ["decisions.md", renderBoard]]

function withMarker(body) { return `${body}${MARKER}\n` }

function hasMarker(text) {
  const lines = text.split(/\r?\n/).filter(l => l.trim() !== "")
  return lines.length > 0 && lines[lines.length - 1].trim() === MARKER
}

/**
 * True when the existing file can be replaced without losing anything: it
 * carries the marker, or it is byte-identical to what this plugin would render
 * (unmarked) from the previous or the current task. The second case covers
 * views written by versions before the marker, as long as nobody edited them.
 */
function isGenerated(text, fn, previous, task) {
  if (hasMarker(text)) return true
  if (text === fn(task)) return true
  if (previous) {
    try { if (text === fn(previous)) return true } catch { /* an older state shape cannot match */ }
  }
  return false
}

function compactStamp() {
  const d = new Date()
  const pad = n => String(n).padStart(2, "0")
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}T${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

/** `ledger.md` -> first free `ledger.legacy-<stamp>[-n].md` in the same directory. */
export function legacyName(dir, name) {
  const stem = name.replace(/\.md$/, "")
  const base = `${stem}.legacy-${compactStamp()}`
  let candidate = join(dir, `${base}.md`)
  for (let n = 2; io.existsSync(candidate); n += 1) candidate = join(dir, `${base}-${n}.md`)
  return candidate
}

function safeLog(root, type, data) {
  try { logEvent(root, type, data) } catch { /* logging must not turn a stale view into a failed call */ }
}

/**
 * Write one view. Returns "written", "unchanged" or "skipped". Never throws:
 * state.json is already saved, so a view problem only leaves the view stale.
 */
function writeView(root, dir, name, fn, task, previous) {
  const file = join(dir, name)
  const content = withMarker(fn(task))
  try {
    if (io.existsSync(file)) {
      const text = io.readFileSync(file, "utf8")
      if (text === content) return "unchanged"
      if (!isGenerated(text, fn, previous, task)) {
        const legacy = legacyName(dir, name)
        try {
          io.renameSync(file, legacy)
        } catch (error) {
          safeLog(root, "view/skip", { file: name, reason: "rename-failed", error: String(error?.code ?? error?.message ?? error) })
          return "skipped"
        }
        safeLog(root, "view/legacy", { file: name, kept: legacy })
      }
    }
    const tmp = `${file}.tmp-${process.pid}`
    io.writeFileSync(tmp, content, "utf8")
    io.renameSync(tmp, file)
    return "written"
  } catch (error) {
    safeLog(root, "view/skip", { file: name, reason: "write-failed", error: String(error?.code ?? error?.message ?? error) })
    return "skipped"
  }
}

function render(root, dir, state, previous) {
  const task = state.task
  if (!task) return
  for (const [name, fn] of VIEWS) writeView(root, dir, name, fn, task, previous)
}

/** Move the active task into `archive/<date>-<slug>/` and clear it. */
export function archive(root, state, outcome) {
  const task = state.task
  if (!task) return
  task.status = outcome
  const dir = ensureDir(root)
  const target = join(dir, "archive", `${now().slice(0, 10)}-${task.slug}`)
  mkdirSync(target, { recursive: true })
  for (const [name, fn] of [["frame.md", renderFrame], ["ledger.md", renderLedger], ["inbox.md", renderInbox], ["decisions.md", renderBoard]]) {
    writeFileSync(join(target, name), fn(task), "utf8")
  }
  writeFileSync(join(target, "task.json"), JSON.stringify(task, null, 2), "utf8")
  state.archived.push({ slug: task.slug, outcome, time: now(), path: target })
  state.task = null
}
