import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { createRuntime } from '../lib/runtime.js'
import { readSettings, systemImagePackage } from '../lib/settings.js'
import { inside, insideForWrite } from '../lib/util/path.js'
import { parseAdbDevices, pickDevice } from '../lib/providers/device.js'
import { bootTimeoutMs, createAvd, ensureDevice, startEmulator, stopEmulator } from '../lib/providers/avd.js'
import { logs } from '../lib/providers/logs.js'
import { shot } from '../lib/providers/screenshot.js'
import { writeFakeTool } from './helpers/fake-tool.mjs'
import { preflightOk } from '../lib/providers/preflight.js'

/**
 * Pin device-facing tool behaviour without a device: fake `adb`, `emulator` and
 * `avdmanager` on `PATH` drive the real providers. The cases were first observed
 * against a live emulator, then made hermetic; the preflight verdict, the `pickAvd`
 * fallback and a stuck `unauthorized` boot encode live defects.
 */

/** The eight PNG signature bytes, as `xxd` showed them for a real capture. */
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** A logger that says nothing; the providers only ever warn through it. */
const QUIET = { info() {}, warn() {}, error() {} }

/**
 * Throwaway trees created by this file's helpers.
 *
 * `toolchain()` used to leave two `mkdtemp` directories behind per call; a run
 * of this suite leaked dozens into the system temp directory. They are removed
 * after the file's tests finish, whether they passed or failed.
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

/** One `adb devices -l` line for a healthy USB-attached device. */
const USB_DEVICE = 'R58M12ABCDE           device usb:336592896X product:oriole model:Pixel_6 device:oriole transport_id:2'

/** One `adb devices -l` line for a healthy emulator. */
const EMULATOR_DEVICE = 'emulator-5554          device product:sdk model:sdk device:emu transport_id:1'

/**
 * Read the argv records a fake wrote: one line of `|`-joined arguments per
 * invocation, the form the `record` step produces on both platforms.
 *
 * @param {string} file - absolute record path.
 * @returns {Promise<string[][]>} one argv per invocation.
 */
async function argvs(file) {
  const text = await readFile(file, 'utf8').catch(() => '')
  return text
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => line.split('|').slice(0, -1))
}

/**
 * The first recorded invocation mentioning `needle`, or undefined.
 *
 * Matching is a substring test per argument because `adb shell` collapses the
 * device command into a single argv element (`"getprop sys.boot_completed"`).
 */
async function argvWith(file, needle) {
  return (await argvs(file)).find((argv) => argv.some((arg) => arg.includes(needle)))
}

/**
 * Build the steps of a fake `adb`, rendered for the host by `helpers/fake-tool.mjs`
 * (a POSIX shell script, or a Node step script behind a `.cmd` on Windows) so the
 * same fake drives the real providers on both platforms.
 *
 * @param {object} options - what the fake answers.
 * @param {string} options.argvFile - where to record invocations.
 * @param {string[]} [options.devices] - device lines listed from the start.
 * @param {string} [options.flag] - marker file whose presence enables `appearing`.
 * @param {string[]} [options.appearing] - device lines listed once `flag` exists.
 * @param {string} [options.boot] - value of `getprop sys.boot_completed`.
 * @param {string} [options.avdName] - answer of `emu avd name`.
 * @param {string[]} [options.logcat] - lines `logcat` prints.
 * @param {boolean} [options.png] - whether `exec-out screencap -p` prints a PNG; defaults to true when `screencapPrefix` is set.
 * @param {string} [options.screencapPrefix] - text the device prints before the PNG, as a multi-display device does.
 * @param {boolean} [options.screencapHangs] - whether `exec-out screencap -p` ignores termination instead of answering.
 * @param {boolean} [options.bootSilent] - whether `getprop sys.boot_completed` fails instead of answering, as a wedged shell does.
 * @param {string} [options.bootError] - a stderr line for `getprop`, e.g. an adb transport error.
 * @returns {object[]} the fake's steps.
 */
