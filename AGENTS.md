# AGENTS.md

Repository conventions for `@zhz8888/dsh-android-emulator-helper`. Read this
before changing anything.

## What this repository is

A DSH (DeepSeek Harness) plugin: a **host half** (`lib/index.js` and
`lib/providers/**`) that registers 23 `android_*` tools, one embedded skill, one
slash command, two configuration-page Fetch routes and the page's copy as an
injected global, plus a **client half**
(`lib/client.js`) that is a hand-written classic script rendering the plugin's
parameter page on the **Plugins page**, and, while the `showInSettings` switch is
on, the same page as a section in the **Settings** dialog. `lib/**` is committed
on purpose — the browser bundle is written, not generated.

## Commands

```bash
pnpm install                 # the peers, react/react-dom and the type toolchain
pnpm test                    # 453 tests (438 pass, 0 fail, 15 skipped on Windows): unit, settings projection, parsers, render, routes, gate checks
pnpm run check               # test + check-bundle + verify-mount + the type gate
pnpm run typecheck           # tsc --noEmit over the host half and the browser half
pnpm run verify:mount        # real Cordis Context + real ToolRuntime, all 23 tools dispatched
pnpm run smoke               # read-only real-machine probes
pnpm run smoke:emulator      # also boot an AVD, create/build/install/launch, screenshot, logs, stop
pnpm run link:dsh-deps       # offline dev: link a local DSH's @deepseek-ai packages
```

`pnpm run check` must be green before any commit that touches `lib/`. It is the
only command that catches host↔client drift.

On Windows, run shell commands with `pwsh` (PowerShell 7) when it is installed;
`cmd.exe` is the final fallback. The in-box Windows PowerShell 5.1
(`powershell.exe`) is never invoked — not by the test suite, not by the fakes,
and not by the setup procedure in `skills/android-dev/INSTALL_ENVIRONMENT.md`.

Anything needing an SDK, an emulator or Gradle is a `scripts/smoke.mjs` concern
and must never become a `pnpm test` requirement.

The local `pnpm install` exists for development, the test suite and the type
gate; installing the published package needs none of it. pnpm is the only
package manager the repository uses: `packageManager` pins `pnpm@11.8.0` and
`pnpm-lock.yaml` is the only lockfile (there is no `package-lock.json`).
`pnpm-workspace.yaml` does not open a workspace — this is a single-package
repository — it carries the install-script policy, `strictDepBuilds: true`: pnpm
v10+ skips a dependency's build scripts *silently* by default, which is the
wrong failure mode here, so strict mode fails `pnpm install` with
`ERR_PNPM_IGNORED_BUILDS` and forces an explicit per-package decision. The
current tree declares no install-time build scripts, so no `allowBuilds` entry is
needed.

## Repository map

