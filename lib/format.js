/**
 * Bounded, priority-preserving output formatters for `code_intel`.
 *
 * Guarantees every response stays within `maxOutputBytes` (default 12 KiB) so
 * broad symbol searches or hot interfaces never bloat the agent's context window.
 *
 * @module dsh-code-intel/format
 */

export const DEFAULT_MAX_OUTPUT_BYTES = 12 * 1024

/** Truncate UTF-8 text safely at line boundaries under `maxBytes` with continuation hint. */
export function capTextBytes(text, maxBytes = DEFAULT_MAX_OUTPUT_BYTES, hint = '') {
  const str = String(text ?? '')
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str
  const suffix = `\n\n… [output capped at ${maxBytes} bytes${hint ? `; ${hint}` : ''}]`
  const budget = Math.max(256, maxBytes - Buffer.byteLength(suffix, 'utf8'))
  const lines = str.split('\n')
  const kept = []
  let used = 0
  for (const line of lines) {
    const cost = Buffer.byteLength(line, 'utf8') + 1
    if (used + cost > budget) break
    kept.push(line)
    used += cost
  }
  if (kept.length === 0) {
    // Single ultra-long line fallback
    let slice = str.slice(0, Math.floor(budget / 3))
    while (Buffer.byteLength(slice, 'utf8') > budget && slice.length > 0) {
      slice = slice.slice(0, Math.floor(slice.length * 0.8))
    }
    return slice + suffix
  }
  return kept.join('\n') + suffix
}

export function formatRepoMap(res, maxBytes = DEFAULT_MAX_OUTPUT_BYTES) {
  const lines = [
    `[source: L1:java-graph | root: ${res.worktreeRoot}${res.isWorktree ? ' (worktree)' : ''} | files: ${res.totalFiles}, symbols: ${res.totalSymbols} | sync: ${res.sync.ms}ms (+${res.sync.updatedFiles}/-${res.sync.deletedFiles})]`,
    '',
  ]
  for (const [mod, files] of Object.entries(res.modules)) {
    lines.push(`## Module: ${mod}`)
    for (const f of files) {
      lines.push(`- ${f.path} (${f.lines}L${f.isTest ? ', test' : ''})`)
      for (const s of f.symbols.slice(0, 12)) {
        const ann = s.annotations.length > 0 ? `@${s.annotations.join(' @')} ` : ''
        lines.push(`  L${s.startLine}-${s.endLine} [${s.kind}] ${ann}${s.signature}`)
      }
      if (f.symbols.length > 12) lines.push(`  … +${f.symbols.length - 12} more symbols (call outline on ${f.path})`)
    }
    lines.push('')
  }
  return capTextBytes(lines.join('\n').trimEnd(), maxBytes, 'narrow with `module` or `focusPath`')
}

export function formatOutline(res, maxBytes = DEFAULT_MAX_OUTPUT_BYTES) {
  const lines = [
    `[source: L1:java-graph | root: ${res.worktreeRoot} | sync: ${res.sync.ms}ms]`,
    '',
  ]
  for (const f of res.files) {
    lines.push(`### ${f.file} (${f.lang}, ${f.lines}L, module=${f.module || '-'}${f.packageName ? `, pkg=${f.packageName}` : ''})`)
    if (!f.existsInIndex || f.symbols.length === 0) {
      lines.push('  (no indexed symbols)')
    } else {
      for (const s of f.symbols) {
        const ann = s.annotations.length > 0 ? `@${s.annotations.join(' @')} ` : ''
        lines.push(`  L${s.startLine}-${s.endLine} [${s.kind}] ${ann}${s.signature}`)
      }
    }
    lines.push('')
  }
  return capTextBytes(lines.join('\n').trimEnd(), maxBytes, 'request fewer files per outline call')
}

export function formatSymbolResults(res, maxBytes = DEFAULT_MAX_OUTPUT_BYTES) {
  const lines = [
    `[source: L1:java-graph | root: ${res.worktreeRoot} | matches: ${res.matches.length} | sync: ${res.sync.ms}ms]`,
    '',
  ]
  if (res.matches.length === 0) {
    lines.push('No matching symbol definitions found.')
  } else {
    for (const m of res.matches) {
      const ann = m.annotations.length > 0 ? `@${m.annotations.join(' @')} ` : ''
      lines.push(`- ${m.file}:${m.startLine}-${m.endLine} [${m.kind}${m.isTest ? ', test' : ''}] ${m.fqn} — ${ann}${m.signature}`)
    }
  }
  return capTextBytes(lines.join('\n'), maxBytes, 'filter by `kind` or `module`')
}

