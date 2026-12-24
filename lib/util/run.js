import { spawn as spawnChild } from 'node:child_process'
import { constants as osConstants } from 'node:os'

/**
 * What one command left behind.
 *
 * @typedef {object} RunResult
 * @property {string[]} cmd - the argv vector the command was launched with.
 * @property {number} code - the exit code; 127 when the command could not start.
 * @property {string} stdout - the decoded standard output.
 * @property {string} stderr - the decoded standard error.
 * @property {boolean} timed - whether the timeout killed the process.
 */

/**
 * What one command that streams bytes left behind.
 *
 * `bytes` is the authoritative stdout. `stdout` is still present because every
 * shared helper (`ok`, `brief`) reads it, but it is a **lossy** UTF-8 decode:
 * a byte sequence that is not valid UTF-8 comes back with replacement
 * characters, so it must never be re-encoded to recover the payload. Read
 * `bytes` whenever the value is not text.
 *
 * @typedef {RunResult & {bytes: Buffer}} RunBytesResult
 */

/**
 * Run one child process and collect its whole output as text.
 *
 * The ported providers only ever invoke Android SDK command-line tools, so this
 * stays deliberately small: no shell, an explicit environment, an optional
 * stdin payload, and a SIGTERM timeout. Everything the plugin needs to know
 * about a failure is in the returned record rather than in a thrown error, so
 * callers decide whether a non-zero exit is fatal.
 *
 * @param {string[]} cmd - argv vector; `cmd[0]` is the executable.
 * @param {{cwd?: string, env?: Record<string, string|undefined>, input?: string, timeout?: number}} [opts]
 *   Process options. `env` is merged over `process.env`; `input` is written to
 *   stdin and the stream is closed; `timeout` defaults to 120s.
 * @returns {Promise<RunResult>}
 *   Exit code (127 for a spawn failure), decoded output, and whether the
 *   timeout killed the process.
 */
export async function run(cmd, opts = {}) {
  return execute(cmd, opts, false)
}

/**
 * Run one child process and collect its whole output as bytes.
 *
 * `adb exec-out` streams a device command's raw stdout, which for `screencap`
 * is a PNG; decoding that as UTF-8 would corrupt it. This exists as a sibling
 * of {@link run} rather than as a second spawn implementation on purpose: the
 * timeout escalation, the bounded drain and the `error` handling are the parts
 * that are easy to get wrong, and the screenshot provider got them wrong by
 * re-implementing the spawn (see `docs/verification/pre-release-audit-v1.1.3.md`,
 * B-2).
 *
 * @param {string[]} cmd - argv vector; `cmd[0]` is the executable.
 * @param {{cwd?: string, env?: Record<string, string|undefined>, input?: string, timeout?: number}} [opts]
 *   Process options, exactly as {@link run}.
 * @returns {Promise<RunBytesResult>} the record, plus the raw stdout bytes.
 */
export async function runBytes(cmd, opts = {}) {
  return /** @type {Promise<RunBytesResult>} */ (execute(cmd, opts, true))
}

/**
 * The one spawn implementation both public entry points share.
 *
 * @param {string[]} cmd - argv vector; `cmd[0]` is the executable.
 * @param {{cwd?: string, env?: Record<string, string|undefined>, input?: string, timeout?: number}} opts
 *   Process options.
 * @param {boolean} binary - whether to keep the raw stdout buffer.
 * @returns {Promise<RunResult | RunBytesResult>} the command's record.
 */
