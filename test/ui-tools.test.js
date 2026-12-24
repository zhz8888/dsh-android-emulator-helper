import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRuntime } from '../lib/runtime.js'
import { blockerHint, startedEmulatorCandidates, startEmulator } from '../lib/providers/avd.js'
import { pickDevice } from '../lib/providers/device.js'
import { findTool } from '../lib/providers/sdk.js'
import { writeFakeTool } from './helpers/fake-tool.mjs'
import {
  KEY_EVENTS,
  describe,
  inputText,
  inputTextSegments,
  keyevent,
  parseUiAutomator,
  resolve,
  status,
  swipe,
  tap,
  typeText,
} from '../lib/providers/ui.js'

/**
 * Pin the pure UI parsers and the exact `adb` shell words each action builds: a
 * result-only assertion proves nothing when rounding, quoting and duration are
 * on the way to `adb`. The recorded argv is what is asserted. Three surprises
 * found on a real device are characterized deliberately: no `package` in a
 * flattened node, `swipe` not reporting its duration, and a failed dump serving
 * the previous screen.
 */

/**
 * The default `adb devices -l` transcript: one emulator at `emulator-5554`, the
 * serial the UI providers are given and `pickDevice` requires to be present.
 */
/**
 * Throwaway trees created by `fakeAdb()` and `adbLessRuntime()`.
 *
 * Every harness used to leave three `mkdtemp` directories behind; the file
 * removes all of them after its tests finish.
 *
 * @type {Set<string>}
 */
const temporaryTrees = new Set()

/** @param {string} dir - a directory created by mkdtemp in this file. */
function trackTree(dir) {
  temporaryTrees.add(dir)
  return dir
}

after(async () => {
  await Promise.all([...temporaryTrees].map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)))
})

const READY_DEVICES = [
  'List of devices attached',
  'emulator-5554          device product:sdk_gphone64_arm64 model:sdk_gphone64_arm64 device:emu64a transport_id:1',
  '',
].join('\n')

/**
 * The exact own-property shape and order of a flattened element; `package`,
 * `scrollable`, `checked`, `focused`, `password` and `hint` are present in the
 * XML but dropped, so callers cannot learn the owning app or scrollability.
 */
/**
 * How long a dump claims the device in the singleton emulation — long enough
 * to outlive a concurrent fake's start-up jitter, or the overlap would never be
 * observed.
 */
const DUMP_OVERLAP_WINDOW_S = 1

/**
 * How long a rendezvous dump waits for the other device's dump: long enough to
 * overlap on a loaded machine, short enough that a serialized implementation
 * fails in seconds.
 */
const RENDEZVOUS_TIMEOUT_S = 15

const NODE_RECORD_KEYS = [
  'index',
  'text',
  'contentDescription',
  'resourceId',
  'className',
  'bounds',
  'clickable',
  'enabled',
  'scrollable',
  'checkable',
  'checked',
  'focusable',
  'longClickable',
  'editable',
  'depth',
]

/**
 * Install a fake `adb` that records each invocation as `ARGV [a] [b] …` so the
 * exact device command can be asserted. `screen.xml` is what a successful dump
 * writes, `window.xml` is what `cat` reads, and the provider's dump path is
 * mapped onto those two — the one part not under test. Rendered per platform by
 * `helpers/fake-tool.mjs`.
 *
 * @param {{screen?: string, devices?: string, devicesAfterStart?: string, emulatorSteps?: object[], uiAutomator?: boolean, singletonDump?: boolean, imeList?: string, defaultIme?: string, imeRestoreFails?: boolean}} [options]
 *   - the XML the next dump should publish, the device transcripts, the steps
 *   of a fake `emulator` to install beside `adb`, whether the device
 *   reports a `uiautomator` binary to `android_ui_status` (defaults to yes),
 *   whether the device-side dump behaves as the singleton it is, and whether
 *   restoring the original IME should fail.
 * @returns {Promise<{rt: object, stateDir: string, argv: () => Promise<string[]>, setScreen: (xml: string) => Promise<void>, failDump: (fails: boolean) => Promise<void>, errorDump: (fails: boolean) => Promise<void>, dumpOverlaps: () => Promise<string>, displaceDump: (displaced: boolean) => Promise<void>, dumpReady: () => Promise<string[]>, releaseDumps: () => Promise<void>}>} the harness.
 */
