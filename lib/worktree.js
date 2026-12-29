/**
 * Worktree, Maven multi-module layout, and fast real-time dirty file detection.
 *
 * Isolates every Git worktree (including `.git` pointer files) by its canonical
 * realpath SHA-256 key so concurrent sessions switching across branches or
 * repositories never cross-contaminate symbol graphs or LSP workspaces.
 *
 * @module dsh-code-intel/worktree
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const MAX_SOURCE_FILE_BYTES = 512 * 1024

export const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'target',
  'build',
  'dist',
  '.idea',
  '.gradle',
  '.mvn',
  '.dsh-cache',
  '.next',
  '.nuxt',
  'out',
  'vendor',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
])

const EXT_TO_LANG = Object.freeze({
  '.java': 'java',
  '.xml': 'xml',
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.go': 'go',
  '.py': 'python',
  '.rs': 'rust',
  '.c': 'cpp',
  '.cc': 'cpp',
  '.cpp': 'cpp',
  '.cxx': 'cpp',
  '.h': 'cpp',
  '.hpp': 'cpp',
})

/** Normalize path separators to POSIX `/` for stable cross-platform keys. */
export function toPosixRel(root, absPath) {
  const rel = relative(root, absPath)
  return sep === '/' ? rel : rel.split(sep).join('/')
}

/** Detect source language from file path, or undefined if ignored. */
export function languageOfFile(filePath) {
  const lower = filePath.toLowerCase()
  if (lower.endsWith('.min.js') || lower.endsWith('.min.css') || lower.endsWith('.d.ts')) return undefined
  const ext = extname(lower)
  return EXT_TO_LANG[ext]
}

/** Identify test files/directories across Java, TS/JS, Go, Python, and Rust. */
export function isTestPath(relPath) {
  const p = relPath.replace(/\\/g, '/')
  if (/(?:^|\/)(?:src\/test|test|tests|__tests__|spec|it)\//i.test(p)) return true
  const base = basename(p)
  if (/(?:Test|Tests|IT|Spec)\.(?:java|kt|scala)$/i.test(base)) return true
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(base)) return true
  if (/_test\.go$/i.test(base) || /^test_.*\.py$/i.test(base) || /_test\.py$/i.test(base)) return true
  return false
}

