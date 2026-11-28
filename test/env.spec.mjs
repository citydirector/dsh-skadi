import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  apply, Config, decodeNotes, normalizeNotes, extractPaths, readGitBranch, INSTALL_PATTERN, renderFixed, TIMED_OUT,
} from "../plugin/env/index.mjs"

function fakeCtx(services = {}) {
  const listeners = {}
  const ctx = {
    contexts: [], sections: [], provided: {}, effects: [],
    systemPrompt: {
      context: (c) => { ctx.contexts.push(c) },
      section: (s) => { ctx.sections.push(s) },
    },
    on: (name, fn) => { (listeners[name] ??= []).push(fn) },
    emit: (name, ...args) => Promise.all((listeners[name] ?? []).map(fn => fn(...args))),
    get: (name) => services[name] ?? ctx.provided[name],
    provide: (name, value) => { ctx.provided[name] = value },
    effect: (fn) => { ctx.effects.push(fn()) },
    logger: { warn: () => {} },
  }
  return ctx
}

const tmp = () => mkdtempSync(join(tmpdir(), "skadi-env-"))

test("decode: utf-8, BOM, utf-16, gbk", () => {
  assert.equal(decodeNotes(Buffer.from("模型在 D:\\模型", "utf8")).text, "模型在 D:\\模型")
  assert.equal(decodeNotes(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("你好")])).encoding, "utf-8-bom")
  assert.equal(decodeNotes(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("你好", "utf16le")])).text, "你好")
  const gbk = decodeNotes(Buffer.from([0xc4, 0xe3, 0xba, 0xc3]))
  assert.deepEqual(gbk, { text: "你好", encoding: "gbk" })
})

test("normalize: NFC, CRLF, lone surrogate, byte cap on code point boundary", () => {
  const n = normalizeNotes("\uFEFFe\u0301\r\nx\uD800", 100)
  assert.equal(n.text, "\u00e9\nx\uFFFD")
  const cut = normalizeNotes("中文中文", 7)
  assert.equal(cut.text, "中文")
  assert.equal(cut.truncated, true)
})

test("extractPaths: windows, chinese, quoted with spaces, posix", () => {
  const paths = extractPaths("模型放在 D:\\example-models，工作区 \"E:\\example space\\主线\"；MCP 在 /home/a/mcps。")
  assert.deepEqual(paths.sort(), ["/home/a/mcps", "D:\\example-models", "E:\\example space\\主线"].sort())
})

test("git branch from HEAD and from gitdir file", () => {
  const root = tmp()
  mkdirSync(join(root, ".git"))
  writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/feat/环境\n")
  mkdirSync(join(root, "sub", "deep"), { recursive: true })
  assert.equal(readGitBranch(join(root, "sub", "deep")), "feat/环境")
  const wt = tmp()
  writeFileSync(join(wt, ".git"), `gitdir: ${join(root, ".git")}\n`)
  assert.equal(readGitBranch(wt), "feat/环境")
})

test("install pattern", () => {
  for (const c of ["npm install -g pnpm", "pip install requests", "winget install Git.Git", "pnpm add zod", "nvm use 24", "uv sync"]) {
    assert.ok(INSTALL_PATTERN.test(c), c)
  }
  for (const c of ["npm run build", "git status", "pip list", "node install.js"]) {
    assert.ok(!INSTALL_PATTERN.test(c), c)
  }
})

test("render carries no timestamp", () => {
  const m = { os: "win32 10 x64", node: "v24", probes: [{ label: "git", value: "2.47" }], missingPaths: [] }
  assert.equal(renderFixed(m, { cwd: "/x", branch: "main" }), renderFixed(m, { cwd: "/x", branch: "main" }))
})

