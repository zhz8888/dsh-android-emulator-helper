import { readdir, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ok, run, runBytes } from './run.js'

/**
 * Windows discovery helpers.
 *
 * The Android SDK and a JDK are usually installed where their installer put
 * them, not where an environment variable says they are. On Windows that means
 * three places this module knows how to read, in the order the plugin needs
 * them:
 *
 *   - the **process environment**, which answers immediately but only knows
 *     about variables that existed when the host started;
 *   - the **registry**, which still holds a user's `ANDROID_HOME` after the
 *     host process has been running for days, and which is where every JDK
 *     installer records its own home;
 *   - the **filesystem**, by probing the drive roots for the well-known
 *     install layouts.
 *
 * Every helper here is read-only and never throws: a machine without a
 * registry, without a second drive or with a locked-down `System32` must
 * degrade to "not found", not to a failed tool call.
 *
 * @module @zhz8888/dsh-android-emulator-helper/util/windows
 */

/**
 * Whether the plugin is running on Windows.
 *
 * @returns {boolean} true on Windows.
 */
export function isWindows() {
  return process.platform === 'win32'
}

/**
 * How long a drive root may take to answer before it is given up on.
 *
 * A letter that is mapped to a disconnected network share blocks until the
 * SMB timeout expires, and one such letter would otherwise stall every
 * lookup. The probe is abandoned rather than waited out.
 */
const DRIVE_PROBE_MS = 2_000

/**
 * Resolve with `undefined` when a promise takes too long.
 *
 * The abandoned work is not cancelled — `fs` offers no portable way to stop
 * it — but its outcome is swallowed, so a drive that answers late changes
 * nothing.
 *
 * @template T
 * @param {Promise<T>} promise - the work to bound.
 * @param {number} ms - the deadline in milliseconds.
 * @returns {Promise<T | undefined>} the result, or `undefined` when the deadline wins.
 */
