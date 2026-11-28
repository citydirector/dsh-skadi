import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { frozenOf, blockingOpen, saveReport } from "../plugin/council/index.mjs"

test("reads frozen decisions and blocking questions from the board", () => {
  const r = mkdtempSync(join(tmpdir(), "council-"))
  mkdirSync(join(r, ".skadi"))
  writeFileSync(join(r, ".skadi", "state.json"), JSON.stringify({ task: { board: [
    { id: "Q-001", question: "a", state: "已拍板", ruling: "用 A" },
    { id: "Q-002", question: "b", state: "待拍板", blocking: true },
  ] } }))
  assert.deepEqual(frozenOf(r), ["Q-001：a → 用 A"])
  assert.equal(blockingOpen(r), 1)
  const rel = saveReport(r, "session-abcdef123", "全文")
  assert.equal(readFileSync(join(r, rel), "utf8"), "全文\n")
})
