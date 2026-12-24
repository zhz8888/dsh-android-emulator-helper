import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRuntime } from '../lib/runtime.js'
import { launch, parseResolvedActivity, processRunning, resumedComponents } from '../lib/providers/app.js'
import { writeFakeTool } from './helpers/fake-tool.mjs'

/** A healthy USB device: waitForReadyTarget returns it without a boot poll. */
const USB_SERIAL = 'R58M12ABCDE'
const USB_LINE = USB_SERIAL + '           device usb:336592896X product:oriole model:Pixel_6 device:oriole transport_id:2'

async function fakeLaunchAdb(options = {}) {
  const binDir = await mkdtemp(path.join(tmpdir(), 'aemh-lv-bin-'))
  const stateDir = await mkdtemp(path.join(tmpdir(), 'aemh-lv-state-'))
  const dataDir = await mkdtemp(path.join(tmpdir(), 'aemh-lv-data-'))
  const state = (name) => path.join(stateDir, name)
  await writeFile(state('resolve.txt'), options.resolve ?? '', 'utf8')
  await writeFile(state('am.txt'), options.am ?? '', 'utf8')
  await writeFile(state('monkey.txt'), options.monkey ?? 'Events injected: 1\n', 'utf8')
  await writeFile(state('dumpsys.txt'), options.dumpsys ?? '', 'utf8')
  await writeFile(state('ps.txt'), options.ps ?? 'USER PID PPID VSZ RSS WCHAN ADDR S NAME\nu0_a100 1234 1 10 10 0 0 S com.example.app\n', 'utf8')
  await writeFile(state('pidof.txt'), options.pidof ?? '', 'utf8')
  if (options.psFail) await writeFile(state('ps-fails'), '', 'utf8')
  await writeFakeTool(binDir, 'adb', [
    { record: state('argv.log') },
    { ifSub: 'devices', then: [{ out: 'List of devices attached' }, { out: USB_LINE }, { exit: 0 }] },
    { ifArg: [3, 'shell'], then: [
      { ifRest: { pattern: 'getprop sys.boot_completed' }, then: [{ out: '1' }, { exit: 0 }] },
      { ifRest: { pattern: 'cmd package resolve-activity*' }, then: [{ cat: state('resolve.txt') }, { exit: 0 }] },
      { ifRest: { pattern: 'am start -W*' }, then: [{ cat: state('am.txt') }, { exit: 0 }] },
      { ifRest: { pattern: 'monkey *' }, then: [{ cat: state('monkey.txt') }, { exit: 0 }] },
      { ifRest: { pattern: 'dumpsys activity activities' }, then: [{ cat: state('dumpsys.txt') }, { exit: 0 }] },
      { ifRest: { pattern: 'ps -A' }, then: [{ ifFile: state('ps-fails'), then: [{ exit: 1 }] }, { cat: state('ps.txt') }, { exit: 0 }] },
      { ifRest: { pattern: 'pidof *' }, then: [{ cat: state('pidof.txt') }, { exit: 0 }] },
      { exit: 0 },
    ] },
    { exit: 1 },
  ])
  const rt = createRuntime({
    config: { dataDir: { get: () => dataDir }, bootTimeoutSeconds: { get: () => 5 }, sdkPath: { get: () => dataDir } },
    exec: undefined,
    logger: { info() {}, warn() {}, error() {} },
    env: { ...process.env, PATH: [binDir, process.env.PATH].filter(Boolean).join(path.delimiter), ANDROID_AVD_HOME: path.join(dataDir, 'avd') },
  })
  return { rt, argv: async () => { const text = await readFile(state('argv.log'), 'utf8').catch(() => ''); return text.split('\n').filter((line) => line.length > 0).map((line) => 'ARGV ' + line.split('|').slice(0, -1).map((argument) => '[' + argument + ']').join(' ')) } }
}

test('resolved activity and resumed components are parsed and normalized', () => {
  assert.equal(parseResolvedActivity('priority=0 preferredOrder=0\ncom.example.app/.MainActivity\n', 'com.example.app'), 'com.example.app/.MainActivity')
  assert.equal(parseResolvedActivity('com.other/.MainActivity\n', 'com.example.app'), undefined)
  assert.deepEqual(resumedComponents('topResumedActivity=ActivityRecord{abc u0 com.example.app/.MainActivity t1}\n'), ['com.example.app/com.example.app.MainActivity'])
  assert.deepEqual(resumedComponents('mResumedActivity: ActivityRecord{abc u0 com.example.app/com.example.app.MainActivity t1}'), ['com.example.app/com.example.app.MainActivity'])
  assert.equal(processRunning('USER PID NAME\nu0_a1 123 com.example.app\n', 'com.example.app'), true)
  assert.equal(processRunning('u0_a1 123 com.example.app:remote\n', 'com.example.app'), true)
  assert.equal(processRunning('u0_a1 123 com.example.application\n', 'com.example.app'), false)
})

