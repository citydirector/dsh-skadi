// skadi-voice: checks the final reply of each turn against a verbal-tic word list.
// A hard hit asks the model once to say the whole reply again; soft and shape hits are only logged.

import { randomUUID } from "node:crypto"
import { appendFileSync, mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import z from "@deepseek-ai/schemastery"
import { buildList, collide } from "./match.mjs"

export const name = "skadi-voice"

export const Config = z.object({
  enabled: z.boolean().default(true),
  rewriteOnHard: z.boolean().default(true).description("硬命中时要求整条重说一次。关掉则只记录。"),
  extraHard: z.array(String).default(["这个我认", "几条全中", "这句接住了"]).description("额外的硬命中短语。"),
  ignore: z.array(String).default([]).description("忽略的词条 id 或短语。"),
  logFile: z.string().default(".skadi/voice.jsonl").description("命中记录，相对工作目录。留空不写。"),
})

const SOURCE = { kind: "skadi-voice" }
const BASE = JSON.parse(readFileSync(new URL("./wordlist.json", import.meta.url), "utf8"))

export function textOf(content) {
  if (typeof content === "string") return content
  return (content ?? []).map(b => (b.type === "text" ? b.text : "")).join("\n")
}

/** Pure part: decides what to do with one finished reply. */
export function createVoice(config) {
  const list = buildList(BASE, { extraHard: config.extraHard, ignore: config.ignore })
  const steered = new Map()

  function check(text, userText = "") {
    return collide(text, list, { userText })
  }

  function rewriteText(result) {
    const lines = ["[skadi-voice] 刚才那条回复命中了口癖硬规则："]
    for (const h of result.hard) lines.push(`· 「${h.text}」（${h.cls}）→ ${h.where}`)
    if (list.root) lines.push(`根：${list.root}`)
    lines.push("请把刚才那条整条重说一遍：从「本来想告诉博士什么」重说，删掉只表态、没有信息的句子，不要换同义词糊过去，也不要提这次重说。")
    return lines.join("\n")
  }

  /** Returns the steer text, or undefined. At most one rewrite per turn. */
  function atStop(key, turn, text, userText) {
    const result = check(text, userText)
    if (result.verdict !== "hard" || !config.rewriteOnHard) return { result }
    if (steered.get(key) === turn) return { result, repeated: true }
    steered.set(key, turn)
    return { result, steer: rewriteText(result) }
  }

  return { list, check, atStop, rewriteText }
}

export function apply(ctx, config) {
  if (!config.enabled) return
  const voice = createVoice(config)
  const log = (m, ...a) => ctx.logger?.warn?.(`skadi-voice: ${m}`, ...a)
  const lastUser = new Map()

  const isChild = agent => Boolean(
    (agent?.options?.subagentDepth ?? 0) > 0
    || agent?.options?.meta?.origin === "subagent"
    || agent?.options?.meta?.parentSession
    || agent?.session?.meta?.parentSession
    || agent?.session?.metadata?.parentSession
    || agent?.session?.header?.parentSession,
  )
  const sessionKey = agent => String(agent?.session?.id ?? agent?.id ?? "default")
  const rootOf = (agent) => {
    try {
      const wd = ctx.get?.("workingDirectory")
      if (wd && agent?.session) return wd.get(agent.session)
    } catch { /* fall through */ }
    return agent?.options?.cwd ?? process.cwd()
  }
  const safely = (fn) => { try { return fn() } catch (error) { log("%s", error?.stack ?? error) } }

  function lastAssistantText(agent) {
    const session = agent?.session
    if (!session || typeof session.eventAt !== "function") return ""
    const end = Number(session.seq) - 1
    for (let seq = end; seq >= 0 && seq > end - 200; seq -= 1) {
      const event = session.eventAt(seq)
      if (event?.type === "assistant/message") return textOf(event.data?.message?.content ?? event.data?.content)
    }
    return ""
  }

  function record(agent, entry) {
    const root = rootOf(agent)
    const track = ctx.get?.("skadiTrack")
    if (track?.logEvent) return track.logEvent(root, "voice", entry)
    if (!config.logFile) return
    const file = join(root, config.logFile)
    mkdirSync(join(file, ".."), { recursive: true })
    appendFileSync(file, `${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`)
  }

  ctx.on("agent/pre-step", async (payload, next) => {
    const decision = await next()
    safely(() => {
      const texts = (decision?.messages ?? []).filter(m => m.role === "user" && m.source?.kind === "user").map(m => textOf(m.content))
      if (texts.length) lastUser.set(sessionKey(payload.agent), texts.join("\n"))
    })
    return decision
  })

  ctx.on("agent/turn-stopping", ({ agent, turn }) => {
    if (isChild(agent)) return
    safely(() => {
      const key = sessionKey(agent)
      const text = lastAssistantText(agent)
      if (!text.trim()) return
      const { result, steer, repeated } = voice.atStop(key, turn, text, lastUser.get(key) ?? "")
      if (result.verdict !== "ok") {
        record(agent, {
          verdict: result.verdict,
          hard: result.hard.map(h => h.id),
          soft: result.soft.map(h => h.id),
          shape: result.shape.map(h => h.id),
          rewrite: Boolean(steer),
          afterRewrite: Boolean(repeated),
        })
      }
      if (steer) agent.steer({ id: randomUUID(), role: "user", content: [{ type: "text", text: steer }], source: { ...SOURCE, form: "notice", summary: "口癖重说" } })
    })
  })

  ctx.provide?.("skadiVoice", { check: (text, userText) => voice.check(text, userText) })
}