async function execute(cmd, opts, binary) {
  const env = Object.fromEntries(
    Object.entries({ ...process.env, ...(opts.env ?? {}) }).filter((item) => typeof item[1] === 'string'),
  )
  const actual = platformCommand(cmd, env)
  const child = spawn(actual.argv, opts.cwd, env, opts.input !== undefined, actual.verbatim)
  if (child instanceof Error) {
    return { cmd, code: 127, stdout: '', stderr: child.message, timed: false }
  }

  const timeout = opts.timeout ?? 120_000
  let timed = false
  /** Escalation timer: a child that ignores SIGTERM must still be terminated. */
  /** @type {NodeJS.Timeout | undefined} */
  let killTimer
  const timer = setTimeout(() => {
    timed = true
    if (process.platform === 'win32' && child.pid !== undefined) {
      // On Windows the child is often cmd.exe wrapping a .bat/.cmd launcher:
      // child.kill() would terminate only the launcher and leave the real
      // process (Gradle, a grandchild) running. taskkill /T /F takes the tree.
      try {
        const killer = spawnChild('taskkill', ['/T', '/F', '/PID', String(child.pid)], {
          stdio: 'ignore',
          windowsHide: true,
        })
        killer.once('error', () => child.kill('SIGKILL'))
        killer.once('exit', (code) => {
          if (code !== 0) child.kill('SIGKILL')
        })
        killer.unref()
        return
      } catch {
        // Fall through to the direct signal below.
      }
    }
    child.kill('SIGTERM')
    killTimer = setTimeout(() => child.kill('SIGKILL'), TERM_KILL_GRACE_MS)
  }, timeout)

  /** @type {Error | undefined} */
  let spawnError
  // The stdout stream can only be consumed once, so it is always read as bytes
  // and decoded afterwards when text is what the caller wants. Attaching two
  // collectors to the same stream would drain it for whichever ran second.
  // Each collector keeps the chunks it has already received, so output that
  // arrived before a grandchild held the pipe open is not lost at the deadline.
  const out = collectBytes(child.stdout)
  const err = collect(child.stderr)
  if (opts.input !== undefined && child.stdin) {
    // The child may exit before reading stdin (a failed `avdmanager` probe, for
    // example). The write then fails with EPIPE on the stream, not on the
    // child, and an unhandled stream error would take the host process down.
    child.stdin.on('error', (error) => {
      if (/** @type {{code?: string}} */ (error).code !== 'EPIPE') spawnError ??= error
    })
    child.stdin.write(opts.input)
    child.stdin.end()
  }

  /** @type {NodeJS.Timeout | undefined} */
  let exitTimer
  /** @type {Promise<number>} */
  const finished = new Promise((resolve) => {
    let settled = false
    /** @param {number} exitCode */
    const settle = (exitCode) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killTimer !== undefined) clearTimeout(killTimer)
      if (exitTimer !== undefined) clearTimeout(exitTimer)
      resolve(exitCode)
    }
    child.once('error', (error) => {
      spawnError = error instanceof Error ? error : new Error(String(error))
      settle(127)
    })
    child.once('close', (exitCode) => settle(exitCode ?? exitCodeFor(child)))
    // `close` waits for every stdio stream, so a grandchild that inherited
    // stdout can keep it pending forever. Once the direct child is gone, give
    // the pipes a short drain window and settle anyway.
    child.once('exit', () => {
      exitTimer = setTimeout(() => settle(child.exitCode ?? exitCodeFor(child)), EXIT_DRAIN_MS)
    })
  })

  const code = await finished
  // Give the pipes a bounded drain window, then use whatever has arrived. A
  // grandchild that inherited stdout can keep it open past the direct child's
  // exit; returning an empty fallback here used to discard every byte the
  // command had already written, including the diagnostics explaining why it
  // failed.
  await withTimeout(
    Promise.all([out.done, err.done]),
    EXIT_DRAIN_MS * 2,
    undefined,
  )
  if (!out.isDone()) child.stdout?.destroy()
  if (!err.isDone()) child.stderr?.destroy()
  const bytes = out.bytes()
  const stderr = err.bytes().toString('utf8')
  const record = {
    cmd,
    code,
    stdout: bytes.toString('utf8'),
    stderr: spawnError ? [stderr.trim(), spawnError.message].filter(Boolean).join('\n') : stderr,
    timed,
  }
  return binary ? { ...record, bytes } : record
}

/** Grace period between SIGTERM and SIGKILL on a timeout. */
const TERM_KILL_GRACE_MS = 2_000

/** How long the pipes may take to drain after the direct child exited. */
const EXIT_DRAIN_MS = 500

/**
 * Resolve with `fallback` when `promise` does not settle in time.
 *
 * Used only after the direct child is gone, so a grandchild holding the pipes
 * open cannot keep the call alive past its timeout.
 *
 * @template T
 * @param {Promise<T>} promise - the promise to bound.
 * @param {number} ms - the deadline.
 * @param {T} fallback - the value to use when the deadline wins.
 * @returns {Promise<T>} the promise or the fallback.
 */
