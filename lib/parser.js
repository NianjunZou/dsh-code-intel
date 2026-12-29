/**
 * Zero-dependency structural AST/syntax & Java-first symbol/relationship parser.
 *
 * Extracts:
 * - Java: package, imports, top-level & nested types (class/interface/enum/record/annotation),
 *   extends/implements inheritance edges, annotations, field types, method signatures with
 *   exact line spans, and scope-attributed call/type references.
 * - MyBatis XML: `<mapper namespace="...">` & `<select|insert|update|delete|sql id="...">`.
 * - TS/JS, Go, Python, Rust, C/C++: imports, classes/structs/interfaces/traits, functions/methods,
 *   and call/type references for non-Java files in multi-language repos.
 *
 * @module dsh-code-intel/parser
 */

const JAVA_SKIP_TOKENS = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default', 'break', 'continue',
  'return', 'throw', 'try', 'catch', 'finally', 'synchronized', 'new', 'super', 'this',
  'class', 'interface', 'enum', 'record', 'extends', 'implements', 'import', 'package',
  'public', 'private', 'protected', 'static', 'final', 'abstract', 'native', 'strictfp',
  'transient', 'volatile', 'void', 'boolean', 'byte', 'short', 'int', 'long', 'float',
  'double', 'char', 'true', 'false', 'null', 'instanceof', 'assert', 'throws', 'var',
  'yield', 'sealed', 'non', 'permits', 'when', 'String', 'Object', 'Integer', 'Long',
  'Boolean', 'Double', 'Float', 'List', 'Map', 'Set', 'Collection', 'Optional',
  'Override', 'Deprecated', 'SuppressWarnings', 'System', 'Math', 'Arrays', 'Collections',
])

const GENERIC_SKIP_TOKENS = new Set([
  'if', 'else', 'for', 'while', 'switch', 'case', 'return', 'throw', 'try', 'catch',
  'finally', 'new', 'import', 'export', 'from', 'as', 'const', 'let', 'var', 'function',
  'class', 'interface', 'type', 'enum', 'struct', 'impl', 'trait', 'fn', 'def', 'async',
  'await', 'true', 'false', 'null', 'undefined', 'None', 'True', 'False', 'self', 'this',
  'super', 'pub', 'crate', 'mod', 'use', 'match', 'in', 'of', 'typeof', 'keyof', 'void',
  'string', 'number', 'boolean', 'any', 'unknown', 'never', 'int', 'int64', 'float64',
  'error', 'bool', 'err', 'nil', 'fmt', 'len', 'append', 'make', 'cap', 'print', 'println',
])

/**
 * Strip comments and string literals while keeping `\n` intact so 1-based line
 * numbers match the original source file verbatim.
 */
export function stripCommentsAndStrings(source, lang) {
  const n = source.length
  const out = new Array(n)
  const isPython = lang === 'python'

  let i = 0
  while (i < n) {
    const ch = source[i]
    const next = source[i + 1]

    // Line comment
    if (!isPython && ch === '/' && next === '/') {
      out[i++] = ' '
      out[i++] = ' '
      while (i < n && source[i] !== '\n') out[i++] = ' '
      continue
    }
    if (isPython && ch === '#') {
      out[i++] = ' '
      while (i < n && source[i] !== '\n') out[i++] = ' '
      continue
    }

    // Block comment
    if (!isPython && ch === '/' && next === '*') {
      out[i++] = ' '
      out[i++] = ' '
      while (i < n) {
        if (source[i] === '*' && source[i + 1] === '/') {
          out[i++] = ' '
          out[i++] = ' '
          break
        }
        out[i] = source[i] === '\n' ? '\n' : ' '
        i++
      }
      continue
    }

    // Triple-quoted strings (Java text blocks / Python docstrings)
    if ((ch === '"' && next === '"' && source[i + 2] === '"')
      || (isPython && ch === "'" && next === "'" && source[i + 2] === "'")) {
      const q = ch
      out[i++] = ' '
      out[i++] = ' '
      out[i++] = ' '
      while (i < n) {
        if (source[i] === '\\' && i + 1 < n) {
          out[i] = ' '
          out[i + 1] = source[i + 1] === '\n' ? '\n' : ' '
          i += 2
          continue
        }
        if (source[i] === q && source[i + 1] === q && source[i + 2] === q) {
          out[i++] = ' '
          out[i++] = ' '
          out[i++] = ' '
          break
        }
        out[i] = source[i] === '\n' ? '\n' : ' '
        i++
      }
      continue
    }

    // Single / double / backtick quotes
    if (ch === '"' || ch === "'" || (!isPython && lang !== 'java' && ch === '`')) {
      const q = ch
      out[i++] = ' '
      while (i < n) {
        if (source[i] === '\\' && i + 1 < n) {
          out[i] = ' '
          out[i + 1] = source[i + 1] === '\n' ? '\n' : ' '
          i += 2
          continue
        }
        if (source[i] === q) {
          out[i++] = ' '
          break
        }
        if (source[i] === '\n' && q !== '`') {
          out[i++] = '\n'
          break
        }
        out[i] = source[i] === '\n' ? '\n' : ' '
        i++
      }
      continue
    }

    out[i] = ch
    i++
  }

  return out.join('')
}

