/**
 * skadi-guard — keeps machine-private data and conversation narrative out of
 * what gets committed or published.
 *
 * Checked content:
 * - Added text of `write`, `edit`, `apply_patch` and `str_replace_editor`
 *   calls whose target is inside a git work tree and not git-ignored.
 * - Messages of `git commit -m/-F-less` and bodies or titles of `gh issue` /
 *   `gh pr` commands run through `bash`, `pwsh` or `pwsh_run`.
 *
 * Hard findings deny the call and name the offending lines. Soft findings let
 * the call run and append a note to its result.
 *
 * Deletion safety is out of scope: dsh-pwsh-plugin owns it.
 *
 * Optional: when the skadi-env service is present, every absolute path the
 * user named in its notes is treated as private as well.
 */

import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { homedir, hostname, userInfo } from "node:os"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import z from "@deepseek-ai/schemastery"

export const name = "skadi-guard"

export const Config = z.object({
  enabled: z.boolean().default(true).description("总开关。"),
  extraPrivate: z.array(z.string()).default([]).description("额外的私有字符串（如本机用户名、项目代号），出现即拒绝。"),
  allowStrings: z.array(z.string()).default([]).description("允许出现的字符串，从检测文本中先移除。"),
  exemptDirs: z.array(z.string()).default([".skadi", "_skadi_temp"]).description("目录名命中其中任一段时不检查。"),
  narrativeHard: z.array(z.string()).default([
    "博士", "用户说", "用户要求", "按你的要求", "按照你的要求", "我们刚才", "本次会话", "上次事故", "这次事故",
    "as you asked", "as requested by the user", "the user asked", "the user said", "per our conversation", "in this session",
  ]).description("出现即拒绝的叙事短语。"),
  checkShell: z.boolean().default(true).description("检查 git commit 与 gh issue/pr 的正文。"),
})

const WRITE_TOOLS = new Set(["write", "edit", "apply_patch", "str_replace_editor"])
const SHELL_TOOLS = { bash: "command", pwsh: "command", pwsh_run: "script" }

// ---------------------------------------------------------------- extraction

/**
 * Lines a patch adds, grouped by target file. Handles the `*** Begin Patch`
 * format of `apply_patch`; deleted files contribute nothing.
 * @returns {{ path: string, added: string[] }[]}
 */
export function patchAdditions(patch) {
  const files = []
  let current
  for (const line of String(patch).split(/\r?\n/)) {
    const header = line.match(/^\*\*\* (Add|Update|Delete) File: (.+)$/)
    if (header) {
      current = header[1] === "Delete" ? undefined : { path: header[2].trim(), added: [] }
      if (current) files.push(current)
      continue
    }
    const move = line.match(/^\*\*\* Move to: (.+)$/)
    if (move && current) { current.path = move[1].trim(); continue }
    if (current && line.startsWith("+")) current.added.push(line.slice(1))
  }
  return files
}

/** Lines `edit`'s replacement adds that were not already in the replaced text. */
function addedLines(before, after) {
  const old = new Set(String(before ?? "").split(/\r?\n/))
  return String(after ?? "").split(/\r?\n/).filter(l => !old.has(l))
}

/**
 * What a write-like call puts into which files.
 * @returns {{ path: string, added: string[] }[]}
 */
export function writeTargets(name, args) {
  if (args == null || typeof args !== "object") return []
  switch (name) {
    case "write": return [{ path: args.file_path, added: String(args.content ?? "").split(/\r?\n/) }]
    case "edit": return [{ path: args.file_path, added: addedLines(args.old_string, args.new_string) }]
    case "apply_patch": return patchAdditions(args.input)
    case "str_replace_editor":
      if (args.command === "create") return [{ path: args.path, added: String(args.file_text ?? "").split(/\r?\n/) }]
      if (args.command === "str_replace") return [{ path: args.path, added: addedLines(args.old_str, args.new_str) }]
      if (args.command === "insert") return [{ path: args.path, added: String(args.new_str ?? "").split(/\r?\n/) }]
      return []
    default: return []
  }
}

/** Unquote one shell word that may be '…', "…" or a here-string fragment. */
function unquote(s) {
  const t = s.trim()
  if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith("\"") && t.endsWith("\""))) return t.slice(1, -1)
  return t
}

