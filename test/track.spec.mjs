import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Config, createTracker, apply } from "../plugin/track/index.mjs"
import * as store from "../plugin/track/store.mjs"

const root = () => mkdtempSync(join(tmpdir(), "track-"))
const cfg = new Config({})

test("todo with 3 items starts recording and owes status and next", () => {
  const r = root()
  const t = createTracker(cfg)
  t.onTodo(r, [{ content: "a", status: "pending" }, { content: "b", status: "pending" }, { content: "c", status: "pending" }], { todos: undefined, originHint: "修 bug" })
  const s = store.load(r)
  assert.equal(s.task.origin[0].text, "修 bug")
  assert.deepEqual(s.task.debts.map(d => d.kind).sort(), ["next", "status"])
  t.ledgerUpdate(r, { action: "set_status", text: "x" })
  t.ledgerUpdate(r, { action: "set_next", text: "y" })
  assert.equal(store.load(r).task.debts.length, 0)
})

test("facts need a source; scope changes need the doctor", () => {
  const r = root()
  const t = createTracker(cfg)
  t.frameUpdate(r, { action: "start_task", slug: "t", goal: "g", reason: "博士要求" })
  assert.match(t.ledgerUpdate(r, { action: "add_fact", text: "x" }).text, /source/)
  assert.match(t.ledgerUpdate(r, { action: "add_fact", text: "x", source: "cmd" }).text, /F-001/)
  assert.match(t.frameUpdate(r, { action: "set_scope", goal: "h", reason: "r", source: "s" }).text, /博士确认/)
  assert.match(t.frameUpdate(r, { action: "set_scope", goal: "h", reason: "r", source: "s", confirmed_by_doctor: true }).text, /已更新/)
})

test("stop steers once when done is claimed with open milestones", () => {
  const r = root()
  const t = createTracker(cfg)
  t.frameUpdate(r, { action: "start_task", slug: "t", reason: "r" })
  t.frameUpdate(r, { action: "add_milestone", title: "m", reason: "r" })
  t.ledgerUpdate(r, { action: "set_status", text: "x" })
  t.ledgerUpdate(r, { action: "set_next", text: "y" })
  assert.match(t.atStop(r, "k", 1, "全部完成了"), /M-001/)
  assert.equal(t.atStop(r, "k", 1, "全部完成了"), undefined)
})

test("close_task refuses with open milestones, archives otherwise", () => {
  const r = root()
  const t = createTracker(cfg)
  t.frameUpdate(r, { action: "start_task", slug: "t", reason: "r" })
  t.frameUpdate(r, { action: "add_milestone", title: "m", reason: "r" })
  assert.match(t.frameUpdate(r, { action: "close_task", outcome: "完成", reason: "r" }).text, /未完成/)
  t.frameUpdate(r, { action: "update_milestone", milestone: "M-001", status: "完成", reason: "ok" })
  assert.match(t.frameUpdate(r, { action: "close_task", outcome: "完成", reason: "r" }).text, /归档/)
  assert.equal(store.load(r).task, null)
  assert.ok(existsSync(join(r, ".skadi", "archive")))
})

test("compaction gate only with debts near the line", () => {
  const r = root()
  const t = createTracker(new Config({ windowTokens: 200000 }))
  t.frameUpdate(r, { action: "start_task", slug: "t", reason: "r" })
  assert.equal(t.compactionGate(r, 100000), undefined)
  assert.match(t.compactionGate(r, 150000), /暂停/)
  t.ledgerUpdate(r, { action: "set_status", text: "x" })
  t.ledgerUpdate(r, { action: "set_next", text: "y" })
  assert.equal(t.compactionGate(r, 150000), undefined)
  assert.ok(readFileSync(join(r, ".skadi", "ledger.md"), "utf8").includes("x"))
})

const owing = () => {
  const r = root()
  const t = createTracker(new Config({ windowTokens: 200000 }))
  t.frameUpdate(r, { action: "start_task", slug: "t", reason: "r" })
  return { r, t }
}

test("gate: ledger, frame and rescue tools pass with debts past the line", () => {
  const { r, t } = owing()
  for (const name of ["ledger_update", "frame_update", "context_compact", "ask_user_question", "wait_agent", "read"]) {
    assert.equal(t.gate(r, "k", name, 150000).kind, "allow", name)
  }
  assert.equal(t.vol("k").gateDenies, 0)
})

test("gate: ordinary tools are denied with token count and line", () => {
  const { r, t } = owing()
  for (const name of ["bash", "write"]) {
    const d = t.gate(r, name, name, 150000)
    assert.equal(d.kind, "deny", name)
    assert.match(d.reason, /150000/)
    assert.match(d.reason, /压缩线 \d+/)
  }
  assert.equal(t.gate(r, "k", "bash", 100000).kind, "allow")
})

