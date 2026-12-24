import path from 'node:path'
import { brief, ok, run } from '../util/run.js'
import { abiCompatible, listAvds } from './avd.js'
import { systemImagePackage } from '../settings.js'
import { listDevices } from './device.js'
import { discover } from './project.js'
import { androidAvdHome, androidEnv, checkTool, findTool, installedPackages, isSdkRoot, javaHomeInfo, listJavaHomes, sdkRoot, sdkRoots } from './sdk.js'

/**
 * Environment diagnostics for the host and the settings page. Ported from the
 * ZCode plugin's `providers/preflight.ts`; also reports saved defaults and
 * {@link inventory} returns discoveries as form-ready options/lists.
 *
 * @module @zhz8888/dsh-android-emulator-helper/providers/preflight
 */

/**
 * The per-call runtime the providers read.
 *
 * @typedef {import('../runtime.js').Runtime} Runtime
 */

/**
 * One device the plugin can see.
 *
 * @typedef {import('./device.js').DeviceRecord} DeviceRecord
 */

/**
 * The plugin's live settings.
 *
 * @typedef {import('../settings.js').AndroidSettings} AndroidSettings
 */

/**
 * One probe's outcome. `ok` discriminates the union so callers can read
 * `value` vs `error`; keeping it literal preserves the type narrowing.
 *
 * @template T
 * @typedef {{ok: true, value: T[]} | {ok: false, value: T[], error: string}} Probe
 */

/**
 * One preflight check.
 *
 * @typedef {object} PreflightCheck
 * @property {string} name - the check's name, as the report shows it.
 * @property {boolean} ok - whether the check passed.
 * @property {string} detail - what the check found.
 * @property {string} fix - what to do about it.
 */

/** Name of the ADB device check, exempted from the overall verdict when a device can still be started. */
const ADB_DEVICES_CHECK = 'ADB devices'

/** Where the user edits these values — the plugin's Plugins-panel page (also its Settings section when enabled); pinned by tests/providers.test.js. */
export const PAGE_LOCATION = 'the Android Emulator Helper page in the Plugins panel'

/** Emulator-only checks a ready physical device makes optional — a plugged-in phone is a working setup without an AVD. */
const READY_TARGET_OPTIONAL_CHECKS = new Set(['emulator', 'avdmanager', 'Android Virtual Devices', 'Emulator acceleration'])

/**
 * Command-line tools the diagnostic probes. Each is a tuple so the tool name
 * keeps its `ToolName` type (a plain array widens it beyond the SDK resolver).
 *
 * @type {Array<[import('./sdk.js').ToolName, string[]]>}
 */
const TOOL_PROBES = [
  ['adb', ['version']],
  ['emulator', ['-version']],
  ['sdkmanager', ['--version']],
  ['avdmanager', ['list', 'avd']],
]

/**
 * Whether a missing ready device is recoverable. `ensureDevice` can start an
 * emulator — but not with `autoStartEmulator` off, no emulator binary, no AVD,
 * or a failed acceleration check.
 *
 * @param {Array<{name: string, ok: boolean}>} checks - the preflight checks.
 * @param {{autoStartEmulator?: boolean}} input - the live setting backing the recovery.
 * @returns {boolean} true when the plugin can still produce a target on its own.
 */
function canStartTarget(checks, input) {
  if (input.autoStartEmulator === false) return false
  const failed = new Set(checks.filter((item) => !item.ok).map((item) => item.name))
  // A failed acceleration check means the emulator the recovery would start
  // cannot boot, so it must not be exempted the way a missing ready device is.
  return (
    !failed.has('emulator') &&
    !failed.has('Android Virtual Devices') &&
    !failed.has('Emulator acceleration')
  )
}

/**
 * Reduce the checks to one verdict.
 *
 * @param {Array<{name: string, ok: boolean}>} checks - the preflight checks.
 * @param {{hasReadyTarget: boolean, autoStartEmulator?: boolean}} input - whether any device is ready, and whether one could still be started.
 * @returns {boolean} true when the environment can run the workflow.
 */
export function preflightOk(checks, input) {
  const deviceOptional = input.hasReadyTarget || canStartTarget(checks, input)
  return checks.every(
    (item) =>
      item.ok ||
      (deviceOptional && (item.name === ADB_DEVICES_CHECK || READY_TARGET_OPTIONAL_CHECKS.has(item.name))),
  )
}

/**
 * Run the full diagnostic.
 *
 * @param {Runtime} rt - the call runtime.
 * @returns {Promise<{ok: boolean, backend: string, checks: PreflightCheck[], settings: AndroidSettings}>} the report.
 */