async function within(promise, ms) {
  /** @type {NodeJS.Timeout | undefined} */
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * The drive letters this machine has mounted.
 *
 * A drive that is not mounted, or that is a disconnected network share, is
 * simply absent from the result. The letters are probed at the same time, so
 * one unreachable share costs the probe its timeout rather than twenty-six
 * times it.
 *
 * @returns {Promise<string[]>} the drive roots, each ending in a separator.
 */
export async function driveRoots() {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('')
  const results = await Promise.all(
    letters.map(async (letter) => {
      const root = `${letter}:${path.sep}`
      const reachable = await within(
        stat(root).then(
          () => true,
          () => false,
        ),
        DRIVE_PROBE_MS,
      )
      return reachable === true ? root : undefined
    }),
  )
  return results.filter((item) => item !== undefined)
}

/**
 * The sub-directory names of one directory.
 *
 * @param {string} dir - the directory to read.
 * @returns {Promise<string[]>} the directory names, empty when unreadable.
 */
export async function childDirNames(dir) {
  const items = await readdir(dir, { withFileTypes: true }).catch(() => [])
  return items.filter((item) => item.isDirectory()).map((item) => item.name)
}

/**
 * The `Program Files` directory of this machine.
 *
 * The environment variable is the authority, but a host that scrubs it must
 * still find the default location. The name is spelled in several cases in
 * the wild — the environment on Windows is case-insensitive, the shell is
 * not — and the 32-bit directory is deliberately **not** a fallback here:
 * a 64-bit JDK is never installed into it, and using it would miss every
 * 64-bit vendor directory.
 *
 * @param {NodeJS.ProcessEnv} [env] - the environment to read.
 * @returns {string} the directory, without a trailing separator.
 */
export function programFiles(env = process.env) {
  const value = env.ProgramFiles ?? env.PROGRAMFILES
  if (typeof value === 'string' && value.trim()) return value.trim()
  return 'C:\\Program Files'
}

/**
 * The registry's `reg.exe`.
 *
 * `System32` holds the 64-bit binary on a 64-bit Windows, and `PATH` holds
 * it on every machine that has a default `PATH`. The absolute path is tried
 * first because a scrubbed `PATH` would otherwise hide it, and the Windows
 * directory is read from the environment rather than assumed to be `C:\` — a
 * Windows installed on another drive puts `System32` there.
 *
 * @param {NodeJS.ProcessEnv} [env] - the environment to read.
 * @returns {string} the executable to run.
 */
export function regExe(env = process.env) {
  const system = env.SystemRoot ?? env.SYSTEMROOT ?? env.WINDIR ?? 'C:\\Windows'
  return path.join(system, 'System32', 'reg.exe')
}

/**
 * The console's code page, which is the encoding `reg.exe` writes in.
 *
 * `reg.exe` writes its output in the machine's ANSI code page, so a path with
 * non-ASCII characters comes back as bytes in that encoding rather than as
 * UTF-8. The code page is read once per process: it changes only when the
 * user changes it, and reading it costs a child process.
 *
 * @returns {Promise<number>} the code page number; 65001 when it cannot be read.
 */
export function consoleCodepage() {
  codepage ??= (async () => {
    const out = await run(['cmd.exe', '/d', '/s', '/c', 'chcp'], { timeout: 5000 })
    if (!ok(out)) return 65001
    const match = out.stdout.match(/(\d{3,5})/)
    const value = match?.[1] ? Number.parseInt(match[1], 10) : 65001
    return Number.isFinite(value) ? value : 65001
  })()
  return codepage
}

/** @type {Promise<number> | undefined} */
let codepage

/**
 * The `TextDecoder` label for a Windows code page.
 *
 * Node ships the full ICU data, so the encodings a Chinese, Japanese or
 * Korean Windows uses are all decodable — but only under their own label.
 * `windows-936` is not one of them; `gb18030` is, and it is a superset of
 * GBK, which is what code page 936 actually stores.
 *
 * @type {Map<number, string>}
 */
const CODEPAGE_LABELS = new Map([
  [866, 'ibm866'],
  [874, 'windows-874'],
  [932, 'shift_jis'],
  [936, 'gb18030'],
  [949, 'euc-kr'],
  [950, 'big5'],
  [1250, 'windows-1250'],
  [1251, 'windows-1251'],
  [1252, 'windows-1252'],
  [1253, 'windows-1253'],
  [1254, 'windows-1254'],
  [1255, 'windows-1255'],
  [1256, 'windows-1256'],
  [1257, 'windows-1257'],
  [1258, 'windows-1258'],
  [54936, 'gb18030'],
  [65001, 'utf-8'],
])

/**
 * High-half Unicode code points for the single-byte OEM code pages that the
 * WHATWG Encoding Standard has no decoder label for. Byte 0x00-0x7F is ASCII
 * on every one of them; index `i` here is byte `0x80 + i`. The tables were
 * generated from .NET's code-page encodings. CP437 was previously mapped to
 * `ibm866`, which decoded every accented character and box-drawing glyph to
 * the wrong Cyrillic letter.
 *
 * @type {Map<number, number[]>}
 */
const OEM_HIGH = new Map([
  [437, [199, 252, 233, 226, 228, 224, 229, 231, 234, 235, 232, 239, 238, 236, 196, 197, 201, 230, 198, 244, 246, 242, 251, 249, 255, 214, 220, 162, 163, 165, 8359, 402, 225, 237, 243, 250, 241, 209, 170, 186, 191, 8976, 172, 189, 188, 161, 171, 187, 9617, 9618, 9619, 9474, 9508, 9569, 9570, 9558, 9557, 9571, 9553, 9559, 9565, 9564, 9563, 9488, 9492, 9524, 9516, 9500, 9472, 9532, 9566, 9567, 9562, 9556, 9577, 9574, 9568, 9552, 9580, 9575, 9576, 9572, 9573, 9561, 9560, 9554, 9555, 9579, 9578, 9496, 9484, 9608, 9604, 9612, 9616, 9600, 945, 223, 915, 960, 931, 963, 181, 964, 934, 920, 937, 948, 8734, 966, 949, 8745, 8801, 177, 8805, 8804, 8992, 8993, 247, 8776, 176, 8729, 183, 8730, 8319, 178, 9632, 160]],
  [737, [913, 914, 915, 916, 917, 918, 919, 920, 921, 922, 923, 924, 925, 926, 927, 928, 929, 931, 932, 933, 934, 935, 936, 937, 945, 946, 947, 948, 949, 950, 951, 952, 953, 954, 955, 956, 957, 958, 959, 960, 961, 963, 962, 964, 965, 966, 967, 968, 9617, 9618, 9619, 9474, 9508, 9569, 9570, 9558, 9557, 9571, 9553, 9559, 9565, 9564, 9563, 9488, 9492, 9524, 9516, 9500, 9472, 9532, 9566, 9567, 9562, 9556, 9577, 9574, 9568, 9552, 9580, 9575, 9576, 9572, 9573, 9561, 9560, 9554, 9555, 9579, 9578, 9496, 9484, 9608, 9604, 9612, 9616, 9600, 969, 940, 941, 942, 970, 943, 972, 973, 971, 974, 902, 904, 905, 906, 908, 910, 911, 177, 8805, 8804, 938, 939, 247, 8776, 176, 8729, 183, 8730, 8319, 178, 9632, 160]],
  [775, [262, 252, 233, 257, 228, 291, 229, 263, 322, 275, 342, 343, 299, 377, 196, 197, 201, 230, 198, 333, 246, 290, 162, 346, 347, 214, 220, 248, 163, 216, 215, 164, 256, 298, 243, 379, 380, 378, 8221, 166, 169, 174, 172, 189, 188, 321, 171, 187, 9617, 9618, 9619, 9474, 9508, 260, 268, 280, 278, 9571, 9553, 9559, 9565, 302, 352, 9488, 9492, 9524, 9516, 9500, 9472, 9532, 370, 362, 9562, 9556, 9577, 9574, 9568, 9552, 9580, 381, 261, 269, 281, 279, 303, 353, 371, 363, 382, 9496, 9484, 9608, 9604, 9612, 9616, 9600, 211, 223, 332, 323, 245, 213, 181, 324, 310, 311, 315, 316, 326, 274, 325, 8217, 173, 177, 8220, 190, 182, 167, 247, 8222, 176, 8729, 183, 185, 179, 178, 9632, 160]],
  [850, [199, 252, 233, 226, 228, 224, 229, 231, 234, 235, 232, 239, 238, 236, 196, 197, 201, 230, 198, 244, 246, 242, 251, 249, 255, 214, 220, 248, 163, 216, 215, 402, 225, 237, 243, 250, 241, 209, 170, 186, 191, 174, 172, 189, 188, 161, 171, 187, 9617, 9618, 9619, 9474, 9508, 193, 194, 192, 169, 9571, 9553, 9559, 9565, 162, 165, 9488, 9492, 9524, 9516, 9500, 9472, 9532, 227, 195, 9562, 9556, 9577, 9574, 9568, 9552, 9580, 164, 240, 208, 202, 203, 200, 305, 205, 206, 207, 9496, 9484, 9608, 9604, 166, 204, 9600, 211, 223, 212, 210, 245, 213, 181, 254, 222, 218, 219, 217, 253, 221, 175, 180, 173, 177, 8215, 190, 182, 167, 247, 184, 176, 168, 183, 185, 179, 178, 9632, 160]],
  [852, [199, 252, 233, 226, 228, 367, 263, 231, 322, 235, 336, 337, 238, 377, 196, 262, 201, 313, 314, 244, 246, 317, 318, 346, 347, 214, 220, 356, 357, 321, 215, 269, 225, 237, 243, 250, 260, 261, 381, 382, 280, 281, 172, 378, 268, 351, 171, 187, 9617, 9618, 9619, 9474, 9508, 193, 194, 282, 350, 9571, 9553, 9559, 9565, 379, 380, 9488, 9492, 9524, 9516, 9500, 9472, 9532, 258, 259, 9562, 9556, 9577, 9574, 9568, 9552, 9580, 164, 273, 272, 270, 203, 271, 327, 205, 206, 283, 9496, 9484, 9608, 9604, 354, 366, 9600, 211, 223, 212, 323, 324, 328, 352, 353, 340, 218, 341, 368, 253, 221, 355, 180, 173, 733, 731, 711, 728, 167, 247, 184, 176, 168, 729, 369, 344, 345, 9632, 160]],
  [855, [1106, 1026, 1107, 1027, 1105, 1025, 1108, 1028, 1109, 1029, 1110, 1030, 1111, 1031, 1112, 1032, 1113, 1033, 1114, 1034, 1115, 1035, 1116, 1036, 1118, 1038, 1119, 1039, 1102, 1070, 1098, 1066, 1072, 1040, 1073, 1041, 1094, 1062, 1076, 1044, 1077, 1045, 1092, 1060, 1075, 1043, 171, 187, 9617, 9618, 9619, 9474, 9508, 1093, 1061, 1080, 1048, 9571, 9553, 9559, 9565, 1081, 1049, 9488, 9492, 9524, 9516, 9500, 9472, 9532, 1082, 1050, 9562, 9556, 9577, 9574, 9568, 9552, 9580, 164, 1083, 1051, 1084, 1052, 1085, 1053, 1086, 1054, 1087, 9496, 9484, 9608, 9604, 1055, 1103, 9600, 1071, 1088, 1056, 1089, 1057, 1090, 1058, 1091, 1059, 1078, 1046, 1074, 1042, 1100, 1068, 8470, 173, 1099, 1067, 1079, 1047, 1096, 1064, 1101, 1069, 1097, 1065, 1095, 1063, 167, 9632, 160]],
  [857, [199, 252, 233, 226, 228, 224, 229, 231, 234, 235, 232, 239, 238, 305, 196, 197, 201, 230, 198, 244, 246, 242, 251, 249, 304, 214, 220, 248, 163, 216, 350, 351, 225, 237, 243, 250, 241, 209, 286, 287, 191, 174, 172, 189, 188, 161, 171, 187, 9617, 9618, 9619, 9474, 9508, 193, 194, 192, 169, 9571, 9553, 9559, 9565, 162, 165, 9488, 9492, 9524, 9516, 9500, 9472, 9532, 227, 195, 9562, 9556, 9577, 9574, 9568, 9552, 9580, 164, 186, 170, 202, 203, 200, 63675, 205, 206, 207, 9496, 9484, 9608, 9604, 166, 204, 9600, 211, 223, 212, 210, 245, 213, 181, 63676, 215, 218, 219, 217, 236, 255, 175, 180, 173, 177, 63677, 190, 182, 167, 247, 184, 176, 168, 183, 185, 179, 178, 9632, 160]],
  [858, [199, 252, 233, 226, 228, 224, 229, 231, 234, 235, 232, 239, 238, 236, 196, 197, 201, 230, 198, 244, 246, 242, 251, 249, 255, 214, 220, 248, 163, 216, 215, 402, 225, 237, 243, 250, 241, 209, 170, 186, 191, 174, 172, 189, 188, 161, 171, 187, 9617, 9618, 9619, 9474, 9508, 193, 194, 192, 169, 9571, 9553, 9559, 9565, 162, 165, 9488, 9492, 9524, 9516, 9500, 9472, 9532, 227, 195, 9562, 9556, 9577, 9574, 9568, 9552, 9580, 164, 240, 208, 202, 203, 200, 8364, 205, 206, 207, 9496, 9484, 9608, 9604, 166, 204, 9600, 211, 223, 212, 210, 245, 213, 181, 254, 222, 218, 219, 217, 253, 221, 175, 180, 173, 177, 8215, 190, 182, 167, 247, 184, 176, 168, 183, 185, 179, 178, 9632, 160]],
  [860, [199, 252, 233, 226, 227, 224, 193, 231, 234, 202, 232, 205, 212, 236, 195, 194, 201, 192, 200, 244, 245, 242, 218, 249, 204, 213, 220, 162, 163, 217, 8359, 211, 225, 237, 243, 250, 241, 209, 170, 186, 191, 210, 172, 189, 188, 161, 171, 187, 9617, 9618, 9619, 9474, 9508, 9569, 9570, 9558, 9557, 9571, 9553, 9559, 9565, 9564, 9563, 9488, 9492, 9524, 9516, 9500, 9472, 9532, 9566, 9567, 9562, 9556, 9577, 9574, 9568, 9552, 9580, 9575, 9576, 9572, 9573, 9561, 9560, 9554, 9555, 9579, 9578, 9496, 9484, 9608, 9604, 9612, 9616, 9600, 945, 223, 915, 960, 931, 963, 181, 964, 934, 920, 937, 948, 8734, 966, 949, 8745, 8801, 177, 8805, 8804, 8992, 8993, 247, 8776, 176, 8729, 183, 8730, 8319, 178, 9632, 160]],
  [861, [199, 252, 233, 226, 228, 224, 229, 231, 234, 235, 232, 208, 240, 222, 196, 197, 201, 230, 198, 244, 246, 254, 251, 221, 253, 214, 220, 248, 163, 216, 8359, 402, 225, 237, 243, 250, 193, 205, 211, 218, 191, 8976, 172, 189, 188, 161, 171, 187, 9617, 9618, 9619, 9474, 9508, 9569, 9570, 9558, 9557, 9571, 9553, 9559, 9565, 9564, 9563, 9488, 9492, 9524, 9516, 9500, 9472, 9532, 9566, 9567, 9562, 9556, 9577, 9574, 9568, 9552, 9580, 9575, 9576, 9572, 9573, 9561, 9560, 9554, 9555, 9579, 9578, 9496, 9484, 9608, 9604, 9612, 9616, 9600, 945, 223, 915, 960, 931, 963, 181, 964, 934, 920, 937, 948, 8734, 966, 949, 8745, 8801, 177, 8805, 8804, 8992, 8993, 247, 8776, 176, 8729, 183, 8730, 8319, 178, 9632, 160]],
  [862, [1488, 1489, 1490, 1491, 1492, 1493, 1494, 1495, 1496, 1497, 1498, 1499, 1500, 1501, 1502, 1503, 1504, 1505, 1506, 1507, 1508, 1509, 1510, 1511, 1512, 1513, 1514, 162, 163, 165, 8359, 402, 225, 237, 243, 250, 241, 209, 170, 186, 191, 8976, 172, 189, 188, 161, 171, 187, 9617, 9618, 9619, 9474, 9508, 9569, 9570, 9558, 9557, 9571, 9553, 9559, 9565, 9564, 9563, 9488, 9492, 9524, 9516, 9500, 9472, 9532, 9566, 9567, 9562, 9556, 9577, 9574, 9568, 9552, 9580, 9575, 9576, 9572, 9573, 9561, 9560, 9554, 9555, 9579, 9578, 9496, 9484, 9608, 9604, 9612, 9616, 9600, 945, 223, 915, 960, 931, 963, 181, 964, 934, 920, 937, 948, 8734, 966, 949, 8745, 8801, 177, 8805, 8804, 8992, 8993, 247, 8776, 176, 8729, 183, 8730, 8319, 178, 9632, 160]],
  [863, [199, 252, 233, 226, 194, 224, 182, 231, 234, 235, 232, 239, 238, 8215, 192, 167, 201, 200, 202, 244, 203, 207, 251, 249, 164, 212, 220, 162, 163, 217, 219, 402, 166, 180, 243, 250, 168, 184, 179, 175, 206, 8976, 172, 189, 188, 190, 171, 187, 9617, 9618, 9619, 9474, 9508, 9569, 9570, 9558, 9557, 9571, 9553, 9559, 9565, 9564, 9563, 9488, 9492, 9524, 9516, 9500, 9472, 9532, 9566, 9567, 9562, 9556, 9577, 9574, 9568, 9552, 9580, 9575, 9576, 9572, 9573, 9561, 9560, 9554, 9555, 9579, 9578, 9496, 9484, 9608, 9604, 9612, 9616, 9600, 945, 223, 915, 960, 931, 963, 181, 964, 934, 920, 937, 948, 8734, 966, 949, 8745, 8801, 177, 8805, 8804, 8992, 8993, 247, 8776, 176, 8729, 183, 8730, 8319, 178, 9632, 160]],
  [865, [199, 252, 233, 226, 228, 224, 229, 231, 234, 235, 232, 239, 238, 236, 196, 197, 201, 230, 198, 244, 246, 242, 251, 249, 255, 214, 220, 248, 163, 216, 8359, 402, 225, 237, 243, 250, 241, 209, 170, 186, 191, 8976, 172, 189, 188, 161, 171, 164, 9617, 9618, 9619, 9474, 9508, 9569, 9570, 9558, 9557, 9571, 9553, 9559, 9565, 9564, 9563, 9488, 9492, 9524, 9516, 9500, 9472, 9532, 9566, 9567, 9562, 9556, 9577, 9574, 9568, 9552, 9580, 9575, 9576, 9572, 9573, 9561, 9560, 9554, 9555, 9579, 9578, 9496, 9484, 9608, 9604, 9612, 9616, 9600, 945, 223, 915, 960, 931, 963, 181, 964, 934, 920, 937, 948, 8734, 966, 949, 8745, 8801, 177, 8805, 8804, 8992, 8993, 247, 8776, 176, 8729, 183, 8730, 8319, 178, 9632, 160]],
  [869, [128, 129, 130, 131, 132, 133, 902, 135, 183, 172, 166, 8216, 8217, 904, 8213, 905, 906, 938, 908, 147, 148, 910, 939, 169, 911, 178, 179, 940, 163, 941, 942, 943, 970, 912, 972, 973, 913, 914, 915, 916, 917, 918, 919, 189, 920, 921, 171, 187, 9617, 9618, 9619, 9474, 9508, 922, 923, 924, 925, 9571, 9553, 9559, 9565, 926, 927, 9488, 9492, 9524, 9516, 9500, 9472, 9532, 928, 929, 9562, 9556, 9577, 9574, 9568, 9552, 9580, 931, 932, 933, 934, 935, 936, 937, 945, 946, 947, 9496, 9484, 9608, 9604, 948, 949, 9600, 950, 951, 952, 953, 954, 955, 956, 957, 958, 959, 960, 961, 963, 962, 964, 900, 173, 177, 965, 966, 967, 167, 968, 901, 176, 168, 969, 971, 944, 974, 9632, 160]],
])

/**
 * Decode one byte string through an OEM table.
 *
 * @param {Buffer} bytes - the raw output.
 * @param {number[]} table - the 128 high-half code points.
 * @returns {string} the decoded text.
 */
function decodeOem(bytes, table) {
  let out = ''
  for (const byte of bytes) {
    out += byte < 0x80 ? String.fromCharCode(byte) : String.fromCharCode(table[byte - 0x80] ?? 0xfffd)
  }
  return out
}

/**
 * Decode bytes a Windows console program wrote.
 *
 * Only code page 65001 is decoded as UTF-8. Unknown code pages fall back to
 * windows-1252 rather than UTF-8: the single-byte fallback keeps the ASCII half
 * of paths intact instead of turning every non-ASCII byte into a replacement
 * character, and it does not let an untabulated code page take registry and SDK
 * discovery down with an exception.
 *
 * @param {Buffer} bytes - the raw output.
 * @param {number} [page] - the code page to decode as; defaults to the console's.
 * @returns {Promise<string>} the decoded text.
 */
export async function decodeWindowsText(bytes, page) {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2))
  }
  const active = page ?? (await consoleCodepage())
  const table = OEM_HIGH.get(active)
  if (table !== undefined) return decodeOem(bytes, table)
  const label = CODEPAGE_LABELS.get(active)
  return new TextDecoder(label ?? 'windows-1252').decode(bytes)
}

