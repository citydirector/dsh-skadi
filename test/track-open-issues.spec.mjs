import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Config, createTracker, apply, doneClaim, outputSignal, speechSignal } from "../plugin/track/index.mjs"
import * as store from "../plugin/track/store.mjs"

const root = () => mkdtempSync(join(tmpdir(), "trackopen-"))
const cfg = new Config({ windowTokens: 200000 })
/** An active task with milestones M-001 (登录页) and M-002 (写 README), ledger filled, nothing owed. */
const started = () => {
  const r = root()
  const t = createTracker(cfg)
  t.frameUpdate(r, { action: "start_task", slug: "t", goal: "g", reason: "r" })
  t.frameUpdate(r, { action: "add_milestone", title: "接入登录页", reason: "r" })
  t.frameUpdate(r, { action: "add_milestone", title: "write the README", reason: "r" })
  t.ledgerUpdate(r, { action: "set_status", text: "x" })
  t.ledgerUpdate(r, { action: "set_next", text: "y" })
  return { r, t }
}
const texts = msgs => msgs.map(m => m.content[0].text).join("\n")
const debtKinds = r => (store.load(r).task.debts ?? []).map(d => d.kind)
const msg = (text, id) => ({ id, role: "user", content: [{ type: "text", text }], source: { kind: "user" } })

// ------------------------------------------------ a. done claims

const OPEN = [{ id: "M-002", title: "接入登录页" }, { id: "M-003", title: "write the README" }]

test("doneClaim: explicit whole-task or delivery claims count", () => {
  for (const line of ["全部完成了", "所有里程碑都已完成。", "任务已完成", "已交付，请验收", "大功告成", "All done.", "Everything is complete", "The task is complete.", "all milestones are finished"]) {
    assert.equal(doneClaim(line, OPEN), true, line)
  }
})

test("doneClaim: a completion word next to an open milestone's id or title counts", () => {
  for (const line of ["M-002 完成了", "接入登录页已经做完", "Finished write the README section.", "M-001 做完了，M-002 也搞定了"]) {
    assert.equal(doneClaim(line, OPEN), true, line)
  }
})

test("doneClaim: a small thing being done is not a claim; negations never are", () => {
  for (const line of ["已完成", "把这个函数改完了，测试做完了", "配置文件已更新，完成。", "done with the rename", "Step 3 completed.", "第一个子任务完成了",
    "M-002 还没完成", "接入登录页还没做完，M-001 完成了", "Not all done yet", "进度：部分完成", "the message was delivered"]) {
    assert.equal(doneClaim(line, OPEN), false, line)
  }
})

test("atStop: no steer for a small done; steer for a claim on an open milestone", () => {
  const { r, t } = started()
  assert.equal(t.atStop(r, "k", 1, "测试做完了，下一步改配置。"), undefined)
  assert.equal(t.atStop(r, "k", 2, "Done: renamed the helper."), undefined)
  assert.match(t.atStop(r, "k", 3, "M-001 完成了。"), /你说完成了.*M-001、M-002/)
  assert.match(t.atStop(r, "k", 4, "接入登录页已经做完"), /M-001/)
})

// ------------------------------------------------ b. resumed session

test("resume: the first new message after a restart owes and is reminded on that same step", () => {
  const { r, t } = started()
  t.onUserMessages(r, "old", [{ id: "h1", text: "旧消息" }])
  t.frameUpdate(r, { action: "classify_interjection", interjection: "追加", reason: "r" })
  assert.deepEqual(debtKinds(r), [])
  // A new process: fresh tracker, fresh volatile state, same workspace.
  const t2 = createTracker(cfg)
  t2.onUserMessages(r, "s", [{ id: "n1", text: "继续，先把登录页做完" }])
  assert.deepEqual(debtKinds(r), ["frame"])
  const out = t2.beforeStep(r, "s", 1)
  const text = texts(out)
  assert.match(text, /未结束的任务「t」/)
  assert.match(text, /博士刚发来新消息「继续，先把登录页做完」/)
  assert.match(text, /博士插话的分类.*继续，先把登录页做完/, "the debt reminder is not swallowed by the resume notice")
  assert.equal(out.filter(m => m.source.summary === "锚点").length, 0, "the resume notice already carries the anchor")
  assert.doesNotMatch(texts(t2.beforeStep(r, "s", 2)), /博士插话的分类/, "reminded once")
})

test("resume: without a new message the notice still asks whether to continue", () => {
  const { r } = started()
  const text = texts(createTracker(cfg).beforeStep(r, "s", 1))
  assert.match(text, /先问博士是否继续/)
  assert.doesNotMatch(text, /博士刚发来新消息/)
})

test("resume hooks: history is neither re-raised as debt nor re-scanned into the inbox", async () => {
  const { r, t } = started()
  t.onUserMessages(r, "old", [{ id: "h1", text: "旧消息" }])
  t.frameUpdate(r, { action: "classify_interjection", interjection: "追加", reason: "r" })
  const handlers = {}
  const ctx = { effect: fn => fn(), tools: { register: () => {} }, provide: () => {}, logger: { warn: () => {} }, on: (ev, fn) => { handlers[ev] = fn }, get: () => undefined }
  await apply(ctx, cfg)
  // Restored history: the assistant's last reply mentioned a workaround it took.
  const events = [
    { type: "user/message" },
    { type: "assistant/message", data: { message: { content: [{ type: "text", text: "我先绕过了代理检查" }] } } },
    { type: "turn/end" },
  ]
  const session = { id: "s", get seq() { return events.length }, eventAt: i => events[i] }
  const agent = { session, options: { cwd: r }, steer: () => {} }
  const run = (messages, step) => handlers["agent/pre-step"]({ agent, step }, async () => ({ kind: "enter", messages }))
  // An interrupted turn's claim comes back with its original id: not a new interjection.
  let d = await run([msg("旧消息", "h1")], 1)
  assert.deepEqual(debtKinds(r), [])
  assert.equal(store.load(r).task.inbox.length, 0, "historical assistant text is a baseline, not a finding")
  assert.match(texts(d.messages.slice(1)), /先问博士是否继续/)
  // The doctor's first new message registers like any other.
  events.push({ type: "user/message" })
  d = await run([msg("好，继续", "n1")], 2)
  assert.deepEqual(debtKinds(r), ["frame"])
  assert.match(texts(d.messages.slice(1)), /博士插话的分类.*好，继续/)
  // New assistant text after the baseline is still scanned.
  events.push({ type: "assistant/message", data: { message: { content: [{ type: "text", text: "暂时先跳过这个用例" }] } } })
  await run([], 3)
  assert.equal(store.load(r).task.inbox.length, 1)
})

