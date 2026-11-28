/**
 * skadi-env — tells the model what this machine looks like.
 *
 * Two parts, both optional for every preset:
 *
 * - Fixed fields, detected by this plugin (OS, toolchain versions, the git
 *   branch of the session's working directory, user-declared paths that no
 *   longer exist). They are a runtime context (`systemPrompt.context`): the
 *   agent loop appends them as one user-role snapshot, re-sends it only when
 *   the text changes or after compaction, and never touches the cached
 *   system-prompt prefix.
 * - User notes, free natural language written by the user (where external
 *   folders live and what they are for). They are a system-prompt section at
 *   the tail of the prompt: they change rarely, and a change is admitted as an
 *   appended delta rather than a rewrite.
 *
 * Refresh levels for the fixed fields:
 *   1. Full probe when the plugin starts.
 *   2. Light check before every step: git branch (read from .git/HEAD, no
 *      process spawn), existence of paths named in the notes, notes file mtime.
 *   3. Full probe after a shell command that installs or switches software
 *      exits with code 0.
 *   4. A visible change is published at most once per `cooldownMs`, except
 *      changes caused by level 3 or by a manual refresh.
 *   5. Manual refresh through the `skadiEnv` service (`refresh()`).
 *
 * Other plugins read this plugin through `ctx.get('skadiEnv')` at call time
 * and fall back to their own rules when it is absent, so nothing has to
 * declare it in `inject`.
 */

import { exec } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { arch, homedir, platform, release } from "node:os"
import { dirname, isAbsolute, join, resolve } from "node:path"
import z from "@deepseek-ai/schemastery"

export const name = "skadi-env"

/** Required services: prompt registration only. Everything else is read through `ctx.get`. */
export const inject = ["systemPrompt"]

export const STATUS_ROUTE = "/api/skadi-env/status"
export const REFRESH_ROUTE = "/api/skadi-env/refresh"
const CONTEXT_NAME = "skadi-env:fixed"
const SECTION_NAME = "skadi-env:notes"
/** After the built-in runtime contexts (working directory 100 … plugin CLIs 220). */
const CONTEXT_ORDER = 230
/** After the web-surface section (10100), before the persona suffix (10200). */
const SECTION_ORDER = 10150

const DEFAULT_PROBES = [
  { label: "git", command: "git --version" },
  { label: "Python", command: "python --version" },
  { label: "npm", command: "npm --version" },
  { label: "pnpm", command: "pnpm --version" },
  { label: "PowerShell 7", command: "pwsh -NoLogo -NoProfile -Command $PSVersionTable.PSVersion.ToString()" },
  { label: "bash", command: "bash --version" },
]

/** Shell commands after which toolchain versions are probed again. */
export const INSTALL_PATTERN =
  /\b(npm|pnpm|yarn|bun|pip3?|uv|pipx|conda|winget|choco|scoop|brew|apt(-get)?|dnf|pacman|cargo|rustup|nvm|fnm|volta)\b[^\n]*?\b(install|i|add|upgrade|update|uninstall|remove|use|sync)\b/i

export const Config = z.object({
  notes: z.string().default("").volatile().description("用户字段：一段自由的自然语言，写本机外部文件夹在哪、做什么用等。配置页可编辑。非空时优先于 notesFile。"),
  notesFile: z.string().default("").description("用户字段文件路径。留空时放在 profile 目录下的 skadi-env/notes.md。"),
  maxNotesBytes: z.number().default(8192).description("用户字段的字节上限，超出部分不注入。"),
  cooldownMs: z.number().default(300000).description("两次自动推送环境变化之间的最小间隔（毫秒）。安装事件与手动刷新不受限。"),
  probeTimeoutMs: z.number().default(4000).description("单条版本检测命令的超时（毫秒）。"),
  probes: z.array(z.object({
    label: z.string().required(),
    command: z.string().required(),
  })).default(DEFAULT_PROBES).description("要检测的工具：显示名与输出版本的命令。"),
})

// ---------------------------------------------------------------- notes I/O