/**
 * One registry value.
 *
 * @typedef {object} RegistryValue
 * @property {string} key - the full key the value lives under.
 * @property {string} name - the value's name.
 * @property {string} value - the value's text.
 */

/**
 * Read the values of one name from a key and its sub-keys.
 *
 * `reg query <key> /s /v <name>` is the one call that answers both "what is
 * this value" and "what values do the sub-keys hold", which is how the JDK
 * registry records one home per installed version. Without a name every
 * string value of the key and its sub-keys is collected, which is how the
 * registry's own copy of the environment is read.
 *
 * @param {string} key - the key to read, sub-keys included.
 * @param {string} [name] - the value name to collect; every string value when omitted.
 * @returns {Promise<RegistryValue[]>} the values found; empty when the key is absent.
 */
export async function registryValues(key, name, env = process.env) {
  const args = [regExe(env), 'query', key, '/s']
  if (name !== undefined) args.push('/v', name)
  const out = await runBytes(args, { timeout: 5000 })
  if (!ok(out)) return []
  const text = await decodeWindowsText(out.bytes)
  /** @type {RegistryValue[]} */
  const found = []
  let current = ''
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.startsWith('HKEY_')) {
      current = trimmed
      continue
    }
    // The name is matched reluctantly: a value whose name contains a space
    // would otherwise be cut at the space and read as a shorter name.
    const match = trimmed.match(/^(.+?)\s+REG_(?:EXPAND_)?SZ\s+(.*)$/)
    if (!match) continue
    const valueName = match[1]
    if (valueName === undefined) continue
    if (name !== undefined && valueName.toLowerCase() !== name.toLowerCase()) continue
    const raw = match[2] ?? ''
    found.push({ key: current, name: valueName, value: raw.trim() })
  }
  return found
}

