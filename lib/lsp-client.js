/**
 * Pure-Node stdio JSON-RPC 2.0 LSP client (`Content-Length` framing).
 *
 * Tracks:
 * - In-flight requests with timeouts & caller AbortSignal forwarding
 * - `$/progress` and `language/status` notifications so `jdtls` readiness is known accurately
 * - `textDocument/publishDiagnostics` map per file URI
 * - `workspace/didChangeWatchedFiles` and `textDocument/didOpen|didChange` sync before queries
 * - Guaranteed process-tree teardown on close
 *
 * @module dsh-code-intel/lsp-client
 */

import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { pathToFileURL, fileURLToPath } from 'node:url'

const LANGUAGE_IDS = Object.freeze({
  '.java': 'java',
  '.ts': 'typescript',
  '.tsx': 'typescriptreact',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascriptreact',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.go': 'go',
  '.py': 'python',
  '.rs': 'rust',
  '.c': 'c',
  '.h': 'c',
  '.cc': 'cpp',
  '.cpp': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
})

export function lspLanguageIdForPath(filePath) {
  const lower = filePath.toLowerCase()
  for (const [ext, id] of Object.entries(LANGUAGE_IDS)) {
    if (lower.endsWith(ext)) return id
  }
  return 'plaintext'
}

export class LspClient {
  constructor({
    command,
    args = [],
    cwd,
    env = {},
    serverName = 'lsp',
    initializationOptions = {},
    settings = {},
    spawnImpl = spawn,
  }) {
    this.command = command
    this.args = args
    this.cwd = cwd
    this.env = env
    this.serverName = serverName
    this.initializationOptions = initializationOptions
    this.settings = settings
    this.spawnImpl = spawnImpl

    this.proc = undefined
    this.nextId = 1
    this.pending = new Map()
    this.buffer = Buffer.alloc(0)
    this.diagnosticsByUri = new Map()
    this.openedDocs = new Map() // uri -> { version, text }
    this.progressTokens = new Set()
    this.serverReady = false
    this.javaServiceReady = false
    this.state = 'idle' // idle | starting | warming | ready | failed | closed
    this.lastError = ''
    this.lastUsedAt = Date.now()
    this.capabilities = {}
    this.readyResolvers = []
    this.stderrTail = []
  }

  touch() {
    this.lastUsedAt = Date.now()
  }

