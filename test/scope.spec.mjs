import { test } from "node:test"
import assert from "node:assert/strict"
import { createScope, presetMatcher, presetOf, SUITE_TOOLS } from "../plugin/scope.mjs"
import * as Voice from "../plugin/voice/index.mjs"
import * as Track from "../plugin/track/index.mjs"
import { Config as SuiteConfig } from "../plugin/index.mjs"

/** A host with an `agentPresets` service whose composition is read per agent ctx. */
function host({ presets = true, recorded = {} } = {}) {
  const listeners = []
  const restrictions = []
  const sections = []
  const tools = new Map()
  const agentPresets = presets ? {
    composedPreset: c => c.preset,
    presetForSession: s => recorded[s.id] ?? null,
  } : undefined
  const ctx = {
    listeners, restrictions, sections, tools,
    get: name => (name === "agentPresets" ? agentPresets : undefined),
    on(name, fn, opts) { listeners.push({ name, fn, opts }); return () => {} },
    effect(fn) { return fn() },
    provide() {},
    logger: { warn() {}, debug() {} },
    systemPrompt: {
      section: def => { sections.push(def); return () => {} },
      context: def => { sections.push(def); return () => {} },
    },
    tools: {
      register: def => { tools.set(def.name, def); return () => tools.delete(def.name) },
      getAll: () => [...tools.values()],
    },
  }
  const fire = async (name, ...args) => {
    let result
    for (const l of listeners.filter(x => x.name === name)) result = await l.fn(...args)
    return result
  }
  return { ctx, fire, listeners, restrictions, sections, tools }
}

let seq = 0
function agent(preset, sessionPreset) {
  const id = `s${++seq}`
  const restricted = []
  return {
    id,
    session: { id, seq: 0, eventAt: () => undefined },
    steered: [],
    steer(m) { this.steered.push(m) },
    ctx: {
      preset,
      tools: {
        restrict(filter) { restricted.push(filter); const r = { filter, disposed: false }; return () => { r.disposed = true; restricted.splice(restricted.indexOf(filter), 1) } },
      },
    },
    restricted,
    sessionPreset,
  }
}

test("preset patterns: exact ids, prefix*, and * for every preset", () => {
  const m = presetMatcher(["skadi*", "mine"])
  assert.equal(m("skadi"), true)
  assert.equal(m("skadi-ptc"), true)
  assert.equal(m("mine"), true)
  assert.equal(m("chat"), false)
  assert.equal(m("standard"), false)
  assert.equal(m(undefined), false)
  assert.equal(presetMatcher(["*"])("chat"), true)
})

test("suite config defaults to skadi* presets only", () => {
  const config = new SuiteConfig({})
  assert.deepEqual(config.presets, ["skadi*"])
  assert.equal(config.presetless, false)
})

test("an agent's preset comes from its composition, then from the session record", () => {
  const { ctx } = host({ recorded: { r1: "skadi" } })
  assert.equal(presetOf(ctx, { ctx: { preset: "chat" }, session: { id: "x" } }), "chat")
  assert.equal(presetOf(ctx, { ctx: { preset: undefined }, session: { id: "r1" } }), "skadi")
  assert.equal(presetOf(ctx, { ctx: {}, session: { id: "none" } }), undefined)
  assert.equal(presetOf(host({ presets: false }).ctx, { ctx: { preset: "skadi" } }), undefined)
})

test("official presets are out of scope by default; presetless is opt-in", () => {
  const { ctx } = host()
  const scope = createScope(ctx, {})
  assert.equal(scope.active(agent("skadi")), true)
  assert.equal(scope.active(agent("skadi-ptc")), true)
  for (const id of ["chat", "standard", "ptc", "minimal", "cordis"]) assert.equal(scope.active(agent(id)), false, id)
  assert.equal(scope.active(agent(undefined)), false)
  assert.equal(createScope(ctx, { presetless: true }).active(agent(undefined)), true)
  assert.equal(createScope(ctx, { presets: ["*"] }).active(agent("chat")), true)
  assert.equal(createScope(host({ presets: false }).ctx, {}).active(agent("skadi")), false, "no agentPresets service: presetless")
})