/**
 * Read one registry value.
 *
 * @param {string} key - the key to read.
 * @param {string} name - the value's name.
 * @param {NodeJS.ProcessEnv} [env] - the environment to read.
 * @returns {Promise<string | undefined>} the value, when the key and name exist.
 */
export async function registryValue(key, name, env = process.env) {
  const found = await registryValues(key, name, env)
  return found[0]?.value
}

/**
 * Expand the `%NAME%` references a registry string may hold.
 *
 * `REG_EXPAND_SZ` values are stored unexpanded — `REG_SZ` values are not —
 * so a value read from the registry is expanded against the environment before
 * it is used as a path.
 *
 * @param {string} value - the raw value.
 * @param {NodeJS.ProcessEnv} [env] - the environment to expand against.
 * @returns {string} the expanded value.
 */
export function expandEnvRefs(value, env = process.env) {
  return value.replace(/%([^%]+)%/g, (match, name) => {
    const wanted = name.trim()
    // Environment variable names are case-insensitive on Windows: a value
    // written as %SystemRoot% must expand even when the environment carries
    // the canonical spelling SystemRoot (or the other way around).
    const exact = env[wanted]
    if (typeof exact === 'string') return exact
    const folded = wanted.toLowerCase()
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() !== folded) continue
      const replacement = env[key]
      if (typeof replacement === 'string') return replacement
    }
    return match
  })
}