async function withTimeout(promise, ms, fallback) {
  /** @type {NodeJS.Timeout | undefined} */
  let timer
  try {
    return await /** @type {Promise<T>} */ (
      Promise.race([
        promise,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(fallback), ms)
        }),
      ])
    )
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Spawn without a shell, returning the error instead of throwing on a bad argv.
 *
 * The error is returned rather than thrown so the caller can report it in the
 * command's own record: a missing binary is a failed command here, not a
 * failed tool call.
 *
 * @param {string[]} cmd - argv vector.
 * @param {string | undefined} cwd - the working directory.
 * @param {NodeJS.ProcessEnv} env - the child's environment.
 * @param {boolean} pipeStdin - whether stdin is a pipe rather than ignored.
 * @param {boolean} verbatim - whether the arguments reach the child exactly as written.
 * @returns {import('node:child_process').ChildProcess | Error} the child, or the failure.
 */
function spawn(cmd, cwd, env, pipeStdin, verbatim) {
  const [command, ...args] = cmd
  if (!command) return new Error('Missing command')
  try {
    return spawnChild(command, args, {
      cwd,
      env,
      shell: false,
      windowsVerbatimArguments: verbatim,
      stdio: [pipeStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    })
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err))
  }
}

/**
 * @typedef {object} StreamCollector
 * @property {Promise<void>} done - resolves when the stream ends, errors or closes.
 * @property {() => boolean} isDone - whether the stream has ended or closed.
 * @property {() => Buffer} bytes - the bytes received so far, complete or not.
 */

/**
 * Buffer one readable stream as raw bytes, keeping partial output readable.
 *
 * The stream is nullable because a child that could not start has none, and
 * the error path reads no output at all. Chunks are appended as they arrive
 * rather than inside an async iterator that only returns after the stream
 * ends: when a descendant holds the pipe open the deadline wins the race, and
 * the caller still gets everything that had already been written.
 *
 * @param {import('node:stream').Readable | null} [stream] - the stream to drain.
 * @returns {StreamCollector} the collector.
 */
function collectBytes(stream) {
  /** @type {Buffer[]} */
  const chunks = []
  let ended = !stream
  if (!stream) return { done: Promise.resolve(), isDone: () => true, bytes: () => Buffer.concat(chunks) }
  const done = new Promise((resolve) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      ended = true
      resolve(undefined)
    }
    stream.on('data', (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
    })
    stream.on('end', finish)
    stream.on('error', finish)
    stream.on('close', finish)
  })
  return { done, isDone: () => ended, bytes: () => Buffer.concat(chunks) }
}

/**
 * Buffer one readable stream as UTF-8 text.
 *
 * Kept apart from {@link collectBytes} because decoding is the destructive
 * step: a PNG streamed through UTF-8 does not survive the round trip.
 *
 * @param {import('node:stream').Readable | null} [stream] - the stream to drain.
 * @returns {StreamCollector} the collector.
 */
function collect(stream) {
  const collector = collectBytes(stream)
  return { done: collector.done, isDone: collector.isDone, bytes: () => Buffer.from(collector.bytes().toString('utf8')) }
}

/**
 * How one command line is launched on this platform.
 *
 * @typedef {object} PlatformCommand
 * @property {string[]} argv - the argv vector to spawn.
 * @property {boolean} verbatim - whether the arguments reach the child exactly as written.
 */

/**
 * The argv to spawn for one command line on this platform, and how to pass it.
 *
 * `run()` and the emulator launcher both need it: anything that starts a child
 * process has to put a `.bat`/`.cmd` behind `cmd.exe` on Windows, and has to
 * pass a command line that is already quoted through verbatim.
 *
 * The command is built as `cmd.exe /d /s /c ""<tool>" "<arg>" ..."`: `/S`
 * strips that outer pair of quotes, and every token keeps its own pair.
 * Quoting every token — including one that would not need it — is deliberate.
 * A caret escape outside quotes does not survive the second parse a batch
 * invocation performs: `a^&b` made `cmd.exe` skip the batch entirely and still
 * return exit code 0, and `a^>b` truncated the argument. Inside double quotes
 * those characters are literal, so there is nothing to escape.
 *
 * `call` is gone for the same reason: it added a second expansion pass that
 * reinterpreted the escaped tokens. `cmd.exe /c` returns the batch file's own
 * exit code without it.
 *
 * @param {string[]} cmd - argv vector.
 * @param {Record<string, string|undefined>} [env] - the child's environment, used to decide whether a `%NAME%` reference would expand.
 * @returns {PlatformCommand} the argv to spawn and how to pass it.
 */
