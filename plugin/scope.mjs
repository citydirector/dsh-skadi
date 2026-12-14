/**
 * Preset scope: which agents the suite acts on.
 *
 * The suite is a host-level Loader entry, so without a scope its tools,
 * prompt contexts, reminders and tool hooks reach every session, including
 * the official `chat`, `standard` and `ptc` presets. The scope limits all of
 * them to agents composed under a matching agent preset (default `skadi*`).
 *
 * An agent's preset is read from the `agentPresets` service:
 * `composedPreset(agent.ctx)` names the preset a live agent is composed
 * under (subagents join their parent's composition, so they inherit it), and
 * `presetForSession(session)` is the recorded choice. Both exist from DSH
 * 0.2.3-alpha.2 through 0.3.x. A host without the service, or an agent with
 * no preset (a headless run without a roster), is "presetless".
 *
 * Every feature module receives a scoped view of its context instead of
 * keeping its own check: listeners skip out-of-scope agents (a waterfall
 * listener calls `next()` untouched), prompt sections and contexts render
 * nothing for them, and the suite's own tools refuse to run for them. The
 * tools are also hidden from out-of-scope agents with the official per-agent
 * restriction, so the model never sees them there.
 */

/** Tools the suite registers on the host. */
export const SUITE_TOOLS = ["frame_update", "ledger_update", "tool_load"]

/** `["skadi*", "my-preset"]` → predicate. `*` alone matches every preset. */
export function presetMatcher(patterns) {
  const list = Array.isArray(patterns) ? patterns.filter(p => typeof p === "string" && p.length > 0) : []
  const exact = new Set(list.filter(p => !p.endsWith("*")))
  const prefixes = list.filter(p => p.endsWith("*")).map(p => p.slice(0, -1))
  return id => typeof id === "string" && (exact.has(id) || prefixes.some(p => id.startsWith(p)))
}

/** The preset an agent runs under, or undefined. */
export function presetOf(ctx, agent) {
  if (!agent) return undefined
  let presets
  try { presets = ctx.get?.("agentPresets") } catch { return undefined }
  if (!presets) return undefined
  try {
    const composed = agent.ctx ? presets.composedPreset?.(agent.ctx) : undefined
    if (typeof composed === "string" && composed) return composed
  } catch { /* fall through to the recorded choice */ }
  try {
    const recorded = agent.session ? presets.presetForSession?.(agent.session) : undefined
    if (typeof recorded === "string" && recorded) return recorded
  } catch { /* unknown */ }
  return undefined
}

/** The agent an event is about, for the events the suite listens to. */
function agentOfEvent(ctx, name, args) {
  const first = args[0]
  if (name.startsWith("agent/")) return first?.agent
  if (name.startsWith("tools/")) return first?.agent
  if (name.startsWith("subagent/")) {
    try { return ctx.get?.("agents")?.get?.(first?.parentSessionId) } catch { return undefined }
  }
  return undefined
}

/**
 * @param {any} ctx the suite's context.
 * @param {{ presets?: string[], presetless?: boolean }} config
 */
export function createScope(ctx, config = {}) {
  const matches = presetMatcher(config.presets ?? ["skadi*"])
  const presetless = Boolean(config.presetless)

  /** Whether the suite acts on this agent. Unknown agents (no subject) pass. */
  const active = (agent) => {
    if (!agent) return true
    const id = presetOf(ctx, agent)
    return id === undefined ? presetless : matches(id)
  }

  const bind = (target, key) => {
    const value = Reflect.get(target, key)
    return typeof value === "function" ? value.bind(target) : value
  }

  function scopedOn(target) {
    return (name, listener, ...options) => {
      const wrapped = function (...args) {
        const agent = agentOfEvent(target, String(name), args)
        if (agent !== undefined && !active(agent)) {
          // A waterfall/serial listener must hand on the untouched result.
          const next = args[args.length - 1]
          return typeof next === "function" ? next() : undefined
        }
        return listener.apply(this, args)
      }
      return target.on(name, wrapped, ...options)
    }
  }

  function scopedPrompt(service) {
    const wrapText = def => {
      if (typeof def?.text !== "function") return def
      const text = def.text
      return {
        ...def,
        text: (context, ...rest) => {
          const agent = context?.agent ?? context?.toolStep?.agent
          return agent !== undefined && !active(agent) ? "" : text(context, ...rest)
        },
      }
    }
    return new Proxy(service, {
      get(target, key) {
        if (key === "section" || key === "context") return def => target[key](wrapText(def))
        return bind(target, key)
      },
    })
  }

  function scopedTools(service) {
    return new Proxy(service, {
      get(target, key) {
        if (key === "register") {
          return def => target.register(typeof def?.execute !== "function" ? def : {
            ...def,
            execute: async (args, exec, ...rest) => {
              if (exec?.agent !== undefined && !active(exec.agent)) {
                throw new Error(`${def.name} 属于 dsh-skadi，只在预设 ${(config.presets ?? ["skadi*"]).join("、")} 中启用。`)
              }
              return def.execute(args, exec, ...rest)
            },
          })
        }
        return bind(target, key)
      },
    })
  }

  /** The context a feature module sees. */
  function wrap(featureCtx) {
    return new Proxy(featureCtx, {
      get(target, key) {
        if (key === "on") return scopedOn(target)
        if (key === "systemPrompt" || key === "tools") {
          const service = Reflect.get(target, key)
          if (service === undefined || service === null) return service
          return key === "systemPrompt" ? scopedPrompt(service) : scopedTools(service)
        }
        // Unbound on purpose: methods run with this view as `this`, and every
        // property they read comes back through this trap from the real
        // context. Binding would also strip function-valued services of their
        // own properties (`ctx.logger.warn`).
        return Reflect.get(target, key)
      },
    })
  }

  /**
   * Hide the suite's tools from out-of-scope agents, and show them again if
   * the agent's preset changes into scope. Runs at creation and before each
   * step, so a preset selected before the first turn is honored.
   */
  const hidden = new WeakMap()
  function syncTools(agent) {
    if (!agent?.ctx?.tools?.restrict) return
    const out = !active(agent)
    const current = hidden.get(agent)
    if (out && current === undefined) {
      hidden.set(agent, agent.ctx.tools.restrict({ deny: [...SUITE_TOOLS] }))
    } else if (!out && current !== undefined) {
      hidden.delete(agent)
      current?.()
    }
  }

  function install() {
    if (typeof ctx.on !== "function") return
    const safe = (agent) => {
      try { syncTools(agent) } catch (error) { ctx.logger?.warn?.("skadi-scope: %s", error) }
    }
    ctx.on("agent/created", ({ agent }) => { safe(agent) })
    ctx.on("agent/pre-step", (payload, next) => { safe(payload?.agent); return next() }, { prepend: true })
  }

  return { active, wrap, install, syncTools }
}