test("plugin: registers, reads notes, cooldown, forced refresh, service", async () => {
  const dir = tmp()
  const notesFile = join(dir, "notes.md")
  writeFileSync(notesFile, Buffer.from([0xc4, 0xa3, 0xd0, 0xcd, 0xd4, 0xda, 0x20, ...Buffer.from(join(dir, "missing"))])) // GBK "模型在 <path>"
  const config = new Config({ notesFile, cooldownMs: 60000, probes: [{ label: "node", command: "node --version" }] })
  const ctx = fakeCtx()
  apply(ctx, config)

  assert.equal(ctx.contexts[0].name, "skadi-env:fixed")
  assert.equal(ctx.sections[0].name, "skadi-env:notes")
  const env = ctx.provided.skadiEnv
  assert.ok(env)
  assert.match(ctx.sections[0].text(), /模型在/)
  assert.equal(env.snapshot().notesEncoding, "gbk")
  assert.equal(env.snapshot().warnings.length, 1)

  const agent = { session: {}, options: { cwd: dir } }
  await ctx.emit("agent/pre-step", { agent }, async () => ({ kind: "proceed" }))
  const first = ctx.contexts[0].text({ agent })
  assert.match(first, /node：v\d+/)
  assert.match(first, /已不存在的路径/)
  assert.match(first, /不在 git 仓库内/)

  // A branch appears; cooldown holds it back.
  mkdirSync(join(dir, ".git"))
  writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n")
  await ctx.emit("agent/pre-step", { agent }, async () => ({ kind: "proceed" }))
  assert.equal(ctx.contexts[0].text({ agent }), first)

  // Manual refresh bypasses the cooldown once.
  await env.refresh()
  await ctx.emit("agent/pre-step", { agent }, async () => ({ kind: "proceed" }))
  assert.match(ctx.contexts[0].text({ agent }), /git 分支：main/)

  // writeNotes stores UTF-8 without BOM.
  env.writeNotes("\uFEFF工作区在 D:\\example-workspace\r\n")
  const raw = readFileSync(notesFile)
  assert.notEqual(raw[0], 0xef)
  assert.equal(raw.toString("utf8"), "工作区在 D:\\example-workspace\n")
  assert.deepEqual(env.userPaths(), ["D:\\example-workspace"])
  assert.deepEqual(env.snapshot().warnings, [])
})

test("plugin: a snapshot read before the start-up probe finishes is replaced, not held by the cooldown", async () => {
  const dir = tmp()
  const config = new Config({ notesFile: join(dir, "none.md"), cooldownMs: 600000, probes: [{ label: "slow", command: "node -e \"setTimeout(()=>console.log('v9'),300)\"" }] })
  const ctx = fakeCtx()
  apply(ctx, config)
  const agent = { session: {}, options: { cwd: dir } }
  assert.match(ctx.contexts[0].text({ agent }), /slow：检测中/)
  await ctx.emit("agent/pre-step", { agent }, async () => ({ kind: "proceed" }))
  assert.match(ctx.contexts[0].text({ agent }), /slow：v9/)
  assert.equal(ctx.sections[0].text(), "")
})

test("plugin: pwsh_run install script triggers a re-probe", async () => {
  const dir = tmp()
  const config = new Config({ notesFile: join(dir, "none.md"), probes: [{ label: "node", command: "node --version" }] })
  const ctx = fakeCtx()
  let ran = 0
  apply(ctx, config)
  await ctx.provided.skadiEnv.refresh()
  const before = ctx.provided.skadiEnv.snapshot().probedAt
  await ctx.emit("tools/result", { name: "pwsh_run", arguments: { script: "winget install Git.Git" } }, { isError: false, value: { text: "" } })
  await new Promise(r => setTimeout(r, 2500))
  assert.ok(ctx.provided.skadiEnv.snapshot().probedAt > before)
  ctx.effects.forEach(d => d?.())
})

test("extractPaths stops at full-width brackets", () => {
  assert.deepEqual(extractPaths("模型在 D:\\models（不存在）和 /a/b(旧)"), ["D:\\models", "/a/b"])
})

test("a probe that times out is reported as unconfirmed, not missing", async () => {
  const ctx = fakeCtx()
  const cmd = process.platform === "win32" ? "ping -n 3 127.0.0.1" : "sleep 2"
  apply(ctx, new Config({ notesFile: join(tmp(), "n.md"), probeTimeoutMs: 100, probes: [{ label: "slow", command: cmd }] }))
  const env = ctx.provided.skadiEnv
  await env.refresh()
  assert.equal(env.snapshot().fixed.probes[0].value, TIMED_OUT)
})
