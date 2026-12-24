import { stat } from 'node:fs/promises'
import { insideForWrite } from '../util/path.js'
import { brief, ok, run } from '../util/run.js'
import { ensureDevice } from './avd.js'
import { adbShell } from './device.js'
import { androidEnv, requireTool } from './sdk.js'

/**
 * App-level device operations: install, launch, force-stop and open a URL.
 * Ported from the ZCode plugin's `providers/app.ts`; the application-id and URL
 * validators reject values before quoting, since both reach `adb shell` as
 * command words.
 *
 * @module @zhz8888/dsh-android-emulator-helper/providers/app
 */

/**
 * The runtime the app provider reads.
 *
 * @typedef {import('../runtime.js').Runtime} Runtime
 */

/**
 * One device or emulator, as `adb devices -l` reports it.
 *
 * @typedef {import('./device.js').DeviceRecord} DeviceRecord
 */

/** Dotted Java application ids, as `adb shell am` accepts them. */
const PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/

/**
 * Install an APK, replacing any installed copy.
 *
 * @param {Runtime} rt - the call runtime.
 * @param {{apkPath: string, serial?: string, avd?: string, timeoutMs?: number}} input - the tool arguments.
 * @returns {Promise<object>} the install report.
 */
export async function install(rt, input) {
  // The APK path is checked before the device is resolved: a path that is not
  // inside the workspace must be refused before an emulator is started to
  // install from it.
  // insideForWrite follows every component, including a dangling link: a
  // lexical inside() check let an APK path that was a symlink to a file outside
  // the workspace be read by adb. The target must also be an existing regular
  // file, so a missing path or a directory fails before a device is contacted.
  const apk = await insideForWrite(rt.cwd, input.apkPath)
  const info = await stat(apk).catch(() => undefined)
  if (info === undefined || !info.isFile()) {
    throw new Error(`APK not found or not a regular file: ${input.apkPath}`)
  }
  const device = await ensureDevice(rt, input)
  const adb = await requireTool(rt, 'adb')
  const out = await run([adb, '-s', device.serial, 'install', '-r', apk], {
    timeout: input.timeoutMs ?? 120_000,
    env: await androidEnv(rt),
  })
  if (!ok(out)) throw new Error(brief(out))
  return { installed: true, serial: device.serial, apkPath: input.apkPath, output: brief(out) }
}

/**
 * Resolve the launchable Activity of an installed package from the device.
 *
 * @param {Runtime} rt - the call runtime.
 * @param {string} serial - the target serial.
 * @param {string} app - the validated application id.
 * @param {number} timeoutMs - the command deadline.
 * @returns {Promise<string | undefined>} the component printed by resolve-activity.
 */
async function resolveLauncherActivity(rt, serial, app, timeoutMs) {
  try {
    const out = await adbShell(rt, serial, ['cmd', 'package', 'resolve-activity', '--brief', app], timeoutMs)
    return parseResolvedActivity(out.stdout, app)
  } catch {
    return undefined
  }
}

/**
 * Pick the component line out of `cmd package resolve-activity --brief` output.
 *
 * @param {string} output - the command's stdout.
 * @param {string} app - the application id the line must belong to.
 * @returns {string | undefined} components such as com.example.app/.MainActivity.
 */
export function parseResolvedActivity(output, app) {
  const escaped = app.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp('^' + escaped + '/[\\w.$]+$')
  const lines = String(output ?? '').split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0)
  for (const line of lines.reverse()) {
    if (pattern.test(line)) return line
  }
  return undefined
}

/**
 * Normalize a package/activity component to the full class spelling.
 *
 * @param {string} component - a value like pkg/.Main or pkg/pkg.Main.
 * @returns {string} the expanded pkg/full.class form.
 */
function componentKey(component) {
  const slash = component.indexOf('/')
  if (slash < 0) return component
  const pkg = component.slice(0, slash)
  const activity = component.slice(slash + 1)
  return pkg + '/' + (activity.startsWith('.') ? pkg + activity : activity)
}

/**
 * Pull the resumed Activity components out of a dumpsys activity transcript.
 *
 * @param {string} output - the dumpsys stdout.
 * @returns {string[]} normalized pkg/full.class components, one per resumed record.
 */
export function resumedComponents(output) {
  const found = new Set()
  for (const line of String(output ?? '').split(/\r?\n/)) {
    if (!/(?:topResumedActivity|mResumedActivity|ResumedActivity)\s*[=:]/.test(line)) continue
    for (const match of line.matchAll(/([A-Za-z_][\w.]*)\/([\w.$]+)/g)) {
      const pkg = match[1] ?? ''
      const activity = match[2] ?? ''
      if (pkg.length > 0 && activity.length > 0) found.add(componentKey(pkg + '/' + activity))
    }
  }
  return [...found]
}

/**
 * Whether a `ps -A` transcript has a live process for the app.
 *
 * @param {string} output - the ps stdout.
 * @param {string} app - the application id.
 * @returns {boolean} true when the process name is the app or an app:remote suffix.
 */
