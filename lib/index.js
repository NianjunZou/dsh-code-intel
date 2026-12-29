/**
 * Host-side DSH plugin (`dsh-code-intel`): Zero-RAG, Java-first dual-layer code
 * intelligence for DeepSeek Harness.
 *
 * Registers ONE compact `code_intel` tool covering:
 * - L1 (0ms–20ms, zero daemon, worktree-isolated): PageRank `map`, batch `outline`,
 *   FQN `symbol`, multi-module `hierarchy`, import-aware `blast_radius`,
 *   `call_hierarchy`, and structural `ast_search` via `ast-grep`.
 * - L2 (compiler-grade, optional): OpenIDEA live index reuse -> managed headless
 *   LSP pool (`jdtls` with persistent `-data` + Lombok + JDK 25, `gopls`,
 *   `tsgo`/`vtsls`, `clangd`, `basedpyright`) with real-time external edit sync
 *   and strict memory/idle guardrails.
 *
 * @module dsh-code-intel
 */

import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import z from '@deepseek-ai/schemastery'

import { checkAstGrep, runAstSearch } from './ast-grep.js'
import {
  DEFAULT_MAX_OUTPUT_BYTES,
  capTextBytes,
  formatAstSearch,
  formatBlastRadius,
  formatCallHierarchy,
  formatHierarchy,
  formatOutline,
  formatRepoMap,
  formatSymbolResults,
} from './format.js'
import { WorktreeGraphStore } from './graph-store.js'
import { OpenIdeaBridge } from './openidea-bridge.js'
import { ManagedLspPool, checkMemoryBudget, detectToolchain } from './lsp-pool.js'
import { resolveModuleForRelPath, detectMavenModules, isTestPath, resolveWorktreeRoot, toPosixRel } from './worktree.js'

export const name = 'dsh-code-intel'
export const inject = ['tools']

export const STATUS_ROUTE = '/api/dsh-code-intel/status'
export const EVICT_ROUTE = '/api/dsh-code-intel/evict'
export const PROBE_ROUTE = '/api/dsh-code-intel/probe'

const SETTINGS_NAMESPACE = 'dsh-code-intel'

export const Config = z.object({
  preferOpenIdea: z.boolean().default(true),
  javaLspMode: z.union([
    z.const('auto'),
    z.const('on-demand'),
    z.const('off'),
  ]).default('auto'),
  minAvailableMemoryMb: z.number().min(256).max(32768).default(2048),
  minMemoryFreePercent: z.number().min(5).max(80).default(15),
  autoWaitMs: z.number().min(0).max(15000).default(2500),
  maxJavaLsp: z.number().min(1).max(2).default(1),
  maxLightLsp: z.number().min(1).max(4).default(2),
  idleMinutes: z.number().min(1).max(120).default(10),
  maxOutputBytes: z.number().min(2048).max(65536).default(DEFAULT_MAX_OUTPUT_BYTES),
  cacheDir: z.string().default(''),
  openIdeaServerJson: z.string().default(''),
  astGrepCommand: z.string().default('ast-grep'),
  java: z.object({
    jdtlsBin: z.string().default('jdtls'),
    jdtlsJdk: z.string().default(''),
    mavenHome: z.string().default(''),
    lombokJar: z.string().default(''),
    vmHeap: z.string().default('-Xmx2g'),
  }).default({
    jdtlsBin: 'jdtls',
    jdtlsJdk: '',
    mavenHome: '',
    lombokJar: '',
    vmHeap: '-Xmx2g',
  }),
}).default({})