/**
 * The environment variables Windows keeps in the registry.
 *
 * A variable the user set after the host started is invisible to
 * `process.env` — the host inherited the environment it was launched with and
 * nothing refreshes it. The registry still has it, so `ANDROID_HOME` set
 * through the Windows settings is readable here even hours later.
 *
 * @param {NodeJS.ProcessEnv} [env] - the environment to expand against.
 * @returns {Promise<Record<string, string>>} the registry's environment values.
 */
export async function registryEnvironment(env = process.env) {
  // Machine values are read first and the user's last, so a variable the user
  // set in Environment Variables overrides the machine-wide one. Reading HKCU
  // first used to let HKLM silently win. Variable names are merged
  // case-insensitively (Windows treats `Path` and `PATH` as one variable);
  // the last spelling seen is the one returned, with the value that won.
  const keys = ['HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment', 'HKCU\\Environment']
  /** @type {Record<string, string>} */
  const found = {}
  for (const key of keys) {
    const values = await registryValues(key, undefined, env)
    for (const item of values) {
      if (!item.name) continue
      const folded = item.name.toLowerCase()
      for (const existing of Object.keys(found)) {
        if (existing !== item.name && existing.toLowerCase() === folded) delete found[existing]
      }
      found[item.name] = expandEnvRefs(item.value, env)
    }
  }
  return found
}

/**
 * The user's home directory from the environment rather than from `os`.
 *
 * `os.homedir()` reads `USERPROFILE` and falls back to the account's
 * profile, which is right; the environment is preferred here because a test
 * may pass one in.
 *
 * @param {NodeJS.ProcessEnv} [env] - the environment to read.
 * @returns {string} the home directory.
 */
export function userHome(env = process.env) {
  const value = env.USERPROFILE ?? env.HOME
  if (typeof value === 'string' && value.trim()) return value.trim()
  return os.homedir()
}