export function formatHierarchy(res, maxBytes = DEFAULT_MAX_OUTPUT_BYTES) {
  const lines = [
    `[source: L1:java-graph | root: ${res.worktreeRoot} | query: ${res.query} | sync: ${res.sync.ms}ms]`,
    '',
    '### Definitions',
  ]
  if (res.definitions.length === 0) lines.push('  (none in workspace index)')
  for (const d of res.definitions) {
    lines.push(`  - ${d.file}:${d.startLine}-${d.endLine} [${d.kind}] ${d.fqn} (module=${d.module})`)
  }
  lines.push('', '### Supertypes (extends / implements)')
  if (res.supertypes.length === 0) lines.push('  (none)')
  for (const s of res.supertypes) {
    lines.push(`  - depth ${s.depth}: ${s.childName} --${s.relation}--> ${s.parentName} (${s.file})`)
  }
  lines.push('', '### Subtypes / Implementations')
  if (res.subtypes.length === 0) lines.push('  (none)')
  for (const s of res.subtypes) {
    lines.push(`  - depth ${s.depth}: ${s.childFqn} --${s.relation}--> ${s.parentName} (${s.file})`)
  }
  return capTextBytes(lines.join('\n'), maxBytes, 'reduce `maxDepth` or pass `direction: "down"`')
}

export function formatBlastRadius(res, { sourceTag = 'L1:java-graph', lspNote = '', maxBytes = DEFAULT_MAX_OUTPUT_BYTES } = {}) {
  const header = `[source: ${sourceTag}${lspNote ? ` | ${lspNote}` : ''} | root: ${res.worktreeRoot} | query: ${res.query}]`
  const lines = [header, '', '### Definitions']
  if (res.definitions.length === 0) lines.push('  (none in workspace index)')
  for (const d of res.definitions) {
    lines.push(`  - ${d.file}:${d.startLine}-${d.endLine} [${d.kind}] ${d.fqn} — ${d.signature}`)
  }

  if (res.implementations.length > 0) {
    lines.push('', `### Subtypes / Implementations (${res.implementations.length})`)
    for (const i of res.implementations.slice(0, 20)) {
      lines.push(`  - ${i.childFqn} (${i.relation}) — ${i.file}`)
    }
    if (res.implementations.length > 20) lines.push(`  … +${res.implementations.length - 20} more`)
  }

  lines.push('', `### Production Callers / Refs (showing ${res.prodCallers.length} of ${res.totalProdCallers})`)
  if (res.prodCallers.length === 0) lines.push('  (none)')
  for (const r of res.prodCallers) {
    lines.push(`  - ${r.file}:${r.line} [${r.module}] in ${r.enclosingFqn || '-'}${r.qualifier ? ` via ${r.qualifier}` : ''}`)
  }

  if (res.xmlLinks.length > 0) {
    lines.push('', `### MyBatis XML Links (${res.xmlLinks.length})`)
    for (const x of res.xmlLinks) lines.push(`  - ${x.file}:${x.line} (${x.enclosingFqn})`)
  }

  lines.push('', `### Test Callers / Refs (showing ${res.testCallers.length} of ${res.totalTestCallers})`)
  if (res.testCallers.length === 0) lines.push('  (none)')
  for (const t of res.testCallers) {
    lines.push(`  - ${t.file}:${t.line} [${t.module}] in ${t.enclosingFqn || '-'}`)
  }

  return capTextBytes(lines.join('\n'), maxBytes, 'narrow with `module` or pass `file` + `line`')
}

export function formatCallHierarchy(res, { sourceTag = 'L1:java-graph', lspNote = '', maxBytes = DEFAULT_MAX_OUTPUT_BYTES } = {}) {
  const lines = [
    `[source: ${sourceTag}${lspNote ? ` | ${lspNote}` : ''} | root: ${res.worktreeRoot}]`,
    `Target: ${res.target?.fqn ?? ''}${res.target?.file ? ` (${res.target.file}:${res.target.startLine}-${res.target.endLine})` : ''}`,
    '',
    `### Incoming Callers (${res.incoming.length})`,
  ]
  if (res.incoming.length === 0) lines.push('  (none)')
  for (const c of res.incoming) {
    lines.push(`  - ${c.caller} @ ${c.file}:${c.line}${c.isTest ? ' [test]' : ''}`)
  }
  lines.push('', `### Outgoing Calls (${res.outgoing.length})`)
  if (res.outgoing.length === 0) lines.push('  (none)')
  for (const c of res.outgoing) {
    lines.push(`  - ${c.callee} @ L${c.line}`)
  }
  return capTextBytes(lines.join('\n'), maxBytes)
}

export function formatAstSearch(res, { worktreeRoot, maxBytes = DEFAULT_MAX_OUTPUT_BYTES } = {}) {
  if (!res.available) {
    return `[source: L1:ast-grep unavailable] ${res.error || 'ast-grep not found'}`
  }
  const lines = [
    `[source: L1:ast-grep | root: ${worktreeRoot} | matches: ${res.matches.length}${res.truncated ? ` (truncated from ${res.totalParsed})` : ''}]`,
    '',
  ]
  if (res.matches.length === 0) lines.push('No AST pattern matches found.')
  for (const m of res.matches) {
    lines.push(`- ${m.file}:${m.startLine}-${m.endLine}  ${m.text}`)
  }
  return capTextBytes(lines.join('\n'), maxBytes, 'narrow `targetPath` or pattern')
}
