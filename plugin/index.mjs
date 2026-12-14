/**
 * dsh-skadi — the suite entry.
 *
 * One Loader entry, because client-modules keys its module graph by package
 * name and rejects a package whose entries resolve from more than one active
 * Loader source. Seven rows of the same package would cost the browser half.
 *
 * Each feature stays its own module with its own Config and inject. They mount
 * in dependency order: `env` and `track` publish the services the later ones
 * look up through `ctx.get()`. A feature whose services are missing waits
 * instead of failing, so the suite loads in profiles without tools or a system
 * prompt.
 *
 * Configuration is flat for `env`, whose settings page reads those fields by
 * name, and grouped per feature for the rest (`config.track.minTodos`).
 */

import * as Council from "./council/index.mjs"
import * as Context from "./context/index.mjs"
import * as Discover from "./discover/index.mjs"
import * as Env from "./env/index.mjs"
import * as Guard from "./guard/index.mjs"
import * as Track from "./track/index.mjs"
import * as Voice from "./voice/index.mjs"
import { createScope } from "./scope.mjs"
import z from "@deepseek-ai/schemastery"

export const name = "skadi"

export const Config = z.object({
  // env's fields stay at the top level: its settings page addresses them by
  // name. Spreading its own schema keeps env the only source of those fields.
  ...Env.Config.dict,
  presets: z.array(z.string()).default(["skadi*"])
    .description("Agent presets the suite acts on: exact ids, or a prefix ending in *. `*` alone means every preset."),
  presetless: z.boolean().default(false)
    .description("Also act on agents that run under no agent preset (for example a headless run without a preset roster)."),
  track: Track.Config,
  context: Context.Config,
  discover: Discover.Config,
  council: Council.Config,
  guard: Guard.Config,
  voice: Voice.Config,
})

/**
 * Cordis registers a plugin object, not a module namespace. Copy the plugin
 * fields onto a plain object, keeping each module the only source of its own
 * Config and inject.
 *
 * The suite Config already validates and fills defaults for every feature.
 * `env` is the exception: its `notes` field is volatile, so the parsed parent
 * config carries a live reference object. Passing that object through Env's
 * string schema a second time fails validation and leaves the child inactive.
 * Env reads the reference through `configNotes()`, so it must receive the
 * parent-parsed config directly, without a second Config pass.
 *
 * @param {{ name?: string, apply: Function, inject?: string[], Config?: unknown }} module
 * @param {string} fallback
 * @param {boolean} [withConfig]
 * @param {ReturnType<typeof createScope>} [scope] limits the module to in-scope agents
 */
function asPlugin(module, fallback, withConfig = true, scope) {
  const plugin = {
    name: module.name ?? fallback,
    apply: scope === undefined ? module.apply : (ctx, config) => module.apply(scope.wrap(ctx), config),
  }
  if (module.inject) plugin.inject = module.inject
  if (withConfig && module.Config) plugin.Config = module.Config
  return plugin
}

/**
 * @param {import("@deepseek-ai/cordis").Context} ctx
 * @param {z.infer<typeof Config>} config
 */
export function apply(ctx, config) {
  const { track, context, discover, council, guard, voice, presets, presetless, ...envConfig } = config ?? {}

  // Only agents under a matching preset see the suite (see scope.mjs).
  const scope = createScope(ctx, { presets, presetless })
  scope.install()

  ctx.plugin(asPlugin(Env, "skadi-env", false, scope), envConfig)
  ctx.plugin(asPlugin(Track, "skadi-track", true, scope), track ?? {})
  ctx.plugin(asPlugin(Context, "skadi-context", true, scope), context ?? {})
  ctx.plugin(asPlugin(Discover, "skadi-discover", true, scope), discover ?? {})
  ctx.plugin(asPlugin(Council, "skadi-council", true, scope), council ?? {})
  ctx.plugin(asPlugin(Guard, "skadi-guard", true, scope), guard ?? {})
  ctx.plugin(asPlugin(Voice, "skadi-voice", true, scope), voice ?? {})
}