async function fakeAdb(options = {}) {
  const binDir = trackTree(await mkdtemp(path.join(tmpdir(), 'aemh-ui-bin-')))
  const stateDir = trackTree(await mkdtemp(path.join(tmpdir(), 'aemh-ui-state-')))
  const dataDir = trackTree(await mkdtemp(path.join(tmpdir(), 'aemh-ui-data-')))
  const state = (name) => path.join(stateDir, name)
  await writeFile(state('screen.xml'), options.screen ?? '', 'utf8')
  await writeFile(state('ime-list.txt'), options.imeList ?? '', 'utf8')
  await writeFile(state('default-ime.txt'), options.defaultIme ?? '', 'utf8')
  // `android_ui_status` probes the device-side binary, so the answer is a file:
  // a marker means "this device does not ship uiautomator".
  if (options.uiAutomator === false) await writeFile(state('no-uiautomator'), '', 'utf8')
  // `adb devices -l` is served from files so a test can present any device
  // state, and can change it when a start actually happens.
  await writeFile(state('devices.txt'), options.devices ?? READY_DEVICES, 'utf8')
  if (options.devicesAfterStart !== undefined) {
    await writeFile(state('devices-after-start.txt'), options.devicesAfterStart, 'utf8')
  }

  // The serials the fake answers for, taken from both device transcripts.
  const transcriptSerials = (text) =>
    String(text ?? '')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('List of devices'))
      .map((line) => line.split(/\s+/)[0] ?? '')
      .filter((serial) => serial.length > 0)
  const serials = [
    ...new Set([
      ...transcriptSerials(options.devices ?? READY_DEVICES),
      ...transcriptSerials(options.devicesAfterStart),
    ]),
  ]

  // The per-device state of the fake: the screen a device published, the path
  // it published it under, and the claim that models the device-side dump
  // being a singleton. All three are per device, so two devices dumping at the
  // same time cannot overwrite each other's record — the read-back of one of
  // them would then fail as if its dump had written nothing.
  const deviceState = (serial) => ({
    window: state(`window-${serial}.xml`),
    lastDump: state(`last-dump-${serial}.txt`),
    owner: state(`dump-owner-${serial}`),
    ready: state(`dump-ready-${serial}`),
  })
  // The state of a device the fake does not know about.
  const sharedState = {
    window: state('window.xml'),
    lastDump: state('last-dump.txt'),
    owner: state('dump-owner.txt'),
    ready: state('dump-ready-shared'),
  }
  const devices = serials.map((serial) => ({ serial, files: deviceState(serial) }))

  // What a successful dump does: it publishes the screen under a path of its
  // own and names that path.
  const publish = (files) => [
    { copy: [state('screen.xml'), files.window] },
    // Record which path this call published, so a read of any OTHER
    // path fails exactly as it would on a device that never wrote it.
    { write: [files.lastDump, '${DUMP_PATH}'] },
    { out: 'UI hierchary dumped to: ${DUMP_PATH}' },
    { exit: 0 },
  ]

  // The steps of a dump that behaves as the device-side singleton: while one
  // dump runs, a second one on the same device ends it, and the loser sees adb
  // exit 137 with no output at all. The fake models that with one owner file
  // per device — a dump claims the file, and a dump that finds its claim taken
  // over is killed, exactly as the device kills it.
  //
  // Instead of a fixed sleep window (which raced slow CI starts), a dump
  // publishes an explicit ready marker and waits for the test-controlled
  // release file. Tests therefore decide when a claim has been observed and
  // when the dump may finish; there is no wall-clock overlap window.
  const singleton = (files) => [
    { write: [files.owner, '${DUMP_PATH}'] },
    { write: [files.ready, '${DUMP_PATH}'] },
    { waitForFile: state('dump-release'), timeoutMs: 20_000 },
    { ifContentEquals: [files.owner, '${DUMP_PATH}'], then: publish(files) },
    { append: [state('dump-overlaps'), '${DUMP_PATH}'] },
    { exit: 137 },
  ]
  // The rendezvous variant: the dump announces itself and then waits for the
  // other device's announcement, so two dumps on two devices are provably in
  // flight together. A serialized implementation waits out the deadline and
  // the test's own assertion then fails on the command log, which is the
  // failure it is meant to report.
  // Each dump announces itself in a file of its own and then waits for the
  // OTHER device's announcement. Waiting on the shared file it had just
  // appended to made the wait a no-op, so a serialized implementation would
  // have sailed through the rendezvous.
  const rendezvous = (files, serial, otherSerial) => [
    { write: [files.owner, '${DUMP_PATH}'] },
    { append: [state(`dump-started-${serial}`), `${serial}\n`] },
    { waitFor: { file: state(`dump-started-${otherSerial}`), timeout: RENDEZVOUS_TIMEOUT_S } },
    { ifContentEquals: [files.owner, '${DUMP_PATH}'], then: publish(files) },
    { append: [state('dump-overlaps'), '${DUMP_PATH}'] },
    { exit: 137 },
  ]

  // The read-back and the cleanup are per device as well, for the same reason
  // the dump is.
  const catSteps = [
    ...devices.map(({ serial, files }) => ({
      ifArg: [2, serial],
      then: [
        {
          ifContentEquals: [files.lastDump, '${CAT_PATH}'],
          then: [{ cat: files.window }, { exit: 0 }],
        },
        { err: 'cat: ${CAT_PATH}: No such file or directory' },
        { exit: 1 },
      ],
    })),
    // A device the fake does not know about reads the shared state.
    {
      ifContentEquals: [sharedState.lastDump, '${CAT_PATH}'],
      then: [{ cat: sharedState.window }, { exit: 0 }],
    },
    { err: 'cat: ${CAT_PATH}: No such file or directory' },
    { exit: 1 },
  ]
  const rmSteps = [
    ...devices.map(({ serial, files }) => ({ ifArg: [2, serial], then: [{ write: [files.lastDump, ''] }] })),
    { write: [sharedState.lastDump, ''] },
    { exit: 0 },
  ]

  const dumpSteps = [
    // The adb client cannot reach the device: it exits 1 even though the
    // device-side dump never ran. The provider must not blame the screen.
    { ifFile: state('dump-transport'), then: [{ err: 'error: device offline' }, { exit: 1 }] },
    // A real dump prints the success line and exits 0 even when it wrote
    // nothing; that is what makes a failed dump look like an empty screen.
    { ifFile: state('dump-fails'), then: [{ out: 'UI hierchary dumped to: ${DUMP_PATH}' }, { exit: 0 }] },
    // The other real failure mode: the tool prints its diagnosis to
    // stdout and STILL exits 0, so only the output tells the caller.
    { ifFile: state('dump-errors'), then: [{ out: 'ERROR: could not get idle state.' }, { exit: 0 }] },
    // A wedged dump never answers, so the only thing the caller sees
    // is the shell deadline; it is still a failed dump, not a dead adb.
    { ifFile: state('dump-hangs'), then: [{ hang: true }] },
    // A device-side SIGKILL reaches the caller as exit 137 with no
    // timeout involved; it is still a failed dump.
    { ifFile: state('dump-killed'), then: [{ exit: 137 }] },
    // A dump that ANOTHER dump ended, exactly once: the device kills this
    // attempt with the same 137 signature, and the marker consumes itself so
    // the caller's retry finds the device to itself. It is a marker of its own
    // because `dump-killed` has to keep killing every attempt — its test
    // asserts that the call fails.
    {
      ifContentEquals: [state('dump-displaced'), 'once'],
      then: [{ write: [state('dump-displaced'), 'used'] }, { exit: 137 }],
    },
    // One branch per device, so a dump and its read-back stay on that device.
    ...devices.map(({ serial, files }, index) => ({
      ifArg: [2, serial],
      then: options.rendezvous
        ? rendezvous(files, serial, devices[(index + 1) % devices.length]?.serial ?? serial)
        : options.singletonDump
          ? singleton(files)
          : publish(files),
    })),
    // A device the fake does not know about still gets a dump, on the shared
    // state.
    ...(options.singletonDump ? singleton(sharedState) : publish(sharedState)),
  ]

  await writeFakeTool(binDir, 'adb', [
    { record: state('argv.log') },
    {
      ifSub: 'devices',
      then: [
        // The emulator's `started` marker decides which transcript is live.
        {
          ifFile: state('devices-after-start.txt'),
          then: [
            {
              ifFile: state('started'),
              then: [{ cat: state('devices-after-start.txt') }, { exit: 0 }],
            },
          ],
        },
        { cat: state('devices.txt') },
        { exit: 0 },
      ],
    },
    {
      ifSub: 'shell',
      then: [
        {
          ifRest: { pattern: 'getprop sys.boot_completed' },
          then: [{ out: '1' }, { exit: 0 }],
        },
        {
          // A real dump prints the success line and exits 0 even when it wrote
          // nothing; that is what makes a failed dump look like an empty screen.
          ifRest: { pattern: 'uiautomator dump*', capture: 'DUMP_PATH', strip: 'uiautomator dump ' },
          then: dumpSteps,
        },
        {
          // A faithful cat: the file exists only when the dump that named this
          // very path succeeded, on the device that published it.
          ifRest: { pattern: 'cat /sdcard/window.xml', capture: 'CAT_PATH', strip: 'cat ' },
          then: catSteps,
        },
        {
          ifRest: { pattern: 'cat /sdcard/.dsh-ui-*', capture: 'CAT_PATH', strip: 'cat ' },
          then: catSteps,
        },
        {
          // The provider removes its own dump file; a later read of that path
          // must therefore fail. The harness keeps the screen as the last
          // content.
          ifRest: { pattern: 'rm -f /sdcard/.dsh-ui-*' },
          then: rmSteps,
        },
        {
          // `android_ui_status` asks the device for its UI automation binary.
          // The marker file models a device that does not ship one.
          ifRest: { pattern: 'which uiautomator' },
          then: [
            { ifFile: state('no-uiautomator'), then: [{ exit: 1 }] },
            { out: '/system/bin/uiautomator' },
            { exit: 0 },
          ],
        },
        {
          // The POSIX fallback the provider probes when `which` found nothing.
          ifRest: { pattern: 'command -v uiautomator' },
          then: [
            { ifFile: state('no-uiautomator'), then: [{ exit: 1 }] },
            { out: '/system/bin/uiautomator' },
            { exit: 0 },
          ],
        },
        // A stateful IME: switching writes the new current method back, so the
        // provider's restore check reads what it actually switched to.
        ...(options.imeRestoreFails && (options.defaultIme ?? '').trim().length > 0
          ? [
              {
                ifRest: { pattern: `ime set ${(options.defaultIme ?? '').trim()}*` },
                then: [{ err: 'Error: input method not found' }, { exit: 1 }],
              },
            ]
          : []),
        {
          ifRest: { pattern: 'ime set *', capture: 'SET_IME', strip: 'ime set ' },
          then: [{ write: [state('default-ime.txt'), '${SET_IME}'] }, { exit: 0 }],
        },
        { ifRest: { pattern: 'ime list -s' }, then: [{ cat: state('ime-list.txt') }, { exit: 0 }] },
        { ifRest: { pattern: 'settings get secure default_input_method' }, then: [{ cat: state('default-ime.txt') }, { exit: 0 }] },
        { ifRest: { pattern: 'input*' }, then: [{ append: [state('input.log'), '${REST}\n'] }, { exit: 0 }] },
        { exit: 0 },
      ],
    },
    { exit: 0 },
  ])

  if (options.emulatorSteps !== undefined) {
    // The steps need the state directory this harness just made, which is why
    // the option may be a factory rather than a literal list.
    const steps = typeof options.emulatorSteps === 'function' ? options.emulatorSteps(stateDir) : options.emulatorSteps
    await writeFakeTool(binDir, 'emulator', steps)
  }

  const rt = createRuntime({
    config: {
      dataDir: { get: () => dataDir },
      bootTimeoutSeconds: { get: () => 5 },
      // The plugin discovers the Android SDK on its own — including by scanning
      // the drive roots — so a host that has one installed would otherwise run
      // the real `adb` instead of this fake. A configured root is
      // authoritative: point it at a directory that holds no tools, and the
      // plugin falls back to `PATH`, which is where the fake lives.
      sdkPath: { get: () => dataDir },
    },
    exec: undefined,
    logger: { info() {}, warn() {}, error() {} },
    env: {
      ...process.env,
      PATH: [binDir, process.env.PATH].filter(Boolean).join(path.delimiter),
      // `listAvds` reads the AVD directory too, so a developer's own AVDs must
      // not join the list the fake emulator answers.
      ANDROID_AVD_HOME: path.join(dataDir, 'avd'),
    },
  })
  return {
    rt,
    stateDir,
    argv: async () => {
      const text = await readFile(path.join(stateDir, 'argv.log'), 'utf8').catch(() => '')
      return text
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => `ARGV ${line.split('|').slice(0, -1).map((argument) => `[${argument}]`).join(' ')}`)
    },
    setScreen: async (xml) => {
      await writeFile(path.join(stateDir, 'screen.xml'), xml, 'utf8')
    },
    failDump: async (fails) => {
      if (fails) await writeFile(path.join(stateDir, 'dump-fails'), '', 'utf8')
      else await rm(path.join(stateDir, 'dump-fails'), { force: true })
    },
    /** Make `uiautomator dump` print an error to stdout while still exiting 0. */
    errorDump: async (fails) => {
      if (fails) await writeFile(path.join(stateDir, 'dump-errors'), '', 'utf8')
      else await rm(path.join(stateDir, 'dump-errors'), { force: true })
    },
    /** Make `uiautomator dump` fail at the adb transport with device offline. */
    transportDump: async (offline) => {
      if (offline) await writeFile(path.join(stateDir, 'dump-transport'), '', 'utf8')
      else await rm(path.join(stateDir, 'dump-transport'), { force: true })
    },
    /** Make `uiautomator dump` wedge until the shell times out. */
    hangDump: async (hangs) => {
      if (hangs) await writeFile(path.join(stateDir, 'dump-hangs'), '', 'utf8')
      else await rm(path.join(stateDir, 'dump-hangs'), { force: true })
    },
    /** Make `uiautomator dump` die from a signal on the device side. */
    killDump: async (killed) => {
      if (killed) await writeFile(path.join(stateDir, 'dump-killed'), '', 'utf8')
      else await rm(path.join(stateDir, 'dump-killed'), { force: true })
    },
    /**
     * Make the next dump be displaced (and only that one): the device-side dump is a
     * singleton, so a second dump ends the first with adb exit 137. The marker is
     * consumed by the attempt that reads it, so the retry finds the device free.
     */
    displaceDump: async (displaced) => {
      const marker = path.join(stateDir, 'dump-displaced')
      if (displaced) await writeFile(marker, 'once', 'utf8')
      else await rm(marker, { force: true })
    },
    /**
     * The dumps another dump ended, as the singleton emulation recorded them.
     *
     * @returns {Promise<string>} the dump paths that were displaced, or an empty string when none was.
     */
    dumpOverlaps: async () => {
      const text = await readFile(path.join(stateDir, 'dump-overlaps'), 'utf8').catch(() => '')
      return text.trim()
    },
    /** The dump paths whose fake process has claimed its device and is waiting. */
    dumpReady: async () => {
      /** @type {string[]} */
      const ready = []
      for (const { files } of [...devices, { files: sharedState }]) {
        const text = await readFile(files.ready, 'utf8').catch(() => '')
        if (text.trim()) ready.push(text.trim())
      }
      return ready
    },
    /** Release every waiting fake dump. */
    releaseDumps: async () => {
      await writeFile(state('dump-release'), 'go', 'utf8')
    },
  }
}

