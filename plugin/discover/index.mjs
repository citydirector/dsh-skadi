/**
 * skadi-discover — rarely used non-MCP tools stay out of the request until
 * the model asks for them.
 *
 * MCP servers already have this officially (`toolLoading: on-demand`); this
 * plugin does the same for plugin tools. Hidden tools are listed by name and
 * first description line in one prompt section; `tool_load` unlocks names
 * or `prefix*` patterns for the rest of the session. Unlocks are read back
 * from the session log, so they survive reloads and resumes.
 *
 * Hiding uses the official per-agent tool restriction, which PTC's SDK
 * generation also respects (assumption, not yet verified under PTC).
 */

import z from "@deepseek-ai/schemastery"

export const name = "skadi-discover"
export const inject = ["tools", "systemPrompt"]

export const Config = z.object({
  enabled: z.boolean().default(true),
  hidden: z.array(z.string()).default([
    "schedule_*", "workflow*", "ralph*", "present*", "office_*", "document_*", "subagent_fork", "list_subagent_models",
    "cordis_*", "plugin_*", "lsp_*", "session_query*",
  ]).description("默认隐藏的工具：精确名，或以 * 结尾的前缀。"),
  never: z.array(z.string()).default(["tool_load", "frame_update", "ledger_update", "todo_write", "read", "write", "edit", "apply_patch", "glob", "grep", "bash", "pwsh", "pwsh_run"]).description("永远不隐藏的工具。"),
})

const LOADER = "tool_load"

export function matcher(patterns) {
  const exact = new Set(patterns.filter(p => !p.endsWith("*")))
  const prefixes = patterns.filter(p => p.endsWith("*")).map(p => p.slice(0, -1)).filter(Boolean)
  return n => exact.has(n) || prefixes.some(p => n.startsWith(p))
}

export function apply(ctx, config) {
  if (!config.enabled) return
  const isHidden = matcher(config.hidden)
  const isNever = matcher(config.never)
  const projections = ctx.get?.("sessionProjections")
  let unlocksHandle
  const ready = projections?.register({
    key: "skadiDiscoverUnlocks",
    stateVersion: 1,
    stateSchema: { parse: v => (Array.isArray(v) ? v.filter(x => typeof x === "string") : []) },
    init: () => [],
    apply: (state, event) => {
      if (event.type !== "tool/call" || event.data?.name !== LOADER) return state
      try {
        const args = typeof event.data.arguments === "string" ? JSON.parse(event.data.arguments) : event.data.arguments
        const add = (args?.names ?? []).filter(n => typeof n === "string" && !state.includes(n))
        return add.length > 0 ? [...state, ...add] : state
      } catch { return state }
    },
  })
  ready?.then(h => { unlocksHandle = h }, e => ctx.logger?.warn?.("skadi-discover: %s", e))
  const live = new WeakMap()

  const unlockedFor = (agent) => {
    const fromLog = (() => { try { return agent?.session && unlocksHandle ? unlocksHandle.stateOf(agent.session) : [] } catch { return [] } })()
    const fromCall = agent?.session ? live.get(agent.session) ?? [] : []
    return matcher([...fromLog, ...fromCall])
  }

  // DSH 0.2.3-alpha.3 replaced ctx.tools.schemas() with getAll(); keep both so either runtime works.
  const allSchemas = () => {
    try { return typeof ctx.tools.getAll === "function" ? [...ctx.tools.getAll()] : ctx.tools.schemas() } catch { return [] }
  }
  const hiddenNames = (agent) => {
    const unlocked = unlockedFor(agent)
    return allSchemas().filter(s => isHidden(s.name) && !isNever(s.name) && !unlocked(s.name))
  }

  /** One restriction per agent, replaced whenever the hidden set changes. */
  const masks = new WeakMap()
  const syncMask = (agent) => {
    if (!agent?.ctx?.tools?.restrict) return
    const deny = hiddenNames(agent).map(s => s.name).sort()
    const key = deny.join("\n")
    const current = masks.get(agent)
    if (current?.key === key) return
    current?.dispose?.()
    masks.set(agent, { key, dispose: deny.length > 0 ? agent.ctx.tools.restrict({ deny }) : undefined })
  }

  ctx.effect(() => ctx.systemPrompt.section({
    name: "skadi-discover:catalog",
    order: 3150,
    interpolate: false,
    text: (context) => {
      const hidden = hiddenNames(context.agent)
      if (hidden.length === 0) return ""
      return [
        "## 按需加载的工具",
        "下面这些工具已安装，但不随每次请求发送。需要时先调用 tool_load 加载（可写精确名，或以 * 结尾的前缀），从下一步起可用，本会话内保持。",
        ...hidden.map(s => `- ${s.name}：${String(s.description ?? "").split("\n")[0].slice(0, 100)}`),
      ].join("\n")
    },
  }))

  ctx.effect(() => ctx.tools.register({
    name: LOADER,
    description: "加载系统提示词「按需加载的工具」里列出的工具。names 写精确名，或以 * 结尾的前缀（如 schedule_*）。加载后从下一步起可用，本会话内保持。",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["names"],
      properties: { names: { type: "array", items: { type: "string" }, description: "要加载的工具名或前缀*" } },
    },
    output: {
      schema: { type: "object", additionalProperties: false, properties: { text: { type: "string" } }, required: ["text"] },
      render: (_a, v) => [{ type: "text", text: v.text }],
    },
    async execute(args, exec) {
      const names = (args.names ?? []).filter(n => typeof n === "string" && n.length > 0)
      let all = []
      all = allSchemas().map(s => s.name)
      const ok = []
      const bad = []
      for (const n of names) {
        const m = matcher([n])
        if (all.some(m)) ok.push(n)
        else bad.push(n)
      }
      if (exec.agent?.session) live.set(exec.agent.session, [...(live.get(exec.agent.session) ?? []), ...ok])
      syncMask(exec.agent)
      const lines = []
      if (ok.length > 0) lines.push(`已加载，下一步起可用：${ok.join("、")}`)
      if (bad.length > 0) lines.push(`没有找到：${bad.join("、")}。名字以「按需加载的工具」列表为准。`)
      return { text: lines.join("\n") || "没有给出工具名。" }
    },
  }))

  // Requests read tool visibility from the agent's scope, so the mask is
  // refreshed before every step: new tools (an MCP server reconnecting, a
  // plugin loading) are covered, and unlocks take effect from the next step.
  ctx.on("agent/created", async ({ agent }) => {
    await ready?.catch(() => undefined)
    try { syncMask(agent) } catch (error) { ctx.logger?.warn?.("skadi-discover: %s", error) }
  })
  ctx.on("agent/pre-step", async (payload, next) => {
    try { syncMask(payload.agent) } catch (error) { ctx.logger?.warn?.("skadi-discover: %s", error) }
    return next()
  }, { prepend: true })
}
