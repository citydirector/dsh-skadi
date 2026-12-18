# dsh-skadi

**English** · [简体中文](README.zh-CN.md)

[![Release](https://img.shields.io/github/v/tag/citydirector/dsh-skadi?label=release)](https://github.com/citydirector/dsh-skadi/tags) [![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

Seven DeepSeek Harness features for long agent tasks, composed into **one
plugin**. Adding the bundle inserts one Loader entry; the seven features mount
inside it, each with its own module, its own `Config` group and its own
`inject`. The persona presets live in
[dsh-skadi-presets](https://github.com/citydirector/dsh-skadi-presets).

## Why one entry

`@deepseek-ai/dsh-client-modules` keys the browser module graph by package name
and rejects a package whose entries resolve from more than one active Loader
source (`reconcilePackage`). A package that inserts seven rows of its own
subpaths therefore loses its browser half — the settings page included. One
entry keeps the package name unique, so `dsh.client` loads.

The trade-off is placement: disabling the row disables the whole suite, and the
Plugins list shows one entry instead of seven.

## Features

| Module | What it does |
| --- | --- |
| `plugin/env` | Detected OS and toolchain as runtime context, plus user notes, with a settings page. Provides the `skadiEnv` service. |
| `plugin/track` | Task frame, ledger, inbox and debt reminders. Registers `frame_update` and `ledger_update`, provides the `skadiTrack` service. |
| `plugin/context` | Picks one work-type card per user message and sends it as runtime context. |
| `plugin/discover` | Keeps rarely used tools out of requests and registers `tool_load`. Reads each agent's own tool view, so tools a preset registers in its scope (`skadi`, `skadi-ptc`) are covered, and under a PTC root the mask also applies to the program bindings. |
| `plugin/council` | Saves long subagent reports, passes frozen decisions down, throttles delegation. |
| `plugin/guard` | Rejects machine-private data and conversation narrative in written output. |
| `plugin/voice` | Checks the final reply against a verbal-tic word list and asks for one rewrite on a hard hit. |

### Preset scope

The suite only acts on agents composed under a matching agent preset — by
default `skadi*`, which covers `skadi` and `skadi-ptc` from
[dsh-skadi-presets](https://github.com/citydirector/dsh-skadi-presets). In any
other session, including the official `chat`, `standard` and `ptc` presets, its
tools (`frame_update`, `ledger_update`, `tool_load`) are hidden and refuse to
run, its prompt sections and runtime contexts render nothing, its listeners
(reminders, guard, voice rewrite, discover's tool mask) pass the agent through
untouched, and it writes no `.skadi/` folder. Subagents inherit the preset of
the agent that spawned them. See `plugin/scope.mjs`.

Modules mount in dependency order — `env` and `track` first, so the services the
later ones read through `ctx.get()` already exist. A module whose injected
services are missing waits instead of failing; the suite still loads in a
profile without tools or a system prompt.

`tool_load`, `frame_update` and `ledger_update` declare `environment: 'independent'`:
they only touch this plugin's state on the DSH host, so they keep working when
`dsh-tool-environment` has a remote host selected instead of failing with
`ENVIRONMENT_UNSUPPORTED`.

## Install

Install from this repository into the profile you use (`desktop`, `web`, …):

```sh
dsh plugin --profile desktop add github:citydirector/dsh-skadi#v0.4.0
```

Then reload DSH. The bundle patch inserts the single `skadi` row; the package
itself is not a plugin, so no row names `dsh-skadi` bare.

After installation, start a new session **with the `skadi` or `skadi-ptc`
preset** and verify:

- `frame_update`, `ledger_update` and `tool_load` are available;
- the runtime context contains the machine environment and work-type card;
- Settings → Machine environment shows detected values and accepts notes.

## Configuration

The Loader entry id is `skadi`. Its `Config` keeps `env`'s fields at the top
level, because that feature's settings page addresses them by name, and groups
the rest per module:

```yaml
- id: skadi
  config:
    notes: '模型放在 D:\models'      # env
    cooldownMs: 600000              # env
    track:
      minTodos: 2
    voice:
      rewriteOnHard: false
```

Two top-level fields choose where the suite acts:

| Field | Default | Meaning |
| --- | --- | --- |
| `presets` | `["skadi*"]` | Agent presets the suite acts on: exact ids, or a prefix ending in `*`. `["*"]` means every preset. |
| `presetless` | `false` | Also act on agents that run under no agent preset, such as a headless run without a preset roster. |

```yaml
- id: skadi
  config:
    presets: ['skadi*', 'my-preset']   # add your own preset
    presetless: true                   # headless runs without a preset
```

`track.quietReminders` (default `true`) keeps skadi-track quiet: each
reminder is split into keyed findings (`owed:<kind>`, `inbox:<id>`) and only
findings that are new or whose content changed are pushed again. A finding that
disappears never notifies. The anchor block is re-pushed only when its fields
change, and always once after a compaction. The end-of-turn pull-back still
fires once and lists everything owed. Set it to `false` to repeat the whole
reminder on every change.

> **Behavior change in 0.4.0:** earlier versions acted on every
> session in the profile. The suite's tools and reminders reached the official
> `chat`, `standard` and `ptc` sessions, and in `standard` its discover mask hid
> ten official tools (`workflow`, `subagent_fork`, `schedule_*`, …). To restore
> the old behavior, set `presets: ['*']` and `presetless: true`.

Each module keeps the only copy of its schema: the suite spreads `Env.Config`
and nests the other six, so a field added to a module needs no second edit here.
The suite validates the whole config once. `env` then receives that parsed
config directly, without a second `Config` pass, because its volatile `notes`
field is a live reference object rather than a plain string.

## Tests

```sh
pnpm install
pnpm test
```

The test script uses `--test-isolation=none`. Node 22 rejects that flag (it only has
`--experimental-test-isolation`), so run the tests on Node 24, the version DSH requires.

The suite covers the pure parts of each module: card selection, tic matching,
hygiene detection, ledger rendering, and the read/append paths of the services.
Tests that start a shell or git need an environment where spawning a child
process is allowed; they fail with `EPERM` where it is not.

## Package layout

- `plugin/index.mjs` — the composed entry: `Config` and the mount order.
- `plugin/scope.mjs` — the preset scope: which agents each module sees.
- `plugin/<name>/index.mjs` — one feature per directory, carried over from its
  standalone package. `track` has since gained the gateway pass-through and the
  fail-open counter for the compaction gate. Since 0.3.5 it also:
  - shows the doctor's latest message in the anchor (the history stays in the
    frame), owes one interjection classification per new message (a redelivered
    or already classified message is not asked for again), and raises the first
    new message after a resumed session like any other, without re-scanning
    restored history;
  - draws the compaction line from the routed model's real context window
    (`tokenMeter.contextPressure().contextWindow`, falling back to
    `windowTokens`) and stays quiet when nothing is really owed;
  - steers back at the end of a turn only for an explicit whole-task or
    delivery claim, or a "done" next to an open milestone's id or title;
  - keeps the inbox to real findings: zero counters (`FAIL 0`), git
    line-ending notices, FAIL inside a test name and explanatory prose about
    workarounds are ignored; test failures are read from framework status and
    summary lines (TAP `not ok`, `# fail N`, `FAIL <file>`, `N failed`, …).
- `plugin/env/client.js` — the browser half of `env`; the factory id equals the
  package name, and it registers under the `skadi` configuration namespace.
- `locale/<lang>.json` — package title and description.
- `icon.svg` — the suite mark.

## Related projects

[DSH-build](https://github.com/citydirector/DSH-build) · [Skadi presets](https://github.com/citydirector/dsh-skadi-presets) · [PowerShell plugin](https://github.com/citydirector/dsh-pwsh-plugin) · [Remote access](https://github.com/citydirector/dsh-remote-access-proxy) · [DeepInfra proxy](https://github.com/citydirector/deepinfra-fusion-proxy) · [Loop rescue](https://github.com/citydirector/dsh-loop-rescue) · [UI Locate](https://github.com/citydirector/ui-locate-mcp) · [Session manager](https://github.com/citydirector/dsh-session-manager)

## License

[Apache License 2.0](LICENSE); see also [NOTICE](NOTICE). Releases and commits before the switch from MIT remain available under the MIT License. The reply-tic word list in `plugin/voice/wordlist.json` comes from
[dsh-yubagu](https://github.com/ericenyan/dsh-yubagu) (MIT); its license is kept in
`plugin/voice/LICENSE-dsh-yubagu`.