/**
 * Poll until `probe` returns a truthy value.
 *
 * @template T
 * @param {() => Promise<T|undefined|false>} probe - the condition to observe.
 * @param {number} [timeoutMs] - how long to wait.
 * @returns {Promise<T>} the truthy value.
 */
async function waitFor(probe, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await probe()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('timed out waiting for the fake adb condition')
}

/**
 * A runtime that cannot resolve an `adb` at all: `sdkPath` and `PATH` both point
 * at an empty directory, so the SDK probe and `which`/`where` answer nothing
 * and `android_ui_status` must report the missing tool. The plugin's last-resort
 * SDK scan still finds a real SDK's `adb` on such a machine, which the test
 * checks before asserting.
 *
 * @returns {Promise<object>} the runtime.
 */
async function adbLessRuntime() {
  const empty = trackTree(await mkdtemp(path.join(tmpdir(), 'aemh-ui-noadb-')))
  return createRuntime({
    config: {
      dataDir: { get: () => path.join(empty, 'data') },
      sdkPath: { get: () => empty },
    },
    logger: { info() {}, warn() {}, error() {} },
    env: { PATH: empty },
  })
}

/** Build one UI Automator `<node>` tag from the attributes that matter here. */
function node(attributes) {
  const rendered = Object.entries(attributes)
    .map(([key, value]) => `${key}="${value}"`)
    .join(' ')
  return `<node ${rendered}/>`
}

/** Wrap nodes in the `<hierarchy>` root a real `uiautomator dump` always emits. */
function hierarchy(...nodes) {
  return `<hierarchy rotation="0">${nodes.join('')}</hierarchy>`
}

/** A screen with one matchable node of each queryable kind. */
const SCREEN = [
  '<hierarchy rotation="0">',
  node({ index: '0', text: 'Alpha', class: 'android.widget.TextView', bounds: '[0,0][100,100]', clickable: 'false', enabled: 'true' }),
  node({ index: '1', text: 'alpha target', class: 'android.widget.Button', bounds: '[100,100][300,300]', clickable: 'true', enabled: 'true' }),
  node({ index: '2', text: '', 'content-desc': 'Desc Node', class: 'android.view.View', bounds: '[0,0][10,10]' }),
  node({ index: '3', 'resource-id': 'com.example:id/field', class: 'android.widget.EditText', bounds: '[0,0][20,20]' }),
  node({ index: '4', class: 'android.widget.SeekBar', bounds: '[0,0][30,30]', focusable: 'true' }),
  // The bounds-less node comes first on purpose: `resolve` must skip it.
  node({ index: '5', text: 'NoBounds', class: 'android.view.View' }),
  node({ index: '6', text: 'NoBounds', class: 'android.view.View', bounds: '[50,50][150,150]' }),
  '</hierarchy>',
].join('')

test('UI Automator XML flattens into the documented record shape', () => {
  const elements = parseUiAutomator(SCREEN)
  assert.equal(elements.length, 7)
  // The record is re-indexed by position, not by the XML `index` attribute
  // (every sibling in a real dump repeats index="0").
  assert.deepEqual(
    elements.map((item) => item.index),
    [0, 1, 2, 3, 4, 5, 6],
  )
  assert.deepEqual(Object.keys(elements[0]), NODE_RECORD_KEYS)
  assert.equal(elements[0].text, 'Alpha')
  assert.equal(elements[1].text, 'alpha target')
  assert.equal(elements[2].contentDescription, 'Desc Node')
  assert.equal(elements[3].resourceId, 'com.example:id/field')
  assert.equal(elements[4].className, 'android.widget.SeekBar')
  // An empty XML attribute becomes `undefined`, not ''. The tool result then
  // drops the key entirely (`toLosslessJson`), so callers must tolerate a
  // record without `text`.
  assert.equal(elements[2].text, undefined)
  assert.ok('text' in elements[2], 'the key stays present in the parsed record')
})

test('bounds parse into numbers with the centre precomputed', () => {
  const [element] = parseUiAutomator(node({ text: 'x', bounds: '[10,20][30,40]' }))
  assert.deepEqual(element.bounds, { left: 10, top: 20, right: 30, bottom: 40, centerX: 20, centerY: 30 })
  for (const value of Object.values(element.bounds)) assert.equal(typeof value, 'number')
  const [negative] = parseUiAutomator(node({ text: 'x', bounds: '[-12,-4][30,40]' }))
  assert.deepEqual(negative.bounds, { left: -12, top: -4, right: 30, bottom: 40, centerX: 9, centerY: 18 })
  const [zero] = parseUiAutomator(node({ text: 'x', bounds: '[5,5][5,5]' }))
  assert.equal(zero.bounds.centerX, 5)
  assert.equal(zero.bounds.centerY, 5)
})

test('a node without usable bounds parses but exposes no coordinates', () => {
  const [missing] = parseUiAutomator(node({ text: 'x' }))
  assert.equal(missing.bounds, undefined)
  for (const bounds of ['nonsense', 'prefix [1,2][3,4]', '[1,2][3,4] trailing', '[1,2][3,4][5,6]']) {
    const [malformed] = parseUiAutomator(node({ text: 'x', bounds }))
    assert.equal(malformed.bounds, undefined, bounds)
  }
})

