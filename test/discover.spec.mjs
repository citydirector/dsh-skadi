import { test } from "node:test"
import assert from "node:assert/strict"
import { apply, Config, matcher } from "../plugin/discover/index.mjs"

test("matcher: exact and prefix", () => {
  const m = matcher(["web_*", "present"])
  assert.equal(m("web_fetch"), true)
  assert.equal(m("present"), true)
  assert.equal(m("presentation"), false)
  assert.equal(m("read"), false)
})

// ---- scoped registry (DSH 0.2.3-alpha.2+): Web presets register tools in the
// preset scope, which the unscoped ctx.tools.getAll() never lists.


const def = (name) => ({ name, description: `${name} does things\nsecond line` })

/**
 * A fake of ctx.tools with one preset scope above each agent.
 * Unscoped views see only the global tools; an agent sees global + preset
 * tools minus its restrictions. A PTC root offers only run_code as entries,
 * and the scope's registrations are what it binds in programs.
 */
function scopedWorld({ root = "native", registrationsApi = true } = {}) {
  const global = [def("read"), def("bash")]
  const preset = [def("present_show"), def("schedule_add"), def("schedule_list"), def("document_read"), def("web_fetch")]
  const denied = new WeakMap()
  const restrictCalls = []
  const registered = []
  const visible = (agent) => {
    if (!agent) return global
    const deny = denied.get(agent) ?? new Set()
    return [...global, ...registered, ...preset].filter(t => !deny.has(t.name))
  }
  const RUN_CODE = { name: "run_code", description: "run a program" }
  const tools = {
    register: (t) => { registered.push(t); return () => {} },
    getAll: (scope) => (root === "ptc" ? [RUN_CODE] : visible(scope)),
  }
  if (registrationsApi) tools.registrations = { get: () => undefined, getAll: scope => visible(scope) }
  const makeAgent = (id) => {
    const agent = { session: { id } }
    agent.ctx = {
      tools: {
        restrict: ({ deny }) => {
          assert.ok(!deny.includes("run_code"), "restrict() must never name run_code")
          restrictCalls.push([...deny])
          denied.set(agent, new Set(deny))
          return () => { if (denied.get(agent)?.size === deny.length) denied.delete(agent) }
        },
      },
    }
    return agent
  }
  const handlers = {}
  const sections = []
  const ctx = {
    tools,
    systemPrompt: { section: s => { sections.push(s); return () => {} } },
    effect: fn => fn(),
    on: (ev, fn) => { handlers[ev] = fn },
    logger: { warn: () => {} },
  }
  return { ctx, tools, handlers, sections, registered, denied, restrictCalls, makeAgent, visible }
}

const step = (w, agent) => w.handlers["agent/pre-step"]({ agent }, async () => ({ kind: "proceed" }))
const catalog = (w, agent) => w.sections.find(s => s.name === "skadi-discover:catalog").text({ agent })
const hiddenConfig = () => new Config({ hidden: ["present*", "schedule_*", "document_*"] })

for (const root of ["native", "ptc"]) {
  test(`scoped (${root} root): preset-scoped tools are hidden for the agent`, async () => {
    const w = scopedWorld({ root })
    apply(w.ctx, hiddenConfig())
    const agent = w.makeAgent("s1")
    await w.handlers["agent/created"]({ agent })
    assert.deepEqual([...w.denied.get(agent)].sort(), ["document_read", "present_show", "schedule_add", "schedule_list"])
    // The tools the agent (or, under PTC, its programs) can reach no longer include them.
    assert.deepEqual(w.visible(agent).map(t => t.name).sort(), ["bash", "read", "tool_load", "web_fetch"])
    const text = catalog(w, agent)
    assert.match(text, /- present_show：present_show does things$/m)
    assert.match(text, /- schedule_list：/)
    assert.doesNotMatch(text, /web_fetch|second line/)
  })

  test(`scoped (${root} root): the mask holds steady across steps`, async () => {
    const w = scopedWorld({ root })
    apply(w.ctx, hiddenConfig())
    const agent = w.makeAgent("s1")
    await w.handlers["agent/created"]({ agent })
    await step(w, agent)
    await step(w, agent)
    assert.equal(w.restrictCalls.length, 1, "a hidden tool must not drop out of the catalog after being hidden")
    assert.match(catalog(w, agent), /present_show/)
  })

  test(`scoped (${root} root): tool_load unlocks preset-scoped tools from the next step`, async () => {
    const w = scopedWorld({ root })
    apply(w.ctx, hiddenConfig())
    const agent = w.makeAgent("s1")
    await w.handlers["agent/created"]({ agent })
    const loader = w.registered.find(t => t.name === "tool_load")
    const out = await loader.execute({ names: ["schedule_*", "nope"] }, { agent })
    assert.match(out.text, /已加载，下一步起可用：schedule_\*/)
    assert.match(out.text, /没有找到：nope/)
    await step(w, agent)
    assert.deepEqual([...w.denied.get(agent)].sort(), ["document_read", "present_show"])
    assert.ok(w.visible(agent).some(t => t.name === "schedule_add"))
    assert.doesNotMatch(catalog(w, agent), /schedule_/)
  })
}

test("scoped: agents keep separate masks and unlocks", async () => {
  const w = scopedWorld()
  apply(w.ctx, hiddenConfig())
  const a = w.makeAgent("a")
  const b = w.makeAgent("b")
  await w.handlers["agent/created"]({ agent: a })
  await w.handlers["agent/created"]({ agent: b })
  await w.registered.find(t => t.name === "tool_load").execute({ names: ["present_show"] }, { agent: a })
  await step(w, a)
  await step(w, b)
  assert.ok(!w.denied.get(a).has("present_show"))
  assert.ok(w.denied.get(b).has("present_show"))
})

test("scoped: a native root still works without the registrations view", async () => {
  const w = scopedWorld({ registrationsApi: false })
  apply(w.ctx, hiddenConfig())
  const agent = w.makeAgent("s1")
  await w.handlers["agent/created"]({ agent })
  assert.ok(w.denied.get(agent).has("present_show"))
})

test("scoped: a getAll() that throws (no root yet) hides nothing and does not fail the step", async () => {
  const w = scopedWorld({ registrationsApi: false })
  w.tools.getAll = () => { throw Object.assign(new Error("no root"), { code: "TOOL_REGISTRY_UNAVAILABLE" }) }
  apply(w.ctx, hiddenConfig())
  const agent = w.makeAgent("s1")
  await w.handlers["agent/created"]({ agent })
  assert.equal((await step(w, agent)).kind, "proceed")
  assert.equal(w.denied.get(agent), undefined)
  assert.equal(catalog(w, agent), "")
})

test("tool_load runs under any execution environment", () => {
  const w = scopedWorld()
  apply(w.ctx, hiddenConfig())
  assert.equal(w.registered.find(t => t.name === "tool_load").environment, "independent")
})