/** Find 1-based line number of character offset (binary search on newline offsets). */
function buildLineOffsets(text) {
  const offsets = [0]
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') offsets.push(i + 1)
  }
  return offsets
}

function lineAtOffset(offsets, idx) {
  let lo = 0
  let hi = offsets.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (offsets[mid] <= idx) lo = mid + 1
    else hi = mid - 1
  }
  return hi + 1
}

/** Find matching `}` brace offset for a `{` at `openPos`, or -1. */
function findMatchingBrace(cleaned, openPos) {
  let depth = 0
  for (let i = openPos; i < cleaned.length; i++) {
    const ch = cleaned[i]
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/** Split top-level comma list ignoring nested `<...>` generics and `(...)`. */
function splitTopLevelCommas(text) {
  const parts = []
  let angle = 0
  let paren = 0
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '<') angle++
    else if (ch === '>' && angle > 0) angle--
    else if (ch === '(') paren++
    else if (ch === ')' && paren > 0) paren--
    else if (ch === ',' && angle === 0 && paren === 0) {
      const part = text.slice(start, i).trim()
      if (part) parts.push(part)
      start = i + 1
    }
  }
  const tail = text.slice(start).trim()
  if (tail) parts.push(tail)
  return parts
}

/** Extract bare Java type simple name from `com.foo.Bar<T, U>` -> `Bar`. */
function stripTypeArgs(raw) {
  const beforeAngle = raw.split('<', 1)[0].trim()
  const parts = beforeAngle.split(/\s+/)
  const last = parts[parts.length - 1] || ''
  const dot = last.lastIndexOf('.')
  return dot === -1 ? last : last.slice(dot + 1)
}

/** Collect annotations (`@Service`, `@Mapper`, etc.) immediately above line `startLine`. */
function collectLeadingAnnotations(rawLines, startLine) {
  const anns = []
  for (let ln = startLine - 1; ln >= 1 && ln >= startLine - 8; ln--) {
    const t = rawLines[ln - 1]?.trim() ?? ''
    if (!t) continue
    if (t.startsWith('@')) {
      const m = t.match(/^@([A-Za-z_][A-Za-z0-9_]*)/)
      if (m) anns.unshift(m[1])
      continue
    }
    if (/^(?:public|protected|private|abstract|static|final|sealed|non-sealed)\b/.test(t)) continue
    break
  }
  return anns
}