export function processRunning(output, app) {
  for (const line of String(output ?? '').split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/)
    const name = fields[fields.length - 1] ?? ''
    if (name === app || name.startsWith(app + ':')) return true
  }
  return false
}

/**
 * Check that the app process exists after launch, tolerating old devices.
 *
 * @param {Runtime} rt - the call runtime.
 * @param {string} serial - the target serial.
 * @param {string} app - the application id.
 * @param {number} timeoutMs - per-command deadline.
 * @returns {Promise<{alive: boolean | undefined, source: string}>} the outcome.
 */
async function processStatus(rt, serial, app, timeoutMs) {
  try {
    const out = await adbShell(rt, serial, ['ps', '-A'], timeoutMs)
    if (processRunning(out.stdout, app)) return { alive: true, source: 'ps -A' }
    // Older toolbox ps truncates NAME to 15 characters, so a long application
    // id never matches even while the process is alive. Confirm a negative with
    // pidof before reporting the app dead.
    try {
      const pids = await adbShell(rt, serial, ['pidof', app], timeoutMs)
      if (pids.stdout.trim().length > 0) return { alive: true, source: 'pidof' }
    } catch {
      // pidof may be absent on old images; the ps answer stands.
    }
    return { alive: false, source: 'ps -A' }
  } catch {
    // Very old toolbox images do not know ps -A; pidof is the fallback there.
    try {
      const out = await adbShell(rt, serial, ['pidof', app], timeoutMs)
      return { alive: out.stdout.trim().length > 0, source: 'pidof' }
    } catch {
      return { alive: undefined, source: 'unavailable' }
    }
  }
}

/**
 * Verify an am-start/foreground state and the app process after launch.
 *
 * @param {Runtime} rt - the call runtime.
 * @param {string} serial - the target serial.
 * @param {string} app - the application id.
 * @param {string | undefined} component - the component passed to am start, when known.
 * @param {'am-start' | 'monkey'} method - how the launch was requested.
 * @param {import('../util/run.js').RunResult} out - the launch command result.
 * @param {number} timeoutMs - per-command deadline.
 * @returns {Promise<{launchVerification: string, warning?: string, processAlive?: boolean, component?: string}>} the verification fields.
 */
async function verifyLaunch(rt, serial, app, component, method, out, timeoutMs) {
  const text = [out.stdout, out.stderr].filter((part) => typeof part === 'string' && part.length > 0).join('\n')
  /** @type {string[]} */
  const warnings = []
  let launchVerification = 'unverified'
  let observedComponent = component
  if (method === 'am-start') {
    if (/^\s*(?:Error|Exception)\b/m.test(text)) throw new Error('Android launch failed: ' + text.trim())
    if (/^Status:\s*ok\b/m.test(text)) {
      launchVerification = 'ok'
    } else {
      /** @type {string[]} */
      let resumed = []
      try {
        const ds = await adbShell(rt, serial, ['dumpsys', 'activity', 'activities'], timeoutMs)
        resumed = resumedComponents(ds.stdout)
      } catch {
        resumed = []
      }
      const expected = component === undefined ? undefined : componentKey(component)
      if (expected !== undefined && resumed.includes(expected)) {
        launchVerification = 'foreground-confirmed'
        warnings.push(/^Status:\s*timeout\b/m.test(text) ? 'am start -W timed out, but the expected Activity is resumed.' : 'am start printed no Status line; foreground confirmed by dumpsys.')
      } else if (/^Status:\s*timeout\b/m.test(text)) {
        throw new Error('Android launch timed out for ' + (component ?? app) + '; the expected Activity is not in the resumed list.')
      } else {
        warnings.push('am start printed no Status line and the foreground Activity could not be confirmed.')
      }
    }
  } else {
    try {
      const ds = await adbShell(rt, serial, ['dumpsys', 'activity', 'activities'], timeoutMs)
      const hit = resumedComponents(ds.stdout).find((item) => item.startsWith(app + '/'))
      if (hit !== undefined) {
        launchVerification = 'foreground-confirmed'
        observedComponent = observedComponent ?? hit
      } else {
        warnings.push('Foreground Activity could not be confirmed after the monkey launch.')
      }
    } catch {
      warnings.push('Foreground Activity could not be confirmed after the monkey launch.')
    }
  }
  const alive = await processStatus(rt, serial, app, timeoutMs)
  if (alive.alive === false) {
    throw new Error('Android launch failed: the process for ' + app + ' is not running after launch.')
  }
  if (alive.alive === undefined) warnings.push('Process liveness could not be verified.')
  return {
    launchVerification,
    ...(warnings.length > 0 ? { warning: warnings.join(' ') } : {}),
    ...(alive.alive === true ? { processAlive: true } : {}),
    ...(observedComponent === undefined ? {} : { component: observedComponent }),
  }
}