test('clickable and enabled are coerced, and enabled defaults to true', () => {
  const elements = parseUiAutomator(
    [
      node({ text: 'a', bounds: '[0,0][1,1]', clickable: 'true', enabled: 'true' }),
      node({ text: 'b', bounds: '[0,0][1,1]', clickable: 'false', enabled: 'false' }),
      node({ text: 'c', bounds: '[0,0][1,1]' }),
    ].join(''),
  )
  assert.deepEqual(
    elements.map((item) => [item.clickable, item.enabled]),
    [
      [true, true],
      [false, false],
      // A missing attribute must not read as "disabled".
      [false, true],
    ],
  )
})

test('XML entities in text and attributes are decoded', () => {
  const [element] = parseUiAutomator(
    node({ text: 'Hello &amp; welcome &quot;there&quot; &lt;b&gt;', 'content-desc': 'it&apos;s', bounds: '[0,0][2,2]' }),
  )
  assert.equal(element.text, 'Hello & welcome "there" <b>')
  assert.equal(element.contentDescription, "it's")
})

test('numeric character references decode, and &amp; still decodes last', () => {
  // UI Automator's serializer writes a multi-line attribute as `&#10;`, so a
  // decoder that only knew the five named entities handed callers the literal
  // text `line one&#10;line two`.
  const [element] = parseUiAutomator(
    node({
      text: 'line one&#10;line two&#13;done',
      'content-desc': '&#x4E2D;&#x6587; &#38; &#x2603;',
      bounds: '[0,0][2,2]',
    }),
  )
  assert.equal(element.text, 'line one\nline two\rdone')
  assert.equal(element.contentDescription, '中文 & ☃')
  // Decimal and hexadecimal spellings of the same character decode alike.
  const [caseTest] = parseUiAutomator(node({ text: '&#65;&#x41;&#x4e2d;' }))
  assert.equal(caseTest.text, 'AA中')
})

test('an unusable character reference stays literal instead of being mangled', () => {
  const [element] = parseUiAutomator(
    node({ text: '&#x110000; &#xD800; &#0; &#99999999999999999999; &#xZZ;', bounds: '[0,0][2,2]' }),
  )
  // Out of range, a surrogate, NUL, and a non-hex spelling are all left as
  // written: a replacement character would hide a malformed dump.
  assert.equal(element.text, '&#x110000; &#xD800; &#0; &#99999999999999999999; &#xZZ;')
})

test('a double-encoded reference decodes to literal text because &amp; runs last', () => {
  const [element] = parseUiAutomator(node({ text: '&amp;#10; &amp;lt;tag&amp;gt;', bounds: '[0,0][2,2]' }))
  // `&amp;#10;` is the literal text `&#10;`, not a newline; decoding `&amp;`
  // before the numeric pass would have produced a newline instead.
  assert.equal(element.text, '&#10; &lt;tag&gt;')
})

test('input text escapes spaces only, and refuses over-long text', () => {
  assert.equal(inputText('hello world'), 'hello%sworld')
  // `input text` is a small custom parser, not a URL decoder: the only escape it
  // understands is `%s`. Escaping `%` to `%25` corrupted every percent sign the
  // caller typed, so it passes through untouched.
  assert.equal(inputText('100%'), '100%')
  assert.equal(inputText('a b%c'), 'a%sb%c')
  assert.throws(() => inputText('line\nbreak\ttab'), /control character/)
  // A literal %s is legal after segmentation because no call contains a %s
  // sequence except the ones this plugin created for spaces.
  assert.deepEqual(inputTextSegments('a%sb'), ['a', '%', 'sb'])
  assert.deepEqual(inputTextSegments('a b%c'), ['a%sb', '%', 'c'])
  assert.deepEqual(inputTextSegments('hello world'), ['hello%sworld'])
  // 1000 characters is the documented maximum, so exactly 1000 must pass.
  assert.equal(inputText('x'.repeat(1000)), 'x'.repeat(1000))
  assert.throws(() => inputText('x'.repeat(1001)), /too long/)
  assert.throws(() => inputText(undefined), /must be a string/)
  assert.throws(() => inputText(42), /must be a string/)
})

test('input text leaves ampersands and non-ASCII alone', () => {
  // `&` needs no escaping *here*: it is quoted later, by `deviceShellQuote`.
  assert.equal(inputText('a&b'), 'a&b')
  // Chinese survives the pure escaper untouched; typeText routes it through
  // ADBKeyBoard when that IME is installed and refuses it otherwise.
  assert.equal(inputText('中文'), '中文')
})

test('key mapping covers exactly the six documented keys', () => {
  assert.deepEqual(KEY_EVENTS, {
    BACK: 'KEYCODE_BACK',
    HOME: 'KEYCODE_HOME',
    ENTER: 'KEYCODE_ENTER',
    APP_SWITCH: 'KEYCODE_APP_SWITCH',
    MENU: 'KEYCODE_MENU',
    SEARCH: 'KEYCODE_SEARCH',
  })
})

test('the UI backend reports the adb and the device-side uiautomator it found', async () => {
  const { rt } = await fakeAdb()
  const report = await status(rt)
  assert.equal(report.available, true)
  assert.equal(report.backend, 'adb-uiautomator')
  // The reported path is the fake on this host: `adb` on POSIX, and the
  // launcher the plugin can actually start on Windows.
  assert.match(report.adb, /[\\/]adb(\.cmd|\.bat)?$/)
  // `available` is no longer `Boolean(adb)`: the fake answered the device-side
  // probe, so the report says so.
  assert.equal(report.uiAutomator, true)
  assert.equal(report.adbInput, true)
  assert.deepEqual(report.implementedBackends, ['uiautomator', 'adb-input'])
})

test('status reports whether an ADBKeyBoard IME is available for non-ASCII text', async () => {
  const { rt } = await fakeAdb({ imeList: 'com.android.adbkeyboard/.AdbIME\n' })
  const report = await status(rt)
  assert.equal(report.adbInput, true)
  assert.equal(report.adbKeyboard, true)
})

test('the UI backend reports no backend when no device is ready', async () => {
  const { rt } = await fakeAdb({ devices: ['List of devices attached', ''].join('\n') })
  const report = await status(rt)
  // adb is present, but a host-only answer cannot claim device automation.
  assert.match(report.adb, /[\\/]adb(\.cmd|\.bat)?$/)
  assert.equal(report.available, false)
  assert.equal(report.uiAutomator, false)
  assert.equal(report.adbInput, false)
  assert.deepEqual(report.implementedBackends, [])
  assert.match(report.reason, /No ready Android device/)
})

test('the UI backend reports a device without uiautomator instead of claiming it works', async () => {
  const { rt } = await fakeAdb({ uiAutomator: false })
  const report = await status(rt)
  assert.equal(report.available, false)
  assert.equal(report.uiAutomator, false)
  // Plain adb input is still there; only the dump-based tools are missing.
  assert.equal(report.adbInput, true)
  assert.deepEqual(report.implementedBackends, ['adb-input'])
  assert.match(report.reason, /uiautomator/)
  assert.match(report.reason, /android_ui_describe/)
})

test('the UI backend reports a missing adb rather than a device backend', async (t) => {
  const rt = await adbLessRuntime()
  const found = await findTool(rt, 'adb')
  if (found !== undefined) {
    // The last-resort SDK scan can still find the machine's own adb; that is
    // correct plugin behaviour and makes this branch unobservable here.
    t.skip(`this machine still resolves an SDK adb at ${found}`)
    return
  }
  const report = await status(rt)
  assert.equal(report.adb, undefined)
  assert.equal(report.available, false)
  assert.equal(report.uiAutomator, false)
  assert.equal(report.adbInput, false)
  assert.deepEqual(report.implementedBackends, [])
  assert.match(report.reason, /adb is not installed/)
})

test('describe dumps to a path of its own, reads it back, and removes it', async () => {
  const { rt, argv } = await fakeAdb({ screen: SCREEN })
  const tree = await describe(rt, { serial: 'emulator-5554' })
  assert.equal(tree.device.serial, 'emulator-5554')
  assert.equal(tree.elements.length, 6)
  const lines = await argv()
  // The dump path is unique per call, so two concurrent callers cannot read each
  // other's screen and a failed dump has nothing stale to hand back.
  assert.match(lines[2], /^ARGV \[-s\] \[emulator-5554\] \[shell\] \[uiautomator dump \/sdcard\/\.dsh-ui-\d+-\d+-\d+\.xml\]$/)
  const dumpPath = /uiautomator dump (\S+)\]$/.exec(lines[2])[1]
  assert.equal(lines[3], `ARGV [-s] [emulator-5554] [shell] [cat ${dumpPath}]`)
  assert.equal(lines[4], `ARGV [-s] [emulator-5554] [shell] [rm -f ${dumpPath}]`, 'the dump file must not accumulate on the device')
})