/** Safe realpath resolution falling back to resolve() if target does not exist yet. */
export function safeRealpath(targetPath) {
  const resolved = resolve(String(targetPath || '.'))
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

/**
 * Resolve the worktree / repository root for any path inside a repo.
 * Distinguishes separate Git worktrees (where `.git` is a file) cleanly.
 *
 * @param startPath - file or directory inside the workspace.
 * @returns worktree descriptor with deterministic 16-char hash `key`.
 */
export function resolveWorktreeRoot(startPath) {
  let current = safeRealpath(startPath || process.cwd())
  try {
    if (statSync(current).isFile()) current = dirname(current)
  } catch {
    current = dirname(current)
  }

  let gitRoot
  let isWorktree = false
  let topPomRoot
  let dir = current

  while (true) {
    if (existsSync(join(dir, 'pom.xml'))) topPomRoot = dir
    const dotGit = join(dir, '.git')
    if (existsSync(dotGit)) {
      gitRoot = dir
      try {
        isWorktree = statSync(dotGit).isFile()
      } catch {
        isWorktree = false
      }
      break
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }

  const root = gitRoot ?? topPomRoot ?? current
  const realRoot = safeRealpath(root)
  const key = createHash('sha256').update(realRoot).digest('hex').slice(0, 16)
  const hasMaven = existsSync(join(realRoot, 'pom.xml'))
  const hasGoMod = existsSync(join(realRoot, 'go.mod'))
  const hasTsConfig = existsSync(join(realRoot, 'tsconfig.json')) || existsSync(join(realRoot, 'package.json'))

  return {
    root: realRoot,
    realRoot,
    isWorktree,
    key,
    hasMaven,
    hasGoMod,
    hasTsConfig,
  }
}

/** Extract direct `<module>` paths from a `pom.xml` without external XML libraries. */
function parsePomModules(pomPath) {
  try {
    const raw = readFileSync(pomPath, 'utf8').replace(/<!--[\s\S]*?-->/g, '')
    const modules = []
    for (const blockMatch of raw.matchAll(/<modules\b[^>]*>([\s\S]*?)<\/modules>/g)) {
      for (const modMatch of blockMatch[1].matchAll(/<module\b[^>]*>([^<]+)<\/module>/g)) {
        const mod = modMatch[1].trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
        if (mod && !mod.startsWith('..')) modules.push(mod)
      }
    }
    return modules
  } catch {
    return []
  }
}

/**
 * Discover Maven modules (up to 2 nesting levels) under a repository root.
 * @param root - canonical worktree root.
 * @returns sorted list of `{ name, relDir }` (longest prefixes first for matching).
 */
export function detectMavenModules(root) {
  const rootPom = join(root, 'pom.xml')
  if (!existsSync(rootPom)) return []
  const seen = new Set()
  const out = []

  const visit = (relDir, depth) => {
    const pom = relDir ? join(root, relDir, 'pom.xml') : rootPom
    const children = parsePomModules(pom)
    for (const child of children) {
      const nextRel = relDir ? `${relDir}/${child}` : child
      if (seen.has(nextRel)) continue
      seen.add(nextRel)
      if (existsSync(join(root, nextRel, 'pom.xml'))) {
        out.push({ name: nextRel, relDir: nextRel })
        if (depth < 2) visit(nextRel, depth + 1)
      }
    }
  }

  visit('', 0)
  out.sort((a, b) => b.relDir.length - a.relDir.length || a.relDir.localeCompare(b.relDir))
  return out
}

/** Infer module name for a workspace-relative path (Maven module or top folder). */
export function resolveModuleForRelPath(relPath, mavenModules) {
  const norm = relPath.replace(/\\/g, '/')
  for (const mod of mavenModules) {
    if (norm.startsWith(`${mod.relDir}/`) || norm === mod.relDir) return mod.name
  }
  const slash = norm.indexOf('/')
  return slash === -1 ? '(root)' : norm.slice(0, slash)
}

/**
 * Recursively collect supported source files in a worktree.
 * Keeps XML scanning scoped away from `pom.xml` / config directories;
 * caller can inspect XML header to skip non-MyBatis XML files quickly.
 */
export function collectSourceFiles(root, { maxFiles = 20_000, maxFileBytes = MAX_SOURCE_FILE_BYTES } = {}) {
  const files = []
  const stack = [root]

  while (stack.length > 0 && files.length < maxFiles) {
    const dir = stack.pop()
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') && entry.name !== '.github') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        stack.push(full)
        continue
      }
      if (!entry.isFile()) continue
      const lang = languageOfFile(entry.name)
      if (!lang) continue
      if (lang === 'xml') {
        const lowerName = entry.name.toLowerCase()
        if (lowerName === 'pom.xml' || lowerName === 'logback.xml' || lowerName === 'log4j2.xml') continue
        const rel = toPosixRel(root, full)
        if (!/(?:mapper|dao|mybatis|sql)/i.test(rel) && !rel.includes('/resources/')) continue
      }
      try {
        const st = statSync(full)
        if (st.size > maxFileBytes) continue
        files.push({
          relPath: toPosixRel(root, full),
          absPath: full,
          lang,
          mtimeMs: st.mtimeMs,
          size: st.size,
        })
        if (files.length >= maxFiles) break
      } catch {
        // Skip disappearing temp files cleanly.
      }
    }
  }
  return files
}

/** Read current Git HEAD SHA (empty string outside git repos or unborn HEAD). */
export async function readGitHead(root) {
  try {
    const { stdout } = await execFileAsync('git', ['-C', root, 'rev-parse', 'HEAD'], { timeout: 2000 })
    return stdout.trim()
  } catch {
    return ''
  }
}