  /** Start the LSP process and run `initialize` + `initialized`. Does not block on slow Java Maven import unless `waitReady` is awaited. */
  async start({ initializeTimeoutMs = 30_000 } = {}) {
    if (this.startPromise) return this.startPromise
    this.state = 'starting'
    this.touch()

    this.startPromise = (async () => {
      const proc = this.spawnImpl(this.command, this.args, {
        cwd: this.cwd,
        env: { ...process.env, ...this.env },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      this.proc = proc

      proc.stdout.on('data', (chunk) => this.#onData(chunk))
      proc.stderr.on('data', (chunk) => {
        const lines = String(chunk).split(/\r?\n/).filter(Boolean)
        this.stderrTail.push(...lines)
        if (this.stderrTail.length > 40) this.stderrTail.splice(0, this.stderrTail.length - 40)
      })
      proc.on('error', (err) => {
        this.lastError = String(err?.message ?? err)
        this.state = 'failed'
        this.#rejectAllPending(err)
      })
      proc.on('exit', (code, signal) => {
        const msg = `${this.serverName} exited (code=${code}, signal=${signal})`
        if (this.state !== 'closed') {
          this.lastError = msg
          this.state = 'failed'
        }
        this.#rejectAllPending(new Error(msg))
      })

      const rootUri = pathToFileURL(this.cwd).href
      const initResult = await this.request('initialize', {
        processId: process.pid,
        clientInfo: { name: 'dsh-code-intel', version: '0.1.0' },
        rootPath: this.cwd,
        rootUri,
        workspaceFolders: [{ uri: rootUri, name: 'workspace' }],
        initializationOptions: this.initializationOptions,
        capabilities: {
          workspace: {
            workspaceFolders: true,
            didChangeWatchedFiles: { dynamicRegistration: true },
            configuration: true,
          },
          textDocument: {
            synchronization: { dynamicRegistration: false, didSave: true },
            definition: { linkSupport: true },
            implementation: { linkSupport: true },
            typeDefinition: { linkSupport: true },
            references: {},
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            callHierarchy: { dynamicRegistration: false },
            hover: { contentFormat: ['markdown', 'plaintext'] },
            publishDiagnostics: { relatedInformation: true },
          },
          window: { workDoneProgress: true },
        },
      }, { timeoutMs: initializeTimeoutMs })

      this.capabilities = initResult?.capabilities ?? {}
      this.notify('initialized', {})
      if (this.settings && Object.keys(this.settings).length > 0) {
        this.notify('workspace/didChangeConfiguration', { settings: this.settings })
      }

      if (this.serverName === 'jdtls') {
        this.state = this.javaServiceReady ? 'ready' : 'warming'
      } else {
        this.serverReady = true
        this.state = 'ready'
        this.#resolveReady()
      }
      return initResult
    })().catch((error) => {
      this.lastError = String(error?.message ?? error)
      this.state = 'failed'
      this.startPromise = undefined
      throw error
    })

    return this.startPromise
  }

  /** Wait until `jdtls` reports `ServiceReady` (or immediate for lightweight LSPs). */
  async waitUntilReady(timeoutMs = 60_000, signal) {
    await this.start()
    if (this.state === 'ready' || this.serverReady) return true
    if (this.state === 'failed' || this.state === 'closed') return false
    return new Promise((resolve) => {
      let settled = false
      const done = (val) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolve(val)
      }
      const onAbort = () => done(false)
      const timer = setTimeout(() => done(this.state === 'ready' || this.serverReady), timeoutMs)
      signal?.addEventListener('abort', onAbort, { once: true })
      this.readyResolvers.push(() => done(true))
    })
  }

  #resolveReady() {
    while (this.readyResolvers.length > 0) {
      const fn = this.readyResolvers.shift()
      try { fn() } catch { /* ignore */ }
    }
  }

  #rejectAllPending(err) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(err)
    }
    this.pending.clear()
    this.#resolveReady()
  }

  #send(payload) {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
      throw new Error(`${this.serverName} process is not writable`)
    }
    const json = JSON.stringify(payload)
    const byteLen = Buffer.byteLength(json, 'utf8')
    const header = `Content-Length: ${byteLen}\r\n\r\n`
    this.proc.stdin.write(header + json, 'utf8')
  }

  notify(method, params) {
    this.touch()
    this.#send({ jsonrpc: '2.0', method, params })
  }

  request(method, params, { timeoutMs = 15_000, signal } = {}) {
    this.touch()
    if (signal?.aborted) return Promise.reject(new Error('Aborted'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.pending.delete(id)
        try { this.notify('$/cancelRequest', { id }) } catch { /* ignore */ }
        reject(new Error('Aborted'))
      }
      const timer = setTimeout(() => {
        this.pending.delete(id)
        signal?.removeEventListener('abort', onAbort)
        try { this.notify('$/cancelRequest', { id }) } catch { /* ignore */ }
        reject(new Error(`${this.serverName} request ${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          resolve(val)
        },
        reject: (err) => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          reject(err)
        },
        timer,
      })

      try {
        this.#send({ jsonrpc: '2.0', id, method, params })
      } catch (err) {
        this.pending.delete(id)
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        reject(err)
      }
    })
  }

  #onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, Buffer.from(chunk)])
    while (true) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n')
      if (headerEnd === -1) break
      const headerText = this.buffer.subarray(0, headerEnd).toString('ascii')
      const m = headerText.match(/Content-Length:\s*(\d+)/i)
      if (!m) {
        this.buffer = this.buffer.subarray(headerEnd + 4)
        continue
      }
      const length = Number(m[1])
      const frameEnd = headerEnd + 4 + length
      if (this.buffer.length < frameEnd) break
      const bodyText = this.buffer.subarray(headerEnd + 4, frameEnd).toString('utf8')
      this.buffer = this.buffer.subarray(frameEnd)
      try {
        const msg = JSON.parse(bodyText)
        this.#handleMessage(msg)
      } catch {
        // Ignore malformed JSON frames
      }
    }
  }

  #handleMessage(msg) {
    // Server -> client request (respond cleanly so server doesn't deadlock)
    if (msg.id !== undefined && msg.method !== undefined) {
      let result = null
      if (msg.method === 'workspace/configuration') {
        const items = Array.isArray(msg.params?.items) ? msg.params.items : []
        result = items.map(() => this.settings ?? {})
      } else if (msg.method === 'workspace/workspaceFolders') {
        const rootUri = pathToFileURL(this.cwd).href
        result = [{ uri: rootUri, name: 'workspace' }]
      }
      try { this.#send({ jsonrpc: '2.0', id: msg.id, result }) } catch { /* ignore */ }
      return
    }

    if (msg.id !== undefined) {
      const entry = this.pending.get(msg.id)
      if (!entry) return
      this.pending.delete(msg.id)
      if (msg.error) entry.reject(new Error(`${this.serverName}: ${msg.error.message || JSON.stringify(msg.error)}`))
      else entry.resolve(msg.result)
      return
    }

    // Notifications
    if (msg.method === 'textDocument/publishDiagnostics') {
      const uri = msg.params?.uri
      if (uri) this.diagnosticsByUri.set(uri, Array.isArray(msg.params.diagnostics) ? msg.params.diagnostics : [])
    } else if (msg.method === 'language/status') {
      const type = String(msg.params?.type ?? '')
      if (type === 'ServiceReady' || type === 'Started') {
        this.javaServiceReady = true
        this.serverReady = true
        this.state = 'ready'
        this.#resolveReady()
      } else if (type === 'Error') {
        this.lastError = String(msg.params?.message ?? 'jdtls status error')
      }
    } else if (msg.method === '$/progress') {
      const token = msg.params?.token
      const kind = msg.params?.value?.kind
      if (kind === 'begin' && token !== undefined) this.progressTokens.add(String(token))
      else if (kind === 'end' && token !== undefined) this.progressTokens.delete(String(token))
    }
  }

  /** Push changed/deleted files from external edits so LSP reflects live disk state. */
  syncExternalChanges(changedAbsPaths = []) {
    if (this.state === 'closed' || this.state === 'failed' || !this.proc) return
    const events = []
    for (const abs of changedAbsPaths) {
      const uri = pathToFileURL(abs).href
      const existed = existsSync(abs)
      events.push({ uri, type: existed ? 2 : 3 }) // 2=Changed, 3=Deleted
      if (this.openedDocs.has(uri)) {
        if (!existed) {
          this.notify('textDocument/didClose', { textDocument: { uri } })
          this.openedDocs.delete(uri)
        } else {
          try {
            const text = readFileSync(abs, 'utf8')
            const prev = this.openedDocs.get(uri)
            if (prev.text !== text) {
              const nextVer = prev.version + 1
              this.openedDocs.set(uri, { version: nextVer, text })
              this.notify('textDocument/didChange', {
                textDocument: { uri, version: nextVer },
                contentChanges: [{ text }],
              })
            }
          } catch {
            // ignore transient read failure
          }
        }
      }
    }
    if (events.length > 0) {
      this.notify('workspace/didChangeWatchedFiles', { changes: events })
    }
  }

  /** Ensure a file is open and up-to-date in LSP before issuing position-based queries. */
  ensureDocumentOpen(absPath) {
    const uri = pathToFileURL(absPath).href
    const text = readFileSync(absPath, 'utf8')
    const prev = this.openedDocs.get(uri)
    if (!prev) {
      this.openedDocs.set(uri, { version: 1, text })
      this.notify('textDocument/didOpen', {
        textDocument: {
          uri,
          languageId: lspLanguageIdForPath(absPath),
          version: 1,
          text,
        },
      })
    } else if (prev.text !== text) {
      const version = prev.version + 1
      this.openedDocs.set(uri, { version, text })
      this.notify('textDocument/didChange', {
        textDocument: { uri, version },
        contentChanges: [{ text }],
      })
    }
    return uri
  }

  async references(absPath, line1, char0 = 0, signal) {
    const uri = this.ensureDocumentOpen(absPath)
    return this.request('textDocument/references', {
      textDocument: { uri },
      position: { line: Math.max(0, line1 - 1), character: Math.max(0, char0) },
      context: { includeDeclaration: false },
    }, { signal })
  }

  async implementation(absPath, line1, char0 = 0, signal) {
    const uri = this.ensureDocumentOpen(absPath)
    return this.request('textDocument/implementation', {
      textDocument: { uri },
      position: { line: Math.max(0, line1 - 1), character: Math.max(0, char0) },
    }, { signal })
  }

  async definition(absPath, line1, char0 = 0, signal) {
    const uri = this.ensureDocumentOpen(absPath)
    return this.request('textDocument/definition', {
      textDocument: { uri },
      position: { line: Math.max(0, line1 - 1), character: Math.max(0, char0) },
    }, { signal })
  }

  async workspaceSymbol(query, signal) {
    return this.request('workspace/symbol', { query }, { signal })
  }

  async callHierarchy(absPath, line1, char0 = 0, direction = 'both', signal) {
    const uri = this.ensureDocumentOpen(absPath)
    const items = await this.request('textDocument/prepareCallHierarchy', {
      textDocument: { uri },
      position: { line: Math.max(0, line1 - 1), character: Math.max(0, char0) },
    }, { signal })
    const item = Array.isArray(items) ? items[0] : undefined
    if (!item) return { item: null, incoming: [], outgoing: [] }

    const incoming = (direction === 'incoming' || direction === 'both')
      ? (await this.request('callHierarchy/incomingCalls', { item }, { signal })) ?? []
      : []
    const outgoing = (direction === 'outgoing' || direction === 'both')
      ? (await this.request('callHierarchy/outgoingCalls', { item }, { signal })) ?? []
      : []
    return { item, incoming, outgoing }
  }

  diagnosticsForUri(absPath) {
    const uri = pathToFileURL(absPath).href
    return this.diagnosticsByUri.get(uri) ?? []
  }

  allDiagnostics() {
    const out = []
    for (const [uri, list] of this.diagnosticsByUri) {
      if (!Array.isArray(list) || list.length === 0) continue
      let file = uri
      try { file = fileURLToPath(uri) } catch { /* keep uri */ }
      for (const d of list) {
        out.push({
          file,
          line: Number(d.range?.start?.line ?? 0) + 1,
          severity: d.severity ?? 1, // 1=Error, 2=Warning
          code: d.code ?? '',
          source: d.source ?? this.serverName,
          message: String(d.message ?? '').trim(),
        })
      }
    }
    return out
  }

  /** Clean LSP shutdown followed by forced SIGKILL fallback so no orphan JVM/LSP remains. */
  async close() {
    this.state = 'closed'
    this.#rejectAllPending(new Error(`${this.serverName} closed`))
    const proc = this.proc
    this.proc = undefined
    if (!proc) return

    try {
      this.#send({ jsonrpc: '2.0', id: this.nextId++, method: 'shutdown', params: null })
      setTimeout(() => {
        try { this.#send({ jsonrpc: '2.0', method: 'exit', params: undefined }) } catch { /* ignore */ }
      }, 80)
    } catch {
      // ignore write errors during shutdown
    }

    await new Promise((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        resolve()
      }
      proc.once('exit', finish)
      setTimeout(() => {
        try { proc.kill('SIGTERM') } catch { /* ignore */ }
      }, 300)
      setTimeout(() => {
        try { proc.kill('SIGKILL') } catch { /* ignore */ }
        finish()
      }, 1000)
    })
  }
}