test("resume hooks: a restart whose first message is new raises the debt and reminds in step 1", async () => {
  const { r } = started()
  const handlers = {}
  const ctx = { effect: fn => fn(), tools: { register: () => {} }, provide: () => {}, logger: { warn: () => {} }, on: (ev, fn) => { handlers[ev] = fn }, get: () => undefined }
  await apply(ctx, cfg)
  const agent = { session: { id: "s2", seq: 40, eventAt: () => undefined }, options: { cwd: r }, steer: () => {} }
  const d = await handlers["agent/pre-step"]({ agent, step: 1 }, async () => ({ kind: "enter", messages: [msg("改成先做 README", "n9")] }))
  assert.deepEqual(debtKinds(r), ["frame"])
  const added = texts(d.messages.slice(1))
  assert.match(added, /未结束的任务/)
  assert.match(added, /博士插话的分类.*改成先做 README/)
})

// ------------------------------------------------ c. inbox noise

test("speechSignal: explanatory 绕过 / 顺带 prose is not a finding", () => {
  for (const line of ["这个参数用来绕过代理，所以默认关闭", "绕过检查的方式有两种：A 和 B", "顺带一提，配置项在 README 里", "顺带说明一下为什么这样改",
    "暂时没有发现问题", "这一步是暂时性的缓存，会自动清理", "A workaround would be to set NO_PROXY, but I fixed the root cause", "For now the tests pass", "temporarily unavailable responses are retried"]) {
    assert.equal(speechSignal(line), false, line)
  }
})

test("speechSignal: a workaround taken, something left behind or a side issue found still is", () => {
  for (const line of ["测试环境连不上，我先绕过了代理检查", "暂时先跳过这个用例", "这里临时写死了端口 8080", "这个回头再修", "另外发现 store.mjs 的锁有竞争", "顺手把拼写错误改了", "顺便修了一个空指针",
    "I used a temporary workaround for the TLS error", "I skipped the flaky test for now", "For now I disabled the cache", "Also noticed the lockfile is stale", "left the Windows path handling for later"]) {
    assert.equal(speechSignal(line), true, line)
  }
})

test("outputSignal: git line-ending notices are not warnings", () => {
  for (const line of ["warning: in the working copy of 'a.txt', LF will be replaced by CRLF the next time Git touches it",
    "warning: CRLF will be replaced by LF in src/x.js.", "The file will have its original line endings in your working directory"]) {
    assert.equal(outputSignal(line), false, line)
  }
  assert.equal(outputSignal("warning: unused variable `x`"), true)
})

test("outputSignal: FAIL in a test name is not a failure", () => {
  for (const line of ["ok 3 - a real FAIL does", "✔ a real FAIL does (0.2ms)", "# Subtest: a real FAIL does", "describe FAIL handling", "not ok 4 - flaky # TODO later",
    "# fail 0", "ℹ fail 0", "Tests: 0 failed, 3 passed", "0 failing", "fail-safe mode enabled"]) {
    assert.equal(outputSignal(line), false, line)
  }
})

test("outputSignal: framework failure and summary lines are failures", () => {
  for (const line of ["not ok 3 - parses input", "# fail 2", "ℹ fail 1", "FAIL src/a.test.ts", "Tests:       2 failed, 10 passed, 12 total", "Tests  1 failed | 3 passed (4)",
    "===== 2 failed, 3 passed in 0.12s =====", "FAILED tests/a.py::test_x - AssertionError", "--- FAIL: TestFoo (0.00s)", "FAIL\tgithub.com/x/y\t0.012s", "  3 failing",
    "test result: FAILED. 1 passed; 2 failed", "FAILED (failures=2)", "test_x: PASS 40 FAIL 2"]) {
    assert.equal(outputSignal(line), true, line)
  }
})

test("onShell / onAssistantText: the three noise cases stay out of the inbox", () => {
  const { r, t } = started()
  t.onShell(r, "k", "bash", "git add -A", { value: { exitCode: 0, stderr: { text: "warning: in the working copy of 'README.md', LF will be replaced by CRLF the next time Git touches it" } } })
  t.onShell(r, "k", "bash", "npm test", { value: { exitCode: 0, stdout: { text: "TAP version 13\n# Subtest: a real FAIL does\nok 3 - a real FAIL does\n1..3\n# pass 3\n# fail 0" } } })
  t.onAssistantText(r, "这个参数用来绕过代理。顺带一提，配置项在 README 里。")
  assert.equal(store.load(r).task.inbox.length, 0)
  t.onShell(r, "k", "bash", "npm test", { value: { exitCode: 0, stdout: { text: "not ok 2 - parses input\n# fail 1" } } })
  assert.equal(store.load(r).task.inbox.length, 1)
})
