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
import z from "@deepseek-ai/schemastery"

export const name = "skadi"

export const Config = z.object({
  // env's fields stay at the top level: its settings page addresses them by
  // name. Spreading its own schema keeps env the only source of those fields.
  ...Env.Config.dict,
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
 */
function asPlugin(module, fallback, withConfig = true) {
  const plugin = { name: module.name ?? fallback, apply: module.apply }
  if (module.inject) plugin.inject = module.inject
  if (withConfig && module.Config) plugin.Config = module.Config
  return plugin
}

/**
 * @param {import("@deepseek-ai/cordis").Context} ctx
 * @param {z.infer<typeof Config>} config
 */
export function apply(ctx, config) {
  const { track, context, discover, council, guard, voice, ...envConfig } = config ?? {}

  ctx.plugin(asPlugin(Env, "skadi-env", false), envConfig)
  ctx.plugin(asPlugin(Track, "skadi-track"), track ?? {})
  ctx.plugin(asPlugin(Context, "skadi-context"), context ?? {})
  ctx.plugin(asPlugin(Discover, "skadi-discover"), discover ?? {})
  ctx.plugin(asPlugin(Council, "skadi-council"), council ?? {})
  ctx.plugin(asPlugin(Guard, "skadi-guard"), guard ?? {})
  ctx.plugin(asPlugin(Voice, "skadi-voice"), voice ?? {})
}