test('launch resolves the launcher Activity, runs am start -W and verifies the process', async () => {
  const harness = await fakeLaunchAdb({
    resolve: 'priority=0 preferredOrder=0\ncom.example.app/.MainActivity\n',
    am: 'Starting: Intent { act=android.intent.action.MAIN cat=[android.intent.category.LAUNCHER] cmp=com.example.app/.MainActivity }\nStatus: ok\nActivity: com.example.app/.MainActivity\nComplete\n',
  })
  const report = await launch(harness.rt, { applicationId: 'com.example.app', serial: USB_SERIAL })
  assert.equal(report.launched, true)
  assert.equal(report.component, 'com.example.app/.MainActivity')
  assert.equal(report.launchVerification, 'ok')
  assert.equal(report.processAlive, true)
  assert.equal(report.warning, undefined)
  const lines = await harness.argv()
  const resolve = lines.find((line) => line.includes('[cmd package resolve-activity --brief com.example.app]'))
  const start = lines.find((line) => line.includes('[am start -W'))
  assert.ok(resolve !== undefined)
  assert.equal(start, 'ARGV [-s] [' + USB_SERIAL + '] [shell] [am start -W -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n com.example.app/.MainActivity]')
})

test('an explicit activity that times out is confirmed by the resumed Activity list', async () => {
  const harness = await fakeLaunchAdb({
    am: 'Starting: Intent { cmp=com.example.app/.MainActivity }\nStatus: timeout\n',
    dumpsys: 'topResumedActivity=ActivityRecord{abc u0 com.example.app/.MainActivity t1}\n',
  })
  const report = await launch(harness.rt, { applicationId: 'com.example.app', activity: '.MainActivity', serial: USB_SERIAL })
  assert.equal(report.launchVerification, 'foreground-confirmed')
  assert.match(report.warning, /timed out/)
  const lines = await harness.argv()
  assert.equal(lines.some((line) => line.includes('cmd package resolve-activity')), false, 'an explicit activity must not be resolved again')
  assert.ok(lines.some((line) => line.includes('[am start -W -n com.example.app/.MainActivity]')))
})

test('am start errors and an unconfirmed timeout are real launch failures', async () => {
  const errorHarness = await fakeLaunchAdb({ am: 'Error: Activity class {com.example.app/.MainActivity} does not exist.\n' })
  await assert.rejects(() => launch(errorHarness.rt, { applicationId: 'com.example.app', activity: '.MainActivity', serial: USB_SERIAL }), /Android launch failed/)
  const timeoutHarness = await fakeLaunchAdb({ am: 'Status: timeout\n', dumpsys: 'topResumedActivity=ActivityRecord{abc u0 com.other/.MainActivity t1}\n' })
  await assert.rejects(() => launch(timeoutHarness.rt, { applicationId: 'com.example.app', activity: '.MainActivity', serial: USB_SERIAL }), /timed out for com.example.app\/.MainActivity/)
})

test('a launch whose process is not running is refused', async () => {
  const harness = await fakeLaunchAdb({ am: 'Status: ok\n', ps: 'u0_a1 123 com.other\n' })
  await assert.rejects(() => launch(harness.rt, { applicationId: 'com.example.app', activity: '.MainActivity', serial: USB_SERIAL }), /not running after launch/)
})

test('a device without resolve-activity falls back to monkey and confirms via dumpsys', async () => {
  const harness = await fakeLaunchAdb({
    dumpsys: 'mResumedActivity: ActivityRecord{abc u0 com.example.app/com.example.app.MainActivity t1}\n',
  })
  const report = await launch(harness.rt, { applicationId: 'com.example.app', serial: USB_SERIAL })
  assert.equal(report.launched, true)
  assert.equal(report.launchVerification, 'foreground-confirmed')
  assert.equal(report.component, 'com.example.app/com.example.app.MainActivity')
  const lines = await harness.argv()
  assert.ok(lines.some((line) => line.includes('[monkey -p com.example.app -c android.intent.category.LAUNCHER 1]')))
  assert.equal(lines.some((line) => line.includes('[am start')), false)
})

test('a pidof fallback confirms a process on old devices where ps -A fails', async () => {
  const harness = await fakeLaunchAdb({ am: 'Status: ok\n', psFail: true, pidof: '1234\n' })
  const report = await launch(harness.rt, { applicationId: 'com.example.app', activity: '.MainActivity', serial: USB_SERIAL })
  assert.equal(report.processAlive, true)
  assert.ok((await harness.argv()).some((line) => line.includes('[pidof com.example.app]')))
})

test('a truncated ps name is confirmed through pidof instead of reported dead', async () => {
  const app = 'com.example.averylongapplicationid'
  const harness = await fakeLaunchAdb({ am: 'Status: ok\n', ps: 'u0_a1 123 com.example.aver\n', pidof: '1234\n' })
  const report = await launch(harness.rt, { applicationId: app, activity: '.MainActivity', serial: USB_SERIAL })
  assert.equal(report.processAlive, true)
  assert.ok((await harness.argv()).some((line) => line.includes('[pidof ' + app + ']')))
})
