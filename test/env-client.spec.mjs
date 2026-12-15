import { test } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath, pathToFileURL } from "node:url"
import { dirname, join } from "node:path"

// The client page is plain browser code. It is loaded here with stand-ins for the module loader,
// React and the Host controls, and rendered to a tree of plain objects.
const here = dirname(fileURLToPath(import.meta.url))

const noop = () => {}
const el = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
let statusOverride
const react = {
  createElement: el,
  useState: (v) => [v === undefined ? statusOverride : v, noop],
  useEffect: noop,
}
const primitives = {
  // Only the save-bar shell is a Host control here; fields and buttons are drawn by the plugin, so
  // the mock offers no SettingsValueField or Button (using one would fail the render).
  SettingsForm: (p) => el("form", null, ...p.children),
  SettingsFormModel: class { constructor() {} bind() { return {} } shell() { return {} } field() { return {} } actions() { return {} } dispose() {} },
  settingsNumberField: (field) => ({ field }),
  settingsTextField: (field) => ({ field }),
}

const doc = { documentElement: { lang: "zh-CN" } }
let observers = []
let loaded
globalThis.document = doc
// `navigator` is a getter-only property on Node 21+, so it is redefined rather than assigned.
Object.defineProperty(globalThis, "navigator", { value: { language: "en-US" }, configurable: true, writable: true })
globalThis.MutationObserver = class { constructor(cb) { this.cb = cb; this.disconnected = false; observers.push(this) } observe() {} disconnect() { this.disconnected = true } }
globalThis.window = { __ModuleLoader__: { load: (m) => { loaded = m } } }
await import(pathToFileURL(join(here, "../plugin/env/client.js")).href)
const mod = loaded.factory((name) => (name === "react" ? react : primitives))

function mount() {
  const entries = []
  const disposed = []
  const effects = []
  const ctx = {
    slots: {
      inject: (_n, register) => register(),
      register: (options, component) => { const e = { options, component }; entries.push(e); return () => { disposed.push(e) } },
    },
    configForms: { get: () => ({}), whileServed: (_ns, register) => { const d = register(); return () => d() } },
    effect: (fn) => { effects.push(fn()) },
  }
  mod.apply(ctx)
  return { entries, disposed, effects }
}

const state = {
  writable: true, saving: false,
  notes: { text: "x" },
  cooldownMs: { text: "300000" },
  maxNotesBytes: { text: "8192" },
}
const props = { useSkadiEnvCard: (select) => select(state), resetField: noop, edit: noop, save: noop, discard: noop }

/** Expand function components and collect every element. */
function render(node, all = []) {
  if (node === null || node === undefined || typeof node === "string" || typeof node === "number") return all
  if (typeof node.type === "function") { render(node.type({ ...node.props, children: node.children }), all); return all }
  all.push(node)
  for (const c of node.children) render(c, all)
  return all
}
const text = (node) => (node === null || node === undefined ? "" : typeof node !== "object" ? String(node) : typeof node.type === "function" ? text(node.type({ ...node.props, children: node.children })) : node.children.map(text).join(""))
const sections = (entries) => entries.filter((e) => e.options.name === "settings.section")
const page = () => el(sections(mount().entries)[0].component, props)