/** Read porcelain dirty & untracked relative paths via `git status -z`. */
async function readGitDirtyPaths(root) {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', root, 'status', '--porcelain=v1', '-z', '-uall'],
      { timeout: 3000, maxBuffer: 4 * 1024 * 1024 },
    )
    const tokens = stdout.split('\0').filter(Boolean)
    const dirty = new Set()
    for (let i = 0; i < tokens.length; i++) {
      const entry = tokens[i]
      if (entry.length < 4) continue
      const code = entry.slice(0, 2)
      const pathA = entry.slice(3)
      if (pathA) dirty.add(pathA.replace(/\\/g, '/'))
      if (code.includes('R') || code.includes('C')) {
        const pathB = tokens[++i]
        if (pathB) dirty.add(pathB.replace(/\\/g, '/'))
      }
    }
    return [...dirty]
  } catch {
    return null
  }
}

/**
 * Detect changed, added, or deleted files since the last SQLite sync.
 *
 * Uses a two-speed strategy for real-time external edit awareness without holding
 * OS file watchers open across 10+ worktrees:
 * - Fast path (~5–10ms): checks Git HEAD SHA + `git status --porcelain` dirty paths.
 * - Full sweep: triggered on cold DB, HEAD SHA change, non-git folder, or stale sweep interval.
 */
export async function detectDirtyFiles(root, indexedFilesMap, {
  lastHeadSha = '',
  lastFullScanAt = 0,
  fullSweepMs = 15_000,
  forceFull = false,
} = {}) {
  const headSha = await readGitHead(root)
  const now = Date.now()
  const needFull = forceFull
    || indexedFilesMap.size === 0
    || headSha === ''
    || headSha !== lastHeadSha
    || (now - lastFullScanAt) > fullSweepMs

  if (needFull) {
    const current = collectSourceFiles(root)
    const currentMap = new Map()
    const addedOrModified = []
    for (const file of current) {
      currentMap.set(file.relPath, file)
      const prev = indexedFilesMap.get(file.relPath)
      if (!prev || Math.abs(prev.mtimeMs - file.mtimeMs) > 0.5 || prev.size !== file.size) {
        addedOrModified.push(file)
      }
    }
    const deleted = []
    for (const relPath of indexedFilesMap.keys()) {
      if (!currentMap.has(relPath)) deleted.push(relPath)
    }
    return {
      fullSweep: true,
      headSha,
      scannedAt: now,
      addedOrModified,
      deleted,
      changedRelPaths: [...addedOrModified.map((f) => f.relPath), ...deleted],
    }
  }

  const dirtyPaths = await readGitDirtyPaths(root)
  if (dirtyPaths === null) {
    return detectDirtyFiles(root, indexedFilesMap, { forceFull: true, lastHeadSha, lastFullScanAt })
  }

  const addedOrModified = []
  const deleted = []
  const dirtySet = new Set(dirtyPaths)

  // Also stat previously dirty / modified indexed files that may have been reverted on disk.
  for (const relPath of dirtySet) {
    const lang = languageOfFile(relPath)
    if (!lang) continue
    const absPath = join(root, relPath)
    try {
      const st = statSync(absPath)
      if (!st.isFile() || st.size > MAX_SOURCE_FILE_BYTES) continue
      const prev = indexedFilesMap.get(relPath)
      if (!prev || Math.abs(prev.mtimeMs - st.mtimeMs) > 0.5 || prev.size !== st.size) {
        addedOrModified.push({
          relPath,
          absPath,
          lang,
          mtimeMs: st.mtimeMs,
          size: st.size,
        })
      }
    } catch {
      if (indexedFilesMap.has(relPath)) deleted.push(relPath)
    }
  }

  return {
    fullSweep: false,
    headSha,
    scannedAt: lastFullScanAt,
    addedOrModified,
    deleted,
    changedRelPaths: [...addedOrModified.map((f) => f.relPath), ...deleted],
  }
}
