// Literal matching layer. Adapted from dsh-yubagu lib/match.js (MIT, see LICENSE-dsh-yubagu).
// Changes: mentions (code, quotes, words the user said) are stripped before matching; extra and ignored entries.

const HEAD_ONLY = new Set(["w30"])
const BOUNDARY_CHARS = new Set(["\n", "。", "！", "？", "…", "，", ",", "；", ";", "：", ":"])

function atHead(text, at) {
  if (at <= 0) return true
  let i = at - 1
  while (i >= 0 && /\s/.test(text[i])) i -= 1
  return i < 0 || BOUNDARY_CHARS.has(text[i])
}

export function hitOne(text, entry) {
  const needle = String(entry?.text ?? "")
  if (!needle) return -1
  if (!HEAD_ONLY.has(entry?.id)) return text.indexOf(needle)
  let from = 0
  for (;;) {
    const at = text.indexOf(needle, from)
    if (at < 0) return -1
    if (atHead(text, at)) return at
    from = at + 1
  }
}

function excerpt(text, at, len) {
  const a = Math.max(0, at - 10)
  const b = Math.min(text.length, at + len + 10)
  return (a > 0 ? "…" : "") + text.slice(a, b).replace(/\n/g, " ") + (b < text.length ? "…" : "")
}

/** Quoting a phrase is mentioning it, not saying it: drop code and quoted spans. */
export function stripMentions(text) {
  return String(text ?? "")
    .replace(/```[\s\S]*?```/g, "\n")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/「[^」\n]*」|『[^』\n]*』|“[^”\n]*”|"[^"\n]*"/g, " ")
    .replace(/^\s*>.*$/gm, " ")
}

/** Builds the effective list: base entries plus extra hard phrases, minus ignored ids or phrases. */
export function buildList(base, { extraHard = [], ignore = [] } = {}) {
  const skip = new Set(ignore)
  const entries = (base?.entries ?? []).filter(e => !skip.has(e.id) && !skip.has(e.text))
  extraHard.filter(Boolean).forEach((text, i) => {
    if (!skip.has(text)) entries.push({ id: `x${String(i + 1).padStart(2, "0")}`, tier: "hard", cls: "补充", text })
  })
  return { ...base, entries }
}

/**
 * @param {string} text reply text
 * @param {object} list word list
 * @param {{ userText?: string }} [opts] phrases also present in the user's message are not counted
 */
export function collide(text, list, { userText = "" } = {}) {
  const src = stripMentions(text)
  const said = String(userText ?? "")
  const out = { verdict: "ok", hard: [], soft: [], shape: [] }
  if (!src.trim()) return out
  for (const e of list?.entries ?? []) {
    if (e?.tier === "shape") {
      const found = (Array.isArray(e.anchors) ? e.anchors : []).filter(a => a && src.includes(a))
      if (found.length) out.shape.push({ id: e.id, cls: e.cls, test: e.test, ask: e.ask, anchors: found })
      continue
    }
    if (e?.text && said.includes(e.text)) continue
    const at = hitOne(src, e)
    if (at < 0) continue
    const item = { id: e.id, cls: e.cls, text: e.text, tier: e.tier, where: excerpt(src, at, String(e.text).length), note: e.note }
    if (e.tier === "hard") out.hard.push(item)
    else out.soft.push(item)
  }
  out.verdict = out.hard.length ? "hard" : out.soft.length || out.shape.length ? "soft" : "ok"
  return out
}