test("env page: the details are trees, and no own text has a fixed pixel size", () => {
  doc.documentElement.lang = "zh-CN"
  const all = render(page())
  assert.equal(all.filter((n) => n.type === "style").length, 1)
  assert.match(all.find((n) => n.type === "style").children.join(""), /\.dsh-skadi-tree li::before/)
  const details = all.filter((n) => n.type === "details")
  assert.deepEqual(details.map((d) => d.props["data-setting-help"]).sort(), ["cooldownMs", "maxNotesBytes", "notes"])
  for (const d of details) {
    assert.equal(d.props.open, undefined, "collapsed by default")
    const top = d.children.find((c) => c.type === "ul")
    assert.equal(top.props.className, "dsh-skadi-tree")
    const branches = top.children.map((li) => li.children[0])
    assert.ok(branches.every((b) => b.type === "span" && "data-branch" in b.props), "top level is branches")
    assert.equal(text(branches.at(-1)), "建议", "Advice is last")
    for (const li of top.children) assert.ok(li.children.some((c) => c.type === "ul"), "each branch has a nested list")
  }
  for (const n of all) {
    const size = n.props?.style?.fontSize
    if (size !== undefined) assert.match(String(size), /^(var|calc)\(/, `fontSize must derive from the Host variables: ${size}`)
  }
  assert.ok(all.some((n) => n.props?.style?.fontSize === "var(--dsh-content-font-size, 14px)"))
  assert.ok(all.some((n) => n.props?.style?.fontSize === "var(--dsh-content-font-size-secondary, 13px)"))
})

test("env page: fields and buttons are drawn here, with labels, hints and no fixed pixel size", () => {
  doc.documentElement.lang = "zh-CN"
  const edits = []
  const resets = []
  const local = { ...props, edit: (n, v) => edits.push([n, v]), resetField: (n) => resets.push(n) }
  const saved = { c: state.cooldownMs, m: state.maxNotesBytes }
  state.cooldownMs = { text: "abc", overridden: true, invalid: true }
  state.maxNotesBytes = { text: "8192", overridden: false, invalid: false }
  try {
    const all = render(el(sections(mount().entries)[0].component, local))
    const row = (name) => all.find((n) => n.props?.["data-setting"] === name)
    const input = (name) => render(row(name)).find((n) => n.type === "input")
    const cd = input("cooldownMs")
    const label = render(row("cooldownMs")).find((n) => n.type === "label")
    assert.equal(label.props.htmlFor, cd.props.id, "label is tied to its input")
    assert.equal(cd.props.inputMode, "numeric")
    assert.equal(cd.props["aria-invalid"], true)
    const hint = render(row("cooldownMs")).find((n) => n.props?.id === cd.props["aria-describedby"])
    assert.ok(hint, "aria-describedby points at the hint element")
    assert.match(text(label), /毫秒/, "the label names the unit")
    assert.match(text(hint), /300000/, "the hint states the default")
    assert.match(text(row("cooldownMs")), /请填整数/, "invalid text is shown")
    assert.match(text(row("cooldownMs")), /已改/, "changed badge")
    const reset = render(row("cooldownMs")).find((n) => n.type === "button" && text(n) === "恢复默认")
    assert.ok(reset, "reset entry shown for a changed field")
    reset.props.onClick()
    assert.deepEqual(resets, ["cooldownMs"])
    cd.props.onChange({ target: { value: "42" } })
    assert.deepEqual(edits, [["cooldownMs", "42"]])
    // an unchanged, valid field shows neither badge, reset, nor error
    const mx = input("maxNotesBytes")
    assert.equal(mx.props["aria-invalid"], undefined)
    assert.doesNotMatch(text(row("maxNotesBytes")), /已改|恢复默认|请填整数/)
    // disabled state is passed through and hides the reset entry
    state.writable = false
    const ro = render(el(sections(mount().entries)[0].component, local))
    const roRow = ro.find((n) => n.props?.["data-setting"] === "cooldownMs")
    assert.equal(render(roRow).find((n) => n.type === "input").props.disabled, true)
    assert.ok(!render(roRow).some((n) => n.type === "button"), "no reset when read-only")
    // the refresh control is a plain button with the Host-derived size
    const refresh = all.find((n) => n.type === "button" && text(n) === "重新检测")
    assert.ok(refresh)
    assert.match(String(refresh.props.style.fontSize), /^var\(--dsh-content-font-size-secondary/)
    assert.match(String(cd.props.style.fontSize), /^var\(--dsh-content-font-size,/)
    for (const n of all) assert.doesNotMatch(JSON.stringify(n.props?.style ?? {}), /"fontSize":"\d+px"/)
  } finally { state.writable = true; state.cooldownMs = saved.c; state.maxNotesBytes = saved.m }
})

test("env page: source uses no Host value field or button and no fixed font-size", async () => {
  const { readFile } = await import("node:fs/promises")
  const src = await readFile(join(here, "../plugin/env/client.js"), "utf8")
  assert.doesNotMatch(src, /SettingsValueField/)
  assert.doesNotMatch(src, /\bButton\b/)
  assert.doesNotMatch(src, /font-size\s*:\s*\d+px/i)
  assert.doesNotMatch(src, /fontSize:\s*["']?\d+(px)?["']?/)
})

test("env page: the one-line hint follows the current value", () => {
  doc.documentElement.lang = "zh-CN"
  const html = text(page())
  assert.match(html, /至少隔 300000 毫秒/)
  assert.match(html, /超过 8192 字节的部分不注入/)
  state.cooldownMs = { text: "0" }
  assert.match(text(page()), /0 = 不设间隔/)
  state.cooldownMs = { text: "300000" }
})

test("env page: text switches with <html lang> without a reload", () => {
  observers = []
  doc.documentElement.lang = "zh-CN"
  const { entries, disposed } = mount()
  assert.equal(observers.length, 1)
  assert.equal(sections(entries)[0].options.label(), "本机环境")
  assert.match(text(el(sections(entries)[0].component, props)), /说明与建议/)
  const before = entries.length
  doc.documentElement.lang = "en"
  observers[0].cb()
  assert.ok(entries.length > before, "entries are registered again")
  assert.ok(disposed.length > 0, "the old entries are withdrawn")
  const section = sections(entries).at(-1)
  assert.equal(section.options.label(), "Machine environment")
  const en = text(el(section.component, props))
  assert.match(en, /Details and advice/)
  assert.match(en, /Minimum interval between automatic updates/)
  assert.doesNotMatch(en, /[\u4e00-\u9fff]/, "no Chinese left on an English page")
  doc.documentElement.lang = "zh-CN"
})

test("env page: Chinese server strings are shown in English on an English page", () => {
  doc.documentElement.lang = "en"
  statusOverride = { notesSource: "config", warnings: ["用户字段 9000 字节，超过上限 8192，超出部分未注入。"], fixed: { os: "win32", node: "v24", probes: [{ label: "git", value: "未找到" }], missingPaths: [] } }
  try {
    const en = text(page())
    assert.match(en, /Notes are 9000 bytes, over the limit of 8192/)
    assert.match(en, /Not found/)
    assert.doesNotMatch(en, /[\u4e00-\u9fff]/)
  } finally { statusOverride = undefined; doc.documentElement.lang = "zh-CN" }
})