export async function preflight(rt) {
  /** @type {PreflightCheck[]} */
  const checks = []

  checks.push({
    name: 'Host OS',
    ok: process.platform === 'darwin' || process.platform === 'win32',
    detail: `${process.platform} ${process.arch}`,
    fix: 'Run this plugin on macOS or Windows for the desktop Android Emulator workflow.',
  })

  const root = await sdkRoot(rt)
  // A configured sdkPath is authoritative even when it points at the SDK's
  // parent or an unrelated existing directory. Checking only that the path
  // exists reported the root as green while locateTool could find nothing
  // under it. The same layout test the resolver uses decides the check.
  const rootValid = root ? await isSdkRoot(root) : false
  const rootExists = root ? await exists(root) : false
  const searched = await sdkRoots(rt)
  checks.push({
    name: 'Android SDK root',
    ok: rootValid,
    detail:
      root === undefined
        ? `not found (searched ${searched.slice(0, 4).join(', ')} …)`
        : rootValid
          ? root
          : rootExists
            ? `${root} (exists, but is not an Android SDK root: no platform-tools, cmdline-tools, emulator, tools, platforms or build-tools found there)`
            : root,
    fix: `Install Android Studio or set the Android SDK root on ${PAGE_LOCATION} (or ANDROID_HOME).`,
  })

  checks.push({
    name: 'Android plugin defaults',
    ok: true,
    detail: [
      `apiLevel=${rt.settings.apiLevel}`,
      `buildTools=${rt.settings.buildToolsVersion}`,
      `systemImage=${rt.settings.systemImageVariant}/${rt.settings.systemImageAbi || autoAbi()}`,
      `systemImagePackage=${systemImagePackage(rt.settings)}`,
      `jdkMajor=${rt.settings.jdkMajor}`,
      `defaultAvd=${rt.settings.defaultAvd}`,
      `autoStartEmulator=${rt.settings.autoStartEmulator}`,
    ].join('\n'),
    fix: `Edit these on ${PAGE_LOCATION}.`,
  })

  for (const [tool, args] of TOOL_PROBES) {
    const check = await checkTool(rt, tool, args)
    checks.push({
      name: tool,
      ok: check.ok,
      detail: check.path ? `${check.path}\n${check.detail}` : check.detail,
      fix: `Install Android SDK ${tool} support with Android Studio SDK Manager or the command-line tools.`,
    })
  }

  const env = await androidEnv(rt)
  const javaInfo = await javaHomeInfo(rt)
  const home = javaInfo.home
  const javaCmd = home ? path.join(home, 'bin', process.platform === 'win32' ? 'java.exe' : 'java') : 'java'
  const java = await run([javaCmd, '-version'], { timeout: 10_000, env })
  checks.push({
    name: 'Java',
    ok: home !== undefined && ok(java),
    // The configured major is a preference: a machine that has no JDK of
    // exactly that major still builds with the nearest one it has. The
    // difference is stated here rather than left for the user to find out
    // from a build failure. A `java` on PATH that runs but belongs to a JRE or
    // a JDK older than 17 is not an acceptable build runtime: javaHome already
    // refuses to resolve one, so the check stays red and says why.
    detail: home
      ? [
          home,
          javaInfo.exact ? undefined : `JDK ${javaInfo.requested} requested, ${javaInfo.major} in use`,
          brief(java, 1000) || 'available',
        ]
          .filter((item) => item !== undefined)
          .join('\n')
      : ok(java)
        ? `${brief(java, 1000)}\nNo JDK 17 or newer with javac was found; the Java runtime on PATH is not a supported build JDK.`
        : brief(java, 1000) || 'not found',
    fix: 'Install a JDK 17 or newer (with javac) compatible with the Android Gradle Plugin, or point the JDK major version setting at an installed one.',
  })

  const project = await discover(rt, rt.cwd).catch(() => undefined)
  const gradle = await findTool(rt, 'gradle')
  checks.push({
    name: 'Gradle',
    ok: Boolean(project?.hasWrapper || gradle),
    detail: project?.hasWrapper ? 'Gradle wrapper found' : gradle ? `gradle at ${gradle}` : 'not found',
    fix: 'Install Gradle or generate a Gradle wrapper in the Android project root.',
  })

  const emulator = await findTool(rt, 'emulator')
  if (process.platform === 'win32' && emulator) {
    // The first run on a cold Windows host initialises the emulator driver,
    // which takes longer than the probe's usual budget. A timeout here would
    // be reported as a failed acceleration check and would fail the whole
    // diagnostic for a machine whose emulator would in fact boot.
    const accel = await run([emulator, '-accel-check'], { timeout: 60_000, env })
    checks.push({
      name: 'Emulator acceleration',
      ok: ok(accel),
      detail: brief(accel, 1000) || 'available',
      fix: 'Enable CPU virtualization/WHPX or finish the Android Emulator driver setup in Android Studio Device Manager.',
    })
  }

  /** @type {Array<{name: string, abi?: string}> | Error} */
  const avds = await listAvds(rt).catch((err) => err)
  const incompatible = Array.isArray(avds) ? avds.filter((item) => !abiCompatible(item.abi)) : []
  checks.push({
    name: 'Android Virtual Devices',
    ok: Array.isArray(avds) && avds.length > 0 && incompatible.length < avds.length,
    detail: Array.isArray(avds)
      ? `${avds.length} AVD(s): ${avds.map((item) => item.name).join(', ')}${incompatible.length > 0 ? `; incompatible with this ${process.arch} host: ${incompatible.map((item) => `${item.name} (${item.abi ?? 'unknown ABI'})`).join(', ')}` : ''}`
      : String(avds),
    fix: 'Create an emulator in Android Studio Device Manager or call android_create_avd only when no ready device is available. Choose a system image whose ABI matches this host.',
  })

  /** @type {DeviceRecord[] | Error} */
  const devices = await listDevices(rt).catch((err) => err)
  const hasReadyTarget = readyDevices(devices).length > 0
  checks.push({
    name: ADB_DEVICES_CHECK,
    ok: hasReadyTarget,
    detail: Array.isArray(devices)
      ? `${devices.length} device(s): ${devices.map((item) => `${item.serial}:${item.state}`).join(', ')}`
      : String(devices),
    fix: 'Start an Android Emulator or connect a device with USB debugging enabled.',
  })

  return {
    ok: preflightOk(checks, { hasReadyTarget, autoStartEmulator: rt.settings.autoStartEmulator !== false }),
    backend: 'sdk',
    settings: rt.settings,
    checks,
  }
}