export function platformCommand(cmd, env = process.env) {
  const head = cmd[0]
  if (process.platform !== 'win32' || !head || !/\.(bat|cmd)$/i.test(head)) {
    return { argv: cmd, verbatim: false }
  }
  const line = cmd.map((token) => cmdQuote(token, env)).join(' ')
  return { argv: ['cmd.exe', '/d', '/s', '/c', `"${line}"`], verbatim: true }
}

/**
 * Variables `cmd.exe` defines itself, whatever the child's environment holds.
 *
 * A reference to one of these expands even though it may not be present in
 * `process.env`, so they are treated as always defined.
 */
const CMD_DYNAMIC_VARIABLES = new Set(['cd', 'date', 'time', 'random', 'errorlevel', 'cmdextversion', 'cmdcmdline'])

/**
 * Quote one argv token for the `cmd.exe` route above.
 *
 * Every token is wrapped in double quotes, so whitespace and the command
 * metacharacters `&`, `|`, `<`, `>`, `^`, `(`, `)` reach the batch file
 * unchanged.
 *
 * Three things cannot be represented safely in a batch argument and are
 * refused instead of being rewritten:
 *
 *   - `"` — cmd.exe's batch-argument escaping is ambiguous enough that an
 *     argument containing a quote can change how the rest of the line parses;
 *     there is no reliable quoting for it, so the call stops with a clear
 *     error instead of running something else.
 *   - a `%NAME%` reference to a variable the child actually has — `cmd.exe`
 *     expands it even inside double quotes, and a caret does not stop that
 *     (the previous comment claimed it did; a probe with a real batch file
 *     proved otherwise). A reference to an undefined name is left alone by
 *     `cmd.exe`, so `%s` — how `input text` writes a space — and the `%s`
 *     pairs a multi-word typing produces stay literal and keep working. The
 *     substitution forms `%NAME:old=new%` and `%NAME:~0,3%` are checked by
 *     their base name, because that is what expands.
 *   - a carriage return or line feed — it ends the command line, so the tail
 *     would be parsed as a second command.
 *
 * @param {string} value - the token.
 * @param {Record<string, string|undefined>} [env] - the child's environment.
 * @returns {string} the token, safe to place on the batch command line.
 * @throws When the token carries a character no batch argument can carry.
 */
export function cmdQuote(value, env = process.env) {
  const text = String(value ?? '')
  if (text.includes('"')) {
    throw new Error(`Cannot pass an argument containing a double quote to a batch file: ${text}`)
  }
  const reference = expandingReference(text, env)
  if (reference !== undefined) {
    throw new Error(
      `Cannot pass an argument containing the batch variable ${reference} (cmd.exe would expand it): ${text}`,
    )
  }
  if (/[\r\n]/.test(text)) {
    throw new Error('Cannot pass an argument containing a line break to a batch file.')
  }
  return `"${text}"`
}

/**
 * The first `%NAME%` reference in one argument that `cmd.exe` would expand.
 *
 * Undefined variables are left alone by `cmd.exe`, so they are not a hazard:
 * this is what keeps `input text`'s `%s` escapes and their neighbours intact.
 *
 * @param {string} text - one argument.
 * @param {Record<string, string|undefined>} env - the child's environment.
 * @returns {string|undefined} the reference that would expand, if any.
 */
function expandingReference(text, env) {
  for (const match of text.matchAll(/%.+?%/g)) {
    const reference = match[0]
    const inner = reference.slice(1, -1)
    const name = inner.includes(':') ? inner.slice(0, inner.indexOf(':')) : inner
    if (name === '') continue
    if (CMD_DYNAMIC_VARIABLES.has(name.toLowerCase())) return reference
    if (environmentValue(env, name) !== undefined) return reference
  }
  return undefined
}