/**
 * Text a shell command publishes: commit messages and gh issue/pr titles and bodies.
 * @returns {string[]}
 */
export function publishedTexts(command) {
  const out = []
  const text = String(command)
  if (/\bgit\b[^\n|;&]*\bcommit\b/.test(text)) {
    for (const m of text.matchAll(/(?:^|\s)(?:-m|--message)(?:\s+|=)("(?:[^"\\]|\\.)*"|'[^']*'|\S+)/g)) out.push(unquote(m[1]))
  }
  if (/\bgh\s+(issue|pr)\b/.test(text)) {
    for (const m of text.matchAll(/(?:^|\s)(?:-t|--title|-b|--body)(?:\s+|=)("(?:[^"\\]|\\.)*"|'[^']*'|\S+)/g)) out.push(unquote(m[1]))
  }
  return out
}

// ---------------------------------------------------------------- detection

const PRIVATE_IP = /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/
const EMAIL = /\b[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|net)\b)(?!users\.noreply\.github\.com\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/
const SECRET = /\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b|-----BEGIN [A-Z ]*PRIVATE KEY-----/
const USER_DIR = /(?:[A-Za-z]:[\\/]+Users[\\/]+(?!Public\b|Default\b|<)[^\\/\s"'`]+|\/home\/(?!runner\b|user\b|<)[^/\s"'`]+|\/Users\/(?!Shared\b|<)[^/\s"'`]+)/i
const NARRATIVE_SOFT = /^\s*(?:\/\/|#|\*|--|;|<!--)\s*(?:之前|后来|于是|当时|那次|上次)/
const DATE_STORY = /\b20\d\d-\d\d-\d\d\b.*(?:发现|出事|出了|修了|我们|事故)/

/**
 * Build the detector for one call: machine facts, configured lists, and the
 * skadi-env user paths when that service is mounted.
 */
export function buildDetector(config, extra = {}) {
  const exact = new Set(config.extraPrivate.filter(s => s.length >= 3))
  const host = extra.hostname ?? safe(() => hostname())
  if (host && host.length >= 4 && !/^(localhost|ubuntu|debian|desktop)$/i.test(host)) exact.add(host)
  const user = extra.username ?? safe(() => userInfo().username)
  const home = extra.home ?? safe(() => homedir())
  for (const p of extra.userPaths ?? []) if (p.length >= 4) exact.add(p)
  if (home && home.length > 3) exact.add(home)
  const userRe = user && user.length >= 3 && !/^(root|admin|user|runner|sandbox|node)$/i.test(user)
    ? new RegExp(`(?<![A-Za-z0-9])${user.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9])`, "i")
    : undefined
  const allow = config.allowStrings
  const narrative = config.narrativeHard.map(s => s.toLowerCase())

  /**
   * @param {string[]} lines
   * @returns {{ hard: string[], soft: string[] }} each finding as "第 n 行：原因：摘录"
   */
  return function check(lines) {
    const hard = []
    const soft = []
    let commentRun = 0
    lines.forEach((raw, i) => {
      let line = raw
      for (const a of allow) line = line.split(a).join("")
      const where = `第 ${i + 1} 行`
      const excerpt = raw.trim().slice(0, 120)
      const hit = (list, reason) => list.push(`${where}：${reason}：${excerpt}`)
      const lower = line.toLowerCase()
      for (const s of exact) {
        if (lower.includes(s.toLowerCase()) || lower.includes(s.replace(/\\/g, "/").toLowerCase())) { hit(hard, "本机私有路径或名称"); return }
      }
      if (userRe?.test(line)) return hit(hard, "本机用户名")
      if (USER_DIR.test(line)) return hit(hard, "用户目录路径")
      if (PRIVATE_IP.test(line)) return hit(hard, "内网 IP")
      if (SECRET.test(line)) return hit(hard, "疑似密钥")
      if (EMAIL.test(line)) return hit(hard, "邮箱地址")
      const phrase = narrative.find(p => lower.includes(p))
      if (phrase) return hit(hard, `对话或经过叙述（「${phrase}」）`)
      if (NARRATIVE_SOFT.test(line)) hit(soft, "注释在讲经过而不是技术理由")
      else if (DATE_STORY.test(line)) hit(soft, "日期加叙事")
      if (/^\s*(\/\/|#(?!!)|\*|--)/.test(line)) {
        commentRun += 1
        if (commentRun === 4) hit(soft, "注释块超过 3 行，确认只写约束和意图")
      } else {
        commentRun = 0
      }
    })
    return { hard, soft }
  }
}

function safe(fn) { try { return fn() } catch { return undefined } }

// ---------------------------------------------------------------- git scope

function findWorkTree(path) {
  let dir = dirname(path)
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

function gitIgnored(root, path) {
  return new Promise((done) => {
    execFile("git", ["-C", root, "check-ignore", "-q", "--", path], { timeout: 3000, windowsHide: true }, (error) => {
      done(error === null)
    })
  })
}

/** Whether a target file is subject to checking. */
export async function inScope(path, cwd, exemptDirs) {
  if (typeof path !== "string" || path === "") return false
  const abs = isAbsolute(path) ? path : resolve(cwd ?? process.cwd(), path)
  const parts = abs.split(/[\\/]+/)
  if (parts.some(p => exemptDirs.includes(p))) return false
  const root = findWorkTree(abs)
  if (root === undefined) return false
  return !(await gitIgnored(root, abs))
}

// ---------------------------------------------------------------- plugin

function formatDeny(findings) {
  const shown = findings.slice(0, 8)
  const more = findings.length > shown.length ? `\n……另有 ${findings.length - shown.length} 处` : ""
  return "skadi-guard 拒绝了这次写入：入库内容只写技术理由，不写本机私有信息和事情经过。\n"
    + `${shown.join("\n")}${more}\n`
    + "改法：本机路径换成相对路径或占位符（如 <workspace>）；经过和对话写进 .skadi/ledger.md；注释只解释约束和意图。"
}

export function apply(ctx, config) {
  if (!config.enabled) return
  const softNotes = new Map()

  async function inspect(exec) {
    const env = ctx.get?.("skadiEnv")
    const check = buildDetector(config, { userPaths: safe(() => env?.userPaths()) ?? [] })
    const cwd = safe(() => ctx.get?.("workingDirectory")?.get(exec.agent?.session)) ?? exec.agent?.options?.cwd
    const hard = []
    const soft = []
    if (WRITE_TOOLS.has(exec.name)) {
      for (const target of writeTargets(exec.name, exec.arguments)) {
        if (!(await inScope(target.path, cwd, config.exemptDirs))) continue
        const r = check(target.added)
        const label = basename(String(target.path))
        hard.push(...r.hard.map(f => `${label} ${f}`))
        soft.push(...r.soft.map(f => `${label} ${f}`))
      }
    } else if (config.checkShell && exec.name in SHELL_TOOLS) {
      const command = exec.arguments?.[SHELL_TOOLS[exec.name]]
      for (const text of publishedTexts(command ?? "")) {
        const r = check(text.split(/\r?\n|\\n/))
        hard.push(...r.hard.map(f => `提交或 issue 正文 ${f}`))
        soft.push(...r.soft.map(f => `提交或 issue 正文 ${f}`))
      }
    }
    return { hard, soft }
  }

  ctx.on("tools/pre-execute", async (exec, next) => {
    if (!WRITE_TOOLS.has(exec.name) && !(exec.name in SHELL_TOOLS)) return next()
    const { hard, soft } = await inspect(exec)
    if (hard.length > 0) return { kind: "deny", reason: formatDeny(hard) }
    if (soft.length > 0) softNotes.set(exec.callId, soft)
    return next()
  })

  ctx.on("tools/post-execute", async (exec, result, next) => {
    const decision = await next()
    const soft = softNotes.get(exec.callId)
    if (soft === undefined) return decision
    softNotes.delete(exec.callId)
    if (decision.kind !== "accept" || decision.value !== undefined) return decision
    const note = { type: "text", text: `[skadi-guard 提示] 已写入，但请复查：\n${soft.slice(0, 5).join("\n")}` }
    return { ...decision, content: [...(decision.content ?? result.content ?? []), note] }
  })
}