function adbBody({
  argvFile,
  devices = [],
  flag,
  appearing = [],
  boot = '1',
  avdName,
  logcat = [],
  png,
  screencapPrefix,
  screencapHangs = false,
  bootSilent = false,
  bootError,
}) {
  // A prefix models the chatter a multi-display device prints *before* the
  // image, so it implies an image unless the test explicitly opts out.
  const withPng = png ?? screencapPrefix !== undefined
  const steps = [{ record: argvFile }]

  /** @type {object[]} */
  const listing = [{ out: 'List of devices attached' }]
  for (const line of devices) listing.push({ out: line })
  if (flag !== undefined && appearing.length > 0) {
    listing.push({ ifFile: flag, then: appearing.map((line) => ({ out: line })) })
  }
  listing.push({ exit: 0 })
  steps.push({ ifSub: 'devices', then: listing })

  // `adb shell` passes the device command as one argv element, so the fourth
  // argument is "getprop sys.boot_completed" rather than a bare "getprop".
  steps.push({
    ifArg: [3, 'shell'],
    then: [
      {
        ifArgPrefix: [4, 'getprop'],
        then:
          bootError !== undefined
            ? [{ err: bootError }, { exit: 1 }]
            : bootSilent
              ? [{ exit: 1 }]
              : [{ out: boot }, { exit: 0 }],
      },
    ],
  })


  if (avdName !== undefined) {
    steps.push({ ifArg: [3, 'emu'], then: [{ out: avdName }, { out: 'OK' }, { exit: 0 }] })
  }

  if (logcat.length > 0) {
    steps.push({
      ifArg: [3, 'logcat'],
      then: [...logcat.map((line) => ({ out: line })), { exit: 0 }],
    })
  }

  if (withPng || screencapPrefix !== undefined || screencapHangs) {
    steps.push({
      ifArg: [3, 'exec-out'],
      then: screencapHangs
        ? // A wedged adb client: the tool must still bound the call.
          [{ hang: true }]
        : [
            ...(screencapPrefix !== undefined ? [{ outRaw: screencapPrefix }] : []),
            ...(withPng
              ? [
                  { outBytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
                  { outBytes: [0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52] },
                ]
              : []),
            { exit: 0 },
          ],
    })
  }

  steps.push({ exit: 1 })
  return steps
}

/**
 * Build a runtime whose `PATH` resolves the SDK tools to fakes, in a throwaway
 * tree: `cwd` is a temp directory so path tests never write into the repository,
 * and each fake is a function of this run's paths.
 *
 * @param {{adb?: Function|object[], emulator?: Function|object[], avdmanager?: Function|object[], config?: object, env?: object}} [options] - fakes and overrides.
 * @returns {Promise<{rt: object, paths: object}>} the runtime and its directories.
 */
async function toolchain({ adb, emulator, avdmanager, config = {}, env = {} } = {}) {
  const binDir = trackTree(await mkdtemp(path.join(tmpdir(), 'aemh-bin-')))
  const workDir = trackTree(await mkdtemp(path.join(tmpdir(), 'aemh-work-')))
  const paths = {
    workDir,
    binDir,
    argvFile: path.join(workDir, 'adb-argv.txt'),
    spawnArgv: path.join(workDir, 'emulator-argv.txt'),
    spawnFlag: path.join(workDir, 'spawned.flag'),
    pidFile: path.join(workDir, 'emulator.pid'),
    stdinFile: path.join(workDir, 'stdin.txt'),
  }
  for (const [name, body] of Object.entries({ adb, emulator, avdmanager })) {
    if (body === undefined) continue
    await writeFakeTool(binDir, name, typeof body === 'function' ? body(paths) : body)
  }
  const rt = createRuntime({
    config: {
      dataDir: { get: () => path.join(workDir, 'data') },
      // The plugin discovers the Android SDK on its own — including by scanning
      // the drive roots — so a host that has one installed would otherwise run
      // the real tools instead of these fakes. A configured root is
      // authoritative: point it at a directory that holds no tools, and the
      // plugin falls back to `PATH`, which is where the fakes live.
      sdkPath: { get: () => workDir },
      ...config,
    },
    exec: undefined,
    logger: QUIET,
    cwd: workDir,
    env: {
      ...process.env,
      PATH: [binDir, process.env.PATH].filter(Boolean).join(path.delimiter),
      // `listAvds` reads the AVD directory before it asks the emulator, so the
      // home is pinned to the throwaway tree: a developer's own AVDs would
      // otherwise join the list every test that starts an emulator reads.
      ANDROID_AVD_HOME: path.join(workDir, 'avd'),
      ...env,
    },
  })
  return { rt, paths }
}

/** An `adb` with nothing attached — the state after an emulator dies. */
const ADB_EMPTY = (p) => [
  { record: p.argvFile },
  { ifSub: 'devices', then: [{ out: 'List of devices attached' }, { exit: 0 }] },
  { exit: 1 },
]

/**
 * A fake `emulator` that only answers `-list-avds`, then fails.
 *
 * @param {...string} avds - the AVD names it lists.
 * @returns {Function} a factory of the fake's steps.
 */
const EMULATOR_LISTS =
  (...avds) =>
  () => [
    { ifSub: '-list-avds', then: [...avds.map((avd) => ({ out: avd })), { exit: 0 }] },
    { exit: 1 },
  ]

/**
 * A fake `emulator` that lists AVDs, records its spawn, then fails silently.
 *
 * @param {...string} avds - the AVD names it lists.
 * @returns {Function} a factory of the fake's steps.
 */
const EMULATOR_FAILS =
  (...avds) =>
  (p) => [
    { ifSub: '-list-avds', then: [...avds.map((avd) => ({ out: avd })), { exit: 0 }] },
    { record: p.spawnArgv },
    { exit: 1 },
  ]

/**
 * The same, but it prints a start banner before failing — the shape a real
 * emulator has when it rejects a snapshot.
 *
 * @param {...string} avds - the AVD names it lists.
 * @returns {Function} a factory of the fake's steps.
 */
const EMULATOR_WARNS =
  (...avds) =>
  (p) => [
    { ifSub: '-list-avds', then: [...avds.map((avd) => ({ out: avd })), { exit: 0 }] },
    { record: p.spawnArgv },
    { out: 'INFO  | starting' },
    { exit: 1 },
  ]


// ---------------------------------------------------------------------------
// Session-workspace path policy
// ---------------------------------------------------------------------------

test('a relative path resolves under the session workspace', () => {
  assert.equal(inside('/work/project', 'artifacts/shot.png'), path.resolve('/work/project', 'artifacts/shot.png'))
  assert.equal(inside('/work/project', 'a/../b.png'), path.resolve('/work/project', 'b.png'))
  assert.equal(inside('/work/project', '.'), path.resolve('/work/project'))
})

test('an absolute path inside the workspace is accepted', () => {
  assert.equal(inside('/work/project', '/work/project/shot.png'), path.resolve('/work/project/shot.png'))
})

test('an absolute path outside the workspace is refused', () => {
  // Observed live: android_screenshot path=/etc/device-sweeper-evil.png was
  // refused with this exact message, before the capture ran.
  assert.throws(() => inside('/work/project', '/etc/shot.png'), /Path escapes the session workspace: \/etc\/shot\.png/)
})

test('a parent-directory traversal is refused', () => {
  assert.throws(() => inside('/work/project', '../../shot.png'), /escapes the session workspace/)
  assert.throws(() => inside('/work/project', 'a/../../../shot.png'), /escapes the session workspace/)
})

test('a sibling directory sharing the workspace prefix is refused', () => {
  // A bare `startsWith(base)` containment check would let this through.
  assert.throws(() => inside('/work/project', '/work/project-evil/shot.png'), /escapes the session workspace/)
})

test('case-insensitive volumes compare the workspace case-insensitively', { skip: process.platform !== 'darwin' && process.platform !== 'win32' }, () => {
  // The default macOS and Windows volumes treat these as the same directory;
  // a byte-wise prefix test would reject a path the user really opened.
  assert.equal(inside('/work/Project', '/work/project/shot.png'), path.resolve('/work/project/shot.png'))
})

// Creating a directory symlink on Windows needs SeCreateSymbolicLinkPrivilege —
// an elevated shell or Developer Mode — so the fixture cannot be built on a
// stock Windows host. `insideForWrite` itself is platform-neutral and does run
// on Windows in the other tests; only the link it has to follow is missing.
test('a symbolic link inside the workspace cannot carry a write outside', { skip: process.platform === 'win32' }, async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'aemh-ws-'))
  const outside = await mkdtemp(path.join(tmpdir(), 'aemh-out-'))
  try {
    await symlink(outside, path.join(workspace, 'link'), 'dir')
    await assert.rejects(() => insideForWrite(workspace, 'link/escaped.txt'), /symbolic link/)
    assert.equal(await insideForWrite(workspace, 'safe/file.txt'), path.join(workspace, 'safe', 'file.txt'))
    await mkdir(path.join(workspace, 'safe'), { recursive: true })
    await assert.rejects(() => insideForWrite(workspace, 'link'), /symbolic link/)
  } finally {
    await rm(workspace, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('a Windows directory junction cannot carry a write outside the workspace', { skip: process.platform !== 'win32' }, async () => {
  // A directory junction needs no SeCreateSymbolicLinkPrivilege, so the link
  // branch is exercisable on a stock Windows host. It also covers a dangling
  // junction: lstat sees the link while realpath would report ENOENT.
  const workspace = await mkdtemp(path.join(tmpdir(), 'aemh-ws-junction-'))
  const outside = await mkdtemp(path.join(tmpdir(), 'aemh-out-junction-'))
  try {
    await symlink(outside, path.join(workspace, 'link'), 'junction')
    await assert.rejects(() => insideForWrite(workspace, 'link/escaped.txt'), /symbolic link/)
    await symlink(path.join(outside, 'missing'), path.join(workspace, 'dangling'), 'junction')
    await assert.rejects(() => insideForWrite(workspace, 'dangling/escaped.txt'), /symbolic link/)
    assert.equal(await insideForWrite(workspace, 'safe/file.txt'), path.join(workspace, 'safe', 'file.txt'))
  } finally {
    await rm(workspace, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Preflight verdict
// ---------------------------------------------------------------------------

test('a failed Gradle check makes the preflight verdict false', () => {
  // Observed live on this machine (Gradle is not on PATH and the session
  // workspace holds no wrapper): the verdict was false with Gradle ok:false.
  const checks = [
    { name: 'Host OS', ok: true },
    { name: 'Gradle', ok: false },
    { name: 'ADB devices', ok: true },
  ]
  assert.equal(preflightOk(checks, { hasReadyTarget: true }), false)
})

test('emulator-only checks are excused only while a target can still be produced', () => {
  // With a ready target every emulator-only check is moot.
  for (const name of ['emulator', 'avdmanager', 'Android Virtual Devices', 'Emulator acceleration']) {
    assert.equal(preflightOk([{ name, ok: false }], { hasReadyTarget: true }), true, `${name} with a ready target`)
  }
  // Without one they are kept only while the plugin could still start an
  // emulator. A missing emulator binary ends that: there is nothing to start,
  // so no emulator-only check stays optional and the verdict is false.
  for (const name of ['emulator', 'avdmanager', 'Android Virtual Devices', 'Emulator acceleration']) {
    assert.equal(
      preflightOk(
        [
          { name, ok: false },
          { name: 'emulator', ok: false },
          { name: 'ADB devices', ok: false },
        ],
        { hasReadyTarget: false, autoStartEmulator: true },
      ),
      false,
      `${name} without a ready target and no emulator to start`,
    )
  }
  // With the emulator binary present, a secondary emulator tool failing is
  // still excused: the plugin can start a target, which is the whole point.
  assert.equal(
    preflightOk(
      [
        { name: 'avdmanager', ok: false },
        { name: 'emulator', ok: true },
        { name: 'ADB devices', ok: false },
      ],
      { hasReadyTarget: false, autoStartEmulator: true },
    ),
    true,
  )
})

test('a missing device is excused only while the plugin can still start one', () => {
  // The device check is optional because `ensureDevice` starts an emulator on
  // demand — so the exemption must be exactly as wide as that recovery. With
  // `autoStartEmulator` off (or with no emulator binary / no AVD) every
  // device-targeted tool refuses, and "ready" becomes a verdict the caller only
  // discovers is wrong on its first real call.
  const canRecover = [
    { name: 'Gradle', ok: true },
    { name: 'emulator', ok: true },
    { name: 'Android Virtual Devices', ok: true },
    { name: 'ADB devices', ok: false },
  ]
  assert.equal(preflightOk(canRecover, { hasReadyTarget: false, autoStartEmulator: true }), true)
  assert.equal(
    preflightOk(canRecover, { hasReadyTarget: false, autoStartEmulator: false }),
    false,
    'auto-start off must not report ready with no device',
  )
  // No emulator binary and no AVD: there is nothing to auto-start either.
  assert.equal(
    preflightOk(
      [
        { name: 'emulator', ok: false },
        { name: 'Android Virtual Devices', ok: false },
        { name: 'ADB devices', ok: false },
      ],
      { hasReadyTarget: false, autoStartEmulator: true },
    ),
    false,
  )
  // A ready device makes the device check moot, whatever auto-start says.
  assert.equal(
    preflightOk([{ name: 'ADB devices', ok: true }], { hasReadyTarget: true, autoStartEmulator: false }),
    true,
  )
})

test('a host with no AVDs and no devices is still not ready', () => {
  const checks = [
    { name: 'Android Virtual Devices', ok: false },
    { name: 'ADB devices', ok: false },
  ]
  assert.equal(preflightOk(checks, { hasReadyTarget: false }), false)
})

// ---------------------------------------------------------------------------
// Target selection: unauthorized, offline, absent, ambiguous
// ---------------------------------------------------------------------------

test('adb parsing keeps the unauthorized and offline states verbatim', () => {
  const devices = parseAdbDevices(
    ['List of devices attached', 'emulator-5556          unauthorized', 'emulator-5558          offline', ''].join('\n'),
  )
  assert.deepEqual(
    devices.map((item) => [item.serial, item.state]),
    [
      ['emulator-5556', 'unauthorized'],
      ['emulator-5558', 'offline'],
    ],
  )
})

test('an implicit pick ignores unauthorized and offline devices', async () => {
  const { rt } = await toolchain({
    adb: (p) =>
      adbBody({
        argvFile: p.argvFile,
        devices: ['emulator-5556          unauthorized', 'emulator-5558          offline'],
      }),
  })
  await assert.rejects(() => pickDevice(rt, {}), /No ready Android device or emulator found\./)
})

test('an explicit serial in a non-ready state is refused with its state', async () => {
  const { rt } = await toolchain({
    adb: (p) => adbBody({ argvFile: p.argvFile, devices: ['emulator-5556          unauthorized'] }),
  })
  await assert.rejects(() => pickDevice(rt, { serial: 'emulator-5556' }), /not ready: emulator-5556 \(unauthorized\)/)
})

test('an explicit serial that is absent is never retargeted', async () => {
  // The crash-recovery case: the emulator died, so its serial is gone from
  // `adb devices`. Observed live for screenshot, logs and ui_describe — all
  // three failed with this message instead of falling back to another device.
  const { rt } = await toolchain({ adb: ADB_EMPTY })
  await assert.rejects(() => pickDevice(rt, { serial: 'emulator-5556' }), /Android device not found: emulator-5556/)
})

test('a malformed serial is refused before it reaches adb', async () => {
  const { rt } = await toolchain({ adb: [{ exit: 0 }] })
  await assert.rejects(() => pickDevice(rt, { serial: 'emulator-5554; rm -rf /' }), /Invalid Android device serial/)
})

test('an implicit pick prefers a ready emulator over a ready USB device', async () => {
  const { rt } = await toolchain({
    adb: (p) => adbBody({ argvFile: p.argvFile, devices: [USB_DEVICE, EMULATOR_DEVICE] }),
  })
  const device = await pickDevice(rt, {})
  assert.equal(device.serial, 'emulator-5554')
  assert.equal(device.kind, 'emulator')
})

test('ensureDevice refuses instead of starting an emulator when autoStartEmulator is off', async () => {
  // The concrete cost of the preflight defect above: the verdict says ready,
  // and the very next device call says nothing is ready.
  const { rt } = await toolchain({
    adb: (p) => adbBody({ argvFile: p.argvFile, devices: ['emulator-5556          unauthorized'] }),
    emulator: EMULATOR_LISTS('Pixel_10'),
    config: { autoStartEmulator: { get: () => false } },
  })
  await assert.rejects(() => ensureDevice(rt, {}), /autoStartEmulator is disabled/)
})

test('the log and screenshot providers surface a vanished serial and capture nothing', async () => {
  for (const [label, call] of [
    ['android_logs', (rt) => logs(rt, { serial: 'emulator-5556' })],
    ['android_screenshot', (rt) => shot(rt, { serial: 'emulator-5556' })],
  ]) {
    const { rt, paths } = await toolchain({ adb: ADB_EMPTY })
    await assert.rejects(() => call(rt), /Android device not found: emulator-5556/, label)
    const invocations = await argvs(paths.argvFile)
    assert.equal(
      invocations.some((argv) => argv.includes('logcat') || argv.includes('exec-out')),
      false,
      `${label} must not reach the device after the target vanished`,
    )
  }
})

// ---------------------------------------------------------------------------
// Logcat: tail size, filtering and the rendering cap
// ---------------------------------------------------------------------------

/** Log lines used below, chosen so the applicationId filter is unambiguous. */
const LOGCAT = [
  '10-17 23:00:00.000 I/com.example.app( 100): started',
  '10-17 23:00:01.000 I/other.service( 101): unrelated chatter',
  '10-17 23:00:02.000 I/com.example.app( 100): stopped',
]

/** A runtime serving {@link LOGCAT} from a healthy USB device. */
async function logsRuntime(config = {}) {
  return toolchain({
    adb: (p) => adbBody({ argvFile: p.argvFile, devices: [USB_DEVICE], logcat: LOGCAT }),
    config,
  })
}

test('the default log tail comes from the logTailLines setting', async () => {
  const { rt, paths } = await logsRuntime({ logTailLines: { get: () => 7 } })
  const result = await logs(rt, { serial: 'R58M12ABCDE' })
  assert.equal(result.lines, 7)
  assert.deepEqual(await argvWith(paths.argvFile, 'logcat'), [
    '-s',
    'R58M12ABCDE',
    'logcat',
    '-d',
    '-v',
    'time',
    '-t',
    '7',
  ])
})

test('an explicit line count wins over the setting', async () => {
  const { rt, paths } = await logsRuntime({ logTailLines: { get: () => 7 } })
  const result = await logs(rt, { serial: 'R58M12ABCDE', lines: 3 })
  assert.equal(result.lines, 3)
  assert.equal((await argvWith(paths.argvFile, 'logcat')).at(-1), '3')
})

test('the line count is clamped to 1..5000', async () => {
  const { rt, paths } = await logsRuntime()
  // Observed live: lines=99999 ran `logcat -t 5000`, lines=0 ran `-t 1`.
  assert.equal((await logs(rt, { serial: 'R58M12ABCDE', lines: 99999 })).lines, 5000)
  assert.equal((await logs(rt, { serial: 'R58M12ABCDE', lines: 0 })).lines, 1)
  assert.equal((await logs(rt, { serial: 'R58M12ABCDE', lines: -5 })).lines, 1)
  const requested = (await argvs(paths.argvFile)).filter((argv) => argv.includes('logcat')).map((argv) => argv.at(-1))
  assert.deepEqual(requested, ['5000', '1', '1'])
})

test('a non-finite line count never reaches adb as -t NaN', async () => {
  // `Math.max(1, Math.min(NaN, 5000))` is NaN, and `String(NaN)` became the
  // literal argument "-t NaN". The registry's `integer` schema already refuses
  // this from the model, so this pins the programmatic path.
  const { rt, paths } = await logsRuntime()
  assert.equal((await logs(rt, { serial: 'R58M12ABCDE', lines: Number.NaN })).lines, 5000)
  const requested = (await argvs(paths.argvFile)).filter((argv) => argv.includes('logcat')).map((argv) => argv.at(-1))
  assert.equal(requested.includes('NaN'), false, `adb must never see -t NaN: ${JSON.stringify(requested)}`)
})

test('an applicationId filters the tail and is validated first', async () => {
  const { rt } = await logsRuntime()
  const result = await logs(rt, { serial: 'R58M12ABCDE', applicationId: 'com.example.app' })
  assert.equal(result.applicationId, 'com.example.app')
  assert.equal(result.output.split('\n').filter(Boolean).length, 2)
  assert.match(result.output, /started/)
  assert.match(result.output, /stopped/)
  assert.doesNotMatch(result.output, /unrelated chatter/)
  await assert.rejects(
    () => logs(rt, { serial: 'R58M12ABCDE', applicationId: 'not a package' }),
    /Invalid Android application id/,
  )
})

test('the limit argument caps the rendered output with an explicit marker', async () => {
  const { rt } = await logsRuntime()
  const full = (await logs(rt, { serial: 'R58M12ABCDE' })).output
  const capped = (await logs(rt, { serial: 'R58M12ABCDE', limit: 25 })).output
  assert.equal(capped, `${full.slice(0, 25)}\n...[truncated ${full.length - 25} characters]`)
})

// ---------------------------------------------------------------------------
// Screenshots
// ---------------------------------------------------------------------------

/** A runtime whose fake adb answers `screencap` with a PNG signature. */
async function shotRuntime() {
  return toolchain({ adb: (p) => adbBody({ argvFile: p.argvFile, devices: [USB_DEVICE], png: true }) })
}

test('an explicit relative path is written under the session workspace', async () => {
  const { rt, paths } = await shotRuntime()
  const capture = await shot(rt, { serial: 'R58M12ABCDE', path: 'artifacts/shot.png' })
  assert.equal(capture.path, path.join('artifacts', 'shot.png'))
  assert.equal(capture.absolutePath, path.join(paths.workDir, 'artifacts', 'shot.png'))
  assert.equal(capture.bytes, 16)
  const bytes = await readFile(capture.absolutePath)
  assert.equal(bytes.byteLength, 16)
  assert.deepEqual(bytes.subarray(0, 8), PNG_MAGIC)
})

test('the default path lands under the configured data directory', async () => {
  const { rt } = await shotRuntime()
  const capture = await shot(rt, { serial: 'R58M12ABCDE' })
  assert.match(capture.path, /^data[\\/]screenshots[\\/].+\.png$/)
  assert.match(capture.path, /-R58M12ABCDE-[0-9a-f]+\.png$/)
  assert.deepEqual((await readFile(capture.absolutePath)).subarray(0, 8), PNG_MAGIC)
})

// A device with more than one display prints its `screencap` warning to stdout,
// and `adb exec-out` forwards it, so the stream is "chatter + PNG". Writing it
// verbatim produced a file no image tool could open while the tool still
// reported success (pre-release audit B-1, reproduced on Pixel_10_Pro_Fold).
const MULTI_DISPLAY_WARNING =
  '[Warning] Multiple displays were found, but no display id was specified! Defaulting to the first display found, however this default is not guaranteed to be consistent across captures. A display id should be specified.\n'

test('a device warning before the PNG is stripped from the written file', async () => {
  const { rt } = await toolchain({
    adb: (p) =>
      adbBody({
        argvFile: p.argvFile,
        devices: [USB_DEVICE],
        screencapPrefix: MULTI_DISPLAY_WARNING,
      }),
  })
  const capture = await shot(rt, { serial: 'R58M12ABCDE', path: 'artifacts/shot.png' })
  const bytes = await readFile(capture.absolutePath)
  assert.deepEqual(bytes.subarray(0, 8), PNG_MAGIC, 'the file must start with the PNG signature')
  assert.equal(bytes.includes('Multiple displays'), false, 'the device chatter must not reach the file')
  assert.equal(capture.bytes, bytes.byteLength)
})

test('a capture with no PNG at all is refused instead of written', async () => {
  const { rt } = await toolchain({
    adb: (p) =>
      adbBody({
        argvFile: p.argvFile,
        devices: [USB_DEVICE],
        png: false,
        screencapPrefix: 'ERROR: could not get idle state.\n',
      }),
  })
  await assert.rejects(
    () => shot(rt, { serial: 'R58M12ABCDE', path: 'artifacts/shot.png' }),
    /screencap produced no PNG image data/,
  )
})

// Skipped on Windows because the contract is POSIX signal semantics: the fake
// wedges in a `trap "" TERM` loop, and Windows has no signal handler to trap —
// `kill()` there is `TerminateProcess`, so there is no escalation to observe.
test('a capture that ignores SIGTERM still settles at its deadline', { skip: process.platform === 'win32', timeout: 20_000 }, async () => {
  const { rt } = await toolchain({
    adb: (p) => adbBody({ argvFile: p.argvFile, devices: [USB_DEVICE], screencapHangs: true }),
  })
  const started = Date.now()
  await assert.rejects(
    () => shot(rt, { serial: 'R58M12ABCDE', timeoutMs: 300 }),
    (error) => {
      assert.match(error.message, /timed out|screencap/i)
      return true
    },
  )
  const elapsed = Date.now() - started
  // 300ms deadline + the 2s SIGTERM->SIGKILL grace + the 500ms drain window.
  // The old hand-rolled spawn never settled at all, so any bound proves the fix.
  assert.ok(elapsed < 10_000, `the capture must settle at its deadline, not hang: ${elapsed}ms`)
})

test('an escaping screenshot path is refused before the capture runs', async () => {
  const { rt, paths } = await shotRuntime()
  await assert.rejects(
    () => shot(rt, { serial: 'R58M12ABCDE', path: '/etc/shot.png' }),
    /Path escapes the session workspace/,
  )
  await assert.rejects(
    () => shot(rt, { serial: 'R58M12ABCDE', path: '../../shot.png' }),
    /Path escapes the session workspace/,
  )
  const invocations = await argvs(paths.argvFile)
  assert.equal(
    invocations.some((argv) => argv.includes('exec-out')),
    false,
    'no capture may run for a refused path',
  )
  // The path is resolved before the device is, so not even the device list is
  // read: a refusal must not be able to start an emulator on the way.
  assert.deepEqual(invocations, [], 'a refused path must not reach adb at all')
})

// ---------------------------------------------------------------------------
// Emulator lifecycle
// ---------------------------------------------------------------------------

test('start_emulator never reuses an existing target by serial', async () => {
  // Both fakes record, so the empty-argv assertion below can actually fail: a
  // fake without a `record` step never creates the file, and `argvs()` then
  // answers `[]` no matter what the tool spawned.
  const { rt, paths } = await toolchain({
    adb: (p) => [{ record: p.argvFile }, { exit: 0 }],
    emulator: (p) => [{ record: p.spawnArgv }, { exit: 0 }],
  })
  await assert.rejects(() => startEmulator(rt, { serial: 'emulator-5554' }), /always starts a new emulator/)
  assert.deepEqual(await argvs(paths.argvFile), [], 'the refusal happens before any tool is spawned')
  assert.deepEqual(await argvs(paths.spawnArgv), [], 'the refusal happens before any tool is spawned')
})

test('stop_emulator kills through the adb console and reports an unreachable one', async () => {
  const { rt, paths } = await toolchain({ adb: (p) => [{ record: p.argvFile }, { exit: 0 }] })
  assert.deepEqual(await stopEmulator(rt, { serial: 'emulator-5556' }), { stopped: true, serial: 'emulator-5556' })
  assert.deepEqual(await argvWith(paths.argvFile, 'emu'), ['-s', 'emulator-5556', 'emu', 'kill'])
  await assert.rejects(() => stopEmulator(rt, { serial: 'bad;serial' }), /Invalid Android device serial/)
})

test('stop_emulator surfaces a vanished emulator instead of claiming success', async () => {
  // Observed live after emulator-5556 died on its own: `adb emu kill` could not
  // reach the console port, and the message said so rather than reporting a
  // stop that never happened.
  const { rt } = await toolchain({
    adb: [{ err: 'error: could not connect to TCP port 5556: Connection refused' }, { exit: 1 }],
  })
  await assert.rejects(
    () => stopEmulator(rt, { serial: 'emulator-5556' }),
    /could not connect to TCP port 5556: Connection refused/,
  )
})

test('an AVD that is already running is refused by name, not restarted', async () => {
  const { rt, paths } = await toolchain({
    adb: (p) => adbBody({ argvFile: p.argvFile, devices: [EMULATOR_DEVICE], avdName: 'Pixel_10' }),
    emulator: EMULATOR_FAILS('Pixel_10'),
  })
  await assert.rejects(() => startEmulator(rt, { avd: 'Pixel_10' }), /is already running as emulator-5554/)
  assert.deepEqual(await argvs(paths.spawnArgv), [], 'the running AVD must not be started a second time')
})

test('an unknown AVD name is refused instead of falling back to the first AVD', async () => {
  // Observed live: `android_start_emulator avd="NoSuchAvd_zzz"` answered
  // `Android AVD "Pixel_10" is already running as emulator-5554`, i.e. pickAvd
  // had resolved the request to a *different* AVD. On a host where that first
  // AVD is not running, the tool would start the wrong emulator and the caller
  // would never learn which device it is actually talking to.
  const { rt, paths } = await toolchain({
    adb: ADB_EMPTY,
    emulator: EMULATOR_WARNS('Alpha_AVD', 'Beta_AVD'),
  })
  await assert.rejects(
    () => startEmulator(rt, { avd: 'Nonexistent_AVD' }),
    /Android AVD "Nonexistent_AVD" not found\. Available AVDs: Alpha_AVD, Beta_AVD\./,
  )
  assert.deepEqual(await argvs(paths.spawnArgv), [], 'no emulator may be spawned for an AVD that does not exist')
})

test('a configured default that matches no AVD refuses to guess among several', async () => {
  // The fallback to the first AVD is only safe when there is exactly one
  // candidate (or when no name was asked for at all). With several installed,
  // starting an arbitrary one would silently target a different emulator.
  const { rt, paths } = await toolchain({
    adb: ADB_EMPTY,
    emulator: EMULATOR_WARNS('Alpha_AVD', 'Beta_AVD'),
  })
  rt.settings.defaultAvd = 'Not_Installed_Anymore'
  await assert.rejects(() => startEmulator(rt, {}), /was not found and multiple AVDs are installed: Alpha_AVD, Beta_AVD/)
  assert.deepEqual(await argvs(paths.spawnArgv), [], 'no emulator may be spawned when the default is ambiguous')
})

test('a unique substring of the configured default still resolves', async () => {
  const { rt, paths } = await toolchain({
    adb: ADB_EMPTY,
    emulator: EMULATOR_WARNS('Alpha_AVD', 'Beta_AVD'),
  })
  rt.settings.defaultAvd = 'Beta'
  await assert.rejects(() => startEmulator(rt, {}), /exited during startup/)
  const [argv] = await argvs(paths.spawnArgv)
  assert.deepEqual(argv, ['-avd', 'Beta_AVD', '-no-audio', '-no-boot-anim', '-crash-report-mode', 'disabled'])
})

test('a substring of the configured default is refused when it matches several AVDs', async () => {
  const { rt, paths } = await toolchain({
    adb: ADB_EMPTY,
    emulator: EMULATOR_WARNS('Pixel_8', 'Pixel_10'),
  })
  rt.settings.defaultAvd = 'Pixel'
  await assert.rejects(() => startEmulator(rt, {}), /matches more than one AVD: Pixel_8, Pixel_10/)
  assert.deepEqual(await argvs(paths.spawnArgv), [])
})

test('pickDevice refuses to guess between multiple ready emulators', async () => {
  const { rt } = await toolchain({
    adb: (p) => adbBody({ argvFile: p.argvFile, devices: [
      'emulator-5554          device product:sdk model:sdk device:emu transport_id:1',
      'emulator-5556          device product:sdk model:sdk device:emu transport_id:2',
    ] }),
  })
  await assert.rejects(() => pickDevice(rt, {}), /Multiple Android emulators are ready: emulator-5554, emulator-5556/)
})

test('pickDevice refuses to guess between multiple ready physical devices', async () => {
  const { rt } = await toolchain({
    adb: (p) => adbBody({ argvFile: p.argvFile, devices: [
      'phone-A          device usb:1 transport_id:1',
      'phone-B          device usb:2 transport_id:2',
    ] }),
  })
  await assert.rejects(() => pickDevice(rt, {}), /Multiple Android devices are ready: phone-A, phone-B/)
})

test('ensureDevice refuses a serial paired with a different avd name', async () => {
  const { rt } = await toolchain({
    adb: (p) => adbBody({ argvFile: p.argvFile, devices: [EMULATOR_DEVICE], avdName: 'Pixel_10' }),
  })
  await assert.rejects(
    () => ensureDevice(rt, { serial: 'emulator-5554', avd: 'Pixel_9' }),
    /is running AVD "Pixel_10", not the requested AVD "Pixel_9"/,
  )
  const ok = await ensureDevice(rt, { serial: 'emulator-5554', avd: 'Pixel_10' })
  assert.equal(ok.serial, 'emulator-5554')
})

test('ensureDevice refuses an avd name when the serial belongs to a physical device', async () => {
  const { rt } = await toolchain({ adb: (p) => adbBody({ argvFile: p.argvFile, devices: [USB_DEVICE] }) })
  await assert.rejects(
    () => ensureDevice(rt, { serial: 'R58M12ABCDE', avd: 'Pixel_10' }),
    /is not an emulator, so it cannot be the requested AVD "Pixel_10"/,
  )
})

test('a stale configured serial fails instead of starting another emulator', async () => {
  // `pickDevice` treats defaultSerial as an explicit request. Swallowing its
  // "not found" error used to start a fresh emulator even though a ready USB
  // device was attached, and the caller was never told which target it got.
  const { rt, paths } = await toolchain({
    adb: (p) =>
      adbBody({
        argvFile: p.argvFile,
        devices: ['R58M12ABCDE            device usb:1 transport_id:2'],
      }),
    emulator: EMULATOR_FAILS('Alpha_AVD'),
  })
  rt.settings.defaultSerial = 'emulator-9999'
  await assert.rejects(() => ensureDevice(rt, {}), /Android device not found: emulator-9999/)
  assert.deepEqual(await argvs(paths.spawnArgv), [], 'no emulator may be started when a ready device exists')
})

test('a partial AVD name does not silently select another AVD', async () => {
  // The contract says an explicitly requested AVD that does not exist must
  // fail. Substring matching turned `avd: "Pixel"` into `Pixel_10` and told the
  // caller nothing about the substitution.
  const { rt, paths } = await toolchain({
    adb: ADB_EMPTY,
    emulator: EMULATOR_FAILS('Pixel_10'),
  })
  await assert.rejects(() => startEmulator(rt, { avd: 'Pixel' }), /Android AVD "Pixel" not found/)
  assert.deepEqual(await argvs(paths.spawnArgv), [], 'no emulator may be spawned for a partial name')
})

test('an exact AVD name wins over a longer name that contains it', async () => {
  // `includes` alone resolves "Pixel" to "Pixel_10" even when an AVD literally
  // called "Pixel" exists, which is the same wrong-device failure by another route.
  const { rt, paths } = await toolchain({
    adb: ADB_EMPTY,
    emulator: EMULATOR_WARNS('Pixel_10', 'Pixel'),
  })
  await assert.rejects(() => startEmulator(rt, { avd: 'Pixel' }), /exited during startup/)
  const [argv] = await argvs(paths.spawnArgv)
  assert.deepEqual(argv, ['-avd', 'Pixel', '-no-audio', '-no-boot-anim', '-crash-report-mode', 'disabled'])
})

test('an AVD name is trimmed before it is matched and passed to -avd', async () => {
  // The name reaches `emulator -avd` and the transcript file name, and a caller
  // that wraps it in spaces means the name itself. Trimming after validating
  // made `'   '` look valid and then passed an empty name on.
  const { rt, paths } = await toolchain({
    adb: ADB_EMPTY,
    emulator: EMULATOR_WARNS('Pixel_10'),
  })
  await assert.rejects(() => startEmulator(rt, { avd: '  Pixel_10  ' }), /exited during startup/)
  const [argv] = await argvs(paths.spawnArgv)
  assert.deepEqual(argv, ['-avd', 'Pixel_10', '-no-audio', '-no-boot-anim', '-crash-report-mode', 'disabled'])
})

test('a blank AVD name is refused before an emulator is spawned', async () => {
  // The fake records its spawn, so the assertion below is not vacuous.
  const { rt, paths } = await toolchain({
    adb: ADB_EMPTY,
    emulator: (p) => [
      { ifSub: '-list-avds', then: [{ out: 'Pixel_10' }, { exit: 0 }] },
      { record: p.spawnArgv },
      { exit: 1 },
    ],
  })
  await assert.rejects(() => startEmulator(rt, { avd: '   ' }), /Invalid Android AVD name/)
  assert.deepEqual(await argvs(paths.spawnArgv), [], 'no emulator may be spawned for a blank name')
})

test('bootTimeoutSeconds is seconds and the call override is milliseconds', () => {
  // Pinned directly rather than by counting polls: a poll count depends on the
  // machine's timing and on the poll cadence, neither of which is this contract.
  assert.equal(bootTimeoutMs(undefined, 3), 3_000)
  assert.equal(bootTimeoutMs(100, 5), 100)
  assert.throws(() => bootTimeoutMs(0, 5), /Invalid timeoutMs: 0/)
  assert.throws(() => bootTimeoutMs(-1, 5), /Invalid timeoutMs: -1/)
})

test('an explicit timeoutMs overrides the bootTimeoutSeconds setting', { timeout: 30_000 }, async () => {
  const { rt } = await toolchain({
    adb: (p) => adbBody({ argvFile: p.argvFile, devices: [EMULATOR_DEVICE], boot: '0' }),
    // The setting is deliberately far larger than the override: if timeoutMs
    // were ignored (the old defect), this call would wait ~60s and the test
    // would hit its own 30s timeout. A matching error message alone could not
    // tell the two apart.
    config: { bootTimeoutSeconds: { get: () => 60 } },
  })
  const started = Date.now()
  await assert.rejects(
    () => ensureDevice(rt, { serial: 'emulator-5554', timeoutMs: 100 }),
    /Emulator boot deadline reached before emulator-5554 finished booting/,
  )
  const elapsed = Date.now() - started
  assert.ok(elapsed >= 100, `the call must honour the 100ms deadline (took ${elapsed}ms)`)
  assert.ok(elapsed < 1_500, `the 100ms override must be a hard bound, not a 10s probe later (took ${elapsed}ms)`)
})

test('a transport failure during a boot probe is rethrown, not reported as a wedged shell', { timeout: 30_000 }, async () => {
  // adb's client exits non-zero when the device is offline. shellError records
  // that exit code for every failure, so before the transport marker existed
  // this looked like a device-side shell failure and the wait blamed a wedged
  // shell at the boot deadline. The real reason must surface immediately.
  const { rt } = await toolchain({
    adb: (p) => adbBody({ argvFile: p.argvFile, devices: [EMULATOR_DEVICE], bootError: 'error: device offline' }),
    config: { bootTimeoutSeconds: { get: () => 5 } },
  })
  const started = Date.now()
  await assert.rejects(
    () => ensureDevice(rt, { serial: 'emulator-5554', timeoutMs: 4_000 }),
    (error) => {
      assert.equal(error.transport, true)
      assert.match(error.message, /device offline/)
      assert.doesNotMatch(error.message, /Emulator boot deadline reached|not answering/)
      return true
    },
  )
  assert.ok(Date.now() - started < 3_000, 'the transport failure must not burn the boot deadline')
})

test('a wedged shell is reported as unresponsive, not as a slow boot', { timeout: 30_000 }, async () => {
  // A device that is attached but whose `getprop` never succeeds is not a slow
  // boot — waiting longer will not help — so the message must say so and point
  // at the device being stuck rather than at bootTimeoutMs.
  const { rt } = await toolchain({
    adb: (p) => adbBody({ argvFile: p.argvFile, devices: [EMULATOR_DEVICE], bootSilent: true }),
    config: { bootTimeoutSeconds: { get: () => 5 } },
  })
  await assert.rejects(() => ensureDevice(rt, { serial: 'emulator-5554', timeoutMs: 300 }), (error) => {
    assert.match(error.message, /Emulator boot deadline reached while emulator-5554 was not answering/)
    assert.match(error.message, /Retry once it settles rather than raising bootTimeoutMs/)
    assert.doesNotMatch(error.message, /may still finish booting after this call returns/)
    return true
  })
})

test('a new emulator stuck in unauthorized burns the boot timeout, then names the state', { timeout: 30_000 }, async () => {
  // Pinned defect: `startedEmulatorCandidates` only accepts `device`-state
  // emulators, so an unauthorized one is never a candidate. The start never
  // reports the real problem — it polls until the timeout and only then
  // mentions `unauthorized`, in the parenthesised detail line. `isBootComplete`
  // is not even attempted against it.
  const { rt, paths } = await toolchain({
    adb: (p) =>
      adbBody({
        argvFile: p.argvFile,
        flag: p.spawnFlag,
        appearing: ['emulator-5558          unauthorized'],
      }),
    emulator: (p) => [
      { ifSub: '-list-avds', then: [{ out: 'Alpha_AVD' }, { exit: 0 }] },
      { write: [p.spawnFlag, ''] },
      { pidTo: p.pidFile },
      { out: 'INFO  | starting' },
      { sleep: 60 },
    ],
    config: { bootTimeoutSeconds: { get: () => 1 } },
  })
  // Pre-create the marker the fake adb reads: the start polls immediately, so
  // the assertion must not depend on the fake emulator winning that race.
  await writeFile(paths.spawnFlag, '', 'utf8')
  try {
    await assert.rejects(
      () => startEmulator(rt, {}),
      (error) => {
        // The deadline message must name the blocker and say what happened to
        // the process: this call gives up on the boot, so the emulator it
        // started is terminated rather than described as possibly still
        // booting.
        assert.match(error.message, /Emulator boot deadline reached before Android finished booting/)
        assert.match(error.message, /emulator-5558:unauthorized/)
        assert.match(error.message, /was terminated/)
        assert.doesNotMatch(error.message, /may still finish booting/)
        return true
      },
    )
  } finally {
    // The start terminates the emulator it spawned; this is only the safety net
    // for the case where the fake outlived the assertion, not the expected path.
    const pid = Number((await readFile(paths.pidFile, 'utf8').catch(() => '')).trim())
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // The fake had already exited.
      }
    }
  }
})

// ---------------------------------------------------------------------------
// AVD creation
// ---------------------------------------------------------------------------

test('the default system image is the android-35 default image', () => {
  // This machine carries android-37.0 and android-37.2
  // google_apis_playstore_ps16k images only, so the plugin default below names
  // a package that is not installed: `android_create_avd` without an explicit
  // packageId always fails here, and preflight echoes the uninstalled id under
  // "Android plugin defaults" without checking it.
  const settings = readSettings({}, {})
  assert.equal(settings.apiLevel, '35')
  assert.equal(settings.systemImageVariant, 'default')
  const expectedAbi = process.arch === 'arm64' ? 'arm64-v8a' : 'x86_64'
  assert.equal(systemImagePackage(settings), `system-images;android-35;default;${expectedAbi}`)
})

test('create_avd answers avdmanager down the "no" path and surfaces its refusal', async () => {
  // Observed live: the real avdmanager replied "Package path is not valid.
  // Valid system image paths are: …". The contract that matters is that the
  // plugin never lets that prompt turn into a multi-gigabyte download.
  const { rt, paths } = await toolchain({
    avdmanager: (p) => [
      { stdinTo: p.stdinFile },
      { err: 'Error: Package path is not valid. Valid system image paths are:' },
      { err: 'system-images;android-37.0;google_apis_playstore_ps16k;arm64-v8a' },
      { exit: 1 },
    ],
  })
  await assert.rejects(
    () => createAvd(rt, { name: 'probe_avd', packageId: 'system-images;android-35;default;arm64-v8a' }),
    /Package path is not valid/,
  )
  assert.equal(await readFile(paths.stdinFile, 'utf8'), 'no\n')
})

test('create_avd names the installed images instead of forwarding avdmanager', async () => {
  // Observed live on this machine: the settings' default image
  // (`system-images;android-35;default;arm64-v8a`) is not installed, and the
  // real avdmanager answered "Package path is not valid. Valid system image
  // paths are: … null" — a message that names no way forward and ends in a
  // stray "null". The SDK tree already says which images exist, so the refusal
  // names the requested image, the installed ones and the setting that picks
  // one, and avdmanager is never spawned.
  const { rt, paths } = await toolchain({ avdmanager: (p) => [{ record: p.argvFile }] })
  const sdk = path.join(rt.cwd, 'sdk')
  await mkdir(path.join(sdk, 'system-images', 'android-37.2', 'google_apis_playstore_ps16k', 'arm64-v8a'), {
    recursive: true,
  })
  // The runtime carries no `config` of its own — it is the projection, not the
  // entry — so the pinned runtime is built from the same live references the
  // fixture used, with only `sdkPath` replaced. Spreading `rt.config` was a
  // no-op that silently dropped `dataDir` and pointed the runtime at the
  // developer's real ~/.dsh data root.
  const pinned = createRuntime({
    config: {
      dataDir: { get: () => path.join(rt.cwd, 'data') },
      sdkPath: { get: () => sdk },
    },
    env: rt.env,
    cwd: rt.cwd,
  })
  await assert.rejects(
    () => createAvd(pinned, { name: 'probe_avd', packageId: 'system-images;android-35;default;arm64-v8a' }),
    /System image "system-images;android-35;default;arm64-v8a" is not installed\. Installed system images: system-images;android-37\.2;google_apis_playstore_ps16k;arm64-v8a/,
  )
  assert.deepEqual(await argvs(paths.argvFile), [])
})

test('create_avd refuses an invalid AVD name before spawning avdmanager', async () => {
  const { rt, paths } = await toolchain({ avdmanager: (p) => [{ record: p.argvFile }] })
  await assert.rejects(() => createAvd(rt, { name: 'bad;name' }), /Invalid Android AVD name/)
  assert.deepEqual(await argvs(paths.argvFile), [])
})

test('create_avd refuses a blank AVD name before spawning avdmanager', async () => {
  // Validating before trimming let a name of nothing but spaces pass and then
  // become `avdmanager ... --name ""`.
  const { rt, paths } = await toolchain({ avdmanager: (p) => [{ record: p.argvFile }] })
  await assert.rejects(() => createAvd(rt, { name: '   ' }), /Invalid Android AVD name/)
  assert.deepEqual(await argvs(paths.argvFile), [])
})
