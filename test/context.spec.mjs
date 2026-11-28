import { test } from "node:test"
import assert from "node:assert/strict"
import { classify, parsePin, renderCard } from "../plugin/context/index.mjs"

test("classify by keywords", () => {
  assert.equal(classify("修复 a.js 里的报错，然后跑测试"), "code")
  assert.equal(classify("帮我把 nginx 服务重启一下，看看端口"), "ops")
  assert.equal(classify("打开浏览器点一下登录按钮"), "ui")
  assert.equal(classify("把这份 README 文档整理成报告"), "doc")
  assert.equal(classify("你好"), "chat")
  assert.equal(classify("这两个库的区别是什么？"), "qa")
})

test("ties and empty input fall back to the general card", () => {
  assert.equal(classify(""), "general")
  assert.equal(classify("部署文档"), "general")
})

test("workspace signal breaks toward code", () => {
  assert.equal(classify("看看这个", { git: true, source: 5, docs: 1 }), "chat")
})

test("pin commands", () => {
  assert.equal(parsePin("/card 代码"), "code")
  assert.equal(parsePin("/card ops"), "ops")
  assert.equal(parsePin("/card auto"), null)
  assert.equal(parsePin("随便说点什么"), undefined)
  assert.match(renderCard("code", true), /博士已钉住/)
})