test('describe reports a failed dump instead of serving the previous screen', async () => {
  const first = parseUiAutomator(node({ text: 'ScreenOne', bounds: '[0,0][10,10]' }))[0]
  const second = parseUiAutomator(node({ text: 'ScreenTwo', bounds: '[0,0][10,10]' }))[0]
  assert.equal(first.text, 'ScreenOne')
  assert.equal(second.text, 'ScreenTwo')

  const harness = await fakeAdb({ screen: hierarchy(node({ text: 'ScreenOne', bounds: '[0,0][10,10]' })) })
  const before = await describe(harness.rt, { serial: 'emulator-5554' })
  assert.equal(before.elements[0].text, 'ScreenOne')

  // The screen changes, but the dump fails the way the real one does: it still
  // prints "UI hierchary dumped to:" and still exits 0, writing nothing.
  await harness.setScreen(hierarchy(node({ text: 'ScreenTwo', bounds: '[0,0][10,10]' })))
  await harness.failDump(true)

  // The failure is reported. Answering with an empty tree instead would be
  // indistinguishable from a genuinely empty screen and would send the caller
  // hunting for a bug in its own query. The message must be the provider's own
  // actionable one, never the raw `cat: /sdcard/...: No such file or directory`
  // — that named an internal temp path and told the caller nothing.
  await assert.rejects(() => describe(harness.rt, { serial: 'emulator-5554' }), (error) => {
    assert.match(error.message, /UI Automator produced no dump for emulator-5554/)
    assert.match(error.message, /Retry once the app has settled/)
    assert.doesNotMatch(error.message, /No such file or directory/)
    return true
  })

  // Control: once the dump writes again, the same call sees the new screen.
  await harness.failDump(false)
  const fresh = await describe(harness.rt, { serial: 'emulator-5554' })
  assert.equal(fresh.elements[0].text, 'ScreenTwo')
})

test('describe names a dump that reported an error on stdout while exiting 0', async () => {
  // `uiautomator dump` prints "ERROR: could not get idle state." to stdout and
  // exits 0 when the screen is not idle. Checking only the exit code let the
  // provider `cat` a file that was never written and surface the raw
  // `cat: /sdcard/...: No such file or directory` instead of its own hint.
  const harness = await fakeAdb({ screen: hierarchy(node({ text: 'ScreenOne', bounds: '[0,0][10,10]' })) })
  await harness.errorDump(true)
  await assert.rejects(() => describe(harness.rt, { serial: 'emulator-5554' }), (error) => {
    assert.match(error.message, /UI Automator produced no dump for emulator-5554/)
    assert.match(error.message, /Retry once the app has settled/)
    return true
  })
})

test('describe rethrows an adb transport failure instead of reporting an empty screen', async () => {
  // `adb shell` still exits non-zero, so without the transport marker this
  // would look like a failed dump and be replaced with "UI Automator produced
  // no dump". A device that is offline never ran the dump; the caller needs
  // the real reason instead.
  const harness = await fakeAdb({ screen: hierarchy(node({ text: 'ScreenOne', bounds: '[0,0][10,10]' })) })
  await harness.transportDump(true)
  await assert.rejects(
    () => describe(harness.rt, { serial: 'emulator-5554', timeoutMs: 5_000 }),
    (error) => {
      assert.equal(error.transport, true)
      assert.match(error.message, /device offline/)
      assert.doesNotMatch(error.message, /UI Automator produced no dump/)
      return true
    },
  )
})
// The wedged fake is a grandchild of the `.cmd` launcher. On Windows the timeout
// now uses taskkill /T /F, so the whole tree is gone and the runner's pipe closes.
test('a dump that wedges is reported as a dump failure, not an adb timeout', { timeout: 30_000 }, async () => {
  // A hung `uiautomator` leaves only the shell's timeout behind:
  //   `<adb> timed out with no output`
  // That is truthful but has nothing to act on, and it reads as a dead adb
  // rather than a busy device. It is the same device-side dump failure as the
  // other two, so it must carry the same actionable message.
  const harness = await fakeAdb({ screen: hierarchy(node({ text: 'ScreenOne', bounds: '[0,0][10,10]' })) })
  await harness.hangDump(true)
  const started = Date.now()
  await assert.rejects(() => describe(harness.rt, { serial: 'emulator-5554', timeoutMs: 400 }), (error) => {
    assert.match(error.message, /UI Automator produced no dump for emulator-5554/)
    assert.match(error.message, /Retry once the app has settled/)
    assert.doesNotMatch(error.message, /timed out with no output/)
    return true
  })
  // Bounded: the dump deadline plus the SIGTERM->SIGKILL grace and drain.
  assert.ok(Date.now() - started < 20_000, 'the wedged dump must be bounded by the timeout')
  // A timed-out dump is not evidence that another dump displaced it; retrying
  // would only burn the same deadline again.
  const dumps = (await harness.argv()).filter((line) => line.includes('[uiautomator dump'))
  assert.equal(dumps.length, 1, 'a dump that timed out must not be retried as a displaced dump')
})

test('a dump killed by a signal is reported as a dump failure, not as adb dying', { timeout: 30_000 }, async () => {
  // Observed on a real device: the device-side dump process was SIGKILLed, so
  // adb exited 137 with no timeout. The caller saw
  //   `/opt/homebrew/bin/adb was killed by signal 9`
  // which names the transport and says nothing about the screen. It is the same
  // "no dump arrived" condition as the other modes and gets the same message.
  const harness = await fakeAdb({ screen: hierarchy(node({ text: 'ScreenOne', bounds: '[0,0][10,10]' })) })
  await harness.killDump(true)
  await assert.rejects(() => describe(harness.rt, { serial: 'emulator-5554', timeoutMs: 5_000 }), (error) => {
    assert.match(error.message, /UI Automator produced no dump for emulator-5554/)
    assert.match(error.message, /Retry once the app has settled/)
    assert.doesNotMatch(error.message, /signal 9|killed by signal/)
    return true
  })
})

test('a dump displaced by another dump is retried once and then succeeds', { timeout: 30_000 }, async () => {
  // The device-side dump is a singleton, so a dump can be ended by another one
  // and the loser sees adb exit 137 with no output. That says nothing about the
  // screen — the screen is fine — so the provider tries exactly once more, and
  // by then the dump that displaced it has finished. Without the retry this
  // call rejects with the blank-screen message for a screen that was never
  // blank.
  const harness = await fakeAdb({ screen: SCREEN })
  await harness.displaceDump(true)
  const started = Date.now()
  const report = await describe(harness.rt, { serial: 'emulator-5554' })
  // The second attempt published the screen the first one never wrote.
  assert.equal(report.device.serial, 'emulator-5554')
  assert.equal(report.elements.length, 6)
  // Bounded: one retry, not a loop.
  assert.ok(Date.now() - started < 20_000, 'a displaced dump must be recovered by one retry')
  // Two dumps ran for the one call: the displaced attempt and the retry that
  // recovered. A provider that gave up on the 137 leaves one.
  const dumps = (await harness.argv()).filter((line) => line.includes('[uiautomator dump'))
  assert.equal(dumps.length, 2, 'the retry must be exactly one more dump')
})