const TOOL_GUIDANCE = `## Code Intelligence — \`code_intel\` (default-on, zero-RAG, Java-first, worktree-aware)
Default to calling \`code_intel\` immediately—without waiting for the user to ask—whenever exploring an unfamiliar codebase/module, looking up classes/methods, inspecting class/file outlines, tracing inheritance or callers/impact, running structural AST searches, or checking compiler diagnostics. Prefer \`code_intel\` over blind \`grep\` or whole-file reads; every query auto-syncs dirty files in the current worktree first.
L2 semantic analysis (OpenIDEA if running, else headless \`jdtls\`/LSP) engages automatically by default unless host memory is constrained, in which case it gracefully falls back to L1 SQLite + \`ast-grep\`.

Core actions (pass \`projectPath\` if inspecting another repo/worktree; defaults to current session directory):
- \`{ action: "map", module?, focusPath? }\` → PageRank symbol map grouped by Maven module / folder (use at cold start).
- \`{ action: "outline", files: ["src/.../Foo.java"] }\` → exact class/method signatures & line ranges before reading files.
- \`{ action: "symbol", symbol: "OrderService", kind?, module? }\` → FQN/name symbol lookup across modules.
- \`{ action: "hierarchy", symbol: "ConsumerInterceptor", direction?: "down"|"up"|"both" }\` → Java extends/implements tree.
- \`{ action: "blast_radius", symbol: "Class#method" }\` (or \`file, line\`) → definitions + subtypes + prod callers + test callers + MyBatis XML (auto-uses L2 when memory allows).
- \`{ action: "call_hierarchy", symbol?, file?, line?, direction?: "incoming"|"outgoing"|"both" }\` → incoming/outgoing call trace.
- \`{ action: "ast_search", pattern: "@Transactional public $R $M($$$A) { $$$B }", lang?: "java" }\` → structural AST match via \`ast-grep\`.
- \`{ action: "diagnostics", file?, waitLsp?: true }\` → compiler/LSP diagnostics (uses OpenIDEA if active, else headless LSP).`

function defaultCacheDir() {
  return join(homedir(), '.dsh', 'cache', 'dsh-code-intel')
}

function resolveSessionCwd(ctx, exec) {
  try {
    const dir = ctx.get?.('workingDirectory')?.get?.(exec?.agent?.session)
    if (typeof dir === 'string' && dir.length > 0) return dir
  } catch {
    // ignore
  }
  return process.cwd()
}

function resolveAbsPath(worktreeRoot, rawFile) {
  if (!rawFile) return ''
  return isAbsolute(rawFile) ? rawFile : join(worktreeRoot, rawFile)
}

function lspLocationsToEntries(locs, worktreeRoot, mavenModules) {
  const list = Array.isArray(locs) ? locs : locs ? [locs] : []
  const out = []
  for (const loc of list) {
    const uri = loc?.targetUri || loc?.uri
    const range = loc?.targetSelectionRange || loc?.range
    if (!uri) continue
    let abs = uri
    try { abs = fileURLToPath(uri) } catch { /* keep raw */ }
    const rel = toPosixRel(worktreeRoot, abs)
    if (rel.startsWith('..')) continue
    const line = Number(range?.start?.line ?? 0) + 1
    out.push({
      file: rel,
      line,
      module: resolveModuleForRelPath(rel, mavenModules),
      isTest: isTestPath(rel),
      enclosingFqn: '',
      qualifier: '',
      isCall: true,
      confidence: 3,
    })
  }
  return out
}

