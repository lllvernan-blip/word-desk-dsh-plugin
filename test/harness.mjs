// Helpers shared by the browser-side suites.
//
// assets/wd/ ships plain ES2020 that assumes window/document, so a test cannot
// import it. Instead each suite lifts the real function text out of the shipped
// file and runs it in a bare vm context. What gets exercised is the code that
// ships, not a re-implementation that can drift away from it.
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

export const SITE = new URL('../assets/wd/', import.meta.url)

/** Read a file from assets/wd/ as text. */
export function readSite(name) {
  return readFileSync(new URL(name, SITE), 'utf8')
}

/** A top-level (column 0) function declaration, up to its own closing brace. */
export function extractTopFunction(src, name) {
  const m = new RegExp('^(?:async )?function ' + name + '\\([\\s\\S]*?^\\}', 'm').exec(src)
  return m ? m[0] : null
}

/** A single-line top-level const, such as an arrow helper. */
export function extractConstLine(src, name) {
  const m = new RegExp('^const ' + name + ' = .*$', 'm').exec(src)
  return m ? m[0] : null
}

/** A multi-line top-level const object literal. */
export function extractTopConst(src, name) {
  const m = new RegExp('^const ' + name + ' = \\{[\\s\\S]*?^\\}', 'm').exec(src)
  return m ? m[0] : null
}

/** A multi-line top-level const array literal, evaluated into a real array. */
export function extractTopArray(src, name) {
  const m = new RegExp('^const ' + name + ' = \\[[\\s\\S]*?^\\];', 'm').exec(src)
  if (!m) return null
  const body = m[0].slice(m[0].indexOf('['), -1)
  // Rebuilt in this realm: a vm array answers filter/slice with vm prototypes,
  // and assert.deepEqual treats that as a different type.
  return plain(vm.runInNewContext('(' + body + ')'))
}

/**
 * Rebuild a value inside this realm. Objects built inside a vm context carry
 * that context's prototypes, and assert.deepEqual compares those, so identical
 * data reads as different without this round trip.
 */
export function plain(value) {
  return JSON.parse(JSON.stringify(value))
}

/** A vm context with just enough of the global surface for pure functions. */
export function makeSandbox(extra) {
  const sandbox = Object.assign({ console, URL, Blob, Promise, setTimeout, clearTimeout }, extra || {})
  vm.createContext(sandbox)
  return sandbox
}

/** Join extracted chunks, skipping any that failed to extract. */
export function assemble(chunks) {
  return chunks.filter(Boolean).join('\n')
}
