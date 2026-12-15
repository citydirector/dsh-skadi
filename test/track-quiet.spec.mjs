import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Config, createTracker } from "../plugin/track/index.mjs"
import * as store from "../plugin/track/store.mjs"

const root = () => mkdtempSync(join(tmpdir(), "trackquiet-"))
const QUIET = new Config({ windowTokens: 200000 })
const LOUD = new Config({ windowTokens: 200000, quietReminders: false })
const started = (config = QUIET) => {
  const r = root()
  const t = createTracker(config)
  t.frameUpdate(r, { action: "start_task", slug: "t", goal: "g", reason: "r" })
  t.frameUpdate(r, { action: "add_milestone", title: "m", reason: "r" })
  t.ledgerUpdate(r, { action: "set_status", text: "x" })
  t.ledgerUpdate(r, { action: "set_next", text: "y" })
  return { r, t }
}
const texts = msgs => msgs.map(m => m.content[0].text).join("\n")
const bySummary = (msgs, s) => msgs.filter(m => m.source.summary === s)
/** Adds an inbox item the way a failing shell command would. */
const failShell = (t, r, key, cmd) => t.onShell(r, key, "bash", cmd, { isError: true, value: { exitCode: 1, stdout: { text: `out of ${cmd}` } } })

test("quiet: the same findings are not pushed a second time", () => {
  const { r, t } = started()
  t.onSubagentEnd(r, "k", "sub aaaa ended")
  failShell(t, r, "k", "npm test")
  const first = t.beforeStep(r, "k", 2)
  assert.match(texts(bySummary(first, "补记提醒")), /子代理回报的抽查/)
  assert.match(texts(bySummary(first, "补记提醒")), /inbox 有 1 条待分拣/)
  assert.equal(t.beforeStep(r, "k", 3).length, 0)
  t.onSubagentEnd(r, "k", "sub bbbb ended") // debt already owed: nothing changed
  assert.equal(bySummary(t.beforeStep(r, "k", 4), "补记提醒").length, 0)
})

test("quiet: a changed or new finding pushes only that one", () => {
  const { r, t } = started()
  t.onSubagentEnd(r, "k", "sub aaaa ended")
  failShell(t, r, "k", "npm test")
  t.beforeStep(r, "k", 2)
  failShell(t, r, "k", "pnpm build")
  const text = texts(t.beforeStep(r, "k", 3))
  assert.match(text, /I-\d+ 非零退出：out of pnpm build/)
  assert.doesNotMatch(text, /out of npm test/, "the old inbox item is not repeated")
  assert.doesNotMatch(text, /子代理回报的抽查/, "the unchanged debt is not repeated")
})

test("quiet: a debt whose reason changed is pushed again", () => {
  const { r, t } = started()
  t.onUserMessages(r, "k", [{ id: "m1", text: "好" }])
  t.beforeStep(r, "k", 2)
  t.onUserMessages(r, "k", [{ id: "m2", text: "retry" }])
  assert.match(texts(bySummary(t.beforeStep(r, "k", 3), "补记提醒")), /插话的分类.*「retry」/)
})

test("quiet: a finding that disappears does not notify; the rest stay silent", () => {
  const { r, t } = started()
  t.onSubagentEnd(r, "k", "sub aaaa ended")
  failShell(t, r, "k", "npm test")
  t.beforeStep(r, "k", 2)
  t.ledgerUpdate(r, { action: "checked_subagent", text: "checked" })
  assert.deepEqual(t.beforeStep(r, "k", 3), [], "the cleared debt does not re-push the inbox")
  const id = store.load(r).task.inbox[0].id
  t.ledgerUpdate(r, { action: "triage", inbox_id: id, as: "ignore", reason: "unrelated" })
  assert.deepEqual(t.beforeStep(r, "k", 4), [])
})

test("quiet: a finding that comes back after it was cleared is pushed again", () => {
  const { r, t } = started()
  t.onSubagentEnd(r, "k", "sub aaaa ended")
  t.beforeStep(r, "k", 2)
  t.ledgerUpdate(r, { action: "checked_subagent", text: "ok" })
  t.beforeStep(r, "k", 3)
  t.onSubagentEnd(r, "k", "sub cccc ended")
  assert.match(texts(bySummary(t.beforeStep(r, "k", 4), "补记提醒")), /子代理回报的抽查/)
})