/**
 * Launch an installed app, by explicit activity when one is given.
 *
 * @param {Runtime} rt - the call runtime.
 * @param {{applicationId: string, serial?: string, avd?: string, activity?: string, timeoutMs?: number}} input - the tool arguments.
 * @returns {Promise<object>} the launch report, including what was verified.
 */
export async function launch(rt, input) {
  // The application id is checked before the device is resolved: a malformed
  // id must be refused before an emulator is started to carry it.
  const app = packageName(input.applicationId)
  const device = await ensureDevice(rt, input)
  const timeoutMs = input.timeoutMs ?? 60_000
  let component = input.activity === undefined || input.activity === '' ? undefined : app + '/' + input.activity
  /** @type {'am-start' | 'monkey'} */
  let method = 'am-start'
  if (component === undefined) {
    component = await resolveLauncherActivity(rt, device.serial, app, timeoutMs)
    if (component === undefined) method = 'monkey'
  }
  /** @type {import('../util/run.js').RunResult} */
  let out
  if (method === 'monkey') {
    out = await adbShell(rt, device.serial, ['monkey', '-p', app, '-c', 'android.intent.category.LAUNCHER', '1'], timeoutMs)
  } else {
    if (component === undefined) throw new Error('Android launch could not resolve a component for ' + app + '.')
    const args =
      input.activity === undefined || input.activity === ''
        ? ['am', 'start', '-W', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', '-n', component]
        : ['am', 'start', '-W', '-n', component]
    out = await adbShell(rt, device.serial, args, timeoutMs)
  }
  if (method === 'monkey' && /No activities found|monkey aborted/i.test([out.stdout, out.stderr].join('\n'))) {
    throw new Error('Android launch failed for ' + app + ': ' + brief(out))
  }
  const verification = await verifyLaunch(rt, device.serial, app, component, method, out, timeoutMs)
  return {
    launched: true,
    serial: device.serial,
    applicationId: app,
    output: brief(out),
    ...verification,
  }
}

/**
 * Force-stop an installed app. Checks `pm list packages` for an exact
 * `package:<id>` line first (a prefix match would accept a longer id), because
 * `am force-stop` exits 0 even for an absent package.
 *
 * @param {Runtime} rt - the call runtime.
 * @param {{applicationId: string, serial?: string, avd?: string, timeoutMs?: number}} input - the tool arguments.
 * @returns {Promise<object>} the stop report.
 * @throws When the package is not installed on the device.
 */
export async function terminate(rt, input) {
  // The application id is checked before the device is resolved, so a
  // malformed id never starts an emulator.
  const app = packageName(input.applicationId)
  const device = await ensureDevice(rt, input)
  const timeoutMs = input.timeoutMs ?? 30_000
  const installed = await adbShell(rt, device.serial, ['pm', 'list', 'packages', app], timeoutMs)
  if (!isInstalled(installed.stdout, app)) {
    throw new Error(
      `Android application is not installed on ${device.serial}: ${app}. ` +
        'Install it with android_install_app before terminating it.',
    )
  }
  await adbShell(rt, device.serial, ['am', 'force-stop', app], timeoutMs)
  return { terminated: true, serial: device.serial, applicationId: app }
}

/**
 * Whether `pm list packages` output names exactly this package.
 *
 * @param {string} value - the command's stdout.
 * @param {string} app - the validated application id.
 * @returns {boolean} true when one output line is `package:<app>`.
 */
function isInstalled(value, app) {
  return String(value ?? '')
    .split(/\r?\n/)
    .some((line) => line.trim() === `package:${app}`)
}

/**
 * Open a URL through the device's default VIEW handler.
 *
 * @param {Runtime} rt - the call runtime.
 * @param {{url: string, serial?: string, avd?: string, timeoutMs?: number}} input - the tool arguments.
 * @returns {Promise<object>} the open report.
 */
export async function openUrl(rt, input) {
  // The URL is checked before the device is resolved: a malformed URL must be
  // refused before an emulator is started to open it.
  const value = url(input.url)
  const device = await ensureDevice(rt, input)
  await adbShell(
    rt,
    device.serial,
    ['am', 'start', '-a', 'android.intent.action.VIEW', '-d', value],
    input.timeoutMs ?? 30_000,
  )
  return { opened: true, serial: device.serial, url: value }
}

/**
 * Validate a dotted Java application id.
 *
 * @param {string} value - the candidate.
 * @returns {string} the validated id.
 * @throws When the value is not a valid application id.
 */
export function packageName(value) {
  if (typeof value !== 'string' || !PACKAGE.test(value)) {
    throw new Error(`Invalid Android application id: ${value}`)
  }
  return value
}

/**
 * Validate a URL before it reaches `am start -d`.
 *
 * @param {string} value - the candidate.
 * @returns {string} the validated URL.
 * @throws When the value has no scheme or is unreasonable in length.
 */
function url(value) {
  if (typeof value !== 'string') throw new Error(`Invalid URL: ${value}`)
  if (value.length > 2048) throw new Error('URL is too long.')
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) throw new Error(`Invalid URL: ${value}`)
  return value
}
