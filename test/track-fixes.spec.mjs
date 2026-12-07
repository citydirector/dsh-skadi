import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Config, createTracker, apply, doctorMessages, outputSignal } from "../plugin/track/index.mjs"
import * as store from "../plugin/track/store.mjs"

const root = () => mkdtempSync(join(tmpdir(), "trackfix-"))
const W200K = new Config({ windowTokens: 200000 })
const started = () => {
  const r = root()
  const t = createTracker(W200K)
  t.frameUpdate(r, { action: "start_task", slug: "t", reason: "r" })
  t.frameUpdate(r, { action: "add_milestone", title: "m", reason: "r" })
  t.ledgerUpdate(r, { action: "set_status", text: "x" })
  t.ledgerUpdate(r, { action: "set_next", text: "y" })
  return { r, t }
}
const msg = (text, source = { kind: "user" }, id = Math.random().toString(36).slice(2)) => ({ id, role: "user", content: [{ type: "text", text }], source })
const debtKinds = r => (store.load(r).task.debts ?? []).map(d => d.kind)

// ------------------------------------------------ bug 1: anchor shows the latest doctor message

test("anchor: shows the latest doctor message, origin keeps the history", () => {
  const { r, t } = started()
  t.onUserMessages(r, "k", [{ id: "a", text: "手动压缩了。派个opus5.5子代理修复一下skadi-track的这个bug" }])
  t.onUserMessages(r, "k", [{ id: "b", text: "移动到单独的文件夹里，我来手动删" }])
  const task = store.load(r).task
  const anchor = t.anchorText(task)
  assert.match(anchor, /博士最近一条：移动到单独的文件夹里，我来手动删/)
  assert.doesNotMatch(anchor, /手动压缩了/)
  assert.deepEqual(task.origin.map(o => o.id), ["a", "b"])
})

test("anchor: with no doctor message it falls back to the goal", () => {
  const r = root()
  const t = createTracker(W200K)
  t.frameUpdate(r, { action: "start_task", slug: "t", goal: "修 skadi-track", reason: "r" })
  assert.match(t.anchorText(store.load(r).task), /博士最近一条：修 skadi-track/)
})

// ------------------------------------------------ bug 2: interjection debt

test("doctorMessages: only real doctor text counts", () => {
  const kept = doctorMessages([
    msg("回到正题。那三件待决定的事你怎么建议？"),
    msg("\n\n我可以直接截图给你，省事"),
    msg("[skadi-track 锚点]\n出发点：x", { kind: "skadi-track", form: "notice", summary: "锚点" }),
    msg("[skadi-track] 刚发生的事需要补记：", { kind: "user" }),
    msg("压缩摘要……", { kind: "compact-checkpoint" }),
    msg("插件上下文", { kind: "user", form: "notice", summary: "s" }),
    msg("\n\n  \n"),
    { id: "img", role: "user", content: [{ type: "image" }], source: { kind: "user" } },
    msg("Agent lead sent a message: x", { kind: "team-message" }),
  ])
  assert.deepEqual(kept.map(m => m.text), ["回到正题。那三件待决定的事你怎么建议？", "\n\n我可以直接截图给你，省事"])
})

test("interjection: a doctor message owes a classification; classify clears it and no reminder repeats", () => {
  const { r, t } = started()
  t.beforeStep(r, "k", 2) // settle the reminder signature
  t.onUserMessages(r, "k", [{ id: "m1", text: "好" }])
  assert.deepEqual(debtKinds(r), ["frame"])
  const first = t.beforeStep(r, "k", 3).map(m => m.content[0].text).join("\n")
  assert.match(first, /博士插话的分类.*「好」/)
  assert.match(t.frameUpdate(r, { action: "classify_interjection", interjection: "追加", reason: "r" }).text, /已记为「追加」/)
  assert.deepEqual(debtKinds(r), [])
  const after = t.beforeStep(r, "k", 4).map(m => m.content[0].text).join("\n")
  assert.doesNotMatch(after, /博士插话的分类/)
  assert.equal(t.atStop(r, "k", 1, "进度如下"), undefined)
})

test("interjection: the same message delivered again is not asked for twice", () => {
  const { r, t } = started()
  t.onUserMessages(r, "k", [{ id: "m1", text: "好" }])
  t.frameUpdate(r, { action: "classify_interjection", interjection: "追加", reason: "r" })
  t.onUserMessages(r, "k", [{ id: "m1", text: "好" }])
  assert.deepEqual(debtKinds(r), [])
  assert.equal(store.load(r).task.origin.filter(o => o.id === "m1").length, 1)
})

test("interjection: a new message after a classification owes again and is reminded again", () => {
  const { r, t } = started()
  t.onUserMessages(r, "k", [{ id: "m1", text: "好" }])
  t.beforeStep(r, "k", 2)
  t.frameUpdate(r, { action: "classify_interjection", interjection: "追加", reason: "r" })
  t.onUserMessages(r, "k", [{ id: "m2", text: "retry" }])
  assert.deepEqual(debtKinds(r), ["frame"])
  const text = t.beforeStep(r, "k", 3).map(m => m.content[0].text).join("\n")
  assert.match(text, /博士插话的分类.*「retry」/)
})

test("interjection: blank text never owes", () => {
  const { r, t } = started()
  t.onUserMessages(r, "k", [{ id: "b", text: "\n \n" }, "   "])
  assert.deepEqual(debtKinds(r), [])
})