test("quiet anchor: an unchanged anchor is not pushed again, a changed one is", () => {
  const { r, t } = started()
  t.onSubagentEnd(r, "k", "sub aaaa ended")
  assert.equal(bySummary(t.beforeStep(r, "k", 2), "锚点").length, 1, "first push")
  t.onSubagentEnd(r, "k", "sub bbbb ended")
  assert.equal(bySummary(t.beforeStep(r, "k", 3), "锚点").length, 0, "same fields")
  t.ledgerUpdate(r, { action: "set_next", text: "another next step" })
  t.onSubagentEnd(r, "k", "sub cccc ended")
  assert.match(texts(bySummary(t.beforeStep(r, "k", 4), "锚点")), /下一步：another next step/)
  t.ledgerUpdate(r, { action: "add_board_item", question: "q", recommend: "a", blocking: true })
  t.onSubagentEnd(r, "k", "sub dddd ended")
  assert.match(texts(bySummary(t.beforeStep(r, "k", 5), "锚点")), /待拍板 1 项（阻塞 1）/)
})

test("quiet anchor: after compaction the unchanged anchor and open findings are pushed once more", () => {
  const { r, t } = started()
  t.onSubagentEnd(r, "k", "sub aaaa ended")
  const before = t.beforeStep(r, "k", 2)
  assert.equal(bySummary(before, "锚点").length, 1)
  assert.equal(t.beforeStep(r, "k", 3).length, 0)
  t.onCompaction("k")
  const after = t.beforeStep(r, "k", 4)
  assert.equal(bySummary(after, "锚点").length, 1, "the model cannot see the old anchor")
  assert.match(texts(bySummary(after, "补记提醒")), /子代理回报的抽查/)
  assert.equal(t.beforeStep(r, "k", 5).length, 0, "forced only once")
})

test("quiet: sessions do not share what was already pushed", () => {
  const { r, t } = started()
  t.onSubagentEnd(r, "a", "sub aaaa ended")
  assert.equal(bySummary(t.beforeStep(r, "a", 2), "补记提醒").length, 1)
  assert.equal(t.beforeStep(r, "a", 3).length, 0)
  // Session b has never been pushed anything for this workspace.
  const b = t.beforeStep(r, "b", 2)
  assert.match(texts(bySummary(b, "补记提醒")), /子代理回报的抽查/)
  assert.equal(t.beforeStep(r, "a", 4).length, 0, "a is unaffected by b")
})

test("quiet: a fresh tracker (plugin restart) pushes once and does not throw", () => {
  const { r, t } = started()
  t.onSubagentEnd(r, "k", "sub aaaa ended")
  t.beforeStep(r, "k", 2)
  const t2 = createTracker(QUIET)
  assert.doesNotThrow(() => t2.beforeStep(r, "k", 2))
  assert.equal(t2.beforeStep(r, "k", 3).length, 0)
})

test("stop steer: still pulls back once, with the full owed list even when already reminded", () => {
  const { r, t } = started()
  t.onSubagentEnd(r, "k", "sub aaaa ended")
  failShell(t, r, "k", "npm test")
  t.beforeStep(r, "k", 2)
  const stop = t.atStop(r, "k", 1, "progress so far")
  assert.match(stop, /结束前还欠这些（只拉回这一次）/)
  assert.match(stop, /子代理回报的抽查/)
  assert.match(stop, /inbox 有 1 条待分拣/)
  assert.equal(t.atStop(r, "k", 1, "progress so far"), undefined, "once per turn")
})

test("quiet off: the whole set is repeated whenever it changes, as before", () => {
  const { r, t } = started(LOUD)
  t.onSubagentEnd(r, "k", "sub aaaa ended")
  failShell(t, r, "k", "npm test")
  t.beforeStep(r, "k", 2)
  failShell(t, r, "k", "pnpm build")
  const text = texts(t.beforeStep(r, "k", 3))
  assert.match(text, /子代理回报的抽查/, "unchanged debt repeated with the new item")
  assert.match(text, /out of npm test/)
  assert.match(text, /out of pnpm build/)
  // Clearing a debt changes the set, so the remainder is repeated.
  t.ledgerUpdate(r, { action: "checked_subagent", text: "ok" })
  assert.match(texts(t.beforeStep(r, "k", 4)), /inbox 有 2 条待分拣/)
  assert.equal(t.beforeStep(r, "k", 5).length, 0, "an identical set is still not repeated")
})

test("quiet off: the anchor is pushed on every trigger even when unchanged", () => {
  const { r, t } = started(LOUD)
  t.onSubagentEnd(r, "k", "sub aaaa ended")
  assert.equal(bySummary(t.beforeStep(r, "k", 2), "锚点").length, 1)
  t.onSubagentEnd(r, "k", "sub bbbb ended")
  assert.equal(bySummary(t.beforeStep(r, "k", 3), "锚点").length, 1)
})

test("config: quietReminders defaults to on", () => {
  assert.equal(new Config({}).quietReminders, true)
})