test('two concurrent describes of one device both succeed', async () => {
  // The device-side `uiautomator dump` is a SINGLETON: while one dump runs, a
  // second one on the same device ends it, and the loser sees adb exit 137
  // with no output at all. The DSH tool executor runs a batch of calls
  // concurrently, so two `android_ui_describe` calls in one batch lost one of
  // them every time — and the message blamed a mid-transition screen that was
  // perfectly fine.
  const harness = await fakeAdb({ screen: SCREEN, singletonDump: true })
  const firstPromise = describe(harness.rt, { serial: 'emulator-5554' })
  const secondPromise = describe(harness.rt, { serial: 'emulator-5554' })
  let first
  let second
  try {
    // The first fake dump publishes its ready marker and waits on the gate.
    await waitFor(async () => (await harness.dumpReady()).length > 0)
    // A lock-less implementation would start its second dump immediately while
    // the first is still waiting. Give that concurrent start a bounded chance
    // to appear, then require that it did not: only the holder of the
    // per-serial lock may have a dump in flight.
    await new Promise((resolve) => setTimeout(resolve, 250))
    const started = (await harness.argv()).filter((line) => line.includes('[uiautomator dump')).length
    assert.equal(started, 1, 'a second dump on the same device must wait for the first one to finish')
  } finally {
    await harness.releaseDumps()
  }
  ;[first, second] = await Promise.all([firstPromise, secondPromise])
  assert.equal(first.device.serial, 'emulator-5554')
  assert.equal(second.device.serial, 'emulator-5554')
  assert.equal(first.elements.length, 6)
  assert.equal(second.elements.length, 6)
  // The fake ends a dump that another one displaces, and it recorded none: the
  // two dumps never ran at the same time.
  assert.equal(await harness.dumpOverlaps(), '', 'the two dumps must not overlap on one device')
  // The same fact, read off the command log: the first dump cleaned up before
  // the second one started.
  const lines = await harness.argv()
  const firstCleanup = lines.findIndex((line) => line.includes('[rm -f'))
  assert.ok(firstCleanup >= 0, 'every dump must clean its file up')
  assert.equal(
    lines.slice(0, firstCleanup).filter((line) => line.includes('[uiautomator dump')).length,
    1,
    'the second dump must start only after the first one finished',
  )
})

test('describes of two different devices still run in parallel', async () => {
  // The lock is per device and not global: a dump on one emulator must not
  // wait for a dump on another one.
  //
  // The overlap is proven by a rendezvous rather than by a sleep window. Each
  // dump announces itself and then waits for the other one to announce itself,
  // so a serialized implementation cannot pass: it would wait out the deadline
  // and the second dump would never start before the first one's cleanup. A
  // fixed window was the earlier shape and it flaked — on a loaded machine the
  // two child processes did not always start within it, and the test then
  // reported a serialization that was not there.
  const harness = await fakeAdb({
    screen: SCREEN,
    singletonDump: true,
    rendezvous: true,
    devices: [
      'List of devices attached',
      'emulator-5554          device product:sdk_gphone64_arm64 model:sdk_gphone64_arm64 device:emu64a transport_id:1',
      'emulator-5556          device product:sdk_gphone64_arm64 model:sdk_gphone64_arm64 device:emu64b transport_id:2',
      '',
    ].join('\n'),
  })
  // Both fake dumps announce themselves and wait for the other device's
  // announcement inside the fake, so Promise.all cannot settle until both were
  // in flight together. A global lock makes the rendezvous time out instead.
  const [first, second] = await Promise.all([
    describe(harness.rt, { serial: 'emulator-5554' }),
    describe(harness.rt, { serial: 'emulator-5556' }),
  ])
  assert.equal(first.device.serial, 'emulator-5554')
  assert.equal(second.device.serial, 'emulator-5556')
  assert.equal(first.elements.length, 6)
  assert.equal(second.elements.length, 6)
  // The singleton is per device, so neither dump displaced the other.
  assert.equal(await harness.dumpOverlaps(), '', 'dumps on different devices must not displace each other')
  // Both dumps were in flight at the same time: the second one started before
  // the first one's cleanup ran.
  const lines = await harness.argv()
  const firstCleanup = lines.findIndex((line) => line.includes('[rm -f'))
  assert.ok(firstCleanup >= 0, 'every dump must clean its file up')
  assert.equal(
    lines.slice(0, firstCleanup).filter((line) => line.includes('[uiautomator dump')).length,
    2,
    'dumps on different devices must not wait for each other',
  )
})

test('resolve searches text, content description, resource id and class', async () => {
  const { rt } = await fakeAdb({ screen: SCREEN })
  const cases = [
    ['Alpha', 0, 50, 50],
    ['Desc Node', 1, 5, 5],
    ['com.example:id/field', 2, 10, 10],
    ['android.widget.SeekBar', 3, 15, 15],
  ]
  for (const [query, index, x, y] of cases) {
    const hit = await resolve(rt, { query, serial: 'emulator-5554' })
    assert.equal(hit.element.index, index, `${query} must match node ${index}`)
    assert.equal(hit.x, x)
    assert.equal(hit.y, y)
    // The coordinates are the centre of the matched bounds, so a caller can tap
    // them without a second lookup.
    assert.equal(hit.x, hit.element.bounds.centerX)
    assert.equal(hit.y, hit.element.bounds.centerY)
    assert.ok(hit.x >= hit.element.bounds.left && hit.x <= hit.element.bounds.right)
    assert.ok(hit.y >= hit.element.bounds.top && hit.y <= hit.element.bounds.bottom)
  }
})

test('resolve is case-insensitive and returns the first match in tree order', async () => {
  const { rt } = await fakeAdb({ screen: SCREEN })
  const upper = await resolve(rt, { query: 'ALPHA', serial: 'emulator-5554' })
  assert.equal(upper.element.index, 0)
  // Node 1 also matches and is clickable; node 0 is not. Ranking is positional,
  // so the non-clickable node wins and the caller gets a dead coordinate.
  assert.equal(upper.element.clickable, false)
})

test('resolve skips nodes without bounds', async () => {
  const { rt } = await fakeAdb({ screen: SCREEN })
  const hit = await resolve(rt, { query: 'NoBounds', serial: 'emulator-5554' })
  assert.equal(hit.element.index, 4)
  // When only a bounds-less node matches, there is nothing to tap, so the call
  // fails rather than returning a coordinate-less "match".
  const only = await fakeAdb({ screen: hierarchy(node({ text: 'NoBounds', class: 'android.view.View' })) })
  await assert.rejects(() => resolve(only.rt, { query: 'NoBounds', serial: 'emulator-5554' }), /No visible Android UI element matched/)
})

test('resolve reports a clean error for no match and for an empty query', async () => {
  const { rt, argv } = await fakeAdb({ screen: SCREEN })
  await assert.rejects(
    () => resolve(rt, { query: 'zzz-absent', serial: 'emulator-5554' }),
    (error) => {
      assert.match(error.message, /No visible Android UI element matched: zzz-absent/)
      return true
    },
  )
  // An empty query can never match, so it is refused before the screen is
  // dumped: the dump is the expensive half of the call.
  const before = (await argv()).length
  await assert.rejects(() => resolve(rt, { query: '', serial: 'emulator-5554' }), /must not be empty/)
  await assert.rejects(() => resolve(rt, { query: '   ', serial: 'emulator-5554' }), /must not be empty/)
  assert.equal((await argv()).length, before, 'an empty query must not dump the screen')
})

test('tap rounds fractional coordinates for adb and reports what was sent', async () => {
  const { rt, argv } = await fakeAdb({ screen: SCREEN })
  const report = await tap(rt, { x: 1.5, y: 2.5, serial: 'emulator-5554' })
  const sent = (await argv()).find((line) => line.includes('[input tap'))
  assert.equal(sent, 'ARGV [-s] [emulator-5554] [shell] [input tap 2 3]')
  // The report must not claim a coordinate the device never received: `input
  // tap` takes integers, so 1.5/2.5 were rounded on the way out.
  assert.deepEqual(report, { tapped: true, serial: 'emulator-5554', x: 2, y: 3 })
})

test('tap forwards out-of-range coordinates without validation', async () => {
  const { rt, argv } = await fakeAdb({ screen: SCREEN })
  await tap(rt, { x: -5, y: 9000, serial: 'emulator-5554' })
  const sent = (await argv()).find((line) => line.includes('[input tap'))
  assert.equal(sent, 'ARGV [-s] [emulator-5554] [shell] [input tap -5 9000]')
})

test('swipe passes the rounded duration to adb and reports what ran', async () => {
  const { rt, argv } = await fakeAdb({ screen: SCREEN })
  const report = await swipe(rt, { x1: 540, y1: 1800, x2: 540, y2: 600, durationMs: 1500, serial: 'emulator-5554' })
  assert.equal(
    (await argv()).find((line) => line.includes('[input swipe')),
    'ARGV [-s] [emulator-5554] [shell] [input swipe 540 1800 540 600 1500]',
  )
  // The duration is part of the report because it is the one gesture parameter a
  // caller cannot infer from the visible result: a clamped list moves the same
  // distance at every duration, so without it there is no way to confirm which
  // value actually ran.
  assert.deepEqual(Object.keys(report), ['swiped', 'serial', 'x1', 'y1', 'x2', 'y2', 'durationMs'])
  assert.equal(report.durationMs, 1500)
})