test("pre-step hook: plugin notices, checkpoints and blank messages are not interjections", async () => {
  const { r } = started()
  const handlers = {}
  const ctx = { effect: fn => fn(), tools: { register: () => {} }, provide: () => {}, logger: { warn: () => {} }, on: (ev, fn) => { handlers[ev] = fn }, get: () => undefined }
  await apply(ctx, W200K)
  const agent = { session: { id: "s" }, options: { cwd: r } }
  const run = messages => handlers["agent/pre-step"]({ agent, step: 2 }, async () => ({ kind: "accept", messages }))
  await run([
    msg("[skadi-track 锚点]", { kind: "skadi-track", form: "notice", summary: "锚点" }),
    msg("摘要", { kind: "compact-checkpoint" }),
    msg("\n\n"),
  ])
  assert.deepEqual(debtKinds(r), [])
  await run([msg("需要删除的问题可以再请求一次审批。", { kind: "user" }, "real-1")])
  assert.deepEqual(debtKinds(r), ["frame"])
})

// ------------------------------------------------ bug 3: compaction line and empty debt lists

test("gate: the real context window from the meter moves the line", () => {
  const { r, t } = started()
  t.onPhase(r, "x") // owes status and next
  assert.equal(t.gate(r, "k", "bash", 403033, 1000000).kind, "allow", "far below 80% of a 1M window")
  assert.equal(t.gate(r, "k", "bash", 199801, 1000000).kind, "allow")
  const d = t.gate(r, "k2", "bash", 403033)
  assert.equal(d.kind, "deny", "config fallback W=200000 still gates")
  assert.match(d.reason, /已超过压缩线 158808/)
  assert.doesNotMatch(d.reason, /接近/)
  assert.match(t.gate(r, "k3", "bash", 150000).reason, /接近压缩线 158808/)
  assert.match(t.gate(r, "k4", "bash", 850000, 1000000).reason, /已超过压缩线 800000/)
})

test("gate: nothing really owed means no reminder, even far past the line", () => {
  const { r, t } = started()
  const s = store.load(r)
  s.task.debts = [{ kind: "bogus" }, null]
  s.task.inbox.push({ id: "I-001", signal: "x", where: "y", excerpt: "z" })
  store.save(r, s)
  assert.equal(t.gate(r, "k", "bash", 403033).kind, "allow")
  assert.equal(t.gate(r, "k", "run_code", 403033).kind, "allow")
  assert.equal(t.compactionGate(r, 403033), undefined)
})

test("gate: owed list never has an empty bullet", () => {
  const { r, t } = started()
  t.onPhase(r, "x")
  const n = t.gate(r, "k", "run_code", 403033)
  assert.equal(n.kind, "notice")
  assert.doesNotMatch(n.text, /^- \s*$/m)
  assert.match(n.text, /^- 当前状态/m)
})

test("pre-execute hook: uses contextPressure().contextWindow when the meter has it", async () => {
  const { r } = started()
  createTracker(W200K).onPhase(r, "x")
  const handlers = {}
  const meter = { measure: () => ({ totalTokens: 403033 }), contextPressure: () => ({ contextWindow: 1000000 }) }
  const ctx = { effect: fn => fn(), tools: { register: () => {} }, provide: () => {}, logger: { warn: () => {} }, on: (ev, fn) => { handlers[ev] = fn }, get: n => (n === "tokenMeter" ? meter : undefined) }
  await apply(ctx, W200K)
  const agent = { session: { id: "s" }, options: { cwd: r }, steer: () => {} }
  const next = async () => ({ kind: "ran" })
  assert.equal((await handlers["tools/pre-execute"]({ name: "bash", agent }, next)).kind, "ran")
  meter.contextPressure = () => ({})
  assert.equal((await handlers["tools/pre-execute"]({ name: "bash", agent }, next)).kind, "deny", "falls back to config W")
})

// ------------------------------------------------ bug 4: zero counters are not failures

test("outputSignal: zero counters do not trigger", () => {
  for (const line of ["test_self_name_note: PASS 42 FAIL 0", "0 failed, 12 passed", "Errors: 0", "FAILED=0", "warnings: 0", "0 skipped", "FAIL 0 WARN 0", "ℹ fail 0"]) {
    assert.equal(outputSignal(line), false, line)
  }
})

test("outputSignal: real failures still trigger", () => {
  for (const line of ["test_x: PASS 40 FAIL 2", "Traceback (most recent call last):", "FAIL 0 but Traceback follows", "FAILED tests/a.py::t", "FAIL 01", "3 skipped", "Error: boom", "PASS 42 FAIL 0 Exception raised"]) {
    assert.equal(outputSignal(line), true, line)
  }
})

test("onShell: a clean zero-fail summary adds nothing to the inbox; a real FAIL does", () => {
  const { r, t } = started()
  t.onShell(r, "k", "pwsh_run", "python test.py", { value: { text: "test_self_name_note: PASS 42 FAIL 0" } })
  assert.equal(store.load(r).task.inbox.length, 0)
  t.onShell(r, "k", "pwsh_run", "python test2.py", { value: { text: "test_self_name_note: PASS 40 FAIL 2" } })
  assert.equal(store.load(r).task.inbox.length, 1)
})

// ------------------------------------------------ follow-up: gateway notice follows the same debt signature

test("gate: run_code gets a fresh notice when a new interjection replaces the frame debt", () => {
  const { r, t } = started()
  t.onUserMessages(r, "k", [{ id: "m1", text: "先改 A" }])
  assert.equal(t.gate(r, "k", "run_code", 170000).kind, "notice")
  assert.equal(t.gate(r, "k", "run_code", 170000).kind, "allow", "same debt set: no repeat")
  t.onUserMessages(r, "k", [{ id: "m2", text: "再改 B" }])
  const again = t.gate(r, "k", "run_code", 170000)
  assert.equal(again.kind, "notice")
  assert.match(again.text, /再改 B/)
})