test("gate: run_code is not denied; it gets one notice per debt set", () => {
  const { r, t } = owing()
  const first = t.gate(r, "k", "run_code", 150000)
  assert.equal(first.kind, "notice")
  assert.match(first.text, /150000/)
  assert.equal(t.gate(r, "k", "run_code", 150000).kind, "allow")
  assert.equal(t.gate(r, "k", "cua_run_code", 150000).kind, "allow")
  assert.equal(t.vol("k").gateDenies, 0)
})

test("gate: fails open on the 4th call after 3 denials, then resets", () => {
  const { r, t } = owing()
  for (let i = 0; i < 3; i += 1) assert.equal(t.gate(r, "k", "bash", 150000).kind, "deny")
  const fourth = t.gate(r, "k", "bash", 150000)
  assert.equal(fourth.kind, "fail-open")
  assert.match(fourth.text, /警告/)
  assert.equal(t.vol("k").gateDenies, 0)
  assert.equal(t.gate(r, "k", "bash", 150000).kind, "deny")
  assert.ok(readFileSync(join(r, ".skadi", "events.jsonl"), "utf8").includes("gate/fail-open"))
  // Clearing the debts resets the counter.
  t.ledgerUpdate(r, { action: "set_status", text: "x" })
  t.ledgerUpdate(r, { action: "set_next", text: "y" })
  assert.equal(t.gate(r, "k", "bash", 150000).kind, "allow")
  assert.equal(t.vol("k").gateDenies, 0)
})

test("pre-execute hook: denies bash, passes run_code with a steered notice", async () => {
  const r = root()
  const handlers = {}
  const ctx = {
    effect: fn => fn(), tools: { register: () => {} }, provide: () => {}, logger: { warn: () => {} },
    on: (ev, fn) => { handlers[ev] = fn },
    get: name => (name === "tokenMeter" ? { measure: () => ({ totalTokens: 150000 }) } : undefined),
  }
  await apply(ctx, new Config({ windowTokens: 200000 }))
  createTracker(new Config({})).frameUpdate(r, { action: "start_task", slug: "t", reason: "r" })
  const steered = []
  const agent = { session: { id: "s" }, options: { cwd: r }, steer: m => steered.push(m) }
  const next = async () => ({ kind: "ran" })
  const pre = handlers["tools/pre-execute"]
  assert.equal((await pre({ name: "bash", agent }, next)).kind, "deny")
  assert.equal((await pre({ name: "ledger_update", agent }, next)).kind, "ran")
  assert.equal((await pre({ name: "context_compact", agent }, next)).kind, "ran")
  assert.equal((await pre({ name: "run_code", agent }, next)).kind, "ran")
  assert.equal(steered.length, 1)
  assert.match(steered[0].content[0].text, /run_code 已放行/)
})

// ------------------------------------------------ hand-written views are kept

const skadi = r => join(r, ".skadi")
const legacies = (r, stem) => readdirSync(skadi(r)).filter(n => n.startsWith(`${stem}.legacy-`) && n.endsWith(".md")).sort()
const handWritten = r => {
  mkdirSync(skadi(r), { recursive: true })
  const text = "# 我的台账\n\n手写内容，第 1 行\n| a | b |\n第 881 行\n"
  writeFileSync(join(skadi(r), "ledger.md"), text, "utf8")
  return text
}

test("views: a hand-written ledger.md is renamed to ledger.legacy-*.md byte for byte", () => {
  const r = root()
  const text = handWritten(r)
  createTracker(cfg).frameUpdate(r, { action: "start_task", slug: "t", reason: "r" })
  const kept = legacies(r, "ledger")
  assert.equal(kept.length, 1)
  assert.match(kept[0], /^ledger\.legacy-\d{8}T\d{6}\.md$/)
  assert.equal(readFileSync(join(skadi(r), kept[0]), "utf8"), text)
  const view = readFileSync(join(skadi(r), "ledger.md"), "utf8")
  assert.ok(view.startsWith("# 台账：t"))
  assert.ok(view.trimEnd().endsWith(store.MARKER))
  assert.equal(legacies(r, "frame").length, 0, "absent files need no backup")
  assert.ok(readFileSync(join(skadi(r), "events.jsonl"), "utf8").includes("view/legacy"))
})

