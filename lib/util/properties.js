import { readFile } from 'node:fs/promises'

/**
 * Reader for Java `.properties` files.
 *
 * The Android Gradle Plugin and Android Studio write the SDK location into a
 * project's `local.properties`, so this is one of the places the real path of
 * an installed SDK is recorded. Reading it needs the JVM's own rules: a
 * properties file is not a text file with `key=value` lines, and the rules
 * decide what a path comes back as.
 *
 * @module @zhz8888/dsh-android-emulator-helper/util/properties
 */

/**
 * Unescape one properties value the way `java.util.Properties` does.
 *
 * A properties file stores a backslash as `\\`, a colon in a *key* as `\:`,
 * and a newline as `\n`. A backslash before anything else is **dropped**
 * silently, which is the trap: the natural spelling of a Windows path,
 * `sdk.dir=C:\Users\x`, parses as `C:Usersx` — the backslashes vanish and
 * nothing complains.
 *
 * Android Studio and the Android Gradle Plugin write the escaped form,
 * `sdk.dir=D\:\\Android\\Sdk`, and this reads it back as
 * `D:\Android\Sdk`.
 *
 * @param {string} value - the raw value.
 * @returns {string} the unescaped value.
 */
export function unescapePropertiesValue(value) {
  let out = ''
  let index = 0
  while (index < value.length) {
    const char = value[index]
    if (char !== '\\') {
      out += char
      index += 1
      continue
    }
    const next = value[index + 1]
    if (next === undefined) break
    if (next === 'u') {
      const hex = value.slice(index + 2, index + 6)
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        out += String.fromCharCode(Number.parseInt(hex, 16))
        index += 6
        continue
      }
      out += 'u'
      index += 2
      continue
    }
    if (next === 'n') out += '\n'
    else if (next === 'r') out += '\r'
    else if (next === 't') out += '\t'
    else if (next === 'f') out += '\f'
    else out += next
    index += 2
  }
  return out
}

/**
 * Read one value out of a properties file.
 *
 * @param {string} file - the file to read.
 * @param {string} key - the key to look for.
 * @returns {Promise<string | undefined>} the unescaped value, when the file has it.
 */
export async function readPropertiesValue(file, key) {
  const text = await readFile(file, 'utf8').catch(() => '')
  if (!text) return undefined
  for (const line of logicalLines(text)) {
    if (!line || line.startsWith('#') || line.startsWith('!')) continue
    const entry = splitProperty(line)
    if (entry === undefined || entry.key !== key) continue
    // The separator parsing already removed the whitespace after the key.
    // Trailing whitespace is part of the value under java.util.Properties, so
    // trimming here would silently alter a path that ends in a space.
    return unescapePropertiesValue(entry.value)
  }
  return undefined
}

/**
 * Join physical lines into the logical lines java.util.Properties reads.
 *
 * A line ending in an odd number of backslashes continues on the next line:
 * the trailing backslash and the next line's leading whitespace are removed.
 * Blank lines and comment lines (first non-whitespace `#` or `!`) are skipped;
 * a comment never continues onto the next line.
 *
 * @param {string} text - the file's text.
 * @returns {string[]} the logical lines, in file order.
 */
function logicalLines(text) {
  /** @type {string[]} */
  const lines = []
  const physical = text.split(/\r\n|\r|\n/)
  let current = ''
  let continuing = false
  for (const raw of physical) {
    if (continuing) {
      current += raw.replace(/^[ \t\f]+/, '')
    } else {
      const start = raw.replace(/^[ \t\f]+/, '')
      if (start === '' || start.startsWith('#') || start.startsWith('!')) continue
      current = start
    }
    const trailing = current.match(/\\+$/)?.[0]?.length ?? 0
    if (trailing % 2 === 1) {
      current = current.slice(0, -1)
      continuing = true
      continue
    }
    lines.push(current)
    current = ''
    continuing = false
  }
  if (continuing || current.length > 0) lines.push(current)
  return lines
}

/**
 * Split one logical line into its unescaped key and raw value.
 *
 * The key ends at the first unescaped `=`, `:` or whitespace character. Any
 * whitespace after the key is skipped, then at most one `=` or `:` and the
 * whitespace after it. Everything else is the value, before unescaping.
 *
 * @param {string} line - one logical line, already trimmed of leading whitespace.
 * @returns {{key: string, value: string} | undefined} the entry, when the line has a key.
 */
function splitProperty(line) {
  let index = 0
  let rawKey = ''
  while (index < line.length) {
    const char = line[index]
    if (char === '\\') {
      const next = line[index + 1]
      if (next === undefined) {
        rawKey += char
        index += 1
        break
      }
      rawKey += char + next
      index += 2
      continue
    }
    if (char === '=' || char === ':' || char === ' ' || char === '\t' || char === '\f') break
    rawKey += char
    index += 1
  }
  if (rawKey.length === 0) return undefined
  while (index < line.length && (line[index] === ' ' || line[index] === '\t' || line[index] === '\f')) index += 1
  if (line[index] === '=' || line[index] === ':') {
    index += 1
    while (index < line.length && (line[index] === ' ' || line[index] === '\t' || line[index] === '\f')) index += 1
  }
  return { key: unescapePropertiesValue(rawKey), value: line.slice(index) }
}