/** Parse Java source into symbols, imports, inheritance edges, and references. */
export function parseJavaSource(relPath, content) {
  const cleaned = stripCommentsAndStrings(content, 'java')
  const rawLines = content.split(/\r?\n/)
  const lineOffsets = buildLineOffsets(content)

  const pkgMatch = cleaned.match(/\bpackage\s+([A-Za-z_][A-Za-z0-9_.]*)\s*;/)
  const packageName = pkgMatch ? pkgMatch[1] : ''

  const imports = []
  for (const m of cleaned.matchAll(/\bimport\s+(static\s+)?([A-Za-z_][A-Za-z0-9_.*]*)\s*;/g)) {
    const isStatic = Boolean(m[1])
    const target = m[2]
    const isWildcard = target.endsWith('.*')
    const simpleName = isWildcard ? '*' : target.slice(target.lastIndexOf('.') + 1)
    imports.push({ target, simpleName, isWildcard: isWildcard ? 1 : 0, isStatic: isStatic ? 1 : 0 })
  }

  const symbols = []
  const inheritance = []
  const classScopes = []

  // Extract Java type declarations
  const typeRe = /\b(?:(?:public|protected|private|abstract|static|final|sealed|non-sealed)\s+)*(@?interface|class|enum|record)\s+([A-Za-z_][A-Za-z0-9_]*)\b([^{;]{0,400}?)\{/g
  for (const m of cleaned.matchAll(typeRe)) {
    const rawKind = m[1]
    const kind = rawKind === '@interface' ? 'annotation' : rawKind
    const name = m[2]
    const headerTail = m[3] || ''
    const bracePos = m.index + m[0].length - 1
    const closeBrace = findMatchingBrace(cleaned, bracePos)
    const startLine = lineAtOffset(lineOffsets, m.index)
    const endLine = closeBrace !== -1 ? lineAtOffset(lineOffsets, closeBrace) : startLine
    const annotations = collectLeadingAnnotations(rawLines, startLine)

    // Determine enclosing class if nested
    const outer = classScopes
      .filter((c) => c.braceStart < m.index && (c.braceEnd === -1 || m.index < c.braceEnd))
      .sort((a, b) => b.braceStart - a.braceStart)[0]
    const parentFqn = outer ? outer.fqn : (packageName || null)
    const fqn = outer ? `${outer.fqn}.${name}` : (packageName ? `${packageName}.${name}` : name)

    const sigLine = rawLines[startLine - 1]?.trim().replace(/\{$/, '').trim() ?? `${kind} ${name}`
    symbols.push({
      filePath: relPath,
      fqn,
      name,
      kind,
      signature: sigLine.slice(0, 220),
      parentFqn,
      annotations: annotations.join(','),
      startLine,
      endLine,
    })

    classScopes.push({ fqn, name, braceStart: bracePos, braceEnd: closeBrace, bodyEnd: closeBrace })

    const extMatch = headerTail.match(/\bextends\s+([^]+?)(?=\bimplements\b|\bpermits\b|$)/)
    if (extMatch) {
      for (const rawParent of splitTopLevelCommas(extMatch[1])) {
        const parentName = stripTypeArgs(rawParent)
        if (parentName && parentName !== name) {
          inheritance.push({
            filePath: relPath,
            childFqn: fqn,
            childName: name,
            parentName,
            relation: 'extends',
          })
        }
      }
    }
    const impMatch = headerTail.match(/\bimplements\s+([^]+?)(?=\bpermits\b|$)/)
    if (impMatch) {
      for (const rawParent of splitTopLevelCommas(impMatch[1])) {
        const parentName = stripTypeArgs(rawParent)
        if (parentName && parentName !== name) {
          inheritance.push({
            filePath: relPath,
            childFqn: fqn,
            childName: name,
            parentName,
            relation: 'implements',
          })
        }
      }
    }
  }

  // Extract Java methods & constructors inside class scopes (direct members of each class)
  const methodScopes = []
  const memberHeaderRe = /(?:^|\n)[ \t]*(?:(?:public|protected|private|static|final|abstract|synchronized|default|native)\s+)*(?:<[^;{}\n]{1,120}>\s+)?(?:([A-Za-z_][A-Za-z0-9_<>\[\].,\s?]*?)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(([^()]{0,400})\)\s*(?:throws\s+[A-Za-z0-9_.,\s]+)?(\{|;)/g

  for (const m of cleaned.matchAll(memberHeaderRe)) {
    const returnPart = (m[1] ?? '').trim()
    const name = m[2]
    const params = (m[3] ?? '').replace(/\s+/g, ' ').trim()
    const terminator = m[4]
    if (JAVA_SKIP_TOKENS.has(name)) continue
    if (returnPart.includes('=') || returnPart.includes('return ') || returnPart.includes('new ')) continue

    const nameOffset = m.index + m[0].indexOf(name)
    const ownerClass = classScopes
      .filter((c) => c.braceStart < nameOffset && (c.braceEnd === -1 || nameOffset < c.braceEnd))
      .sort((a, b) => b.braceStart - a.braceStart)[0]
    if (!ownerClass) continue
    // Ignore local calls inside method bodies by checking brace depth relative to ownerClass
    let depth = 0
    for (let p = ownerClass.braceStart + 1; p < nameOffset; p++) {
      if (cleaned[p] === '{') depth++
      else if (cleaned[p] === '}') depth--
    }
    if (depth !== 0) continue

    const isConstructor = returnPart === '' && name === ownerClass.name
    if (!isConstructor && returnPart === '') continue

    const startLine = lineAtOffset(lineOffsets, nameOffset)
    const termOffset = m.index + m[0].length - 1
    let endLine = startLine
    if (terminator === '{') {
      const closeBrace = findMatchingBrace(cleaned, termOffset)
      if (closeBrace !== -1) endLine = lineAtOffset(lineOffsets, closeBrace)
    }
    const annotations = collectLeadingAnnotations(rawLines, startLine)
    const fqn = `${ownerClass.fqn}#${name}`
    const sigPrefix = isConstructor ? '' : `${returnPart.replace(/\s+/g, ' ')} `
    const signature = `${sigPrefix}${name}(${params})`.slice(0, 220)

    symbols.push({
      filePath: relPath,
      fqn,
      name,
      kind: isConstructor ? 'constructor' : 'method',
      signature,
      parentFqn: ownerClass.fqn,
      annotations: annotations.join(','),
      startLine,
      endLine,
    })
    methodScopes.push({ fqn, startLine, endLine })
  }

  // Extract injected fields (`@Autowired`, `@Resource`, `@Inject`, or `private final Foo bar;`)
  const fieldRe = /(?:^|\n)[ \t]*(?:(?:private|protected|public|final|static|volatile|transient)\s+)+([A-Za-z_][A-Za-z0-9_.<>]*)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:=|;)/g
  for (const m of cleaned.matchAll(fieldRe)) {
    const fieldType = stripTypeArgs(m[1])
    const fieldName = m[2]
    if (JAVA_SKIP_TOKENS.has(fieldType) || JAVA_SKIP_TOKENS.has(fieldName)) continue
    const offset = m.index + m[0].indexOf(fieldName)
    const ownerClass = classScopes
      .filter((c) => c.braceStart < offset && (c.braceEnd === -1 || offset < c.braceEnd))
      .sort((a, b) => b.braceStart - a.braceStart)[0]
    if (!ownerClass) continue
    let depth = 0
    for (let p = ownerClass.braceStart + 1; p < offset; p++) {
      if (cleaned[p] === '{') depth++
      else if (cleaned[p] === '}') depth--
    }
    if (depth !== 0) continue
    const startLine = lineAtOffset(lineOffsets, offset)
    const annotations = collectLeadingAnnotations(rawLines, startLine)
    if (annotations.some((a) => ['Autowired', 'Resource', 'Inject', 'Value'].includes(a)) || m[0].includes('final ')) {
      symbols.push({
        filePath: relPath,
        fqn: `${ownerClass.fqn}.${fieldName}`,
        name: fieldName,
        kind: 'field',
        signature: `${m[1]} ${fieldName}`.slice(0, 180),
        parentFqn: ownerClass.fqn,
        annotations: annotations.join(','),
        startLine,
        endLine: startLine,
      })
    }
  }

  const findEnclosingFqn = (line) => {
    const meth = methodScopes.find((s) => line >= s.startLine && line <= s.endLine)
    if (meth) return meth.fqn
    const cls = symbols.find((s) => s.kind !== 'method' && s.kind !== 'field' && line >= s.startLine && line <= s.endLine)
    return cls ? cls.fqn : (packageName || relPath)
  }

  // Extract call / type / annotation references (deduped per (symbolName, line))
  const refs = []
  const seenRef = new Set()
  const addRef = (symbolName, qualifier, line, isCall) => {
    if (!symbolName || symbolName.length < 2 || JAVA_SKIP_TOKENS.has(symbolName)) return
    const key = `${symbolName}:${qualifier}:${line}:${isCall}`
    if (seenRef.has(key)) return
    seenRef.add(key)
    refs.push({
      filePath: relPath,
      symbolName,
      qualifier: qualifier || '',
      line,
      isCall: isCall ? 1 : 0,
      enclosingFqn: findEnclosingFqn(line),
    })
  }

  // 1) Qualified or bare calls: foo.bar(...) / bar(...) / ClassName::method
  const methodDeclLineByName = new Map(methodScopes.map((s) => [`${s.fqn}:${s.startLine}`, true]))
  for (const m of cleaned.matchAll(/(?:([A-Za-z_][A-Za-z0-9_]*)\s*(?:\.|::)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
    const line = lineAtOffset(lineOffsets, m.index)
    const enc = findEnclosingFqn(line)
    if (!m[1] && methodDeclLineByName.has(`${enc}:${line}`) && enc.endsWith(`#${m[2]}`)) continue
    addRef(m[2], m[1] || '', line, true)
  }
  // 2) CamelCase type & `@Annotation` references (skip import/package lines)
  for (const m of cleaned.matchAll(/(?:@|\bnew\s+|\b)([A-Z][A-Za-z0-9_]{2,})\b/g)) {
    const line = lineAtOffset(lineOffsets, m.index)
    const rawLine = rawLines[line - 1]?.trim() ?? ''
    if (rawLine.startsWith('import ') || rawLine.startsWith('package ')) continue
    addRef(m[1], '', line, false)
  }

  return { lang: 'java', packageName, lines: rawLines.length, symbols, imports, inheritance, refs }
}

/** Parse MyBatis XML mapper files into statements + namespace links. */
export function parseXmlMapperSource(relPath, content) {
  if (!content.includes('<mapper')) return null
  const mNs = content.match(/<mapper\b[^>]*\bnamespace\s*=\s*["']([^"']+)["']/)
  if (!mNs) return null
  const namespace = mNs[1].trim()
  const simpleMapper = namespace.slice(namespace.lastIndexOf('.') + 1)
  const lineOffsets = buildLineOffsets(content)
  const lines = content.split(/\r?\n/).length

  const symbols = [{
    filePath: relPath,
    fqn: `${namespace}#xml`,
    name: simpleMapper,
    kind: 'mybatis_mapper',
    signature: `<mapper namespace="${namespace}">`,
    parentFqn: namespace,
    annotations: '',
    startLine: lineAtOffset(lineOffsets, mNs.index),
    endLine: lines,
  }]
  const refs = [{
    filePath: relPath,
    symbolName: simpleMapper,
    qualifier: namespace,
    line: lineAtOffset(lineOffsets, mNs.index),
    isCall: 0,
    enclosingFqn: namespace,
  }]

  for (const m of content.matchAll(/<(select|insert|update|delete|sql)\b[^>]*\bid\s*=\s*["']([^"']+)["']/g)) {
    const tag = m[1]
    const id = m[2].trim()
    const line = lineAtOffset(lineOffsets, m.index)
    symbols.push({
      filePath: relPath,
      fqn: `${namespace}#${id}`,
      name: id,
      kind: `mybatis_${tag}`,
      signature: `<${tag} id="${id}">`,
      parentFqn: namespace,
      annotations: tag,
      startLine: line,
      endLine: line,
    })
    refs.push({
      filePath: relPath,
      symbolName: id,
      qualifier: simpleMapper,
      line,
      isCall: 0,
      enclosingFqn: `${namespace}#${id}`,
    })
  }

  return { lang: 'xml', packageName: namespace, lines, symbols, imports: [], inheritance: [], refs }
}

/** Generic structural extractor for TS/JS, Go, Python, Rust, and C/C++. */
export function parseGenericSource(relPath, content, lang) {
  const cleaned = stripCommentsAndStrings(content, lang)
  const rawLines = content.split(/\r?\n/)
  const lineOffsets = buildLineOffsets(content)
  const symbols = []
  const imports = []
  const inheritance = []

  // Imports
  if (lang === 'typescript' || lang === 'javascript') {
    for (const m of content.matchAll(/import\s+(?:type\s+)?(?:\{([^}]+)\}|([A-Za-z_$][A-Za-z0-9_$]*))\s+from\s+['"]([^'"]+)['"]/g)) {
      const target = m[3]
      const names = (m[1] ? m[1].split(',') : [m[2]]).map((s) => s.trim().split(/\s+as\s+/)[0].trim()).filter(Boolean)
      for (const n of names) {
        imports.push({ target, simpleName: n, isWildcard: 0, isStatic: 0 })
      }
    }
  } else if (lang === 'go') {
    for (const m of content.matchAll(/import\s+(?:\(([\s\S]*?)\)|"([^"]+)")/g)) {
      const block = m[1] ?? `"${m[2]}"`
      for (const line of block.matchAll(/"([^"]+)"/g)) {
        const target = line[1]
        const simpleName = target.slice(target.lastIndexOf('/') + 1)
        imports.push({ target, simpleName, isWildcard: 0, isStatic: 0 })
      }
    }
  } else if (lang === 'python') {
    for (const m of content.matchAll(/^\s*(?:from\s+([\w.]+)\s+import\s+([^\n#]+)|import\s+([\w.]+))/gm)) {
      if (m[1]) {
        for (const n of m[2].split(',').map((s) => s.trim().split(/\s+as\s+/)[0]).filter(Boolean)) {
          imports.push({ target: m[1], simpleName: n, isWildcard: n === '*' ? 1 : 0, isStatic: 0 })
        }
      } else if (m[3]) {
        imports.push({ target: m[3], simpleName: m[3].split('.').pop(), isWildcard: 0, isStatic: 0 })
      }
    }
  }

  // Declarations
  let declRe
  if (lang === 'go') {
    declRe = /(?:^|\n)(?:func\s+(?:\([^)]+\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\([^)]*\)|type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(struct|interface))/g
  } else if (lang === 'python') {
    declRe = /(?:^|\n)[ \t]*(?:async\s+)?(class|def)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(\([^)]*\))?:/g
  } else if (lang === 'rust') {
    declRe = /(?:^|\n)[ \t]*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(struct|enum|trait|fn|impl)\s+([A-Za-z_][A-Za-z0-9_]*)/g
  } else {
    declRe = /(?:^|\n)[ \t]*(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(class|interface|type|enum|function)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g
  }

  for (const m of cleaned.matchAll(declRe)) {
    let kind
    let name
    if (lang === 'go') {
      if (m[1]) { kind = 'function'; name = m[1] }
      else { kind = m[3] || 'type'; name = m[2] }
    } else if (lang === 'python') {
      kind = m[1] === 'def' ? 'function' : 'class'
      name = m[2]
    } else {
      kind = m[1]
      name = m[2]
    }
    if (!name || GENERIC_SKIP_TOKENS.has(name)) continue
    const startLine = lineAtOffset(lineOffsets, m.index + (m[0].startsWith('\n') ? 1 : 0))
    const sig = rawLines[startLine - 1]?.trim().replace(/\{$/, '').trim().slice(0, 200) ?? `${kind} ${name}`
    symbols.push({
      filePath: relPath,
      fqn: `${relPath}#${name}`,
      name,
      kind,
      signature: sig,
      parentFqn: relPath,
      annotations: '',
      startLine,
      endLine: startLine,
    })
  }

  const refs = []
  const seen = new Set()
  for (const m of cleaned.matchAll(/(?:([A-Za-z_][A-Za-z0-9_]*)\.)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
    const symbolName = m[2]
    if (!symbolName || symbolName.length < 2 || GENERIC_SKIP_TOKENS.has(symbolName)) continue
    const line = lineAtOffset(lineOffsets, m.index)
    const key = `${symbolName}:${line}`
    if (seen.has(key)) continue
    seen.add(key)
    const enc = symbols.findLast((s) => line >= s.startLine)
    refs.push({
      filePath: relPath,
      symbolName,
      qualifier: m[1] || '',
      line,
      isCall: 1,
      enclosingFqn: enc ? enc.fqn : relPath,
    })
  }

  return { lang, packageName: '', lines: rawLines.length, symbols, imports, inheritance, refs }
}

/** Dispatch source file parsing by language. Returns null for ignored XMLs. */
export function parseSourceFile(relPath, content, lang) {
  if (lang === 'java') return parseJavaSource(relPath, content)
  if (lang === 'xml') return parseXmlMapperSource(relPath, content)
  return parseGenericSource(relPath, content, lang)
}