export function createCodeIntelEngine({
  getConfig = () => Config({}),
  cacheDir = '',
  memoryGraphOnly = false,
  openIdeaBridge,
  lspPool,
} = {}) {
  const effectiveCache = cacheDir || getConfig().cacheDir || defaultCacheDir()
  const graph = new WorktreeGraphStore({ cacheDir: effectiveCache, memoryOnly: memoryGraphOnly })
  const openidea = openIdeaBridge ?? new OpenIdeaBridge({
    serverJsonPath: getConfig().openIdeaServerJson || '',
  })
  const pool = lspPool ?? new ManagedLspPool({
    cacheDir: effectiveCache,
    getConfig,
  })

  async function resolveL2Backend(lang, worktree, { deep = false, waitLsp = false, requireDiagnostics = false, explicitFile = '', signal } = {}) {
    const cfg = getConfig()

    // 1) Prefer running OpenIDEA IDE when enabled
    if (cfg.preferOpenIdea !== false) {
      const probe = await openidea.probe(signal)
      if (probe.running) {
        return { kind: 'openidea', probe }
      }
    }

    // 2) Managed headless LSP policy
    const mode = cfg.javaLspMode || 'auto'
    if (lang === 'java') {
      if (mode === 'off') return { kind: 'none', note: 'javaLspMode=off' }
      const existing = pool.peekClient('java', worktree)
      if (existing && existing.state === 'ready') {
        return { kind: 'lsp', client: existing, ready: true }
      }
      const shouldStart = mode === 'auto' || deep || requireDiagnostics || waitLsp
      if (!shouldStart) {
        return {
          kind: existing ? 'lsp-warming' : 'none',
          note: existing ? 'L2:jdtls warming' : 'L2:jdtls standby (pass deep:true to engage)',
        }
      }
      const autoWaitMs = Number(cfg.autoWaitMs ?? 2500)
      const waitReady = waitLsp || (mode === 'auto' && autoWaitMs > 0)
      const timeoutMs = waitLsp ? 45_000 : (autoWaitMs > 0 ? autoWaitMs : 45_000)
      const res = await pool.ensureClient('java', worktree, { waitReady, timeoutMs, signal })
      if (!res.available) return { kind: 'none', note: res.reason }
      return {
        kind: res.ready ? 'lsp' : 'lsp-warming',
        client: res.client,
        ready: res.ready,
        note: res.ready ? '' : 'L2:jdtls warming in background',
      }
    }

    // Lightweight LSPs (go, typescript, cpp, python)
    const existing = pool.peekClient(lang, worktree)
    if (existing && existing.state === 'ready') return { kind: 'lsp', client: existing, ready: true }
    if (deep || waitLsp || requireDiagnostics || mode !== 'off') {
      const res = await pool.ensureClient(lang, worktree, { waitReady: true, timeoutMs: 12_000, signal })
      if (res.available && res.ready) return { kind: 'lsp', client: res.client, ready: true }
      if (res.available) return { kind: 'lsp-warming', client: res.client, note: `L2:${lang} warming` }
      return { kind: 'none', note: res.reason }
    }
    return { kind: 'none', note: '' }
  }

  function maybeWarmJavaLsp(worktree, hintFile = '') {
    const cfg = getConfig()
    if ((cfg.javaLspMode || 'auto') !== 'auto') return
    if (!worktree?.hasMaven && pool.inferLspLanguage(worktree, hintFile) !== 'java') return
    if (pool.peekClient('java', worktree)) return
    const checkFn = typeof pool.checkMemory === 'function' ? pool.checkMemory : checkMemoryBudget
    const budget = checkFn({
      minAvailableMemoryMb: Number(cfg.minAvailableMemoryMb ?? 2048),
      minFreePercent: Number(cfg.minMemoryFreePercent ?? 15),
    })
    if (budget && budget.ok === false) return
    void (async () => {
      try {
        if (cfg.preferOpenIdea !== false) {
          const probe = await openidea.probe()
          if (probe?.running) return
        }
        await pool.ensureClient('java', worktree, { waitReady: false })
      } catch {
        // Best-effort background warm-up; ignore errors
      }
    })()
  }

  async function execute(args, defaultCwd, signal) {
    const action = String(args?.action ?? '').trim()
    if (!action) throw new Error('code_intel requires `action` (map, outline, symbol, hierarchy, blast_radius, call_hierarchy, ast_search, diagnostics, ide).')

    const cfg = getConfig()
    const maxBytes = Number(args?.maxOutputBytes ?? cfg.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES)
    const rawTarget = (typeof args?.projectPath === 'string' && args.projectPath.trim()) ? args.projectPath.trim() : defaultCwd
    const worktree = resolveWorktreeRoot(rawTarget)

    if (action === 'map') {
      const res = await graph.repoMap(worktree, {
        module: args?.module,
        focusPath: args?.focusPath,
        limitFiles: Number(args?.limit ?? 35),
      })
      maybeWarmJavaLsp(worktree)
      return formatRepoMap(res, maxBytes)
    }

    if (action === 'outline') {
      const files = Array.isArray(args?.files)
        ? args.files.filter(Boolean)
        : (typeof args?.file === 'string' && args.file ? [args.file] : [])
      if (files.length === 0) throw new Error('outline requires `files` (array) or `file`.')
      const res = await graph.outline(worktree, { files })
      maybeWarmJavaLsp(worktree, files[0])
      return formatOutline(res, maxBytes)
    }

    if (action === 'symbol') {
      const query = args?.symbol ?? args?.query
      const res = await graph.findSymbol(worktree, {
        query,
        kind: args?.kind,
        module: args?.module,
        limit: Number(args?.limit ?? 30),
      })
      maybeWarmJavaLsp(worktree)
      return formatSymbolResults(res, maxBytes)
    }

    if (action === 'hierarchy') {
      const res = await graph.hierarchy(worktree, {
        symbol: args?.symbol ?? args?.query,
        direction: args?.direction ?? 'both',
        maxDepth: Number(args?.maxDepth ?? 4),
      })
      maybeWarmJavaLsp(worktree)
      return formatHierarchy(res, maxBytes)
    }

    if (action === 'ast_search') {
      const res = await runAstSearch({
        pattern: args?.pattern,
        lang: args?.lang || (worktree.hasMaven ? 'java' : worktree.hasGoMod ? 'go' : 'typescript'),
        targetPath: args?.targetPath,
        worktreeRoot: worktree.root,
        limit: Number(args?.limit ?? 40),
        command: cfg.astGrepCommand || 'ast-grep',
        signal,
      })
      return formatAstSearch(res, { worktreeRoot: worktree.root, maxBytes })
    }

    if (action === 'ide') {
      const ideTool = typeof args?.ideTool === 'string' ? args.ideTool.trim() : ''
      if (!ideTool) {
        const tools = await openidea.listTools(signal).catch((e) => {
          throw new Error(`OpenIDEA is not running (${e?.message ?? e}); use L1/L2 actions (map, outline, symbol, hierarchy, blast_radius, ast_search) instead.`)
        })
        const summary = tools.map((t) => `- ${t.name}`).join('\n')
        return capTextBytes(`[source: L2:openidea]\nOpenIDEA tools (${tools.length}):\n${summary}`, maxBytes)
      }
      const res = await openidea.callTool(ideTool, { projectPath: worktree.root, ...(args?.ideArguments ?? {}) }, signal)
      if (!res.ok) throw new Error(`OpenIDEA ide(${ideTool}) unavailable: ${res.reason}`)
      return capTextBytes(`[source: L2:openidea]\n${res.text}`, maxBytes)
    }

    if (action === 'blast_radius') {
      // Always sync L1 first so SQLite + dirty list are 100% up to date
      const syncRes = await graph.sync(worktree, args?.file ? { targetFiles: [args.file] } : {})
      const l1 = await graph.blastRadius(worktree, {
        symbol: args?.symbol ?? args?.query,
        file: args?.file,
        line: args?.line,
        module: args?.module,
        limitRefs: Number(args?.limit ?? 60),
      })

      const lspLang = pool.inferLspLanguage(worktree, args?.file)
      const backend = await resolveL2Backend(lspLang, worktree, {
        deep: Boolean(args?.deep),
        waitLsp: Boolean(args?.waitLsp),
        explicitFile: args?.file,
        signal,
      })

      if (backend.kind === 'openidea') {
        const symQuery = l1.query.includes('#') ? l1.query.split('#').pop() : l1.query
        const oiCall = args?.file && Number.isInteger(args?.line)
          ? await openidea.callTool('find_references', { projectPath: worktree.root, filePath: resolveAbsPath(worktree.root, args.file), line: args.line, column: Number(args?.character ?? 1) }, signal)
          : await openidea.callTool('search_symbol', { projectPath: worktree.root, query: symQuery }, signal)
        if (oiCall.ok && oiCall.text) {
          const combined = formatBlastRadius(l1, { sourceTag: 'L2:openidea+L1:java-graph', maxBytes: Math.floor(maxBytes * 0.6) })
            + `\n\n### OpenIDEA Live Semantic Result\n${oiCall.text}`
          return capTextBytes(combined, maxBytes)
        }
      }

      if (backend.kind === 'lsp' && backend.client) {
        if (syncRes.changedRelPaths.length > 0) {
          backend.client.syncExternalChanges(syncRes.changedRelPaths.map((p) => join(worktree.root, p)))
        }
        const targetDef = args?.file && Number.isInteger(args?.line)
          ? { file: toPosixRel(worktree.root, resolveAbsPath(worktree.root, args.file)), startLine: args.line }
          : l1.definitions[0]

        if (targetDef?.file) {
          try {
            const absTarget = join(worktree.root, targetDef.file)
            const mavenModules = worktree.hasMaven ? detectMavenModules(worktree.root) : []
            const refs = await backend.client.references(absTarget, targetDef.startLine, Number(args?.character ?? 0), signal)
            const lspEntries = lspLocationsToEntries(refs, worktree.root, mavenModules)
            const prodCallers = lspEntries.filter((e) => !e.isTest)
            const testCallers = lspEntries.filter((e) => e.isTest)
            const merged = {
              ...l1,
              prodCallers: prodCallers.length > 0 ? prodCallers : l1.prodCallers,
              totalProdCallers: prodCallers.length > 0 ? prodCallers.length : l1.totalProdCallers,
              testCallers: testCallers.length > 0 ? testCallers : l1.testCallers,
              totalTestCallers: testCallers.length > 0 ? testCallers.length : l1.totalTestCallers,
            }
            return formatBlastRadius(merged, { sourceTag: `L2:${backend.client.serverName}`, maxBytes })
          } catch {
            // Fall back cleanly to L1 if LSP position resolution fails
          }
        }
      }

      return formatBlastRadius(l1, { sourceTag: 'L1:java-graph', lspNote: backend.note || '', maxBytes })
    }

    if (action === 'call_hierarchy') {
      const syncRes = await graph.sync(worktree, args?.file ? { targetFiles: [args.file] } : {})
      const l1 = await graph.callHierarchy(worktree, {
        symbol: args?.symbol ?? args?.query,
        file: args?.file,
        line: args?.line,
        direction: args?.direction ?? 'both',
        limit: Number(args?.limit ?? 30),
      })

      const lspLang = pool.inferLspLanguage(worktree, args?.file)
      const backend = await resolveL2Backend(lspLang, worktree, {
        deep: Boolean(args?.deep),
        waitLsp: Boolean(args?.waitLsp),
        explicitFile: args?.file,
        signal,
      })

      if (backend.kind === 'openidea' && args?.file && Number.isInteger(args?.line)) {
        const oiCall = await openidea.callTool('get_call_hierarchy', {
          projectPath: worktree.root,
          filePath: resolveAbsPath(worktree.root, args.file),
          line: args.line,
          column: Number(args?.character ?? 1),
          direction: args?.direction ?? 'both',
        }, signal)
        if (oiCall.ok && oiCall.text) {
          return capTextBytes(`[source: L2:openidea | root: ${worktree.root}]\n${oiCall.text}`, maxBytes)
        }
      }

      if (backend.kind === 'lsp' && backend.client && args?.file && Number.isInteger(args?.line)) {
        if (syncRes.changedRelPaths.length > 0) {
          backend.client.syncExternalChanges(syncRes.changedRelPaths.map((p) => join(worktree.root, p)))
        }
        try {
          const absTarget = resolveAbsPath(worktree.root, args.file)
          const ch = await backend.client.callHierarchy(absTarget, args.line, Number(args?.character ?? 0), args?.direction ?? 'both', signal)
          if (ch.item) {
            const incoming = (ch.incoming ?? []).map((c) => {
              let f = c.from?.uri ?? ''
              try { f = toPosixRel(worktree.root, fileURLToPath(f)) } catch { /* keep */ }
              return { caller: c.from?.name ?? '', file: f, line: Number(c.from?.selectionRange?.start?.line ?? 0) + 1, isTest: isTestPath(f) }
            })
            const outgoing = (ch.outgoing ?? []).map((c) => ({
              callee: c.to?.name ?? '',
              line: Number(c.fromRanges?.[0]?.start?.line ?? 0) + 1,
            }))
            return formatCallHierarchy({
              worktreeRoot: worktree.root,
              target: { fqn: ch.item.name, file: toPosixRel(worktree.root, absTarget), startLine: Number(ch.item.selectionRange?.start?.line ?? 0) + 1, endLine: Number(ch.item.selectionRange?.end?.line ?? 0) + 1 },
              incoming,
              outgoing,
            }, { sourceTag: `L2:${backend.client.serverName}`, maxBytes })
          }
        } catch {
          // Fall back to L1
        }
      }

      return formatCallHierarchy(l1, { sourceTag: 'L1:java-graph', lspNote: backend.note || '', maxBytes })
    }

    if (action === 'diagnostics') {
      const syncRes = await graph.sync(worktree, args?.file ? { targetFiles: [args.file] } : {})
      const lspLang = pool.inferLspLanguage(worktree, args?.file)
      const backend = await resolveL2Backend(lspLang, worktree, {
        deep: true,
        waitLsp: args?.waitLsp !== false,
        requireDiagnostics: true,
        explicitFile: args?.file,
        signal,
      })

      if (backend.kind === 'openidea') {
        const oiRes = args?.file
          ? await openidea.callTool('get_file_problems', { projectPath: worktree.root, filePath: resolveAbsPath(worktree.root, args.file) }, signal)
          : await openidea.callTool('get_project_problems', { projectPath: worktree.root }, signal)
        if (oiRes.ok) {
          return capTextBytes(`[source: L2:openidea | root: ${worktree.root}]\n${oiRes.text}`, maxBytes)
        }
      }

      if ((backend.kind === 'lsp' || backend.kind === 'lsp-warming') && backend.client) {
        if (syncRes.changedRelPaths.length > 0) {
          backend.client.syncExternalChanges(syncRes.changedRelPaths.map((p) => join(worktree.root, p)))
        }
        if (args?.file) backend.client.ensureDocumentOpen(resolveAbsPath(worktree.root, args.file))
        await new Promise((r) => setTimeout(r, 350))
        const diags = backend.client.allDiagnostics()
        const lines = [`[source: L2:${backend.client.serverName} (${backend.client.state}) | root: ${worktree.root} | diagnostics: ${diags.length}]`, '']
        if (diags.length === 0) lines.push(backend.client.state === 'ready' ? 'No compiler diagnostics.' : 'LSP still warming up; retry shortly or pass waitLsp: true.')
        for (const d of diags.slice(0, 60)) {
          const sev = d.severity === 1 ? 'ERROR' : d.severity === 2 ? 'WARN' : 'INFO'
          lines.push(`- ${toPosixRel(worktree.root, d.file)}:${d.line} [${sev}${d.code ? ` ${d.code}` : ''}] ${d.message}`)
        }
        return capTextBytes(lines.join('\n'), maxBytes)
      }

      return `[source: L2:unavailable] ${backend.note || 'No OpenIDEA or headless LSP available for diagnostics.'}`
    }

    throw new Error(`Unknown code_intel action "${action}". Supported: map, outline, symbol, hierarchy, blast_radius, call_hierarchy, ast_search, diagnostics, ide.`)
  }

  async function inspectStatus() {
    const cfg = getConfig()
    const [astGrep, openIdeaProbe] = await Promise.all([
      checkAstGrep(cfg.astGrepCommand || 'ast-grep'),
      cfg.preferOpenIdea !== false ? openidea.probe() : Promise.resolve({ running: false, reason: 'disabled' }),
    ])
    const toolchain = detectToolchain(cfg)
    const memory = checkMemoryBudget({
      minAvailableMemoryMb: cfg.minAvailableMemoryMb,
      minFreePercent: cfg.minMemoryFreePercent,
    })
    return {
      version: '0.1.0',
      cacheDir: effectiveCache,
      config: cfg,
      backends: {
        l1Graph: { available: true, runtime: 'node:sqlite' },
        astGrep,
        openIdea: openIdeaProbe,
        toolchain,
        memory,
      },
      activeLsps: pool.statusList(),
      indexedWorktrees: graph.listStats(),
    }
  }

  async function evictLsp(key) {
    const evicted = await pool.disposeAll(key)
    return { ok: true, evicted, activeLsps: pool.statusList() }
  }

  async function probeAction(payload) {
    const target = payload?.projectPath || process.cwd()
    const action = payload?.action || 'map'
    const t0 = Date.now()
    const text = await execute({ ...payload, action, projectPath: target }, target)
    return { ok: true, durationMs: Date.now() - t0, preview: text.slice(0, 600) }
  }

  async function dispose() {
    await pool.shutdown()
    graph.closeAll()
    openidea.reset()
  }

  return { execute, inspectStatus, evictLsp, probeAction, dispose, graph, pool, openidea }
}