/**
 * One environment value, matched the way `cmd.exe` matches a variable name.
 *
 * Windows environment names are case-insensitive, while the object a caller
 * passes may hold whatever case the child will see.
 *
 * @param {Record<string, string|undefined>} env - the child's environment.
 * @param {string} name - the variable name without its percent signs.
 * @returns {string|undefined} the value, when the variable is defined.
 */
function environmentValue(env, name) {
  if (Object.hasOwn(env, name)) return env[name]
  const wanted = name.toLowerCase()
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === wanted) return env[key]
  }
  return undefined
}

/**
 * Whether a `run()` result represents a clean, non-timed-out exit.
 *
 * @param {RunResult} item - the command's record.
 * @returns {boolean} true when the command succeeded.
 */
export function ok(item) {
  return item.code === 0 && !item.timed
}

/**
 * Resolve one call's timeout from an explicit override and a seconds setting.
 *
 * The settings page edits seconds and every tool argument is milliseconds; the
 * conversion lives here so it cannot drift between the paths that need it. A
 * non-positive or non-finite override is refused rather than clamped: `0`
 * reaches `setTimeout` as "immediately", which silently turns a build into a
 * timeout with no output, and a negative value raises Node's
 * `TimeoutNegativeWarning` inside the host process.
 *
 * @param {number | undefined} overrideMs - `timeoutMs` from the tool arguments.
 * @param {number} settingSeconds - the live setting, in seconds.
 * @returns {number} the deadline in milliseconds.
 * @throws When the override is not a positive, finite number.
 */
export function callTimeoutMs(overrideMs, settingSeconds) {
  if (overrideMs === undefined) return settingSeconds * 1000
  if (!Number.isFinite(overrideMs) || overrideMs <= 0) throw new Error(`Invalid timeoutMs: ${overrideMs}`)
  return overrideMs
}

/**
 * Join a result's output and truncate it to a model-friendly size.
 *
 * A command that dies from a signal, or exits non-zero without writing
 * anything, leaves both streams empty. Returning `''` there made every
 * `throw new Error(brief(out))` produce an error message with nothing after the
 * tool name — the caller saw `android_install_app: ` and had nothing to act on.
 * A record with no output therefore always gets a message describing the exit
 * itself.
 *
 * @param {RunResult} item - the command's record.
 * @param {number} [limit] - the character budget.
 * @returns {string} the truncated output, never empty.
 */
export function brief(item, limit = 4000) {
  const text = [item.stdout.trim(), item.stderr.trim()].filter(Boolean).join('\n')
  if (text.length === 0) return describeExit(item)
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n...[truncated]`
}

/**
 * The exit code a signalled child reports.
 *
 * A child killed by a signal leaves `exitCode` null, so the shell convention
 * of `128 + signal number` is the only honest answer. Reporting a plain 1
 * would hide the signal from the caller and make the `code > 128` branch of
 * {@link describeExit} unreachable.
 *
 * @param {import('node:child_process').ChildProcess} child - the child that settled.
 * @returns {number} the exit code to report.
 */
function exitCodeFor(child) {
  const signal = child.signalCode
  if (!signal) return 1
  const number = osConstants.signals[signal]
  return typeof number === 'number' ? 128 + number : 1
}

/**
 * One line describing how a command ended, for a record with no output.
 *
 * @param {RunResult} item - the command's record.
 * @returns {string} a human-readable exit description.
 */
function describeExit(item) {
  const name = item.cmd[0] ?? 'the command'
  if (item.timed) return `${name} timed out with no output`
  if (item.code === 127) return `${name} could not be started`
  if (item.code > 128) return `${name} was killed by signal ${item.code - 128}`
  return `${name} exited with code ${item.code} and no output`
}

/**
 * Split a settings textarea into argv tokens, one argument per line.
 *
 * A line-by-line grammar is used instead of shell-ish splitting so an argument
 * may contain spaces without needing quotes: everything after the first
 * non-space character of a line is kept verbatim, `#` comments and blank lines
 * are dropped, and a trailing newline is insignificant.
 *
 * @param {string} value - the raw setting text.
 * @returns {string[]} the arguments, in order.
 */
export function splitArgumentLines(value) {
  if (typeof value !== 'string') return []
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'))
}
