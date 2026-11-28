import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { apply, Config, buildDetector, patchAdditions, publishedTexts, inScope } from "../plugin/guard/index.mjs"

const cfg = new Config({})
const det = (extra = {}) => buildDetector(cfg, { hostname: "DEVBOX-01", username: "devuser", home: "C:\\Users\\devuser", ...extra })

test("hard findings", () => {
  const c = det({ userPaths: ["D:\\example-models"] })
  const lines = [
    "const root = 'C:/Users/devuser/proj'",
    "// models live in D:\\example-models",
    "host: DEVBOX-01",
    "url = 'http://10.0.0.1:3080'",
    "key = 'sk-abcdefghijklmnopqrstuvwxyz123'",
    "contact: someone@mail.invalid",
    "// 按博士的要求改成这样",
    "// fixed as the user asked",
    "const tmp = '/home/devuser/x'",
  ]
  const r = c(lines)
  assert.equal(r.hard.length, 9, r.hard.join("\n"))
})

test("clean code passes", () => {
  const r = det()([
    "// Retries are capped because the upstream rate-limits bursts.",
    "const p = path.join(os.tmpdir(), 'x')",
    "email: dev@example.com, noreply: 1+x@users.noreply.github.com",
    "C:\\Windows\\System32 and C:\\Users\\Public",
    "const ip = '127.0.0.1'",
  ])
  assert.deepEqual(r, { hard: [], soft: [] })
})

test("soft findings", () => {
  const r = det()(["// 之前这里会崩，于是加了判断", "x()", "# a", "# b", "# c", "# d"])
  assert.equal(r.hard.length, 0)
  assert.equal(r.soft.length, 2)
})

test("patch additions", () => {
  const p = "*** Begin Patch\n*** Update File: a.js\n@@\n-old\n+new line\n*** Add File: b.md\n+hello\n*** Delete File: c.js\n*** End Patch"
  assert.deepEqual(patchAdditions(p), [{ path: "a.js", added: ["new line"] }, { path: "b.md", added: ["hello"] }])
})

test("published texts", () => {
  assert.deepEqual(publishedTexts(`git add . && git commit -m "fix: cap retries" -m 'body here'`), ["fix: cap retries", "body here"])
  assert.deepEqual(publishedTexts(`gh pr create --title "T" --body "B"`), ["T", "B"])
  assert.deepEqual(publishedTexts("git status"), [])
})

test("scope: only git-tracked, non-ignored, non-exempt files", async () => {
  const repo = mkdtempSync(join(tmpdir(), "guard-"))
  execFileSync("git", ["init", "-q", repo])
  writeFileSync(join(repo, ".gitignore"), "dist/\n")
  assert.equal(await inScope(join(repo, "src/a.js"), repo, cfg.exemptDirs), true)
  assert.equal(await inScope(join(repo, "dist/a.js"), repo, cfg.exemptDirs), false)
  assert.equal(await inScope(join(repo, ".skadi/ledger.md"), repo, cfg.exemptDirs), false)
  assert.equal(await inScope(join(tmpdir(), "nowhere", "a.js"), repo, cfg.exemptDirs), false)
  assert.equal(await inScope("src/b.js", repo, cfg.exemptDirs), true)
})

test("plugin: deny hard, annotate soft, pass others", async () => {
  const repo = mkdtempSync(join(tmpdir(), "guard-"))
  execFileSync("git", ["init", "-q", repo])
  const listeners = {}
  const ctx = { on: (n, f) => { listeners[n] = f }, get: (n) => n === "skadiEnv" ? { userPaths: () => ["E:\\example-workspace"] } : undefined }
  apply(ctx, cfg)
  const agent = { options: { cwd: repo }, session: {} }
  const allow = async () => ({ kind: "allow" })
  let d = await listeners["tools/pre-execute"]({ name: "write", callId: "1", agent, arguments: { file_path: join(repo, "a.js"), content: "// see E:\\example-workspace\\x" } }, allow)
  assert.equal(d.kind, "deny")
  assert.match(d.reason, /第 1 行/)
  d = await listeners["tools/pre-execute"]({ name: "write", callId: "2", agent, arguments: { file_path: join(repo, "b.js"), content: "// 之前这里会崩\nx()" } }, allow)
  assert.equal(d.kind, "allow")
  const post = await listeners["tools/post-execute"]({ callId: "2" }, { content: [{ type: "text", text: "ok" }] }, async () => ({ kind: "accept" }))
  assert.match(post.content[1].text, /skadi-guard 提示/)
  d = await listeners["tools/pre-execute"]({ name: "bash", callId: "3", agent, arguments: { command: "git commit -m \"按你的要求修了\"" } }, allow)
  assert.equal(d.kind, "deny")
  d = await listeners["tools/pre-execute"]({ name: "read", callId: "4", agent, arguments: {} }, allow)
  assert.equal(d.kind, "allow")
})