/**
 * Everything the settings page can offer as a choice, discovered on demand.
 * Probes are failure-tolerant (empty lists + a note, never a blank page).
 * `avds` unions the AVD directory with the emulator's list; `avdHome` reports
 * where it came from and `avdsError` only the reason the union is empty.
 *
 * @param {Runtime} rt - the call runtime.
 * @returns {Promise<object>} the inventory.
 */
export async function inventory(rt) {
  const root = await sdkRoot(rt)
  const [avds, devices, javaHomes, installed] = await Promise.all([
    settle(listAvds(rt)),
    settle(listDevices(rt)),
    listJavaHomes(rt),
    installedPackages(rt),
  ])

  return {
    host: { platform: process.platform, arch: process.arch },
    detectedSdkRoot: root ?? null,
    sdkRootExists: root ? await exists(root) : false,
    searchedSdkRoots: await sdkRoots(rt),
    avds: avds.value.map((item) => item.name),
    avdDetails: avds.value.map((item) => ({ name: item.name, abi: item.abi ?? null, compatible: abiCompatible(item.abi) })),
    avdsError: avds.ok ? undefined : avds.error,
    avdHome: await androidAvdHome(rt),
    devices: devices.value.map((item) => ({
      serial: item.serial,
      state: item.state,
      kind: item.kind,
      model: item.model,
    })),
    devicesError: devices.ok ? undefined : devices.error,
    javaHomes: javaHomes.filter((item) => item.major),
    systemImages: installed.systemImages,
    platforms: installed.platforms,
    buildTools: installed.buildTools,
    installedError: installed.error,
    current: {
      dataRoot: rt.dataRoot,
      systemImagePackage: systemImagePackage(rt.settings),
      defaultAbi: autoAbi(),
      platformToolsVersion: await adbVersion(rt),
    },
  }
}

/**
 * Run one probe, keeping its failure instead of throwing (a rejection would
 * take the settings page down). Returns list + reason as a `Probe`.
 *
 * @template T
 * @param {Promise<T[]>} promise - the probe.
 * @returns {Promise<Probe<T>>} the probe's outcome.
 */
async function settle(promise) {
  try {
    return { ok: true, value: await promise }
  } catch (error) {
    return { ok: false, value: [], error: message(error) }
  }
}

/**
 * `adb version`'s first line, or `undefined`.
 *
 * @param {Runtime} rt - the call runtime.
 * @returns {Promise<string | undefined>} the first line of the version output.
 */
async function adbVersion(rt) {
  const adb = await findTool(rt, 'adb')
  if (!adb) return undefined
  const out = await run([adb, 'version'], { timeout: 10_000, env: await androidEnv(rt) })
  return ok(out) ? out.stdout.split(/\r?\n/)[0]?.trim() : undefined
}

/**
 * Default ABI for this host when the setting is empty.
 *
 * @returns {string} the ABI.
 */
function autoAbi() {
  return process.arch === 'arm64' ? 'arm64-v8a' : 'x86_64'
}

/**
 * Devices in the `device` state.
 *
 * @param {DeviceRecord[] | Error} value - the probe's outcome.
 * @returns {DeviceRecord[]} the ready devices.
 */
function readyDevices(value) {
  return Array.isArray(value) ? value.filter((item) => item.state === 'device') : []
}

/**
 * `access` as a boolean.
 *
 * @param {string} file - the path to probe.
 * @returns {Promise<boolean>} whether the path is reachable.
 */
async function exists(file) {
  const { access } = await import('node:fs/promises')
  return access(file)
    .then(() => true)
    .catch(() => false)
}

/**
 * Error message of an arbitrary thrown value.
 *
 * @param {unknown} error - the thrown value.
 * @returns {string} its message.
 */
function message(error) {
  return error instanceof Error ? error.message : String(error)
}
