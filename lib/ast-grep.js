/**
 * Safe wrapper around the local `ast-grep` binary for structural AST search.
 *
 * Uses `execFile` directly (no shell interpolation) and normalizes matches into
 * bounded records so agents get exact syntax hits without full-file bloat.
 *
 * @module dsh-code-intel/ast-grep
 */

import { execFile } from 'node:child_process'
import { resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const LANG_ALIASES = Object.freeze({
  js: 'javascript',
  jsx: 'tsx',
  ts: 'typescript',
  py: 'python',
  rs: 'rust',
  'c++': 'cpp',
})

/** Check whether `ast-grep` CLI is available on PATH or custom path. */
export async function checkAstGrep(command = 'ast-grep') {
  try {
    const { stdout } = await execFileAsync(command, ['--version'], { timeout: 3000 })
    return { available: true, version: stdout.trim() }
  } catch (error) {
    return { available: false, error: error?.code === 'ENOENT' ? 'ast-grep not found on PATH' : String(error?.message ?? error) }
  }
}

/**
 * Execute a structural AST pattern search via `ast-grep run`.
 *
 * @param options
 * @param options.pattern - single AST node pattern (e.g. `foo($ARG)` or `@Service class $NAME`).
 * @param options.lang - ast-grep language name (`java`, `typescript`, `go`, `python`, `rust`, `cpp`).
 * @param options.targetPath - directory or file within the worktree.
 * @param options.worktreeRoot - root used to normalize relative file paths.
 * @param options.limit - max match entries returned.
 * @param options.command - optional custom binary path.
 * @param options.signal - optional AbortSignal.
 */
export async function runAstSearch({
  pattern,
  lang,
  targetPath,
  worktreeRoot,
  limit = 40,
  command = 'ast-grep',
  signal,
} = {}) {
  if (typeof pattern !== 'string' || pattern.trim().length === 0) {
    throw new Error('ast_search requires a non-empty `pattern` string.')
  }
  const rawLang = String(lang || 'java').trim().toLowerCase()
  const normLang = LANG_ALIASES[rawLang] ?? rawLang
  const cwd = worktreeRoot ? resolve(worktreeRoot) : process.cwd()
  const scope = targetPath ? resolve(cwd, targetPath) : cwd

  const args = ['run', '--pattern', pattern, '--lang', normLang, '--json=compact', scope]
  let stdout = ''
  try {
    const res = await execFileAsync(command, args, {
      cwd,
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
      signal,
    })
    stdout = res.stdout
  } catch (error) {
    // ast-grep exits 1 on no matches in older versions or prints JSON to stdout
    if (error?.stdout) {
      stdout = String(error.stdout)
    } else if (error?.code === 'ENOENT') {
      return { available: false, matches: [], error: 'ast-grep binary not installed on PATH' }
    } else {
      const stderr = String(error?.stderr ?? error?.message ?? error).trim()
      throw new Error(`ast-grep failed: ${stderr.slice(0, 400)}`)
    }
  }

  const trimmed = stdout.trim()
  if (!trimmed) return { available: true, matches: [] }
  let parsed = []
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    for (const line of trimmed.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        const obj = JSON.parse(line)
        if (Array.isArray(obj)) parsed.push(...obj)
        else parsed.push(obj)
      } catch {
        // ignore unparseable trailing lines
      }
    }
  }
  if (!Array.isArray(parsed)) parsed = []

  const rootPrefix = cwd.endsWith('/') ? cwd : `${cwd}/`
  const matches = []
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue
    const file = String(item.file ?? '')
    const rel = file.startsWith(rootPrefix) ? file.slice(rootPrefix.length) : file
    const startLine = Number(item.range?.start?.line ?? 0) + 1
    const endLine = Number(item.range?.end?.line ?? startLine - 1) + 1
    const snippet = String(item.lines ?? item.text ?? '').trim().replace(/\s+/g, ' ').slice(0, 200)
    matches.push({ file: rel, startLine, endLine, text: snippet })
    if (matches.length >= limit) break
  }

  return {
    available: true,
    totalParsed: parsed.length,
    truncated: parsed.length > matches.length,
    matches,
  }
}