test('swipe defaults to 300ms and rounds fractional durations', async () => {
  const { rt, argv } = await fakeAdb({ screen: SCREEN })
  await swipe(rt, { x1: 0, y1: 0, x2: 10, y2: 10, serial: 'emulator-5554' })
  await swipe(rt, { x1: 0, y1: 0, x2: 10, y2: 10, durationMs: 1500.6, serial: 'emulator-5554' })
  const sent = (await argv()).filter((line) => line.includes('[input swipe'))
  assert.deepEqual(sent, [
    'ARGV [-s] [emulator-5554] [shell] [input swipe 0 0 10 10 300]',
    'ARGV [-s] [emulator-5554] [shell] [input swipe 0 0 10 10 1501]',
  ])
})

test('swipe accepts reversed and zero-distance gestures', async () => {
  const { rt, argv } = await fakeAdb({ screen: SCREEN })
  // A reversed or zero-distance swipe is not refused: it becomes a real input
  // event (a drag back, or a stationary long press).
  await swipe(rt, { x1: 100, y1: 200, x2: 10, y2: 20, durationMs: 10, serial: 'emulator-5554' })
  await swipe(rt, { x1: 500, y1: 500, x2: 500, y2: 500, serial: 'emulator-5554' })
  const sent = (await argv()).filter((line) => line.includes('[input swipe'))
  assert.deepEqual(sent, [
    'ARGV [-s] [emulator-5554] [shell] [input swipe 100 200 10 20 10]',
    'ARGV [-s] [emulator-5554] [shell] [input swipe 500 500 500 500 300]',
  ])
})

test('swipe refuses a non-positive duration instead of sending it to the device', async () => {
  const { rt, argv } = await fakeAdb({ screen: SCREEN })
  for (const durationMs of [0, -100]) {
    await assert.rejects(
      () => swipe(rt, { x1: 0, y1: 0, x2: 10, y2: 10, durationMs, serial: 'emulator-5554' }),
      (error) => {
        // The argument is named, so the caller knows which one to fix.
        assert.match(error.message, /durationMs/)
        assert.match(error.message, /positive/)
        return true
      },
      `durationMs: ${durationMs} must be refused`,
    )
  }
  // Nothing reached the device: the refusal happens before the device is even
  // contacted, and a zero or negative duration is not a shorter swipe but a
  // different gesture.
  const sent = await argv()
  assert.deepEqual(sent.filter((line) => line.includes('[input swipe')), [])
  assert.deepEqual(sent.filter((line) => line.includes('[devices]')), [])
})

test('type text sends the escaped value to adb', async () => {
  const { rt, argv } = await fakeAdb({ screen: SCREEN })
  const report = await typeText(rt, { text: 'a b', serial: 'emulator-5554' })
  const percent = await typeText(rt, { text: '100%', serial: 'emulator-5554' })
  // A space becomes `%s` and a literal percent passes through untouched. The
  // two are separate calls on purpose: a token whose percent signs form a
  // `%NAME%` pair is refused by the batch-file quoting in `lib/util/run.js`,
  // because cmd.exe would expand it — the old `a b%c` fixture escaped to
  // `a%sb%c`, which cmd.exe reads as the variable `%sb%`.
  assert.deepEqual(
    (await argv()).filter((line) => line.includes('[input text')),
    [
      'ARGV [-s] [emulator-5554] [shell] [input text a%sb]',
      'ARGV [-s] [emulator-5554] [shell] [input text 100]',
      'ARGV [-s] [emulator-5554] [shell] [input text %]',
    ],
  )
  // `length` counts the caller's characters, not the escaped ones.
  assert.deepEqual(report, { typed: true, serial: 'emulator-5554', length: 3 })
  assert.equal(percent.length, 4)
})

test('type text quotes shell metacharacters and single quotes', async () => {
  const { rt, argv } = await fakeAdb({ screen: SCREEN })
  await typeText(rt, { text: 'a&b', serial: 'emulator-5554' })
  await typeText(rt, { text: "it's", serial: 'emulator-5554' })
  const sent = (await argv()).filter((line) => line.includes('[input text'))
  // `&` is contained by the device-shell quoting, not by `inputText`.
  assert.deepEqual(sent, [
    "ARGV [-s] [emulator-5554] [shell] [input text 'a&b']",
    "ARGV [-s] [emulator-5554] [shell] [input text 'it'\\''s']",
  ])
})

test('type text refuses over-long text before the device is contacted', async () => {
  const { rt, argv } = await fakeAdb({ screen: SCREEN })
  await assert.rejects(() => typeText(rt, { text: 'x'.repeat(1001), serial: 'emulator-5554' }), /too long/)
  // No `input text` is sent, so the device never receives a truncated
  // replacement for the text the caller asked for.
  const sent = await argv()
  assert.deepEqual(
    sent.filter((line) => line.includes('input text')),
    [],
  )
  // And no device was looked up either: a text this tool cannot type must not
  // start an emulator to carry it. This is the same rule `swipe` follows for
  // its duration and the `applicationId`/`url` tools follow for theirs — what
  // the schema cannot express, the provider refuses before it touches the
  // device.
  assert.deepEqual(sent, [], 'the device must not be contacted for text that is refused')
})

test('keyevent refuses an unknown key before the device is contacted', async () => {
  const { rt, argv } = await fakeAdb({ screen: SCREEN })
  await assert.rejects(
    () => keyevent(rt, { key: 'VOLUME_UP', serial: 'emulator-5554' }),
    /Unsupported Android key: VOLUME_UP/,
  )
  // Inherited properties are not key codes: the map lookup must own the key.
  for (const key of ['__proto__', 'toString', 'constructor', 'hasOwnProperty']) {
    await assert.rejects(
      () => keyevent(rt, { key, serial: 'emulator-5554' }),
      /Unsupported Android key/,
      key,
    )
  }
  // Same rule as `typeText`: the key is mapped to its keycode, and a name with
  // no keycode is refused, before any device is resolved or started.
  assert.deepEqual(await argv(), [], 'the device must not be contacted for a key that is refused')
})

test('type text refuses non-ASCII text when ADBKeyBoard is not installed', async () => {
  const { rt, argv } = await fakeAdb({ screen: SCREEN })
  await assert.rejects(() => typeText(rt, { text: '中文', serial: 'emulator-5554' }), /non-ASCII/)
  const sent = await argv()
  assert.equal(sent.filter((line) => line.includes('[input text')).length, 0)
  assert.ok(sent.some((line) => line.includes('[ime list -s]')), 'the provider must probe for ADBKeyBoard')
})

test('type text uses ADBKeyBoard base64 broadcast for non-ASCII text and restores the IME', async () => {
  const { rt, argv } = await fakeAdb({ screen: SCREEN, imeList: 'com.android.adbkeyboard/.AdbIME\n', defaultIme: 'com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME\n' })
  const report = await typeText(rt, { text: '中文', serial: 'emulator-5554' })
  const sent = await argv()
  assert.equal(report.typed, true)
  assert.equal(report.length, 2)
  assert.equal(report.method, 'adbkeyboard')
  assert.equal(report.warning, undefined)
  // The whole sequence is ordered, not just present: list the IMEs, switch to
  // ADBKeyBoard, broadcast the base64 payload, then restore the original IME.
  const at = (needle) => sent.findIndex((line) => line.includes(needle))
  const list = at('[ime list -s]')
  const switched = at('[ime set com.android.adbkeyboard/.AdbIME]')
  const broadcast = at('am broadcast -a ADB_INPUT_B64 --es msg 5Lit5paH')
  const restored = at('[ime set com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME]')
  assert.ok(list >= 0 && switched > list, 'ADBKeyBoard must be selected after listing the IMEs')
  assert.ok(broadcast > switched, 'the base64 broadcast must run after switching to ADBKeyBoard')
  assert.ok(restored > broadcast, 'the previous IME must be restored after the broadcast')
  assert.equal(sent.filter((line) => line.includes('[ime set com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME]')).length, 1)
})

test('type text reports a warning when restoring the previous IME fails', async () => {
  const previous = 'com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME'
  const { rt, argv } = await fakeAdb({
    screen: SCREEN,
    imeList: 'com.android.adbkeyboard/.AdbIME\n',
    defaultIme: `${previous}\n`,
    imeRestoreFails: true,
  })
  const report = await typeText(rt, { text: '中文', serial: 'emulator-5554' })
  assert.equal(report.typed, true)
  assert.match(String(report.warning), /could not restore the previous input method/)
  const sent = await argv()
  assert.ok(sent.some((line) => line.includes('am broadcast -a ADB_INPUT_B64 --es msg 5Lit5paH')))
  // The restore was attempted after the text was sent, and its failure did not
  // discard the successful typing result.
  assert.ok(sent.findIndex((line) => line.includes(`[ime set ${previous}]`)) > sent.findIndex((line) => line.includes('am broadcast -a ADB_INPUT_B64')))
})

