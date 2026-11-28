import { test } from "node:test"
import assert from "node:assert/strict"
import { apply } from "../plugin/index.mjs"

test("suite keeps env's volatile notes reference out of a second Config pass", () => {
  const notes = { get: () => "machine notes" }
  const config = {
    notes,
    probes: [],
    track: {},
    context: {},
    discover: {},
    council: {},
    guard: {},
    voice: {},
  }
  const mounted = []
  const ctx = {
    plugin(plugin, childConfig) {
      mounted.push({ plugin, config: childConfig })
    },
  }

  apply(ctx, config)

  assert.deepEqual(
    mounted.map((entry) => entry.plugin.name),
    ["skadi-env", "skadi-track", "skadi-context", "skadi-discover", "skadi-council", "skadi-guard", "skadi-voice"],
  )

  const env = mounted.find((entry) => entry.plugin.name === "skadi-env")
  assert.ok(env, "env is mounted")
  assert.equal(env.plugin.Config, undefined, "parent Config already validated env")
  assert.equal(env.config.notes, notes, "volatile reference reaches env unchanged")

  const track = mounted.find((entry) => entry.plugin.name === "skadi-track")
  assert.equal(typeof track.plugin.Config, "function", "other features keep their own Config")
})