test("views: rewriting the plugin's own views makes no legacy files", () => {
  const r = root()
  const t = createTracker(cfg)
  t.frameUpdate(r, { action: "start_task", slug: "t", reason: "r" })
  t.ledgerUpdate(r, { action: "set_status", text: "x" })
  t.ledgerUpdate(r, { action: "add_fact", text: "f", source: "cmd" })
  for (const stem of ["frame", "ledger", "inbox", "decisions"]) assert.equal(legacies(r, stem).length, 0, stem)
  assert.ok(readFileSync(join(skadi(r), "ledger.md"), "utf8").includes("F-001"))
})

test("views: an unmarked view equal to the previous render (older plugin) is not backed up", () => {
  const r = root()
  const t = createTracker(cfg)
  t.frameUpdate(r, { action: "start_task", slug: "t", reason: "r" })
  const prev = store.load(r).task
  writeFileSync(join(skadi(r), "ledger.md"), store.renderLedger(prev), "utf8") // what the old version wrote
  t.ledgerUpdate(r, { action: "set_status", text: "x" })
  assert.equal(legacies(r, "ledger").length, 0)
  assert.ok(readFileSync(join(skadi(r), "ledger.md"), "utf8").includes("x"))
})

test("views: a hand file that only looks like the template is still backed up", () => {
  const r = root()
  const t = createTracker(cfg)
  t.frameUpdate(r, { action: "start_task", slug: "t", reason: "r" })
  const prev = store.load(r).task
  const lookalike = store.renderLedger(prev).replace("（未填）", "我手写的一句状态")
  writeFileSync(join(skadi(r), "ledger.md"), lookalike, "utf8")
  t.ledgerUpdate(r, { action: "set_next", text: "y" })
  const kept = legacies(r, "ledger")
  assert.equal(kept.length, 1)
  assert.equal(readFileSync(join(skadi(r), kept[0]), "utf8"), lookalike)
})

test("views: two hand-written versions in a row give two legacy files", () => {
  const r = root()
  const first = handWritten(r)
  const t = createTracker(cfg)
  t.frameUpdate(r, { action: "start_task", slug: "t", reason: "r" })
  // The doctor edits the generated view and drops the marker.
  const second = readFileSync(join(skadi(r), "ledger.md"), "utf8").replace(store.MARKER, "").concat("手改的一行\n")
  writeFileSync(join(skadi(r), "ledger.md"), second, "utf8")
  t.ledgerUpdate(r, { action: "set_status", text: "x" })
  const kept = legacies(r, "ledger")
  assert.equal(kept.length, 2, kept.join(","))
  const contents = kept.map(n => readFileSync(join(skadi(r), n), "utf8")).sort()
  assert.deepEqual(contents, [first, second].sort())
})

test("views: a failed rename leaves the hand file untouched and skips that view", () => {
  const r = root()
  const text = handWritten(r)
  const original = store.io.renameSync
  let attempts = 0
  store.io.renameSync = (from, to) => {
    if (String(to).includes(".legacy-")) { attempts += 1; const e = new Error("busy"); e.code = "EBUSY"; throw e }
    return original(from, to)
  }
  try {
    createTracker(cfg).frameUpdate(r, { action: "start_task", slug: "t", reason: "r" })
  } finally {
    store.io.renameSync = original
  }
  assert.equal(attempts, 1, "the rename path was reached")
  assert.equal(readFileSync(join(skadi(r), "ledger.md"), "utf8"), text)
  assert.equal(legacies(r, "ledger").length, 0)
  assert.ok(readFileSync(join(skadi(r), "frame.md"), "utf8").trimEnd().endsWith(store.MARKER), "other views still written")
  assert.equal(store.load(r).task.slug, "t", "state.json saved")
  assert.match(readFileSync(join(skadi(r), "events.jsonl"), "utf8"), /view\/skip.*rename-failed.*EBUSY/)
})

test("views: legacyName never reuses an existing name", () => {
  const r = root()
  mkdirSync(skadi(r), { recursive: true })
  const original = store.io.existsSync
  store.io.existsSync = p => /\.legacy-\d{8}T\d{6}(-2)?\.md$/.test(String(p)) || original(p)
  try {
    assert.match(store.legacyName(skadi(r), "ledger.md"), /ledger\.legacy-\d{8}T\d{6}-3\.md$/)
  } finally {
    store.io.existsSync = original
  }
})

test("frame_update and ledger_update run under any execution environment", async () => {
  const tools = []
  const ctx = {
    effect: fn => fn(), tools: { register: t => { tools.push(t) } }, provide: () => {}, logger: { warn: () => {} },
    on: () => {}, get: () => undefined,
  }
  await apply(ctx, new Config({}))
  const byName = Object.fromEntries(tools.map(t => [t.name, t]))
  assert.equal(byName.frame_update?.environment, "independent")
  assert.equal(byName.ledger_update?.environment, "independent")
})