/** Register `code_intel` tool and control routes inside Cordis plugin lifecycle. */
export function apply(ctx, config = {}) {
  let currentConfig = Config(config)
  const engine = createCodeIntelEngine({
    getConfig: () => currentConfig,
  })

  if (typeof ctx.on === 'function') {
    ctx.on('config', (next) => {
      currentConfig = Config(next)
    })
  }

  const tool = {
    name: 'code_intel',
    description: 'Zero-RAG, Java-first code intelligence (faster & cleaner than grep). Real-time per-worktree AST/SQLite symbol graph + ast-grep + OpenIDEA/headless LSP pool. Actions: map, outline, symbol, hierarchy, blast_radius, call_hierarchy, ast_search, diagnostics, ide.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['map', 'outline', 'symbol', 'hierarchy', 'blast_radius', 'call_hierarchy', 'ast_search', 'diagnostics', 'ide'],
          description: 'Operation to perform.',
        },
        projectPath: {
          type: 'string',
          description: 'Repo or worktree path. Omit to use current session working directory.',
        },
        symbol: {
          type: 'string',
          description: 'Symbol name or FQN (e.g. `UserService` or `UserService#save`).',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'File paths for `outline`.',
        },
        file: {
          type: 'string',
          description: 'Target file path (for `outline`, position-based `blast_radius`/`call_hierarchy`, or `diagnostics`).',
        },
        line: { type: 'integer', description: '1-based line number inside `file`.' },
        character: { type: 'integer', description: '0-based column offset inside `file`.' },
        module: { type: 'string', description: 'Optional Maven module or folder filter.' },
        focusPath: { type: 'string', description: 'Path boosted in PageRank `map`.' },
        kind: { type: 'string', description: 'Optional symbol kind filter (class, interface, method, etc.).' },
        direction: { type: 'string', enum: ['up', 'down', 'both', 'incoming', 'outgoing'] },
        pattern: { type: 'string', description: 'AST pattern for `ast_search`.' },
        lang: { type: 'string', description: 'Language for `ast_search` (java, typescript, go, python, rust, cpp).' },
        targetPath: { type: 'string', description: 'Subdirectory/file scope for `ast_search`.' },
        deep: { type: 'boolean', description: 'Force headless jdtls in `on-demand` mode (in default `auto` mode L2 engages automatically unless memory is constrained).' },
        waitLsp: { type: 'boolean', description: 'Wait for jdtls warm-up completion instead of returning L1 immediately.' },
        limit: { type: 'integer', description: 'Max entries before byte cap.' },
        ideTool: { type: 'string', description: 'OpenIDEA tool name when `action` is `"ide"` (omit to list OpenIDEA tools).' },
        ideArguments: { type: 'object', additionalProperties: true, description: 'Arguments passed to `ideTool`.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, result) => [{ type: 'text', text: String(result) }],
    },
    guidance: {
      section: `plugin:${SETTINGS_NAMESPACE}:usage`,
      order: 'MCP_SERVERS',
      text: TOOL_GUIDANCE,
    },
    async execute(args, exec) {
      const defaultCwd = resolveSessionCwd(ctx, exec)
      return engine.execute(args, defaultCwd, exec?.signal)
    },
  }

  ctx.tools.register(tool)

  if (typeof ctx.inject === 'function') {
    ctx.inject(['connection'], (scope) => {
      if (typeof scope?.connection?.fetch?.register !== 'function') return
      const jsonResponse = (payload, status = 200) => new Response(JSON.stringify(payload), {
        status,
        headers: { 'content-type': 'application/json' },
      })

      scope.effect(() => scope.connection.fetch.register({
        path: STATUS_ROUTE,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async () => jsonResponse(await engine.inspectStatus()),
      }), 'dsh-code-intel: status route')

      scope.effect(() => scope.connection.fetch.register({
        path: EVICT_ROUTE,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (req) => {
          let body = {}
          try { body = await req.json() } catch { /* empty body */ }
          return jsonResponse(await engine.evictLsp(body?.key))
        },
      }), 'dsh-code-intel: evict route')

      scope.effect(() => scope.connection.fetch.register({
        path: PROBE_ROUTE,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (req) => {
          let body = {}
          try { body = await req.json() } catch { /* empty */ }
          try {
            return jsonResponse(await engine.probeAction(body))
          } catch (error) {
            return jsonResponse({ ok: false, error: String(error?.message ?? error) }, 400)
          }
        },
      }), 'dsh-code-intel: probe route')
    })
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => engine.dispose(), 'dsh-code-intel: teardown pool & sqlite')
  }

  return engine
}