/**
 * Decode a notes file written by any common Windows editor.
 * UTF-8 (with or without BOM) and UTF-16 with BOM are exact. Bytes that are
 * not valid UTF-8 are tried as GBK, the usual result of saving as "ANSI" on a
 * Chinese-locale system; the caller is told so it can ask for UTF-8.
 * @param {Buffer} bytes
 * @returns {{ text: string, encoding: string }}
 */
export function decodeNotes(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { text: new TextDecoder("utf-8").decode(bytes.subarray(3)), encoding: "utf-8-bom" }
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: new TextDecoder("utf-16le").decode(bytes.subarray(2)), encoding: "utf-16le" }
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { text: new TextDecoder("utf-16be").decode(bytes.subarray(2)), encoding: "utf-16be" }
  }
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), encoding: "utf-8" }
  } catch {
    // Not UTF-8; fall through.
  }
  try {
    return { text: new TextDecoder("gbk").decode(bytes), encoding: "gbk" }
  } catch {
    // Runtime without the GBK table: keep the text readable, mark the damage.
    return { text: new TextDecoder("utf-8").decode(bytes), encoding: "invalid" }
  }
}

/**
 * Normalize decoded notes: strip stray BOMs, replace lone surrogates, NFC,
 * unify line endings, trim, and cut at `maxBytes` without splitting a code point.
 * @param {string} text
 * @param {number} maxBytes
 * @returns {{ text: string, truncated: boolean, bytes: number }}
 */
export function normalizeNotes(text, maxBytes) {
  let out = text.replace(/\uFEFF/g, "")
  out = typeof out.toWellFormed === "function" ? out.toWellFormed() : out
  out = out.normalize("NFC").replace(/\r\n?/g, "\n").trim()
  const encoded = Buffer.from(out, "utf8")
  if (encoded.length <= maxBytes) return { text: out, truncated: false, bytes: encoded.length }
  let end = maxBytes
  while (end > 0 && (encoded[end] & 0xc0) === 0x80) end -= 1
  return { text: encoded.subarray(0, end).toString("utf8").trimEnd(), truncated: true, bytes: encoded.length }
}

/**
 * Absolute paths named in the notes: Windows drive paths (Chinese names
 * included), UNC paths, and POSIX paths with at least two segments. Quoted paths may
 * contain spaces; unquoted ones end at whitespace or CJK punctuation.
 * @param {string} text
 * @returns {string[]}
 */