test('two non-ASCII type calls on one device serialize their IME critical sections', async () => {
  const previous = 'com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME'
  const { rt, argv } = await fakeAdb({
    screen: SCREEN,
    imeList: 'com.android.adbkeyboard/.AdbIME\n',
    defaultIme: `${previous}\n`,
  })
  const [first, second] = await Promise.all([
    typeText(rt, { text: '中文', serial: 'emulator-5554' }),
    typeText(rt, { text: '第二', serial: 'emulator-5554' }),
  ])
  assert.equal(first.typed, true)
  assert.equal(second.typed, true)
  const sent = await argv()
  const positions = (needle) => sent.map((line, index) => (line.includes(needle) ? index : -1)).filter((index) => index >= 0)
  const lists = positions('[ime list -s]')
  const broadcasts = positions('am broadcast -a ADB_INPUT_B64')
  const restores = positions(`[ime set ${previous}]`)
  assert.equal(lists.length, 2)
  assert.equal(broadcasts.length, 2)
  assert.equal(restores.length, 2)
  // No command of the second call may start before the first call restored the
  // user's IME; otherwise the two calls restore over each other and drop text.
  assert.ok(lists[0] < broadcasts[0] && broadcasts[0] < restores[0], 'first call runs list -> broadcast -> restore')
  assert.ok(restores[0] < lists[1], 'the second call must not start before the first has restored the IME')
  assert.ok(lists[1] < broadcasts[1] && broadcasts[1] < restores[1], 'second call runs list -> broadcast -> restore')
})

test('keyevent sends the mapped keycode and refuses anything else', async () => {
  const { rt, argv } = await fakeAdb({ screen: SCREEN })
  for (const [key, code] of Object.entries(KEY_EVENTS)) {
    const report = await keyevent(rt, { key, serial: 'emulator-5554' })
    assert.deepEqual(report, { pressed: true, serial: 'emulator-5554', key })
    const sent = (await argv()).at(-1)
    assert.equal(sent, `ARGV [-s] [emulator-5554] [shell] [input keyevent ${code}]`)
  }
  await assert.rejects(() => keyevent(rt, { key: 'VOLUME_UP', serial: 'emulator-5554' }), /Unsupported Android key: VOLUME_UP/)
  await assert.rejects(() => keyevent(rt, { key: 'keycode_back', serial: 'emulator-5554' }), /Unsupported Android key/)
  await assert.rejects(() => keyevent(rt, { serial: 'emulator-5554' }), /Unsupported Android key: undefined/)
})

/*
 * ---------------------------------------------------------------------------
 * Device-selection and emulator-startup state handling.
 *
 * This section is not UI automation; it is here because `test/ui-tools.test.js`
 * is the only file this sweep was allowed to write. Move it next to
 * `emulator-start.test.js` when convenient.
 *
 * Background: an emulator whose adb key handshake never completed appears as
 * `unauthorized`, which is a *different* state from `offline` and from a device
 * that is still booting. These tests pin how that state is classified, and what
 * the caller is finally told.
 * ---------------------------------------------------------------------------
 */

test('an explicitly named device in a non-ready state fails loudly and names the state', async () => {
  for (const state of ['unauthorized', 'offline']) {
    const { rt } = await fakeAdb({
      devices: ['List of devices attached', `emulator-5556          ${state} transport_id:3`, ''].join('\n'),
    })
    await assert.rejects(
      () => pickDevice(rt, { serial: 'emulator-5556' }),
      (error) => {
        assert.match(error.message, new RegExp(`Android device is not ready: emulator-5556 \\(${state}\\)`))
        return true
      },
      `${state} must be reported as not ready`,
    )
  }
})

test('an attached but unauthorized device is invisible to serial-less selection', async () => {
  const { rt } = await fakeAdb({
    devices: ['List of devices attached', 'emulator-5556          unauthorized transport_id:3', ''].join('\n'),
  })
  // `pickDevice` only considers `state === 'device'`, so an unauthorized device
  // is skipped. The message then says no device was found at all: it reports
  // "nothing is ready" without mentioning the device that is physically
  // attached and needs one tap on screen to become usable. The startup path
  // does better (see the blockerHint test); this path does not.
  await assert.rejects(() => pickDevice(rt), (error) => {
    assert.match(error.message, /No ready Android device or emulator found\./)
    assert.doesNotMatch(error.message, /unauthorized/)
    return true
  })
})

test('a ready device still wins while an unauthorized one is attached', async () => {
  const { rt } = await fakeAdb({
    devices: [
      'List of devices attached',
      'emulator-5556          unauthorized transport_id:3',
      'emulator-5554          device product:sdk_gphone16k_arm64 transport_id:5',
      '',
    ].join('\n'),
  })
  const device = await pickDevice(rt)
  assert.equal(device.serial, 'emulator-5554')
})

test('a started emulator only counts as a candidate once adb calls it ready', () => {
  const before = new Set(['emulator-5554'])
  const devices = [
    { serial: 'emulator-5554', state: 'device', kind: 'emulator' },
    { serial: 'emulator-5556', state: 'unauthorized', kind: 'emulator' },
    { serial: 'emulator-5558', state: 'offline', kind: 'emulator' },
    { serial: 'emulator-5560', state: 'device', kind: 'emulator' },
    { serial: 'R58M12ABCDE', state: 'device', kind: 'device' },
  ]
  // An unauthorized emulator is never polled for boot completion: the state has
  // to change before any adb command is even attempted against it.
  assert.deepEqual(
    startedEmulatorCandidates(devices, before).map((item) => item.serial),
    ['emulator-5560'],
  )
})

test('blockerHint explains an unauthorized device and stays silent when all are ready', () => {
  const unauthorized = blockerHint([
    { serial: 'emulator-5556', state: 'unauthorized' },
    { serial: 'emulator-5554', state: 'device' },
  ])
  assert.match(unauthorized, /Blocking devices: emulator-5556:unauthorized\./)
  assert.match(unauthorized, /Accept the RSA prompt on screen/)
  assert.match(unauthorized, /ADB_VENDOR_KEYS=/)
  // An offline device is reported, but without the RSA advice, which does not
  // apply to it.
  const offline = blockerHint([{ serial: 'emulator-5558', state: 'offline' }])
  assert.match(offline, /emulator-5558:offline/)
  assert.doesNotMatch(offline, /RSA prompt/)
  assert.equal(blockerHint([{ serial: 'emulator-5554', state: 'device' }]), '')
  assert.equal(blockerHint([]), '')
})

test('starting an emulator that stays unauthorized reports the state, not a bare timeout', async () => {
  // The fake emulator starts and stays alive; adb reports the new serial as
  // unauthorized and never as `device`.
  const harness = await fakeAdb({
    devices: 'List of devices attached\n\n',
    devicesAfterStart: 'List of devices attached\nemulator-5556          unauthorized transport_id:3\n\n',
    // A factory, because the steps have to name files in the state directory
    // the harness creates for this call.
    emulatorSteps: (state) => [
      { ifSub: '-list-avds', then: [{ out: 'Fake_AVD' }, { exit: 0 }] },
      { write: [path.join(state, 'started'), ''] },
      { pidTo: path.join(state, 'emulator.pid') },
      { sleep: 8 },
      { exit: 0 },
    ],
  })
  // The first devices poll races the fake emulator's `touch`; the test is about
  // the error text, so the marker is placed before the start instead.
  await writeFile(path.join(harness.stateDir, 'started'), '', 'utf8')
  const error = await startEmulator(harness.rt, { avd: 'Fake_AVD', timeoutMs: 1_000 }).then(
    () => undefined,
    (thrown) => thrown,
  )
  assert.ok(error instanceof Error)
  // Both halves matter: the state is named, and the hint says what to do about
  // it. Without them this failure is indistinguishable from a slow boot.
  assert.match(error.message, /Emulator boot deadline reached before Android finished booting/)
  assert.match(error.message, /emulator-5556:unauthorized/)
  assert.match(error.message, /Accept the RSA prompt on screen/)
  // The fake must not outlive the test.
  const pid = Number((await readFile(path.join(harness.stateDir, 'emulator.pid'), 'utf8').catch(() => '')).trim())
  if (Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // The fake had already exited.
    }
  }
})