```
dsh-android-emulator-helper/
├── package.json            # dsh.bundle.patch, dsh.client, peer dependencies (the compatibility gate)
├── pnpm-lock.yaml          # the only lockfile; pnpm is the only package manager this repository uses
├── pnpm-workspace.yaml     # not a workspace: it carries the install-script policy (strictDepBuilds)
├── tsconfig.json           # the host half's type gate: checkJs, noEmit, types: ["node"]
├── tsconfig.client.json    # the browser half's type gate: checkJs, noEmit, lib ES2023+DOM, types: []
├── cordis.patch.yml        # - insert: [{ id: android-emulator-helper, name: '@zhz8888/dsh-android-emulator-helper' }]
├── android-emulator.png    # plugin icon: ZCode's artwork, pale tile keyed out, 192 px
├── screenshots.json        # the four preview images a plugin market shows, in scroll order
├── locale/en.json          # the plugin's copy in English: meta (name/description) plus the whole settings dictionary
├── locale/zh.json          # the Simplified Chinese mirror, key for key
├── README.md               # the English edition; README.zh-CN.md is its mirror
├── README.zh-CN.md         # the Simplified Chinese edition; same headings, tables and counts
├── LICENSE                 # MIT
├── lib/
│   ├── index.js            # host half: tools, skill, command, the two Fetch routes and the copy injection
│   ├── client.js           # browser half: the hand-written __ModuleLoader__ bundle, the Plugins page plus its optional Settings section
│   ├── i18n.js             # reads locale/*.json once; the host's only source of copy
│   ├── settings.js         # field declarations, the schemastery Config (every field .volatile()), live reads
│   ├── runtime.js          # one runtime per call: session cwd + live settings → data directory
│   ├── tools/index.js      # the 23 defineTool definitions, argument/result schemas, image admission
│   ├── providers/          # ported from the original plugin file by file, now taking an explicit runtime
│   ├── templates/gradle-wrapper/ # bundled Gradle 8.11.1 wrapper: gradlew, gradlew.bat, jar, properties, Apache-2.0 LICENSE/NOTICE
│   ├── assets/             # the Settings rail icon, published as `./assets/*` for the Host's asset route
│   └── util/               # process execution, paths, content blocks, Windows registry/drive discovery, Java properties
├── skills/android-dev/     # SKILL.md + INSTALL_ENVIRONMENT.md + TROUBLESHOOTING.md + RELEASE.md
├── scripts/                # check-bundle.mjs (consistency gate), smoke.mjs (real-machine), verify-mount.mjs, link-dsh-deps.mjs
├── types/                  # client-globals.d.ts: window.__ModuleLoader__ and the shell's run-time require
├── assets/                 # the four settings-page screenshots `screenshots.json` names
└── test/                   # node:test unit and integration suites; helpers/fake-tool.mjs renders the fake tools
```

Four constraints shape that layout:

1. **The settings namespace has exactly one source of truth**: the profile patch
   row id. The `id` in `cordis.patch.yml`, `SETTINGS_NAMESPACE` in
   `lib/settings.js` and the literal in `lib/client.js` must agree, the optional
   `settings.section` entry and its icon contribution carry that same id, and
   `scripts/check-bundle.mjs` verifies all of it plus the fact that the host and
   client field tables have not drifted apart.
2. **The browser half cannot reach the host half**: the host half is Node ESM
   running inside the host process, so it does not exist in the browser realm
   for the bundle to import. The field table is therefore written twice and
   held together by `scripts/check-bundle.mjs`. What the bundle may `require`
   is decided at run time by the shell's module table, which answers a platform
   seed word, an already-materialized module or another plugin's registered
   client bundle and throws for anything else. The seed table has eleven
   entries: `react`, `react/jsx-runtime`, `react-dom`, `react-dom/client`,
   `@deepseek-ai/cordis`, `zod`, `@tanstack/react-virtual`,
   `@deepseek-ai/dsh-client-store`, `@deepseek-ai/dsh-client-ui-slots`,
   `@deepseek-ai/dsh-client-ui-primitives` and
   `@deepseek-ai/dsh-client-ui-dockkit`.
3. **The plugin-page name is a package resource, not a manifest field**: DSH
   resolves `<package>/locale/en.json` through the `exports` map, so
   `./locale/*.json` has to stay exported and `locale` has to stay in `files`;
   either omission degrades silently to showing the raw package name. `en.json`
   is also the switch that enables every other language file, so it cannot be
   dropped in favour of `zh.json`.
4. **A plugin's own configuration belongs on the Plugins page, and only
   optionally in Settings**: DSH expects a plugin that owns a page to
   register it into the Plugins page's `plugins.row.config` keyed slot, and that
   registration is unconditional. The row slot is what gives the plugin's one
   row a **Configure** control, so the parameters open on a page of their own
   rather than inline on the bundle's detail page — the placement `dsh-ops`
   uses, and the reason `plugins.bundle.config` is deliberately not used. The
   page may **also** register a `settings.section` entry, but only behind the
   explicit `showInSettings` switch, whose default is off: the section and its
   icon are registered while the saved value is true and disposed when it goes
   false, so a profile that never touches the switch keeps exactly one
   configuration page, and turning the switch on adds a deliberate second
   placement rather than a duplicate nobody asked for. The icon must contribute
   to `settings.section.icon` with an `id` equal to the section's, because the
   shell pairs the two by that id. The `plugins.row.config` slot is keyed by
   `<package name>#<row id>`: the package name is the value the plugin manager's
   inventory compares against, and the row id is the patch row this plugin
   mounts — the same string as the settings namespace. The browser half exports
   `PLUGIN_SURFACE` and `SETTINGS_SURFACE` so `scripts/check-bundle.mjs` can pin
   every slot, key and id against `package.json` and the patch row, and the
   three registrations read those exports rather than repeating the literals.
   The entry answers both views the page asks for: `page` renders the form, and
   `summary` — the row's description slot when its package description is absent
   — renders one sentence, because a form there would be drawn twice.

## The two halves share a contract, not code

The client bundle cannot import `lib/settings.js`: the host half is Node ESM
running inside the host process, so it is not in the browser realm to be
imported. The **field table** — keys, kinds, options, suggestion sources — is
therefore written twice, and `scripts/check-bundle.mjs` keeps the two copies
identical.

Those 18 fields live in 6 groups, and this is the whole table — the group order
is the page order, and the group's `id` is also its dictionary namespace:

| Group | Field | Kind | Default | Legacy environment variable |
|---|---|---|---|---|
| `sdk` | `sdkPath` | text | `""` | `ANDROID_PLUGIN_SDK_PATH` |
| `sdk` | `jdkMajor` | discovery | `"17"` | `ANDROID_PLUGIN_JDK_MAJOR` |
| `sdk` | `buildToolsVersion` | discovery | `"35.0.0"` | `ANDROID_PLUGIN_BUILD_TOOLS_VERSION` |
| `emulator` | `defaultAvd` | discovery | `"medium_phone"` | `ANDROID_PLUGIN_DEFAULT_AVD` |
| `emulator` | `defaultSerial` | text | `""` | — |
| `emulator` | `autoStartEmulator` | boolean | `true` | — |
| `emulator` | `emulatorArgs` | multiline | `""` | — |
| `emulator` | `bootTimeoutSeconds` | number | `180` | — |
| `image` | `apiLevel` | discovery | `"35"` | `ANDROID_PLUGIN_API_LEVEL` |
| `image` | `systemImageVariant` | select | `"default"` | `ANDROID_PLUGIN_SYSTEM_IMAGE_VARIANT` |
| `image` | `systemImageAbi` | select | `""` | `ANDROID_PLUGIN_SYSTEM_IMAGE_ABI` |
| `image` | `minSdk` | number | `23` | — |
| `build` | `buildTimeoutSeconds` | number | `600` | — |
| `build` | `gradleExtraArgs` | multiline | `""` | — |
| `output` | `dataDir` | text | `""` | — |
| `output` | `screenshotDir` | text | `""` | — |
| `output` | `logTailLines` | number | `500` | — |
| `interface` | `showInSettings` | boolean | `false` | — |

The two `select` fields carry their options: `systemImageVariant` offers
`default`, `google_apis` and `google_apis_playstore`, `systemImageAbi` offers
the empty string plus `arm64-v8a`, `x86_64`, `x86` and `armeabi-v7a`. Exactly
seven fields carry a legacy environment variable, and those are the seven the
original plugin exposed.

A numeric field's schema is `z.number()`, **not** `z.natural()`. Cordis
validates the entry's config before `apply` runs, so a schema that refused a
negative or a fractional timeout would take the whole plugin down with it — every
`android_*` tool included — instead of falling back the way the projection
intends. What counts as a usable value is therefore decided in one place only:
`readSettings` projects every number that is not a positive integer onto the
declared default, and the declared type stays `number`, so a stored string is
still refused rather than being silently coerced into one. The four numeric
fields are `bootTimeoutSeconds`, `minSdk`, `buildTimeoutSeconds` and
`logTailLines`.

The **copy is not written twice**. Every user-visible string lives in
`locale/en.json` and `locale/zh.json`, under a `settings` object beside the
`meta` block DSH already reads for the plugin's name and description. Those two
files are the single source:

- the host half reads them once in `lib/i18n.js` and projects them into the
  field table by key (`text('field.sdkPath')`), so `lib/settings.js` carries no
  prose at all;
- the browser half reads them from the **page-initialization global** the host
  publishes (`__DSH_ANDROID_EMULATOR_HELPER_LOCALE__`) and looks each string up
  by key, so `lib/client.js` carries no prose either.

A key missing from either file throws at import time on the host side and
renders as the raw key on the page, which is why the gate requires every key the
page can look up to exist in both files.

The injection exists because a client bundle has no other way across the realm
boundary: the shell's module table answers seed modules and other bundles only,
and the package asset route admits images only (`.svg`, `.png`, `.webp`, `.jpg`,
`.jpeg`), so a JSON file of its own package is unreachable from the bundle.
`webserver/index-inject` is the sanctioned channel: the host pushes a
`kind: 'global'` row, the web server renders it as
`<script>globalThis[NAME] = {…}</script>` in the document head, and the bundle
reads it at module scope.

The copy is **not** a Fetch route, and that is deliberate. A route is
asynchronous by construction, so the page would draw raw keys until the answer
landed and would need a subscription to repaint — machinery this data does not
justify, because the dictionaries are static and known at mount time. The
injected global is in place before the bundle runs, so the first render is
already correct and the bundle registers its dictionaries with the shell's
locale service once, complete.

A deployment that renders no index through the harness' web server (a static
shell) injects nothing; the page then renders its keys — visibly wrong rather
than silently wrong — and the tools keep working.

When you change a label or hint, change it in **both** locale files. Do not
write copy into `lib/settings.js` or `lib/client.js`: the gate refuses a
`{zh: …, en: …}` literal and a CJK string literal in the bundle, because either
is a second source that will drift.

A value that only exists on one side is the failure mode this exists to prevent:
a field with no host node silently stops being persisted, and a heading with no
locale entry renders as a raw key.

Two things in the browser half's table have no host counterpart, and the gate
checks them against the locale files instead: the **option labels**, which name
one of a select's options rather than a field, and the **suggestion sources**,
which name a list the page fills from a discovery request. Neither is a setting,
so the host has nothing to mirror.

A third client-side idea is the **`discovery` field kind**: a dropdown whose
options come from the discovery list its `suggest` names rather than from the
field table, so the host declares no `options` and the page fills the control
from the inventory route. The kind itself is still declared on both sides and
compared by the gate — only the option values are runtime data. Four fields use
it: the default AVD, the JDK major, the build-tools version and the API level.
Each is a pick-only dropdown, so the user cannot hand-type a version this
machine does not have, and the page reads the inventory once when it opens,
because a dropdown that stays empty until the user finds the refresh button is
not a list of this machine's SDKs and AVDs.

What the bundle may `require` is a run-time rule, not a build-time import
graph. The shell's module table answers a platform seed word, an
already-materialized module or another plugin's registered client bundle, and
throws for anything else — a client bundle has no filesystem fallback, so it
cannot reach a file of its own package by `require`. The one sanctioned way
through is a package asset: declare the file under the `"./assets/*"` export and
`require.asset(...)` compiles it into a URL the page can fetch (the Settings rail
icon does exactly that). A row may not declare its own
package in `dsh.client.external`. The policy the rule enforces is that
cross-plugin value imports are forbidden and cross-plugin collaboration goes
through cordis services; a build step would bridge the two realms, but this
repository still commits a hand-written browser bundle and has no build step, so
the duplication stands.

The plugin's **name** has one source: the `meta` block of `locale/en.json`
and `locale/zh.json`, which both the plugin list and the plugin detail page
read, so a rename is a documentation change plus the two dictionaries. The
Settings rail label is a different string: it is the `sectionNav` key of the
`settings` dictionary in those same files ("Android emulator" / "Android
模拟器"), deliberately shorter than the plugin name because the 188px rail
truncates, and `scripts/check-bundle.mjs` requires that key to exist in both
files. It labels the section and is not a second copy of the name, so the name
itself is still not written into `lib/client.js`; the `PAGE_META` export that
existed only to compare the Settings-era heading is gone. The name still appears
in the two READMEs and in the marketplace copy.

## The DSH requirement is one range, declared three times

`>=0.3.0-rc.1`, a lower bound only, is written identically in
`peerDependencies['@deepseek-ai/dsh-tools']`, `engines.dsh` and
`dsh.compatibility.dsh`; `dsh.compatibility.dshReleases` names the release the
plugin was actually exercised against: `0.3.0-rc.1`, which is also the floor.
The harness reads `engines.dsh` when present — with prereleases included — and
lets that range decide alone; it falls back to the `@deepseek-ai/dsh*` peer
ranges only when `engines.dsh` is absent. pnpm also resolves every peer at
install, and `dsh.compatibility` remains descriptive metadata. The three copies
are compared by `test/manifest.test.js` instead of being left to trust.

Never add an upper bound. `^`/`~`/`<` would mean re-releasing this plugin every
time the harness bumps a major, and a `^` range additionally drops the
prereleases of the next version tuple, which is what makes pnpm fail an install
the harness would have allowed. `cordis` and `schemastery` are widened for the
same reason: pnpm resolves every peer even though the loader reads only
`engines.dsh`. `@deepseek-ai/cordis`'s floor moves with the DSH floor, not with
this plugin: the 0.3.0-rc.1 packages peer on `~4.2.0`, so this package requires
`>=4.2.0` — still a lower bound only. `schemastery` follows the same rule and
sits at `>=3.20.0`, the floor that release ships. All three are also pinned to
those exact floor versions in `devDependencies` (`@deepseek-ai/cordis@4.2.0`,
`@deepseek-ai/dsh-tools@0.3.0-rc.1`, `@deepseek-ai/schemastery@3.20.0`) so the
local gates run against the documented minimum instead of whatever newest
version happens to satisfy the lower bounds.

### What the 0.3.0 floor actually changed

The floor is not a formality: the 0.3.0 line moved the root tool registry, the
client runtime and the Node.js requirement, and each one is a hard failure
rather than a degradation, which is why the floor moved with them.

- **The native tool registry is a root package.** DSH 0.3.0 no longer ships
  `@deepseek-ai/dsh-tool-executor-native`; the root registry is
  `@deepseek-ai/dsh-tool-registry-native`, mounted as its own plugin object
  (its `apply(ctx)` calls `ctx.tools.setRoot(new NativeToolRegistry())`). The
  registry refuses to describe or dispatch anything until a root is mounted,
  with `TOOL_REGISTRY_UNAVAILABLE`. `verify-mount` mounts that package exactly
  as `dsh-base` does.
- **The client runtime is React 19.** The browser half is rendered against
  React 19.3.1 and `react-dom/server`, and type-checked against
  `@types/react` / `@types/react-dom` 19.3. `lib/client.js` uses only APIs
  still present in React 19.
- **Node.js is `^24.22.3 || >=26.13.1`.** DSH 0.3.0's own `engines.node`
  requires it, and this package mirrors the range. The dev toolchain uses
  `@types/node@24.19.5`.
- **The primitives package is an `immediately` Client package.** Its package
  root is now the empty Host `apply`; the React primitives live in the browser
  `lib/client.js` and are exported at `./client`. The type-only root import
  still resolves to the client declarations.
  `@deepseek-ai/dsh-client-ui-primitives` stays pinned to the exact floor
  version `0.3.0-rc.1`.
- **`fiber.config` is still the raw input.** Cordis 4.1 split the resolved
  object out into `fiber.effectiveConfig`; `config` holds what the entry was
  mounted with. `test/routes-integration.test.js` reads `effectiveConfig`.
- **`tools.execute` still takes a batch.** It is
  `{ calls: [{ id, name, arguments }] }` answering
  `{ results: [{ callId, result }] }`, not a single call. The mount script
  adapts in one `dispatch()` helper so every assertion still reads one tool's
  result.

`@deepseek-ai/dsh-tool-registry-native` is a **devDependency**, not a plugin
peer: only `scripts/verify-mount.mjs` imports it, and `scripts/` never ships.
The manifest test enforces the split — `lib/` imports must be peers, `scripts/`
imports must be peers or devDependencies.

## Registry constraints that shape the tools

- The result schema is enforced. List tools therefore return `{ devices: [...] }`
  and `{ avds: [...] }`, never a bare array — the registry rejects a bare array
  as invalid output.
- Results are snapshotted as lossless JSON and `undefined` is rejected. The
  ported providers use `undefined` for absent fields, so `toLosslessJson()`
  normalizes on the single path every result takes rather than in each provider.
- Errors are signalled by throwing; the registry turns a throw into an
  is-error result. A provider must therefore throw for a real failure and must
  not "succeed" with a fabricated value.

## The schema vocabulary has no bounds, so the provider carries them

DSH's tool schema is a small, fixed vocabulary. A value node knows `type`,
`enum`, `const`, `description`, `title`, `default` and `examples`, plus
the structural keywords `items`, `properties` and `oneOf` for containers. What
it does **not** know is `minimum` or `maximum`, and there is no way to smuggle
one in: an unknown keyword is not part of the vocabulary at all, so an upstream
Zod bound cannot be carried across as a schema annotation.

That is why the upstream Zod constraints cannot be copied across. The upstream
plugin declared `durationMs` a positive number and let its registry refuse
anything else; here the constraint has to live in the provider, because the
schema cannot carry it. `lib/providers/ui.js` therefore refuses a
non-positive `durationMs` itself, and refuses it **before the device is
contacted**: a zero duration is not a shorter swipe, it is a different gesture,
and clamping it would have the device do something the caller never asked for.
Clamping is worse than refusing, so the provider refuses.

The same rule holds for the arguments that reach `adb shell` as command words:
`applicationId` (`android_launch_app`, `android_terminate_app`) and `url`
(`android_open_url`) are validated **before the device is resolved**, so a
malformed value never starts an emulator to carry it. Refusing early is a
property of the provider, not of the schema — the schema only knows the type of
each of these three arguments.

The same shape governs the settings: a numeric field's schema accepts any
number and `readSettings` decides what is usable. The rule is uniform —
**what the schema cannot express, the provider enforces, and it enforces it
before it touches the device.**

## Timeouts are seconds in the settings, milliseconds in the arguments

`bootTimeoutSeconds` and `buildTimeoutSeconds` are what the configuration page
edits and what the providers multiply by 1000. Tool arguments named `timeoutMs`
are milliseconds and override the setting. Do not "simplify" this by renaming
either side: the configuration page and the tool schema are separate contracts,
and `test/device-tools.test.js` pins the conversion through the pure `bootTimeoutMs` helper.

## The tool surface is frozen to the original plugin

All 23 tool names, every argument name and the key-event enum order match the
upstream ZCode `android-emulator@0.1.0` plugin verbatim, and the READMEs state
that as a claim. Adding, renaming or dropping an argument breaks it — find a
different way. The upstream server to compare against is
`~/.zcode/cli/plugins/cache/zcode-plugins-official/android-emulator/0.1.0/dist/mcp/server.js`.

This is the whole surface. A **bold** argument is required; every other one is
optional, and the type is the one the registry enforces:

| Tool | Arguments |
|---|---|
| `android_preflight` | — |
| `android_discover_project` | — |
| `android_create_app` | **name**: string, packageName: string, dir: string, minSdk: integer, compileSdk: integer, overwrite: boolean |
| `android_build_app` | serial: string, avd: string, timeoutMs: integer, projectDir: string, module: string, variant: string, applicationId: string |
| `android_build_and_run` | serial: string, avd: string, timeoutMs: integer, projectDir: string, module: string, variant: string, applicationId: string, launchActivity: string |
| `android_list_devices` | — |
| `android_list_avds` | — |
| `android_start_emulator` | avd: string, timeoutMs: integer |
| `android_stop_emulator` | **serial**: string |
| `android_create_avd` | name: string, packageId: string, device: string, force: boolean |
| `android_install_app` | serial: string, avd: string, timeoutMs: integer, **apkPath**: string |
| `android_launch_app` | serial: string, avd: string, timeoutMs: integer, **applicationId**: string, activity: string |
| `android_terminate_app` | serial: string, avd: string, timeoutMs: integer, **applicationId**: string |
| `android_open_url` | serial: string, avd: string, timeoutMs: integer, **url**: string |
| `android_screenshot` | serial: string, avd: string, timeoutMs: integer, path: string |
| `android_logs` | serial: string, avd: string, timeoutMs: integer, applicationId: string, lines: integer, limit: integer |
| `android_ui_status` | — |
| `android_ui_describe` | serial: string, avd: string, timeoutMs: integer |
| `android_ui_resolve` | serial: string, avd: string, timeoutMs: integer, **query**: string |
| `android_ui_tap` | serial: string, avd: string, timeoutMs: integer, **x**: number, **y**: number |
| `android_ui_swipe` | serial: string, avd: string, timeoutMs: integer, **x1**: number, **y1**: number, **x2**: number, **y2**: number, durationMs: number |
| `android_ui_type_text` | serial: string, avd: string, timeoutMs: integer, **text**: string |
| `android_ui_keyevent` | serial: string, avd: string, timeoutMs: integer, **key**: string |

The key-event enum is the six names in this order, and the order is frozen too:
`BACK`, `HOME`, `ENTER`, `APP_SWITCH`, `MENU`, `SEARCH`. `android_ui_keyevent`
declares them as the schema's `enum`, so the registry refuses an unknown name
before the provider is reached; the provider refuses it again, because the
enum is what the type checker compares the model's key against.

## Behaviour beyond the ported surface

The tool names and argument names remain frozen, while a few provider results
and refusals were deliberately strengthened:

- `startEmulator` reads `abi.type` from the AVD payload's `config.ini` and
  refuses x86/x86_64 images on arm64 hosts or arm images on x86/x86_64 hosts
  before spawning; `listAvds` carries an optional `abi` and `preflight` marks an
  incompatible AVD. `pickAvd` falls back only when exactly one AVD exists; an
  ambiguous default, a configured default that matches none, an explicit
  `serial` paired with a different `avd`, or an implicit pick among several
  ready emulators/devices is refused. Starts of one AVD are serialized in-process
  by `startLocks`; no cross-process lease is claimed. Every launch adds
  `-no-audio`, `-no-boot-anim` and `-crash-report-mode disabled` before the
  configured `emulatorArgs`.
- `buildApp` serializes builds of one project root in-process (`buildLocks`);
  `buildAndRun` holds that same turn through install and launch, and the queue
  key is the root's real path so a symlinked or differently-cased spelling
  shares it. Concurrent calls for the same project wait for their turn instead
  of overwriting one another's output. A successful build report adds
  `apkSha256`, the SHA-256 of the APK it selected (also carried through
  `buildAndRun`); a failure to read the APK for hashing is logged and leaves
  the field absent instead of failing the build. No cross-process lease is
  claimed.
- `projectRoot` uses the symlink-aware write gate, so a `projectDir` that links
  outside the session workspace is refused before Gradle starts. Gradle module
  discovery reads both Kotlin-DSL `include(":app")` and Groovy
  `include ':app'` settings files. Timeout settings whose seconds would overflow
  the 32-bit timer fall back to their default, and `callTimeoutMs` refuses any
  out-of-range value left. `android_logs` renders up to its requested
  200000-character ceiling rather than the generic 24k cap, and screenshot
  admission treats an unknown `inputModalities` list as no image support.
  `android_screenshot` default filenames carry a random suffix, and a duplicate
  key in a properties file uses its last value.
- `parseUiAutomator` records nesting `depth`, action flags (`scrollable`,
  `checkable`, `checked`, `focusable`, `longClickable`, `editable`) and
  keeps the raw records. `describe` runs `compactUiElements`: nodes without
  text, description, action or editability, nodes under 9 px² and nodes without
  bounds are dropped; duplicate (text, description, bounds) keys keep the deepest
  node; the result is ordered by top, then left and re-indexed. It adds a
  best-effort `focus` (`dumpsys window` mCurrentFocus/mFocusedApp) and a `hint`
  when fewer than 8 compacted nodes matched. `resolve` searches the compacted
  tree; its index values are therefore positions in that tree, not raw XML order.
- `typeText` refuses control characters before touching any device, splits raw
  text around every `%` into separate `input text` calls (so a literal `%s` is
  typed as written), and routes non-ASCII text through the installed-and-enabled
  ADBKeyBoard IME's `ADB_INPUT_B64` broadcast, restoring the previous IME. It
  never installs an IME; without one it refuses with instructions. `status`
  reports `adbKeyboard`.
- `launch` resolves the launcher Activity with `cmd package
  resolve-activity --brief` when no explicit activity is given, runs `am start
  -W`, treats `Error`/`Exception` lines as failure, confirms a `Status:
  timeout` through `dumpsys activity activities`, and checks the app process with
  `ps -A` (fallback `pidof`). Where Activity resolution is unavailable it
  falls back to `monkey` and confirms through dumpsys when possible. The report
  gains `launchVerification`, optional `warning`, optional `processAlive` and
  `component`; an error or a dead process throws. It is still the same tool name
  and arguments.
- `lib/util/run.js` uses `taskkill /T /F /PID` on a Windows timeout. On POSIX
  every child is spawned `detached` (its own process group), and a timeout
  signals the whole group — SIGTERM, then SIGKILL after the grace period — so a
  wrapper's grandchildren (Gradle, a wedged fake, etc.) do not survive either.
  `startEmulator` uses the same process-group signal for the emulator it
  starts. This is why the former Windows-only wedged-dump skip is gone.

## The device-side dump is a singleton, so one device dumps at a time

`uiautomator dump` is a **singleton on the device**: while one dump runs, a
second one on the same device ends it, and the loser sees adb exit 137 with no
output at all. The DSH tool registry runs a batch of calls concurrently, so a
model that asked for two `android_ui_describe` calls in one batch lost one of
them every time — and the message it lost them with blamed the screen, which
was perfectly fine.

`lib/providers/ui.js` therefore serializes the dumps **per serial**, not
globally: two dumps on the same device take turns, and dumps on two different
devices still run in parallel. A dump that another dump ended is retried once,
because the dump that ended it has finished by then. Every dump also goes to a
path unique to that call, so a failed dump can never be read as the previous
screen, and the file is removed again afterwards.

A dump that fails for any other reason is reported as one actionable message —
a screen that shows nothing, or a secure window in front of it — rather than
the raw transport failure, which named the transport and said nothing about the
screen the caller asked for.

## Editing a plugin in a running host

The package is mounted as a `link:` symlink, and Node caches ESM modules for the
life of the process. **A change under `lib/` does not reach the running DSH host
until it restarts**, and the tools will keep serving the old code in the
meantime. Restart the host before concluding that a fix did or did not work.

## Never claim a behaviour the code does not have

The plugin market reads the README and the package metadata as claims and checks
them against the source. Keep these honest, and re-derive them after a change:

- the tool count in the READMEs and in `lib/tools/index.js`,
- the test count printed by `pnpm test`,
- the settings table (key, kind, default, group) against `lib/settings.js`, and
  the 18 fields in 6 groups both READMEs state,
- the slot and key the browser half registers into against `PLUGIN_SURFACE` and
  `package.json`'s name, and the optional `settings.section` entry and its
  `settings.section.icon` contribution against `SETTINGS_SURFACE`, the
  `showInSettings` switch that gates them and the nav label they render,
- the two route paths and the injected locale global against `lib/index.js`,
- the DSH range against the three places that declare it,
- the icon against the format and size `dsh-app-boot` admits,
- the gallery in `screenshots.json` against `assets/` and the two READMEs, and
- the verification table against the commands that actually exist.

## The preview gallery is four curated files, and the only committed images

A plugin market shows the screenshots `screenshots.json` lists next to
`package.json`: the paths are relative to the repository root, may not leave it,
and the order is the order they are displayed. The four live in `assets/` under
`settings-page-N-<what-the-shot-shows>.png` and show the real configuration page
in the Plugins panel of DSH, in the order it scrolls — never a mock-up, and
never a shot of a build that was not captured from the running page. They were
captured on the plugin row's own page — the page the row's **Configure** control
opens — in DSH 0.2.2-rc.5, so the placement they show is the one the plugin
uses today.

The READMEs embed the same four files, so a rename lands in three places at once;
`test/manifest.test.js` fails on a half-rename instead of letting GitHub render a
broken image. Nothing under `assets/` and not `screenshots.json` ships in the
tarball — `files` stays as it is and the market fetches them from the repository.

This is the single exception to "never commit run artifacts". A capture that is
not one of the four stays out of the repository like every other run artifact.

The four are currency, not history: a change to the page's layout, or to any
label inside a shot, means all four are re-captured before the next release, and
the sentence in both READMEs that dates them is updated with them. Between the
change and the re-capture, both READMEs say which placement the shots show, so
the gap is stated rather than implied. Nothing fails if they rot — the market
simply shows a page that no longer exists.

## The configuration page's rhythm is deliberate

The host page draws the plugin's title, icon, crumb and description, so the form
starts at the effect note and the category cards — never with a heading of its
own. Each field carries 7px above and below, so two of them sit 14px apart; a
card is `12px 16px` with no bottom padding on its last field; cards sit 16px
apart. The field and card-to-card steps are the sibling ios-simulator plugin's,
so the two configuration pages read the same; only the card's closing padding is
this page's own, larger than that page's because the closing here is a hint
rather than a control. Tune any of it and the page either sprawls or cramps. The
optional Settings section renders the same form, and the shell supplies what the
Plugins page's host supplied there: the section chrome and a 24px inline content
padding, 16px on a narrow viewport. The form contributes no page padding of its
own in either placement, so the same rhythm carries into both.

Every paragraph must state its own `margin`. The bundle is compiled on its own,
so it cannot rely on a bare-element reset from wherever it is mounted, and the
UA's `p { margin: 1em 0 }` otherwise shows through: 24px per hint, a 2992px page
before the tightening against 2440px after (measured in Chromium at 760px wide),
and a gap between a control and the hint that describes it which no amount of
tightening the surrounding boxes could hide. A new `<p>` rule that forgets this
is invisible in review and obvious on screen.

## The two READMEs are mirrors, and their links are relative

`README.md` and `README.zh-CN.md` carry the same headings in the same order,
the same tables and the same counts. A change to one is a change to the other.
The language switch names the current edition as plain text and links only the
other one: `**English** | [简体中文](README.zh-CN.md)` in the English edition,
reversed in the Chinese one. A link to the language you are already reading is
noise — it reloads the page it sits on and reads as a broken switch.

Repository files are linked relatively in both — `LICENSE`, `AGENTS.md`, the
other edition. npm resolves a relative README target against `repository.url`
to `<repo>/blob/HEAD/<path>`, so one link works on GitHub, on the npm package
page and in a fresh clone, and nothing hardcodes a branch. That recipe needs
`repository` present and public, and it is observable on published packages:
express's `[MIT](LICENSE)` and commander's `[简体中文](./Readme_zh-CN.md)`
both render as `blob/HEAD/...` links on their npm pages today.

Badges, the four screenshots and the `releases/…` / `issues` URLs stay
absolute: they are not file paths, and a relative one would be rewritten into a
`blob` URL that does not exist.

## The icon is the upstream artwork, not a hand-drawn mark

`android-emulator.png` is the artwork ZCode's own marketplace serves for the
`android-emulator` plugin it ships
(`cdn-zcode.z.ai/zcode/official-plugin/assets/android-emulator/icon.png`),
downscaled to 192 × 192 with its flat `#EDF6E9` tile keyed out: that tile reads
as a washed-out square in a dark list, while the head is mid-green and carries
its own contrast on either theme — which is why the superseded `icon.svg` needed
a `prefers-color-scheme` rule and this does not. The key has to carry the edge
colours outwards; removing a flat background naively leaves a rim of
half-blended tile pixels that is invisible on white and glaring on dark.
Replacing this with another hand-drawn mark is a regression, not a restyle.

The key that produces the file works by flooding the silhouette, filling
everything outside a core at least six pixels inside it with the nearest core
colour, and taking alpha from unmixing against that colour. Both shortcuts fail
visibly: a blunt erode grows the eyes into black crescents, and a colour
threshold for the core cuts through the head's own shading and leaves flat
patches.

The Settings rail's own icon is supplied artwork rather than a drawing of this
repository's, and it ships as a file: `lib/assets/android-head.svg`, published
by the `"./assets/*": "./lib/assets/*"` export in `package.json`. A client
bundle cannot read its own package, so `AndroidIcon` references the file through
`require.asset("plugins/<package>/assets/android-head.svg")` — the argument is
the served path with its `plugins/` prefix, not a bare package path — and the
Host resolves that path against this package's own manifest and serves the
bytes at `/plugins/<package>/assets/<path>`. The file, the export and the
reference are therefore pinned together by `test/manifest.test.js`: a missing
export or a misspelled file answers 404 and leaves the rail item blank.

The artwork is a bold-outline Android head: one path whose second subpath knocks
the face out and whose two dot eyes are filled back in. The rail paints the icon
in the nav item's own colour, so the file is used as a CSS mask over
`currentColor` rather than as an `<img>` — an image freezes the file's own ink
and vanishes in whichever theme it does not match. A mask takes whatever colour
the item resolves, which is also why the active state needs no second artwork.

Two consequences: the file must stay an alpha silhouette — the supplied white
background tile is gone, because an opaque backdrop would mask the whole box —
and its `viewBox` stays `0 0 1024 1024`, where the artwork is centred and
renders 13.7 px of the 16 px slot, the fill the shell's own icons use.

`dsh-app-boot` resolves `package.json.icon` to a regular file inside the package
directory, admits SVG, PNG, JPEG and WebP only, caps it at 256 KiB, and inlines
the bytes as a base64 data URL — so the icon ships in the tarball, unlike the
gallery. `test/manifest.test.js` pins the PNG signature, the square frame, the
128 px floor and that cap, then decodes the sprite (`test/helpers/decode-png.mjs`,
built on `node:zlib`) to confirm the corners are transparent, that no pixel above
5% coverage is as pale as the keyed-out tile, and that the only two dark marks
are the eyes, round and equal. A shrunken, re-encoded, naively keyed or
crescent-painted icon fails the suite instead of shipping.

## The type checker is a gate, not a compiler

The repository carries `tsconfig.json` for the host half and
`tsconfig.client.json` for the browser half, both `checkJs: true` with
`noEmit: true`, plus `types/client-globals.d.ts`, which declares the two things
the browser half runs against and the host half never sees:
`window.__ModuleLoader__` and the shell's run-time `require`.

The plugin ships what it writes. There is no transpiler, no bundler and no
build step, so `lib/` is the source that runs and the type checker emits
nothing — **TypeScript is a gate here, not a compiler**: it type-checks the
same files that execute and writes no output.

The two halves are checked apart, and the reason is the realm rather than the
syntax. The host half runs on Node, so it is checked with `types: ["node"]`.
The browser half has no Node globals at all, and its `require` is resolved by
the shell's module table at run time rather than from disk, so it is checked
with `lib: ["ES2023", "DOM"]` and `types: []` — the modules it pulls in are
declared in `types/client-globals.d.ts` instead of imported. Its `module` is
`Node16` because the package is `"type": "module"`.

`skipLibCheck` is on because the peer packages' declarations reference their own
transitive devDependencies (`mdast`, `@deepseek-ai/dsh-util-code-language`),
which this repository does not install; checking them is not this repository's
business. The strictness flags are `strict` plus `noUncheckedIndexedAccess`,
`exactOptionalPropertyTypes`, `noFallthroughCasesInSwitch` and
`noImplicitOverride`.

The toolchain that makes this possible is a devDependency, not a runtime
dependency: `typescript@6.0.3`, `@types/node@24.19.5`, `@types/react@~19.3.0`
and `@types/react-dom@~19.3.0`, with `react` and `react-dom` at `^19.3.1`, give
the checker and render tests real declarations and runtime. The three
`@deepseek-ai/*` peers and `@deepseek-ai/dsh-client-ui-primitives@0.3.0-rc.1` are
pinned to the floor versions; the primitives package is pinned exact because
its `latest` dist-tag still points at a stale `0.0.1-rc.1` release whose types
do not match the runtime API.

## Testing

`pnpm run check` is the definition of done: the unit and render suites, then the
consistency gate, then the mount, then the type gate. `pnpm test` alone is not
enough — it cannot see the host↔client drift the gate exists for, and it cannot
see a type error at all. The suite is 453 tests: 438 pass, 0 fail, and 15 are
skipped on a Windows host (enumerated below).

| Layer | Command | What it proves |
|---|---|---|
| Unit and parsers | `pnpm test` | Bundle load contract, manifest and patch contract, settings projection (live volatile reads, env fallback, out-of-range fallback), every ported parser (`adb devices`, `emulator -list-avds`, UI Automator XML, `input text` escaping, APK selection, JDK major normalisation), the SDK `adb` fallback search, and the lossless-JSON projection |
| Configuration page render | `pnpm test` (`client-render.test.js`) | The whole form rendered with real React and `react-dom/server`: with the switch off the only registration is `plugins.row.config` keyed by `<package name>#<row id>` and no Settings slot is injected, with it on the bundle also registers `settings.section` and its `settings.section.icon` contribution, the section's id, order, locale and nav label resolve, the icon is the exact component registered into `settings.section.icon` and renders as a masked box over `currentColor` whose mask points at the published package asset, identical in both states, toggling the switch back off disposes both, the `summary` view renders one sentence and no card or control, every group, field and dictionary key present, controlled inputs holding live values, switch and select state correct, the override badge and reset, both route buttons, no title of its own, and no action bar while nothing is staged |
| Consistency gate | `scripts/check-bundle.mjs` | Bundle id equals the package name, namespace equals the patch row id, exactly three slot registrations exist and each takes its slot name from `PLUGIN_SURFACE` or `SETTINGS_SURFACE` instead of repeating a literal, the row page entry is keyed by `<package name>#<row id>` and carries no id, the Settings section takes its id, order, label thunk and locale from the surface, the icon takes the same id as its section, and `settings.section` / `settings.section.icon` appear nowhere outside `SETTINGS_SURFACE`; the gate then mounts the real `apply` to observe the switch, requiring no Settings registration and no Settings slot injection while it is off, both entries with a label whose key both locale files declare while it is on, and both disposed once it is saved off; the two field tables and the two group tables match key-for-key and in order, every field's kind is one the page actually renders (checked against the `RENDERERS` map's own keys, not just against the exported list), every `suggest` names a list the page provides (and a `discovery` field must carry one, because its dropdown has no other source), `locale/en.json` and `locale/zh.json` declare the same keys, **every key the page can look up exists in both files** (the fixed chrome, every group heading and hint, every field label and hint, every placeholder, every declared option label), the host's field table projects exactly what the locale files declare, every declared option label sits under the exact `field.<key>.option.<optionKey(value)>` key the page looks up, **the bundle carries no copy of its own** (no `{zh: …, en: …}` literal and no CJK string literal), both routes and the locale global agree on both sides, and the bundle is still a classic script |
| Route integration | `test/routes-integration.test.js` | The two configuration routes mounted on a **real** Cordis `Context`: each handler invoked and its `Response` read, the dictionaries published on `webserver/index-inject` and withdrawn on dispose, all 18 fields arriving as live volatile references, a saved setting visible to the very next call, a handler error answered as a `500` body rather than a crash, an absent optional service tolerated, and disposal removing every route |
| Real host mount | `scripts/verify-mount.mjs` | Mounted on a **real** Cordis `Context` with the **real** `ToolRuntime`: 23 tools registered, **all 23 dispatched through the registry**, every argument schema enforced by the registry, every declared result schema validated for shape (device-backed tools fail before a value exists), malformed arguments refused, unknown names unresolved, 18 volatile fields, full unregistration on dispose |
| Type gate | `tsc -p tsconfig.json --noEmit` and `tsc -p tsconfig.client.json --noEmit` | The host half's contracts against the real `@deepseek-ai/*` declarations, and the browser half's contracts against the real `react` and the real `dsh-client-ui-primitives` declarations — the two halves checked apart, because they run in different realms |

The type gate is a command of its own: `pnpm run typecheck` runs the two
`tsc --noEmit` invocations in sequence, and `pnpm run check` chains it in after
the mount, so a type error fails the definition of done too.

`pnpm run smoke` and `pnpm run smoke:emulator` are the real-machine layer and
never run under `pnpm test`: only a machine with an SDK, an emulator and Gradle
can prove discovery, boot and teardown, screenshots, logcat, UI automation and a
real `android_create_app` → build → install → launch cycle.

### A fake tool is described once and rendered per platform

Every test that drives a provider puts a fake `adb`, `emulator`, `avdmanager` or
Gradle wrapper on `PATH`. Those fakes are **not** written as `.sh` scripts: a
Windows machine cannot run one, so a shell-script fake is a test that passes on
macOS and fails or is skipped everywhere else.

`test/helpers/fake-tool.mjs` owns the convention. A fake is a **list of steps**
— record the argv, print a line, branch on an argument or a file, copy, sleep,
exit — and the helper renders it twice: a POSIX shell script on POSIX, and on
Windows a **Node step script behind a `.cmd`/`.bat` launcher**. That launcher is
the name the plugin resolves on `PATH`, and `cmd.exe` is the only thing Windows
can start a script through; it starts the launcher, not the behaviour.

The Node runtime is the same `process.execPath` that runs the test suite,
embedded as an absolute path in the launcher, so a Windows machine needs no
PowerShell installation at all for the tests and no `PATH` lookup for `node`.

Three consequences worth knowing:

- **A fake is always rendered from steps, never as a shell string.** Windows
  carries the behaviour in Node because the project's Windows rule is `pwsh`
  first, `cmd.exe` as the final fallback and never the in-box `powershell.exe`;
  a fake needs no shell, so it uses Node and stays runnable on a stock Windows
  that has never installed PowerShell 7.
- **A test runtime must pin `sdkPath`.** The plugin discovers the Android SDK on
  its own, including by scanning the drive roots, so on a machine that *has* an
  SDK installed the plugin would find the real `adb` instead of the fake. Point
  `sdkPath` at a directory that holds no tools: the configured root is
  authoritative, nothing is found in it, and resolution falls back to `PATH`,
  which is where the fakes live. Every fake-tool runtime in the suite does this.
- **A test runtime must also pin the AVD home.** `listAvds` reads the AVD
  directory as well as `emulator -list-avds`, so a runtime that leaves
  `ANDROID_AVD_HOME` (and with it `HOME`/`USERPROFILE`) at the developer's own
  would list that machine's AVDs in every suite that starts an emulator. Point
  it at the throwaway tree, as the fake-tool runtimes do.

Fifteen of them are skipped on a Windows host, and each skip carries its reason
next to it. Thirteen are the ones whose contract **is** POSIX or macOS-specific:
the SIGTERM trap-and-escalate cases (the capture that ignores SIGTERM, the child
that ignores it, and `runBytes()`), a child killed by a signal (Windows has no
signal deaths), a grandchild holding a pipe open, a timed-out command's process
group, a timed-out emulator start's wrapper grandchild, a non-batch tool spawned
directly, directory symlink fixtures (which need `SeCreateSymbolicLinkPrivilege`),
a POSIX-chmod unreadable-APK fixture, and the Homebrew JDK symlink case that
only runs on macOS. Two more are environmental: the seed-table check, which
skips when no installed DSH web frontend can be located on the platform
(`DSH_WEB_FRONTEND` points it at one the default search cannot see); and the
UI-backend case, which expects no `adb` to be reachable and skips itself on a
machine that has a real SDK, because the host resolves one inside an installed
SDK. `run()` now uses
`taskkill /T /F /PID` on a Windows timeout, so the wedged-dump case runs on
Windows too and its grandchild no longer holds the runner's pipe open.

Two limits are accepted rather than worked around:

- The configuration routes are mounted in a real profile, but their HTTP responses
  cannot be exercised outside the GUI: the desktop app authenticates every
  request, so a bare `curl` answers `403 forbidden` before the handler runs.
  `test/routes-integration.test.js` therefore invokes the handlers directly on a
  real Cordis context, and the page's spacing, dark theme and narrow-width
  wrapping are checked by eye in the GUI — as is the discovery-backed
  default-AVD dropdown, whose option list exists only after the page's own
  inventory request has landed.
- `@deepseek-ai/dsh-client-ui-primitives` is published in many versions, but its
  `latest` dist-tag still points at `0.0.1-rc.1`, whose declarations match
  neither the runtime API nor this plugin: five of the primitives the browser
  half uses — `SettingsFormModel`, `settingsTextField`, `Switch`, `Tag` and
  `Toast` — are missing from it. `0.3.0-rc.1` carries 114 `.d.ts` files and
  covers every one of them, so the repository pins that exact version. The
  render test still uses a faithful double for the primitives while React and
  `react-dom/server` stay real — and that is a choice, not a consequence of a
  missing package: the shipped primitives are a client plugin package (their
  `lib/index.js` is the empty Host `apply`, while `lib/client.js` carries the
  React primitives for the browser), so plain Node cannot import them without
  rebuilding the whole client dependency graph. The double keeps the render
  hermetic.

## Commit conventions

Conventional Commits, English, imperative subject, no trailing period, subject
under 72 characters. Types: `feat`, `fix`, `docs`, `chore`, `build`, `test`.

```
fix: refuse a serial whose emulator has gone away
fix: type a percent sign instead of corrupting it to %25
docs: correct the test count and the settings-page limitation
build: bump the version to 1.0.1
```

The body explains **why**, not what: the failure that motivated the change, the
trade-off taken, what was verified. Wrap at 72 columns — prose paragraphs flush
left, list continuations indented four spaces under their bullet.

One logical change per commit. `build: bump the version to x.y.z` is the release
commit and the tag points at it.

Package versions follow the conventional-commits mapping: **a landed `feat:`
means at least a minor bump**. A branch with two features is `x.(y+1).0`, not
`x.y.(z+1)`, even when the diff is mostly fixes.

## Release and publishing

1. Land the documentation first. The README on the npm page is the copy **inside
   the published tarball**, so a README edit reaches npm only with the next
   publish.
2. Bump `version` in `package.json` and commit it as `build: bump the version to
   x.y.z`. Nothing else rides along.
3. Tag `vX.Y.Z` **lightweight** — `git tag vX.Y.Z`, as `v1.0.0` and `v1.1.0` are;
   not annotated — then push `main` and the tag to **both** remotes. A mirror
   left holding the old tip will push it back.

   ```bash
   git push origin main && git push origin vX.Y.Z
   git push gitea  main && git push gitea  vX.Y.Z
   ```

4. Publish from the tagged commit. Both flags are required: the user-level
   `.npmrc` points `registry` at a read-only mirror, and a scoped package stays
   private without public access.

   ```bash
   npm publish --registry https://registry.npmjs.org --access public
   ```

   On a 2FA account npm adds a browser approval step and may stage a temporary
   `0.0.0-stage` version first; that placeholder is expected.
5. Verify the release rather than assuming it: `gitHead` must equal the tag
   commit, and the published tarball's shasum must equal what the local pack
   printed.

   ```bash
   npm view @zhz8888/dsh-android-emulator-helper@X.Y.Z gitHead --registry https://registry.npmjs.org
   git rev-parse vX.Y.Z^{commit}
   ```

   `npm pack` and `pnpm pack` both work here and print the same file list —
   41 entries, and neither `assets/` nor `screenshots.json` among them.
6. Write the GitHub Release for the tag: **Chinese first, then English**, the
   halves separated by `---` and each opening with its own `##` headline. Both
   halves carry the same sections — a one-line summary, what the version
   contains, what changed since the previous version, install, verification (the
   checks actually run, with their results), and the release artifact (npm
   version, tarball file count and size, sha256, and the `gitHead` ↔ tag match).

**After an upgrade the host must be restarted.** The package is mounted as a
`link:` symlink, so no `lib/` change takes effect until DSH restarts. Say so in
the release notes: a user who upgrades and keeps the old process sees the old
behaviour and will report the bugs this version fixed.

## Do not

- Add a runtime dependency. The harness provides the `@deepseek-ai/*` peers, and
  a second copy of one is a bug; they stay in `peerDependencies`.
- Move a devDependency into `dependencies`, or move a peer out of
  `peerDependencies` into `devDependencies`. The three `@deepseek-ai/*` peers
  are also listed in `devDependencies` at their exact floor versions so the
  local gates run against the declared minimum; they stay in `peerDependencies`
  and ship as peers. `typescript`, `@types/node`, `@types/react`,
  `@types/react-dom`, `react`, `react-dom` and
  `@deepseek-ai/dsh-client-ui-primitives` are installed so the type checker and
  render tests can see real declarations and runtime; none of them is a runtime
  dependency. `@deepseek-ai/dsh-client-ui-primitives` is **not** a plugin peer
  either — the browser half gets it from the client module table — so it does
  not belong in `peerDependencies`, and it stays pinned to the exact version
  `0.3.0-rc.1` because its `latest` tag still points at a stale release.
- Put an upper bound on a `@deepseek-ai/*` range, or declare the DSH requirement
  in fewer than all three places.
- Let a settings field, group, label or hint exist on one side of the plugin
  only, or change the namespace without changing all four places (manifest,
  patch row, host, client).
- Commit run artifacts: `.tmp-*/` scratch trees, screenshots, build logs,
  `.gradle/`, `*.tgz`, coverage. `assets/` and `screenshots.json` are the one
  curated exception, and only the four files the gallery names.
- Register a Settings entry that is not gated by the `showInSettings` switch.
  The unconditional registration is the Plugins page's `plugins.row.config`;
  a `settings.section` entry and its `settings.section.icon` may exist only
  while that saved switch is on, so a profile that never enables it keeps
  exactly one configuration page, and both Settings registrations take their
  slot names and their shared id from `SETTINGS_SURFACE`.
- Describe behaviour in the READMEs that the source does not implement.
- Replace the direct `spawn` with DSH's subprocess seam. `gradlew`, `adb` and
  `emulator` behaving byte-for-byte as they did in the original is the reason the
  port is usable, and `adb exec-out` needs no binary-stream adapter; the accepted
  cost is no managed process ranges, env scrubbing, output spill or teardown
  termination, which is why every call carries its own timeout and `SIGTERM`.
- Let a generated project depend on hand edits to build. `android_create_app`
  must emit a project that compiles as-is; `lib/providers/project-template.js`
  pins the JVM target and the configured `buildToolsVersion` for exactly that
  reason. `lib/providers/project.js` also copies the bundled Gradle 8.11.1
  wrapper from `lib/templates/gradle-wrapper/` (scripts, jar, properties and
  Gradle's Apache-2.0 LICENSE/NOTICE) into every project it writes, so
  "as-is" needs no global Gradle either: the first build may download the
  Gradle distribution if it is not cached. The wrapper files are third-party
  source and must be copied verbatim with their licence files; keep the
  generated-project docs in both READMEs in sync with this.
- Weaken a provider's refusal into a clamp. A non-positive `durationMs`, a
  malformed `applicationId` and a URL without a scheme are refused **before the
  device is contacted**, because a clamp would have the device do something the
  caller never asked for — and a malformed id must never start an emulator to
  carry it.
- Track `docs/`. It is not part of the deliverable: nothing in it ships, nothing
  reads it at runtime, and no test loads it.
