import { test } from "node:test"
import assert from "node:assert/strict"
import { matcher } from "../plugin/discover/index.mjs"

test("matcher: exact and prefix", () => {
  const m = matcher(["web_*", "present"])
  assert.equal(m("web_fetch"), true)
  assert.equal(m("present"), true)
  assert.equal(m("presentation"), false)
  assert.equal(m("read"), false)
})