export function extractPaths(text) {
  const found = new Set()
  const quoted = /["'“”‘’「」`]([A-Za-z]:[\\/][^"'“”‘’「」`\n]*|\\\\[^"'“”‘’「」`\n]+|\/[\w.\-\u4e00-\u9fff]+\/[^"'“”‘’「」`\n]*)["'“”‘’「」`]/g
  for (const m of text.matchAll(quoted)) found.add(m[1].trim())
  const bare = /(?:^|[\s(（:：,，])((?:[A-Za-z]:[\\/]|\\\\|\/[\w.\-\u4e00-\u9fff]+\/)[^\s"'“”‘’「」`,，。；;（）()【】]*)/g
  for (const m of text.matchAll(bare)) found.add(m[1].replace(/[.:：]+$/, ""))
  return [...found].filter(p => p.length > 3)
}

// ---------------------------------------------------------------- probes

/** First non-empty output line, shortened. */
function firstLine(stdout, stderr) {
  const line = `${stdout}\n${stderr}`.split(/\r?\n/).map(s => s.trim()).find(Boolean) ?? ""
  return line.length > 80 ? `${line.slice(0, 77)}...` : line
}

/**
 * Run one version probe through the platform shell (npm and pnpm are .cmd
 * shims on Windows and need it).
 * @returns {Promise<string>} the version line, "未找到", or TIMED_OUT.
 */
export const TIMED_OUT = "检测超时（未确认）"
function runProbe(command, timeoutMs) {
  return new Promise((done) => {
    exec(command, { timeout: timeoutMs, windowsHide: true, encoding: "utf8" }, (error, stdout, stderr) => {
      if (error) return done(error.killed || error.signal === "SIGTERM" ? TIMED_OUT : "未找到")
      const line = firstLine(stdout, stderr)
      done(line === "" ? "未找到" : line)
    })
  })
}

/**
 * Git branch of `dir`, read from the nearest `.git` without spawning git.
 * Handles worktrees and submodules whose `.git` is a `gitdir:` file.
 * @returns {string | undefined} branch name, `detached@<sha7>`, or undefined outside a repository.
 */
export function readGitBranch(dir) {
  let current = resolve(dir)
  for (;;) {
    const dotGit = join(current, ".git")
    if (existsSync(dotGit)) {
      try {
        let gitDir = dotGit
        if (statSync(dotGit).isFile()) {
          const pointer = readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+)$/m)
          if (!pointer) return undefined
          gitDir = isAbsolute(pointer[1].trim()) ? pointer[1].trim() : resolve(current, pointer[1].trim())
        }
        const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim()
        const ref = head.match(/^ref:\s*refs\/heads\/(.+)$/)
        return ref ? ref[1] : `detached@${head.slice(0, 7)}`
      } catch {
        return undefined
      }
    }
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

// ---------------------------------------------------------------- rendering

/**
 * Model-facing text of the fixed fields. It carries no timestamp, so an
 * unchanged machine renders identical text and the loop sends nothing new.
 */
export function renderFixed(machine, session) {
  const lines = ["本机环境（skadi-env 自动检测，有变化时会重新发送，以最新一份为准）："]
  lines.push(`- 系统：${machine.os}`)
  lines.push(`- Node（DSH 进程）：${machine.node}`)
  for (const probe of machine.probes) lines.push(`- ${probe.label}：${probe.value}`)
  if (session.branch !== undefined) lines.push(`- 当前工作目录的 git 分支：${session.branch}`)
  else if (session.cwd !== undefined) lines.push("- 当前工作目录不在 git 仓库内")
  if (machine.missingPaths.length > 0) {
    lines.push(`- 用户字段中已不存在的路径：${machine.missingPaths.join("；")}`)
  }
  return lines.join("\n")
}

/** Model-facing text of the user notes, or "" to withdraw the section. */
export function renderNotes(notes) {
  if (notes.text === "") return ""
  return `## 博士写的本机说明\n以下是博士亲自写的本机说明，属于“博士亲口说”的事实来源；与自动检测结果冲突时，以自动检测为准并指出冲突。\n\n${notes.text}`
}

// ---------------------------------------------------------------- plugin

export function apply(ctx, config) {
  const log = (level, message, ...args) => ctx.logger?.[level]?.(`skadi-env: ${message}`, ...args)

  const notesPath = (() => {
    if (config.notesFile) return resolve(config.notesFile)
    const patch = ctx.get?.("configEditor")?.documentPath
    const base = typeof patch === "string" ? dirname(patch) : join(homedir(), ".skadi")
    return join(base, "skadi-env", "notes.md")
  })()

  const state = {
    machine: {
      os: `${platform()} ${release()} ${arch()}`,
      node: process.version,
      probes: config.probes.map(p => ({ label: p.label, value: "检测中" })),
      missingPaths: [],
    },
    notes: { text: "", encoding: "utf-8", truncated: false, bytes: 0, mtimeMs: -1, paths: [] },
    warnings: [],
    /** Last text published per cwd; the prompt reads only these. */
    published: new Map(),
    lastPublishAt: 0,
    forceNext: true,
    probing: undefined,
    probedAt: 0,
  }

  // ---- notes

  /** The `notes` field of the live config; a volatile reference in DSH, a plain string in tests. */
  const configNotes = () => {
    const ref = config.notes
    const v = ref !== undefined && typeof ref?.get === "function" ? ref.get() : ref
    return typeof v === "string" ? v : ""
  }
  let lastConfigNotes

  function loadNotes(force = false) {
    const inline = configNotes()
    if (inline.trim() !== "") {
      if (!force && inline === lastConfigNotes) return false
      lastConfigNotes = inline
      const normalized = normalizeNotes(inline, config.maxNotesBytes)
      state.notes = { ...normalized, encoding: "utf-8", mtimeMs: -2, paths: extractPaths(normalized.text), source: "config" }
      state.warnings = normalized.truncated ? [`用户字段 ${normalized.bytes} 字节，超过上限 ${config.maxNotesBytes}，超出部分未注入。`] : []
      return true
    }
    if (lastConfigNotes !== undefined) { lastConfigNotes = undefined; force = true }
    let stat
    try {
      stat = statSync(notesPath)
    } catch {
      if (state.notes.mtimeMs !== 0) {
        state.notes = { text: "", encoding: "utf-8", truncated: false, bytes: 0, mtimeMs: 0, paths: [] }
        return true
      }
      return false
    }
    if (!force && stat.mtimeMs === state.notes.mtimeMs) return false
    const decoded = decodeNotes(readFileSync(notesPath))
    const normalized = normalizeNotes(decoded.text, config.maxNotesBytes)
    state.notes = {
      ...normalized,
      encoding: decoded.encoding,
      mtimeMs: stat.mtimeMs,
      paths: extractPaths(normalized.text),
      source: "file",
    }
    state.warnings = []
    if (decoded.encoding === "gbk") state.warnings.push("用户字段文件不是 UTF-8，已按 GBK 读取。请另存为 UTF-8。")
    if (decoded.encoding === "invalid") state.warnings.push("用户字段文件编码无法识别，部分字符可能是乱码。请另存为 UTF-8。")
    if (normalized.truncated) state.warnings.push(`用户字段 ${normalized.bytes} 字节，超过上限 ${config.maxNotesBytes}，超出部分未注入。`)
    for (const w of state.warnings) log("warn", w)
    return true
  }

  /**
   * Replace the notes file with `text`, always as UTF-8 without BOM.
   * @returns the normalized notes and any warnings.
   */
  function writeNotes(text) {
    const normalized = normalizeNotes(String(text), Number.MAX_SAFE_INTEGER)
    mkdirSync(dirname(notesPath), { recursive: true })
    writeFileSync(notesPath, normalized.text === "" ? "" : `${normalized.text}\n`, { encoding: "utf8" })
    loadNotes(true)
    return snapshot()
  }

  // ---- fixed fields

  async function probeAll() {
    state.probing ??= (async () => {
      const values = await Promise.all(config.probes.map(p => runProbe(p.command, config.probeTimeoutMs)))
      // A busy start-up can starve the shell; a timed-out probe gets one
      // longer retry instead of being reported as missing.
      await Promise.all(values.map(async (v, i) => {
        if (v === TIMED_OUT) values[i] = await runProbe(config.probes[i].command, config.probeTimeoutMs * 3)
      }))
      state.machine.probes = config.probes.map((p, i) => ({ label: p.label, value: values[i] }))
      state.probedAt = Date.now()
      // Every full probe (start-up, install event, manual) publishes once
      // regardless of the cooldown; a snapshot taken mid-probe never sticks.
      state.forceNext = true
    })().finally(() => { state.probing = undefined })
    return state.probing
  }

  function checkPaths() {
    state.machine.missingPaths = state.notes.paths.filter(p => !existsSync(p))
  }

  function cwdOf(agent) {
    if (agent === undefined) return undefined
    const wd = ctx.get?.("workingDirectory")
    try {
      if (wd && typeof wd.get === "function") return wd.get(agent.session)
    } catch {
      // Fall through to the agent's own option.
    }
    return agent.options?.cwd
  }

  /**
   * Recompute the text for one cwd and publish it when it changed and the
   * cooldown allows (or a forced refresh is pending).
   */
  function publish(cwd, now = Date.now()) {
    const key = cwd ?? ""
    const text = renderFixed(state.machine, { cwd, branch: cwd === undefined ? undefined : readGitBranch(cwd) })
    const previous = state.published.get(key)
    if (previous === text) return false
    const coolingDown = previous !== undefined && now - state.lastPublishAt < config.cooldownMs
    if (coolingDown && !state.forceNext) return false
    state.published.set(key, text)
    state.lastPublishAt = now
    state.forceNext = false
    return true
  }

  /** Full refresh: probes, notes, paths; bypasses the cooldown once. */
  async function refresh() {
    loadNotes(true)
    await probeAll()
    checkPaths()
    state.forceNext = true
    return snapshot()
  }

  function snapshot() {
    return {
      notesPath,
      fixed: {
        os: state.machine.os,
        node: state.machine.node,
        probes: state.machine.probes.map(p => ({ ...p })),
        missingPaths: [...state.machine.missingPaths],
      },
      notes: state.notes.text,
      notesEncoding: state.notes.encoding,
      notesSource: state.notes.source ?? "none",
      notesBytes: state.notes.bytes,
      userPaths: [...state.notes.paths],
      warnings: [...state.warnings],
      probedAt: state.probedAt,
    }
  }

  // ---- prompt registration

  ctx.systemPrompt.context({
    name: CONTEXT_NAME,
    order: CONTEXT_ORDER,
    interpolate: false,
    text: (context) => {
      const cwd = cwdOf(context.agent)
      const key = cwd ?? ""
      if (!state.published.has(key)) publish(cwd)
      return state.published.get(key) ?? ""
    },
  })

  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: SECTION_ORDER,
    interpolate: false,
    text: () => renderNotes(state.notes),
    replacement: "博士更新了本机说明，以下为最新版本。",
    retirement: "博士写的本机说明已移除，不再适用。",
  })

  // ---- level 2: light check before each step

  ctx.on("agent/pre-step", async ({ agent }, next) => {
    const decision = await next()
    if (decision?.kind === "reject") return decision
    // The first step of a fresh process waits for the start-up probe (bounded
    // by probeTimeoutMs) so the first snapshot is complete, not "检测中".
    if (state.probedAt === 0 && state.probing) await state.probing
    if (loadNotes()) state.forceNext = true
    checkPaths()
    publish(cwdOf(agent))
    return decision
  }, { prepend: true })

  // ---- level 3: install-like shell commands

  let installTimer
  ctx.on("tools/result", (exec, result) => {
    if (result.isError) return
    let command
    if (exec.name === "bash" || exec.name === "pwsh") {
      if (result.value?.exitCode !== 0) return
      command = exec.arguments?.command
    } else if (exec.name === "pwsh_run") {
      // dsh-pwsh-plugin: the script's exit code is not observable, so a
      // non-error result is the strongest success signal available.
      command = exec.arguments?.script
    } else {
      return
    }
    if (typeof command !== "string" || !INSTALL_PATTERN.test(command)) return
    clearTimeout(installTimer)
    installTimer = setTimeout(() => {
      probeAll().catch(error => log("warn", "probe failed: %s", error))
    }, 1500)
  })
  ctx.effect(() => () => clearTimeout(installTimer))

  // ---- service

  ctx.provide("skadiEnv", {
    get notesPath() { return notesPath },
    snapshot,
    refresh,
    readNotes: () => { loadNotes(true); return state.notes.text },
    writeNotes,
    /** Absolute paths the user named in the notes; consumers treat them as private. */
    userPaths: () => [...state.notes.paths],
  })

  // ---- configuration page support

  // A notes edit saved from the configuration page is a volatile update: the
  // plugin stays mounted and the next step sees the new text.
  ctx.on("loader/volatile-update", () => {
    if (loadNotes()) state.forceNext = true
  })

  // Status and manual refresh for the configuration page, through DSH's own
  // authenticated /api channel. Absent in deployments without a connection service.
  // `connection` is optional: the routes start once it is served and stop with it.
  ctx.inject?.(["connection"], (sub) => {
    if (typeof sub.connection?.fetch?.register !== "function") return
    const json = body => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } })
    sub.effect(() => {
      const disposers = [
        sub.connection.fetch.register({ path: STATUS_ROUTE, methods: ["GET"], requestBody: "buffered", fetch: async () => json(snapshot()) }),
        sub.connection.fetch.register({ path: REFRESH_ROUTE, methods: ["POST"], requestBody: "buffered", fetch: async () => json(await refresh()) }),
      ]
      return () => { for (const d of disposers) void Promise.resolve(typeof d === "function" ? d() : undefined).catch(() => {}) }
    })
  })

  // ---- level 1: full probe at start, without delaying plugin activation

  loadNotes(true)
  checkPaths()
  probeAll().catch(error => log("warn", "probe failed: %s", error))
}
