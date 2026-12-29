/**
 * Per-worktree incremental symbol & relationship graph backed by Node's built-in `node:sqlite`.
 *
 * Guarantees:
 * - Zero external native npm dependencies (`node:sqlite` ships inside Node 22.19+/26 and DSH Electron).
 * - Strict worktree isolation (`graphs/<worktreeKey>.sqlite`), never writing inside user repos.
 * - Real-time external edit awareness via query-time incremental dirty-file sync (`detectDirtyFiles`).
 * - Java-first precision: package + import filtering, extends/implements hierarchy, Maven module grouping,
 *   production vs test caller separation, and MyBatis XML mapper linking.
 *
 * @module dsh-code-intel/graph-store
 */

import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { parseSourceFile } from './parser.js'
import {
  detectDirtyFiles,
  detectMavenModules,
  isTestPath,
  languageOfFile,
  resolveModuleForRelPath,
  resolveWorktreeRoot,
  toPosixRel,
} from './worktree.js'

const SCHEMA_VERSION = '1'

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS files (
  path TEXT PRIMARY KEY,
  lang TEXT NOT NULL,
  module TEXT NOT NULL,
  is_test INTEGER NOT NULL DEFAULT 0,
  package_name TEXT NOT NULL DEFAULT '',
  mtime_ms REAL NOT NULL,
  size INTEGER NOT NULL,
  lines INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS symbols (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT NOT NULL,
  fqn TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  signature TEXT NOT NULL,
  parent_fqn TEXT,
  annotations TEXT NOT NULL DEFAULT '',
  module TEXT NOT NULL,
  is_test INTEGER NOT NULL DEFAULT 0,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS imports (
  file_path TEXT NOT NULL,
  target TEXT NOT NULL,
  simple_name TEXT NOT NULL,
  is_wildcard INTEGER NOT NULL DEFAULT 0,
  is_static INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS inheritance (
  file_path TEXT NOT NULL,
  child_fqn TEXT NOT NULL,
  child_name TEXT NOT NULL,
  parent_name TEXT NOT NULL,
  relation TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS refs (
  file_path TEXT NOT NULL,
  symbol_name TEXT NOT NULL,
  qualifier TEXT NOT NULL DEFAULT '',
  line INTEGER NOT NULL,
  is_call INTEGER NOT NULL DEFAULT 0,
  enclosing_fqn TEXT NOT NULL DEFAULT '',
  module TEXT NOT NULL,
  is_test INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name);
CREATE INDEX IF NOT EXISTS idx_symbols_fqn ON symbols(fqn);
CREATE INDEX IF NOT EXISTS idx_symbols_file ON symbols(file_path);
CREATE INDEX IF NOT EXISTS idx_imports_file ON imports(file_path);
CREATE INDEX IF NOT EXISTS idx_imports_simple ON imports(simple_name);
CREATE INDEX IF NOT EXISTS idx_inh_child ON inheritance(child_name);
CREATE INDEX IF NOT EXISTS idx_inh_parent ON inheritance(parent_name);
CREATE INDEX IF NOT EXISTS idx_refs_sym ON refs(symbol_name);
CREATE INDEX IF NOT EXISTS idx_refs_enc ON refs(enclosing_fqn);
CREATE INDEX IF NOT EXISTS idx_refs_file ON refs(file_path);
`

/** Open or reuse a per-worktree SQLite handle and provide real-time query methods. */
export class WorktreeGraphStore {
  constructor({ cacheDir, memoryOnly = false, fullSweepMs = 15_000 } = {}) {
    this.cacheDir = cacheDir
    this.memoryOnly = memoryOnly
    this.fullSweepMs = fullSweepMs
    this.dbs = new Map()
  }

  #getDb(worktree) {
    const existing = this.dbs.get(worktree.key)
    if (existing) return existing

    let dbPath = ':memory:'
    if (!this.memoryOnly && this.cacheDir) {
      const graphsDir = join(this.cacheDir, 'graphs')
      mkdirSync(graphsDir, { recursive: true })
      dbPath = join(graphsDir, `${worktree.key}.sqlite`)
    }
    const db = new DatabaseSync(dbPath)
    db.exec('PRAGMA journal_mode = WAL;')
    db.exec('PRAGMA synchronous = NORMAL;')
    db.exec('PRAGMA temp_store = MEMORY;')
    db.exec(SCHEMA_SQL)

    const prevVer = db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version')?.value
    if (prevVer !== SCHEMA_VERSION) {
      db.exec('DELETE FROM files; DELETE FROM symbols; DELETE FROM imports; DELETE FROM inheritance; DELETE FROM refs; DELETE FROM meta;')
      db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('schema_version', SCHEMA_VERSION)
      db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('root', worktree.root)
    }

    const stmts = {
      getMeta: db.prepare('SELECT value FROM meta WHERE key = ?'),
      setMeta: db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)'),
      allFiles: db.prepare('SELECT path, mtime_ms, size, lang, module, is_test, package_name, lines FROM files'),
      delFile: db.prepare('DELETE FROM files WHERE path = ?'),
      delSymbols: db.prepare('DELETE FROM symbols WHERE file_path = ?'),
      delImports: db.prepare('DELETE FROM imports WHERE file_path = ?'),
      delInheritance: db.prepare('DELETE FROM inheritance WHERE file_path = ?'),
      delRefs: db.prepare('DELETE FROM refs WHERE file_path = ?'),
      insFile: db.prepare('INSERT OR REPLACE INTO files (path, lang, module, is_test, package_name, mtime_ms, size, lines) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
      insSymbol: db.prepare('INSERT INTO symbols (file_path, fqn, name, kind, signature, parent_fqn, annotations, module, is_test, start_line, end_line) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
      insImport: db.prepare('INSERT INTO imports (file_path, target, simple_name, is_wildcard, is_static) VALUES (?, ?, ?, ?, ?)'),
      insInheritance: db.prepare('INSERT INTO inheritance (file_path, child_fqn, child_name, parent_name, relation) VALUES (?, ?, ?, ?, ?)'),
      insRef: db.prepare('INSERT INTO refs (file_path, symbol_name, qualifier, line, is_call, enclosing_fqn, module, is_test) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    }

    const handle = { db, stmts, worktree, lastSyncedAt: 0 }
    this.dbs.set(worktree.key, handle)
    return handle
  }

  /**
   * Synchronize SQLite graph for `startPath`'s worktree incrementally.
   * Returns `{ worktree, db, stmts, syncMs, updatedFiles, deletedFiles, totalFiles, changedRelPaths }`.
   */
  async sync(startPath, { forceFull = false, targetFiles } = {}) {
    const t0 = Date.now()
    const worktree = typeof startPath === 'string' ? resolveWorktreeRoot(startPath) : startPath
    const handle = this.#getDb(worktree)
    const { db, stmts } = handle

    const rows = stmts.allFiles.all()
    const indexedMap = new Map()
    for (const r of rows) {
      indexedMap.set(r.path, {
        mtimeMs: Number(r.mtime_ms),
        size: Number(r.size),
        lang: r.lang,
        module: r.module,
        isTest: Boolean(r.is_test),
        packageName: r.package_name,
        lines: Number(r.lines),
      })
    }

    const lastHeadSha = stmts.getMeta.get('head_sha')?.value ?? ''
    const lastFullScanAt = Number(stmts.getMeta.get('last_full_scan_at')?.value ?? 0)
    const dirty = await detectDirtyFiles(worktree.root, indexedMap, {
      lastHeadSha,
      lastFullScanAt,
      fullSweepMs: this.fullSweepMs,
      forceFull,
    })

    // Ensure explicitly requested target files are also fresh-checked even within sweep window
    if (Array.isArray(targetFiles)) {
      const seenAdd = new Set(dirty.addedOrModified.map((f) => f.relPath))
      for (const rawFile of targetFiles) {
        const rel = toPosixRel(worktree.root, rawFile.startsWith('/') ? rawFile : join(worktree.root, rawFile))
        const abs = join(worktree.root, rel)
        const lang = languageOfFile(rel)
        if (!lang || seenAdd.has(rel)) continue
        try {
          const st = statSync(abs)
          const prev = indexedMap.get(rel)
          if (!prev || Math.abs(prev.mtimeMs - st.mtimeMs) > 0.5 || prev.size !== st.size) {
            dirty.addedOrModified.push({ relPath: rel, absPath: abs, lang, mtimeMs: st.mtimeMs, size: st.size })
            dirty.changedRelPaths.push(rel)
            seenAdd.add(rel)
          }
        } catch {
          if (indexedMap.has(rel) && !dirty.deleted.includes(rel)) {
            dirty.deleted.push(rel)
            dirty.changedRelPaths.push(rel)
          }
        }
      }
    }

    const mavenModules = (dirty.addedOrModified.length > 0 && worktree.hasMaven)
      ? detectMavenModules(worktree.root)
      : []

    if (dirty.addedOrModified.length > 0 || dirty.deleted.length > 0) {
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const rel of dirty.deleted) {
          stmts.delFile.run(rel)
          stmts.delSymbols.run(rel)
          stmts.delImports.run(rel)
          stmts.delInheritance.run(rel)
          stmts.delRefs.run(rel)
        }
        for (const file of dirty.addedOrModified) {
          stmts.delSymbols.run(file.relPath)
          stmts.delImports.run(file.relPath)
          stmts.delInheritance.run(file.relPath)
          stmts.delRefs.run(file.relPath)

          let content = ''
          try {
            content = readFileSync(file.absPath, 'utf8')
          } catch {
            stmts.delFile.run(file.relPath)
            continue
          }
          const modName = resolveModuleForRelPath(file.relPath, mavenModules)
          const testFlag = isTestPath(file.relPath) ? 1 : 0
          const parsed = parseSourceFile(file.relPath, content, file.lang)
          if (!parsed) {
            stmts.delFile.run(file.relPath)
            continue
          }
          stmts.insFile.run(
            file.relPath,
            parsed.lang,
            modName,
            testFlag,
            parsed.packageName || '',
            file.mtimeMs,
            file.size,
            parsed.lines,
          )
          for (const sym of parsed.symbols) {
            stmts.insSymbol.run(
              sym.filePath,
              sym.fqn,
              sym.name,
              sym.kind,
              sym.signature,
              sym.parentFqn,
              sym.annotations || '',
              modName,
              testFlag,
              sym.startLine,
              sym.endLine,
            )
          }
          for (const imp of parsed.imports) {
            stmts.insImport.run(file.relPath, imp.target, imp.simpleName, imp.isWildcard, imp.isStatic)
          }
          for (const inh of parsed.inheritance) {
            stmts.insInheritance.run(inh.filePath, inh.childFqn, inh.childName, inh.parentName, inh.relation)
          }
          for (const ref of parsed.refs) {
            stmts.insRef.run(
              ref.filePath,
              ref.symbolName,
              ref.qualifier || '',
              ref.line,
              ref.isCall,
              ref.enclosingFqn || '',
              modName,
              testFlag,
            )
          }
        }
        stmts.setMeta.run('head_sha', dirty.headSha)
        stmts.setMeta.run('last_full_scan_at', String(dirty.scannedAt))
        db.exec('COMMIT')
      } catch (error) {
        try { db.exec('ROLLBACK') } catch { /* ignore */ }
        throw error
      }
    } else if (dirty.fullSweep || dirty.headSha !== lastHeadSha) {
      stmts.setMeta.run('head_sha', dirty.headSha)
      stmts.setMeta.run('last_full_scan_at', String(dirty.scannedAt))
    }

    handle.lastSyncedAt = Date.now()
    const totalFiles = db.prepare('SELECT COUNT(*) AS c FROM files').get().c
    return {
      worktree,
      db,
      syncMs: Date.now() - t0,
      updatedFiles: dirty.addedOrModified.length,
      deletedFiles: dirty.deleted.length,
      totalFiles: Number(totalFiles),
      changedRelPaths: dirty.changedRelPaths,
    }
  }

  /** Compute lightweight PageRank scores across indexed files using symbol references & inheritance. */
  #computeFilePageRank(db, focusRelPath) {
    const files = db.prepare('SELECT path, is_test FROM files').all()
    if (files.length === 0) return new Map()

    const symFileRows = db.prepare('SELECT DISTINCT name, file_path FROM symbols').all()
    const nameToFiles = new Map()
    for (const row of symFileRows) {
      let arr = nameToFiles.get(row.name)
      if (!arr) {
        arr = []
        nameToFiles.set(row.name, arr)
      }
      arr.push(row.file_path)
    }

    const outEdges = new Map()
    for (const f of files) outEdges.set(f.path, new Set())

    const refPairs = db.prepare('SELECT DISTINCT file_path, symbol_name FROM refs').all()
    for (const r of refPairs) {
      const targets = nameToFiles.get(r.symbol_name)
      if (!targets || targets.length > 16) continue
      const set = outEdges.get(r.file_path)
      if (!set) continue
      for (const targetFile of targets) {
        if (targetFile !== r.file_path) set.add(targetFile)
      }
    }

    const inhPairs = db.prepare('SELECT DISTINCT file_path, parent_name FROM inheritance').all()
    for (const r of inhPairs) {
      const targets = nameToFiles.get(r.parent_name)
      if (!targets || targets.length > 8) continue
      const set = outEdges.get(r.file_path)
      if (!set) continue
      for (const targetFile of targets) {
        if (targetFile !== r.file_path) set.add(targetFile)
      }
    }

    const N = files.length
    let scores = new Map()
    const base = 1 / N
    for (const f of files) {
      const boost = focusRelPath && f.path.includes(focusRelPath) ? 3 : 1
      scores.set(f.path, base * boost)
    }

    const damping = 0.85
    for (let iter = 0; iter < 8; iter++) {
      const next = new Map()
      for (const f of files) next.set(f.path, (1 - damping) / N)
      for (const [src, targets] of outEdges) {
        if (targets.size === 0) continue
        const share = (damping * (scores.get(src) ?? base)) / targets.size
        for (const dst of targets) {
          next.set(dst, (next.get(dst) ?? 0) + share)
        }
      }
      scores = next
    }

    // Lightly de-prioritize tests in repo map so production modules dominate overview
    for (const f of files) {
      if (f.is_test) scores.set(f.path, (scores.get(f.path) ?? 0) * 0.45)
    }
    return scores
  }

  /** Build PageRank-ranked repository / module symbol map. */
  async repoMap(startPath, { module, focusPath, limitFiles = 35 } = {}) {
    const syncRes = await this.sync(startPath)
    const { db, worktree } = syncRes
    const scores = this.#computeFilePageRank(db, focusPath)

    const fileRows = module
      ? db.prepare('SELECT path, module, lang, is_test, lines FROM files WHERE module = ? OR module LIKE ?').all(module, `%${module}%`)
      : db.prepare('SELECT path, module, lang, is_test, lines FROM files').all()

    fileRows.sort((a, b) => (scores.get(b.path) ?? 0) - (scores.get(a.path) ?? 0))
    const selected = fileRows.slice(0, limitFiles)

    const symStmt = db.prepare(
      'SELECT name, kind, signature, annotations, start_line, end_line FROM symbols WHERE file_path = ? ORDER BY start_line ASC LIMIT 18',
    )
    const modules = new Map()
    for (const f of selected) {
      if (!modules.has(f.module)) modules.set(f.module, [])
      modules.get(f.module).push({
        path: f.path,
        lang: f.lang,
        lines: f.lines,
        isTest: Boolean(f.is_test),
        score: Number((scores.get(f.path) ?? 0).toFixed(4)),
        symbols: symStmt.all(f.path).map((s) => ({
          kind: s.kind,
          name: s.name,
          signature: s.signature,
          annotations: s.annotations ? s.annotations.split(',') : [],
          startLine: s.start_line,
          endLine: s.end_line,
        })),
      })
    }

    const totalSymbols = Number(db.prepare('SELECT COUNT(*) AS c FROM symbols').get().c)
    return {
      worktreeRoot: worktree.root,
      isWorktree: worktree.isWorktree,
      sync: { ms: syncRes.syncMs, updatedFiles: syncRes.updatedFiles, deletedFiles: syncRes.deletedFiles },
      totalFiles: syncRes.totalFiles,
      totalSymbols,
      modules: Object.fromEntries(modules),
    }
  }

  /** Return structured outline for explicit relative or absolute file paths. */
  async outline(startPath, { files = [] } = {}) {
    const syncRes = await this.sync(startPath, { targetFiles: files })
    const { db, worktree } = syncRes
    const symStmt = db.prepare(
      'SELECT fqn, name, kind, signature, annotations, start_line, end_line FROM symbols WHERE file_path = ? ORDER BY start_line ASC',
    )
    const fileStmt = db.prepare('SELECT path, lang, module, lines, package_name FROM files WHERE path = ?')

    const entries = []
    for (const raw of files) {
      const rel = toPosixRel(worktree.root, raw.startsWith('/') ? raw : join(worktree.root, raw))
      const f = fileStmt.get(rel)
      const syms = symStmt.all(rel)
      entries.push({
        file: rel,
        existsInIndex: Boolean(f),
        lang: f?.lang ?? languageOfFile(rel) ?? 'unknown',
        module: f?.module ?? '',
        packageName: f?.package_name ?? '',
        lines: f?.lines ?? 0,
        symbols: syms.map((s) => ({
          fqn: s.fqn,
          kind: s.kind,
          name: s.name,
          signature: s.signature,
          annotations: s.annotations ? s.annotations.split(',') : [],
          startLine: s.start_line,
          endLine: s.end_line,
        })),
      })
    }
    return {
      worktreeRoot: worktree.root,
      sync: { ms: syncRes.syncMs, updatedFiles: syncRes.updatedFiles },
      files: entries,
    }
  }

  /** Search symbols by exact FQN, exact simple name, prefix, or substring. */
  async findSymbol(startPath, { query, kind, module, limit = 30 } = {}) {
    const syncRes = await this.sync(startPath)
    const { db, worktree } = syncRes
    const q = String(query ?? '').trim()
    if (!q) throw new Error('symbol action requires a non-empty `symbol` or `query`.')

    const clauses = ['(fqn = ? OR name = ? OR name LIKE ? OR fqn LIKE ?)']
    const params = [q, q, `${q}%`, `%${q}%`]
    if (kind) {
      clauses.push('kind = ?')
      params.push(kind)
    }
    if (module) {
      clauses.push('(module = ? OR module LIKE ?)')
      params.push(module, `%${module}%`)
    }

    const sql = `
      SELECT file_path, fqn, name, kind, signature, parent_fqn, annotations, module, is_test, start_line, end_line,
        CASE
          WHEN fqn = ? THEN 100
          WHEN name = ? THEN 80
          WHEN name LIKE ? THEN 50
          ELSE 20
        END
        + CASE WHEN is_test = 0 THEN 10 ELSE 0 END
        + CASE WHEN kind IN ('class', 'interface', 'enum', 'record', 'annotation') THEN 5 ELSE 0 END AS rank_score
      FROM symbols
      WHERE ${clauses.join(' AND ')}
      ORDER BY rank_score DESC, start_line ASC
      LIMIT ?
    `
    const rows = db.prepare(sql).all(q, q, `${q}%`, ...params, limit)
    return {
      worktreeRoot: worktree.root,
      sync: { ms: syncRes.syncMs, updatedFiles: syncRes.updatedFiles },
      matches: rows.map((r) => ({
        file: r.file_path,
        fqn: r.fqn,
        name: r.name,
        kind: r.kind,
        signature: r.signature,
        annotations: r.annotations ? r.annotations.split(',') : [],
        module: r.module,
        isTest: Boolean(r.is_test),
        startLine: r.start_line,
        endLine: r.end_line,
      })),
    }
  }

  /** Traverse Java / OO inheritance hierarchy upward (ancestors) and downward (subtypes). */
  async hierarchy(startPath, { symbol, direction = 'both', maxDepth = 4 } = {}) {
    const syncRes = await this.sync(startPath)
    const { db, worktree } = syncRes
    const raw = String(symbol ?? '').trim()
    const simple = raw.includes('.') ? raw.slice(raw.lastIndexOf('.') + 1) : raw
    if (!simple) throw new Error('hierarchy requires `symbol`.')

    const defs = db.prepare('SELECT file_path, fqn, name, kind, module, start_line, end_line FROM symbols WHERE fqn = ? OR name = ?').all(raw, simple)

    const subtypes = []
    if (direction === 'down' || direction === 'both') {
      const seen = new Set([simple])
      let frontier = [simple]
      const downStmt = db.prepare('SELECT file_path, child_fqn, child_name, parent_name, relation FROM inheritance WHERE parent_name = ?')
      for (let d = 0; d < maxDepth && frontier.length > 0; d++) {
        const next = []
        for (const p of frontier) {
          for (const row of downStmt.all(p)) {
            subtypes.push({
              depth: d + 1,
              relation: row.relation,
              childFqn: row.child_fqn,
              childName: row.child_name,
              parentName: row.parent_name,
              file: row.file_path,
            })
            if (!seen.has(row.child_name)) {
              seen.add(row.child_name)
              next.push(row.child_name)
            }
          }
        }
        frontier = next
      }
    }

    const supertypes = []
    if (direction === 'up' || direction === 'both') {
      const seen = new Set([simple])
      let frontier = [simple]
      const upStmt = db.prepare('SELECT file_path, child_fqn, child_name, parent_name, relation FROM inheritance WHERE child_name = ?')
      for (let d = 0; d < maxDepth && frontier.length > 0; d++) {
        const next = []
        for (const c of frontier) {
          for (const row of upStmt.all(c)) {
            supertypes.push({
              depth: d + 1,
              relation: row.relation,
              childFqn: row.child_fqn,
              childName: row.child_name,
              parentName: row.parent_name,
              file: row.file_path,
            })
            if (!seen.has(row.parent_name)) {
              seen.add(row.parent_name)
              next.push(row.parent_name)
            }
          }
        }
        frontier = next
      }
    }

    return {
      worktreeRoot: worktree.root,
      sync: { ms: syncRes.syncMs, updatedFiles: syncRes.updatedFiles },
      query: raw,
      definitions: defs.map((d) => ({
        file: d.file_path,
        fqn: d.fqn,
        kind: d.kind,
        module: d.module,
        startLine: d.start_line,
        endLine: d.end_line,
      })),
      supertypes,
      subtypes,
    }
  }

  /**
   * Resolve symbol name at (file, line) if `symbol` wasn't passed explicitly.
   */
  resolveSymbolAtLocation(db, worktreeRoot, filePath, line) {
    const rel = toPosixRel(worktreeRoot, filePath.startsWith('/') ? filePath : join(worktreeRoot, filePath))
    const row = db.prepare(
      'SELECT fqn, name, kind, start_line, end_line FROM symbols WHERE file_path = ? AND start_line <= ? AND end_line >= ? ORDER BY (end_line - start_line) ASC, start_line DESC LIMIT 1',
    ).get(rel, line, line)
    return row
  }

  /**
   * Aggregate blast radius for a symbol:
   * - Definitions
   * - Inheritance / implementations
   * - Import-aware production callers
   * - Test callers
   * - MyBatis XML statements
   */
  async blastRadius(startPath, { symbol, file, line, module, limitRefs = 60 } = {}) {
    const syncRes = await this.sync(startPath, file ? { targetFiles: [file] } : {})
    const { db, worktree } = syncRes

    let query = String(symbol ?? '').trim()
    if (!query && file && Number.isInteger(line)) {
      const resolved = this.resolveSymbolAtLocation(db, worktree.root, file, line)
      if (resolved) query = resolved.fqn || resolved.name
    }
    if (!query) throw new Error('blast_radius requires `symbol` (or `file` + `line`).')

    // Handle `ClassName#method` or `com.foo.ClassName` or `method`
    const [ownerPart, memberPart] = query.includes('#') ? query.split('#', 2) : [query, '']
    const simpleName = memberPart || (ownerPart.includes('.') ? ownerPart.slice(ownerPart.lastIndexOf('.') + 1) : ownerPart)

    let defs = memberPart
      ? db.prepare('SELECT file_path, fqn, name, kind, signature, module, is_test, start_line, end_line FROM symbols WHERE fqn = ?').all(query)
      : db.prepare('SELECT file_path, fqn, name, kind, signature, module, is_test, start_line, end_line FROM symbols WHERE fqn = ?').all(query)
    if (defs.length === 0) {
      defs = memberPart
        ? db.prepare('SELECT file_path, fqn, name, kind, signature, module, is_test, start_line, end_line FROM symbols WHERE name = ? AND (parent_fqn = ? OR parent_fqn LIKE ?)').all(memberPart, ownerPart, `%.${ownerPart}`)
        : db.prepare('SELECT file_path, fqn, name, kind, signature, module, is_test, start_line, end_line FROM symbols WHERE name = ?').all(simpleName)
    }

    const defPackages = new Set()
    const defFqns = new Set()
    const defFiles = new Set()
    for (const d of defs) {
      defFiles.add(d.file_path)
      defFqns.add(d.fqn)
      const pkg = d.fqn.includes('#')
        ? d.fqn.slice(0, d.fqn.indexOf('#')).replace(/\.[^.]+$/, '')
        : (d.fqn.includes('.') ? d.fqn.slice(0, d.fqn.lastIndexOf('.')) : '')
      if (pkg) defPackages.add(pkg)
    }

    const inhRows = memberPart
      ? []
      : db.prepare('SELECT file_path, child_fqn, child_name, parent_name, relation FROM inheritance WHERE parent_name = ?').all(simpleName)

    const refSql = module
      ? 'SELECT file_path, symbol_name, qualifier, line, is_call, enclosing_fqn, module, is_test FROM refs WHERE symbol_name = ? AND (module = ? OR module LIKE ?)'
      : 'SELECT file_path, symbol_name, qualifier, line, is_call, enclosing_fqn, module, is_test FROM refs WHERE symbol_name = ?'
    const rawRefs = module
      ? db.prepare(refSql).all(simpleName, module, `%${module}%`)
      : db.prepare(refSql).all(simpleName)

    // Preload file imports & packages for import-aware confidence scoring
    const fileInfoStmt = db.prepare('SELECT package_name FROM files WHERE path = ?')
    const fileImpStmt = db.prepare('SELECT target, simple_name, is_wildcard FROM imports WHERE file_path = ?')
    const impCache = new Map()
    const scoreRefConfidence = (ref) => {
      if (defFiles.has(ref.file_path)) return 3
      let meta = impCache.get(ref.file_path)
      if (!meta) {
        const f = fileInfoStmt.get(ref.file_path)
        const imps = fileImpStmt.all(ref.file_path)
        meta = { pkg: f?.package_name ?? '', imps }
        impCache.set(ref.file_path, meta)
      }
      if (defPackages.has(meta.pkg) && meta.pkg !== '') return 2
      if (defPackages.size === 0) return 1
      for (const imp of meta.imps) {
        if (defFqns.has(imp.target)) return 3
        if (imp.is_wildcard && defPackages.has(imp.target.replace(/\.\*$/, ''))) return 2
        if (!memberPart && imp.simple_name === simpleName && defPackages.size > 0) {
          const impPkg = imp.target.includes('.') ? imp.target.slice(0, imp.target.lastIndexOf('.')) : ''
          if (!defPackages.has(impPkg)) return 0 // Explicit import of DIFFERENT package's same-named symbol
        }
      }
      return 1
    }

    const prodRefs = []
    const testRefs = []
    const xmlRefs = []
    for (const ref of rawRefs) {
      const conf = scoreRefConfidence(ref)
      if (conf === 0) continue
      const item = {
        file: ref.file_path,
        line: ref.line,
        module: ref.module,
        enclosingFqn: ref.enclosing_fqn,
        qualifier: ref.qualifier,
        isCall: Boolean(ref.is_call),
        confidence: conf,
      }
      if (ref.file_path.endsWith('.xml')) xmlRefs.push(item)
      else if (ref.is_test) testRefs.push(item)
      else prodRefs.push(item)
    }

    const sortByConf = (a, b) => b.confidence - a.confidence || Number(b.isCall) - Number(a.isCall) || a.file.localeCompare(b.file) || a.line - b.line
    prodRefs.sort(sortByConf)
    testRefs.sort(sortByConf)
    xmlRefs.sort(sortByConf)

    return {
      worktreeRoot: worktree.root,
      sync: { ms: syncRes.syncMs, updatedFiles: syncRes.updatedFiles },
      query,
      definitions: defs.map((d) => ({
        file: d.file_path,
        fqn: d.fqn,
        kind: d.kind,
        signature: d.signature,
        annotations: d.annotations ? d.annotations.split(',') : [],
        module: d.module,
        isTest: Boolean(d.is_test),
        startLine: d.start_line,
        endLine: d.end_line,
      })),
      implementations: inhRows.map((i) => ({
        file: i.file_path,
        relation: i.relation,
        childFqn: i.child_fqn,
        childName: i.child_name,
      })),
      prodCallers: prodRefs.slice(0, limitRefs),
      totalProdCallers: prodRefs.length,
      testCallers: testRefs.slice(0, Math.max(10, Math.floor(limitRefs / 2))),
      totalTestCallers: testRefs.length,
      xmlLinks: xmlRefs.slice(0, 20),
    }
  }

  /** L1 call hierarchy (incoming callers by enclosing_fqn, outgoing calls inside symbol span). */
  async callHierarchy(startPath, { symbol, file, line, direction = 'both', limit = 30 } = {}) {
    const syncRes = await this.sync(startPath, file ? { targetFiles: [file] } : {})
    const { db, worktree } = syncRes

    let query = String(symbol ?? '').trim()
    if (!query && file && Number.isInteger(line)) {
      const resolved = this.resolveSymbolAtLocation(db, worktree.root, file, line)
      if (resolved) query = resolved.fqn || resolved.name
    }
    if (!query) throw new Error('call_hierarchy requires `symbol` (or `file` + `line`).')

    const [, memberPart] = query.includes('#') ? query.split('#', 2) : ['', '']
    const simpleName = memberPart || (query.includes('.') ? query.slice(query.lastIndexOf('.') + 1) : query)
    const targetDef = db.prepare(
      'SELECT file_path, fqn, name, kind, signature, start_line, end_line FROM symbols WHERE fqn = ? OR name = ? ORDER BY CASE WHEN fqn = ? THEN 0 ELSE 1 END, start_line ASC LIMIT 1',
    ).get(query, simpleName, query)

    const incoming = []
    if (direction === 'incoming' || direction === 'both') {
      const rows = db.prepare(
        'SELECT file_path, line, enclosing_fqn, qualifier, is_test FROM refs WHERE symbol_name = ? AND is_call = 1 ORDER BY is_test ASC, file_path ASC, line ASC LIMIT ?',
      ).all(simpleName, limit)
      for (const r of rows) {
        if (targetDef && r.enclosing_fqn === targetDef.fqn && r.line === targetDef.start_line) continue
        incoming.push({
          caller: r.enclosing_fqn || r.file_path,
          file: r.file_path,
          line: r.line,
          isTest: Boolean(r.is_test),
        })
      }
    }

    const outgoing = []
    if ((direction === 'outgoing' || direction === 'both') && targetDef) {
      const rows = db.prepare(
        'SELECT DISTINCT symbol_name, qualifier, MIN(line) AS line FROM refs WHERE file_path = ? AND line >= ? AND line <= ? AND is_call = 1 GROUP BY symbol_name, qualifier ORDER BY line ASC LIMIT ?',
      ).all(targetDef.file_path, targetDef.start_line, targetDef.end_line, limit)
      for (const r of rows) {
        if (r.symbol_name === simpleName) continue
        outgoing.push({
          callee: r.qualifier ? `${r.qualifier}.${r.symbol_name}` : r.symbol_name,
          line: r.line,
        })
      }
    }

    return {
      worktreeRoot: worktree.root,
      sync: { ms: syncRes.syncMs, updatedFiles: syncRes.updatedFiles },
      target: targetDef ? {
        fqn: targetDef.fqn,
        file: targetDef.file_path,
        signature: targetDef.signature,
        startLine: targetDef.start_line,
        endLine: targetDef.end_line,
      } : { fqn: query },
      incoming,
      outgoing,
    }
  }

  /** Return list of indexed worktree handles and DB row stats. */
  listStats() {
    const out = []
    for (const [key, h] of this.dbs) {
      const files = Number(h.db.prepare('SELECT COUNT(*) AS c FROM files').get().c)
      const symbols = Number(h.db.prepare('SELECT COUNT(*) AS c FROM symbols').get().c)
      out.push({
        key,
        root: h.worktree.root,
        isWorktree: h.worktree.isWorktree,
        files,
        symbols,
        lastSyncedAt: h.lastSyncedAt,
      })
    }
    return out
  }

  /** Close all open SQLite handles cleanly. */
  closeAll() {
    for (const h of this.dbs.values()) {
      try { h.db.close() } catch { /* ignore */ }
    }
    this.dbs.clear()
  }
}
