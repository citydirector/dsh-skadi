/**
 * skadi-council — keeps subagent traffic from washing out the main context
 * and from overturning frozen decisions.
 *
 * - Long subagent reports are saved whole under `.skadi/results/`, and the
 *   child is asked once to restate its report in a few lines.
 * - Every new child receives the parent's frozen decisions as context.
 * - New delegations are held back while too many children run, or while
 *   too many blocking questions wait for the user.
 *
 * Works alone. When skadi-track is mounted, frozen decisions and open
 * questions come from its decision board.
 */

import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import z from "@deepseek-ai/schemastery"

export const name = "skadi-council"

export const Config = z.object({
  enabled: z.boolean().default(true),
  maxInlineChars: z.number().default(1200).description("回报超过这么多字时落盘并只留摘要。"),
  digestLines: z.number().default(5).description("摘要保留的行数。"),
  maxConcurrent: z.number().default(3).description("同时在跑的子代理上限。"),
  maxBlockingQuestions: z.number().default(3).description("阻塞的待拍板项达到这个数时暂停新派发。"),
  delegateTools: z.array(z.string()).default(["subagent", "subagent_fork", "fork"]).description("算作派发子代理的工具名。"),
})

const SOURCE = { kind: "skadi-council" }

function textOf(content) {
  return (content ?? []).map(b => (b.type === "text" ? b.text : "")).filter(Boolean).join("\n")
}

function stamp() {
  const d = new Date()
  const p = n => String(n).padStart(2, "0")
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/** Board state read straight from skadi-track's file, so the service is optional. */
function boardOf(root) {
  const file = join(root, ".skadi", "state.json")
  if (!existsSync(file)) return []
  try { return JSON.parse(readFileSync(file, "utf8")).task?.board ?? [] } catch { return [] }
}

export function frozenOf(root) {
  return boardOf(root).filter(q => q.state === "已拍板").map(q => `${q.id}：${q.question} → ${q.ruling}`)
}

export function blockingOpen(root) {
  return boardOf(root).filter(q => (q.state === "待拍板" || q.state === "复议中") && q.blocking).length
}

const isChild = agent => Boolean((agent?.options?.subagentDepth ?? 0) > 0 || agent?.options?.meta?.origin === "subagent" || agent?.options?.meta?.parentSession)

function lastAssistantText(agent) {
  const session = agent?.session
  if (!session || typeof session.eventAt !== "function") return undefined
  const end = Number(session.seq) - 1
  for (let seq = end; seq >= 0 && seq > end - 200; seq -= 1) {
    const event = session.eventAt(seq)
    if (event?.type === "assistant/message") return textOf(event.data?.message?.content ?? event.data?.content)
  }
  return undefined
}

/** Save a full report; returns the path relative to the workspace. */
export function saveReport(root, sender, text) {
  const dir = join(root, ".skadi", "results")
  mkdirSync(dir, { recursive: true })
  const name = `${stamp()}-${String(sender).replace(/^session-/, "").slice(0, 8)}.md`
  writeFileSync(join(dir, name), `${text}\n`, "utf8")
  return `.skadi/results/${name}`
}

export function apply(ctx, config) {
  if (!config.enabled) return
  const running = new Map()
  const rootOf = (agent) => {
    try {
      const wd = ctx.get?.("workingDirectory")
      if (wd && agent?.session) return wd.get(agent.session)
    } catch { /* fall through */ }
    return agent?.options?.cwd ?? process.cwd()
  }
  const keyOf = id => String(id)

  ctx.on("subagent/start", (info) => {
    const parent = keyOf(info.parentSessionId)
    running.set(parent, (running.get(parent) ?? new Set()).add(keyOf(info.runId)))
    const agents = ctx.get?.("agents")
    const child = agents?.get?.(info.id)
    const parentAgent = agents?.get?.(info.parentSessionId)
    if (!child || !parentAgent) return
    const frozen = frozenOf(rootOf(parentAgent))
    if (frozen.length === 0) return
    child.inject({
      id: randomUUID(),
      role: "user",
      content: [{ type: "text", text: `[skadi-council] 主任务已冻结的决定（不要推翻；有冲突就在回报里写明冲突和证据）：\n${frozen.map(f => `- ${f}`).join("\n")}` }],
      source: { ...SOURCE, form: "notice", summary: "已冻结决定" },
    })
  })

  ctx.on("subagent/end", (info) => {
    running.get(keyOf(info.parentSessionId))?.delete(keyOf(info.runId))
  })

  ctx.on("tools/pre-execute", async (exec, next) => {
    if (!config.delegateTools.includes(exec.name) || !exec.agent) return next()
    const live = running.get(keyOf(exec.agent.session?.id ?? exec.agent.id))?.size ?? 0
    if (live >= config.maxConcurrent) {
      return { kind: "deny", reason: `skadi-council 暂停派发：已有 ${live} 个子代理在跑（上限 ${config.maxConcurrent}）。等它们回报后再派，或先做别的。` }
    }
    const blocking = blockingOpen(rootOf(exec.agent))
    if (blocking >= config.maxBlockingQuestions) {
      return { kind: "deny", reason: `skadi-council 暂停派发：有 ${blocking} 个阻塞的待拍板项。先把它们攒成一条消息问博士。` }
    }
    return next()
  })

  // Reports are shortened at the source: when a child tries to finish with a
  // long closing message, the full text goes to .skadi/results/ and the child
  // is asked once to restate it in a few lines. The parent only ever receives
  // the short version, and nothing durable in the parent is rewritten.
  const steered = new Map()
  ctx.on("agent/turn-stopping", ({ agent, turn }) => {
    if (!isChild(agent)) return
    const key = `${agent.session?.id ?? agent.id}`
    if (steered.get(key) === turn) return
    const text = lastAssistantText(agent)
    if (!text || text.length <= config.maxInlineChars) return
    try {
      const root = rootOf(agent)
      const file = saveReport(root, key, text)
      steered.set(key, turn)
      const frozen = frozenOf(root)
      agent.steer({
        id: randomUUID(),
        role: "user",
        content: [{ type: "text", text: [
          `[skadi-council] 你的回报有 ${text.length} 字，全文已存到 ${file}。主代理只需要短版。`,
          `请用不超过 ${config.digestLines} 行重写最终回报：结论；证据位置（文件:行、命令、链接，或「见 ${file}」）；未确认的部分；是否与已冻结决定冲突。`,
          ...(frozen.length > 0 ? ["已冻结决定：", ...frozen.map(f => `- ${f}`)] : []),
          "只输出这几行，不要调用工具。",
        ].join("\n") }],
        source: { ...SOURCE, form: "notice", summary: "回报降噪" },
      })
    } catch (error) {
      ctx.logger?.warn?.("skadi-council: %s", error)
    }
  })
}
