import { test } from "node:test"
import assert from "node:assert/strict"
import { Config, createVoice } from "../plugin/voice/index.mjs"
import { stripMentions } from "../plugin/voice/match.mjs"

const voice = () => createVoice(new Config({}))

test("hard hit asks for one rewrite per turn", () => {
  const v = voice()
  const first = v.atStop("s", 1, "我记下了，接下来改配置。", "")
  assert.equal(first.result.verdict, "hard")
  assert.match(first.steer, /整条重说/)
  const again = v.atStop("s", 1, "我记下了。", "")
  assert.equal(again.steer, undefined)
  assert.equal(again.repeated, true)
  assert.ok(v.atStop("s", 2, "我记下了。", "").steer)
})

test("clean technical reply passes", () => {
  const r = voice().check("单元测试 12 项全部通过，regress.sh 的 s6 仍未挂载，原因待查。")
  assert.equal(r.verdict, "ok")
})

test("quoted, code and user-said phrases are mentions, not hits", () => {
  const v = voice()
  assert.equal(v.check("词表里有「我记下了」这一条。").hard.length, 0)
  assert.equal(v.check("示例：`我记下了`").hard.length, 0)
  assert.equal(v.check("这个我认这句是你举的例子。", "比如“这个我认”").hard.length, 0)
  assert.equal(stripMentions("```\n我记下了\n```\n好").includes("我记下了"), false)
})

test("extra hard phrases and ignore list", () => {
  assert.equal(voice().check("这个我认。").verdict, "hard")
  const v = createVoice(new Config({ ignore: ["w01", "这个我认"] }))
  assert.equal(v.check("我记下了。这个我认。").hard.length, 0)
})

test("head-only rule: 行， counts only at sentence start", () => {
  const v = voice()
  assert.equal(v.check("行，那就这样。").hard.length, 1)
  assert.equal(v.check("这一行，改成三列。").hard.length, 0)
})

test("rewrite can be turned off", () => {
  const v = createVoice(new Config({ rewriteOnHard: false }))
  const r = v.atStop("s", 1, "我记下了。", "")
  assert.equal(r.steer, undefined)
  assert.equal(r.result.verdict, "hard")
})