test("waterfall listeners pass out-of-scope agents straight to next()", async () => {
  const { ctx, fire } = host()
  const view = createScope(ctx, {}).wrap(ctx)
  const seen = []
  view.on("agent/pre-step", async (payload, next) => { seen.push(payload.agent.id); return { kind: "enter", messages: ["extra"] } })
  view.on("tools/pre-execute", async (exec, next) => ({ kind: "deny", reason: "blocked" }))
  const chat = agent("chat")
  const skadi = agent("skadi")
  const pass = { kind: "enter", messages: [] }
  assert.deepEqual(await fire("agent/pre-step", { agent: chat }, async () => pass), pass)
  assert.deepEqual(await fire("agent/pre-step", { agent: skadi }, async () => pass), { kind: "enter", messages: ["extra"] })
  assert.deepEqual(seen, [skadi.id])
  assert.equal(await fire("tools/pre-execute", { name: "write", agent: chat }, async () => "ran"), "ran")
  assert.deepEqual(await fire("tools/pre-execute", { name: "write", agent: skadi }, async () => "ran"), { kind: "deny", reason: "blocked" })
})

test("prompt sections and contexts render nothing for out-of-scope agents", () => {
  const { ctx, sections } = host()
  const view = createScope(ctx, {}).wrap(ctx)
  view.systemPrompt.section({ name: "a", text: () => "SECTION" })
  view.systemPrompt.context({ name: "b", text: () => "CONTEXT" })
  const [section, context] = sections
  assert.equal(section.text({ agent: agent("chat") }), "")
  assert.equal(context.text({ agent: agent("standard") }), "")
  assert.equal(section.text({ agent: agent("skadi") }), "SECTION")
  assert.equal(context.text({ toolStep: { agent: agent("skadi-ptc") } }), "CONTEXT")
})

test("suite tools refuse out-of-scope agents and are hidden from them", async () => {
  const { ctx, fire, tools } = host()
  const scope = createScope(ctx, {})
  scope.install()
  const view = scope.wrap(ctx)
  view.tools.register({ name: "frame_update", execute: async () => ({ text: "ok" }) })
  const def = tools.get("frame_update")
  await assert.rejects(def.execute({}, { agent: agent("chat") }), /dsh-skadi/)
  assert.deepEqual(await def.execute({}, { agent: agent("skadi") }), { text: "ok" })

  const chat = agent("chat")
  const skadi = agent("skadi")
  await fire("agent/created", { agent: chat })
  await fire("agent/created", { agent: skadi })
  assert.deepEqual(chat.restricted, [{ deny: SUITE_TOOLS }])
  assert.deepEqual(skadi.restricted, [])
  // A preset chosen before the first step moves the agent into scope.
  chat.ctx.preset = "skadi"
  await fire("agent/pre-step", { agent: chat }, async () => ({ kind: "enter", messages: [] }))
  assert.deepEqual(chat.restricted, [])
})

test("voice does not ask a chat session to rewrite, but still asks a skadi session", async () => {
  const { ctx, fire } = host()
  const view = createScope(ctx, {}).wrap(ctx)
  Voice.apply(view, new Voice.Config({}))
  const reply = { type: "assistant/message", data: { message: { content: [{ type: "text", text: "我记住了。" }] } } }
  for (const preset of ["chat", "standard", "skadi"]) {
    const a = agent(preset)
    a.session = { id: a.id, seq: 1, eventAt: s => (s === 0 ? reply : undefined) }
    await fire("agent/turn-stopping", { agent: a, turn: 1 })
    assert.equal(a.steered.length, preset === "skadi" ? 1 : 0, preset)
  }
})

test("track keeps its ledger tools and reminders out of official sessions", async () => {
  const { ctx, fire, tools } = host()
  const scope = createScope(ctx, {})
  const view = scope.wrap(ctx)
  await Track.apply(view, new Track.Config({}))
  assert.ok(tools.has("frame_update") && tools.has("ledger_update"))
  const chat = agent("chat")
  chat.options = { cwd: "/nonexistent-skadi-scope-test" }
  const user = { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "做一个很长的多步骤任务" }] }
  const decision = { kind: "enter", messages: [user] }
  assert.equal(await fire("agent/pre-step", { agent: chat, step: 1 }, async () => decision), decision)
  await assert.rejects(tools.get("ledger_update").execute({}, { agent: chat }), /dsh-skadi/)
})
