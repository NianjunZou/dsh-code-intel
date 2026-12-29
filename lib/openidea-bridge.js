/**
 * Fast, optional Streamable-HTTP bridge to a running OpenIDEA IDE instance.
 *
 * Probing uses a short connect timeout and negative cache so when OpenIDEA is
 * closed (the common headless case), L1 + managed headless LSP take over with
 * virtually 0 ms overhead.
 *
 * @module dsh-code-intel/openidea-bridge
 */

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const PROTOCOL_VERSION = '2025-06-18'

/** Resolve platform default path for OpenIDEA's MCP registration file. */
export function defaultServerJsonPath(platform = process.platform, home = homedir()) {
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'ai.l0ng.openidea', 'mcp', 'server.json')
  }
  if (platform === 'win32') {
    return join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'ai.l0ng.openidea', 'mcp', 'server.json')
  }
  return join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'ai.l0ng.openidea', 'mcp', 'server.json')
}

function parseEventStreamMessage(text, id) {
  for (const event of String(text).split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .join('\n')
    if (!data) continue
    try {
      const msg = JSON.parse(data)
      if (msg?.id === id) return msg
    } catch {
      // ignore invalid frames
    }
  }
  return undefined
}

function extractResultText(result) {
  const blocks = Array.isArray(result?.content) ? result.content : []
  const out = []
  for (const b of blocks) {
    if (b?.type === 'text' && typeof b.text === 'string') out.push(b.text)
    else if (b?.type === 'resource' && typeof b.resource?.text === 'string') out.push(b.resource.text)
  }
  if (out.length === 0 && result?.structuredContent !== undefined) {
    out.push(JSON.stringify(result.structuredContent))
  }
  return out.join('\n')
}

export class OpenIdeaBridge {
  constructor({
    serverJsonPath = '',
    fetchImpl = globalThis.fetch,
    probeTimeoutMs = 450,
    callTimeoutMs = 20_000,
    negativeCacheMs = 5_000,
  } = {}) {
    this.serverJsonPath = serverJsonPath
    this.fetchImpl = fetchImpl
    this.probeTimeoutMs = probeTimeoutMs
    this.callTimeoutMs = callTimeoutMs
    this.negativeCacheMs = negativeCacheMs
    this.session = undefined
    this.opened = undefined
    this.protocolVersion = PROTOCOL_VERSION
    this.tools = undefined
    this.lastDownAt = 0
    this.lastDownReason = ''
  }

  reset() {
    this.session = undefined
    this.opened = undefined
    this.tools = undefined
    this.protocolVersion = PROTOCOL_VERSION
  }

  #readServerInfo() {
    const file = this.serverJsonPath || process.env.OPENIDEA_MCP_SERVER_JSON || defaultServerJsonPath()
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    const port = Number(raw?.port)
    const token = typeof raw?.token === 'string' ? raw.token : ''
    const address = typeof raw?.address === 'string' && raw.address ? raw.address : '127.0.0.1'
    if (!Number.isInteger(port) || port <= 0 || !token) {
      throw new Error('incomplete server.json')
    }
    return { url: `http://${address}:${port}/mcp`, token, pid: raw?.pid, version: raw?.version, file }
  }

  async #post(server, body, { signal, session, timeoutMs }) {
    const timeout = AbortSignal.timeout(timeoutMs)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${server.token}`,
      'mcp-protocol-version': session ? this.protocolVersion : PROTOCOL_VERSION,
    }
    if (session) headers['mcp-session-id'] = session

    const res = await this.fetchImpl(server.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: combined,
      redirect: 'error',
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`)
    if (body.id === undefined) return { message: undefined, headers: res.headers }
    const ct = res.headers.get('content-type') ?? ''
    const message = ct.includes('text/event-stream')
      ? parseEventStreamMessage(text, body.id)
      : (() => {
          try { return JSON.parse(text) } catch { return parseEventStreamMessage(text, body.id) }
        })()
    if (!message || message.id !== body.id) throw new Error('invalid MCP response')
    return { message, headers: res.headers }
  }

  async #ensureSession(signal, timeoutMs) {
    const server = this.#readServerInfo()
    if (this.opened && (this.opened.url !== server.url || this.opened.token !== server.token)) {
      this.reset()
    }
    if (this.session) return server
    const initId = randomUUID()
    const { message, headers } = await this.#post(server, {
      jsonrpc: '2.0',
      id: initId,
      method: 'initialize',
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'dsh-code-intel', version: '0.1.0' },
      },
    }, { signal, session: undefined, timeoutMs })
    if (message?.error) throw new Error(message.error.message || 'initialize error')
    const sid = headers.get('mcp-session-id')
    if (!sid) throw new Error('missing mcp-session-id')
    this.protocolVersion = typeof message?.result?.protocolVersion === 'string'
      ? message.result.protocolVersion
      : PROTOCOL_VERSION
    this.session = sid
    this.opened = { url: server.url, token: server.token }
    await this.#post(server, { jsonrpc: '2.0', method: 'notifications/initialized' }, { signal, session: sid, timeoutMs })
    return server
  }

  /** Fast non-throwing health check used by status endpoint and routing decisions. */
  async probe(signal) {
    let server
    try {
      server = this.#readServerInfo()
    } catch (error) {
      return { running: false, reason: error?.code === 'ENOENT' ? 'not installed' : String(error?.message ?? error) }
    }
    try {
      await this.#ensureSession(signal, this.probeTimeoutMs)
      this.lastDownAt = 0
      this.lastDownReason = ''
      return { running: true, version: server.version ?? '', url: server.url }
    } catch (error) {
      this.reset()
      this.lastDownAt = Date.now()
      this.lastDownReason = String(error?.message ?? error)
      return { running: false, reason: this.lastDownReason }
    }
  }

  async listTools(signal) {
    if (this.tools) return this.tools
    const server = await this.#ensureSession(signal, this.probeTimeoutMs)
    const id = randomUUID()
    const { message } = await this.#post(server, { jsonrpc: '2.0', id, method: 'tools/list', params: {} }, {
      signal,
      session: this.session,
      timeoutMs: this.callTimeoutMs,
    })
    if (message?.error) throw new Error(message.error.message || 'tools/list failed')
    const tools = Array.isArray(message?.result?.tools) ? message.result.tools : []
    this.tools = tools
    return tools
  }

  /**
   * Invoke a specific OpenIDEA MCP tool. Returns `{ ok: true, text }` or `{ ok: false, reason }`.
   * Gracefully handles offline/untrusted/unserved worktree errors so caller can fall back to headless LSP / L1.
   */
  async callTool(name, args, signal) {
    if (this.lastDownAt > 0 && (Date.now() - this.lastDownAt) < this.negativeCacheMs) {
      return { ok: false, reason: `openidea offline (${this.lastDownReason})` }
    }
    try {
      const server = await this.#ensureSession(signal, this.probeTimeoutMs)
      const id = randomUUID()
      const { message } = await this.#post(server, {
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: args ?? {} },
      }, { signal, session: this.session, timeoutMs: this.callTimeoutMs })
      if (message?.error) {
        return { ok: false, reason: String(message.error.message || 'OpenIDEA RPC error') }
      }
      if (message?.result?.isError) {
        return { ok: false, reason: extractResultText(message.result) || 'OpenIDEA tool error' }
      }
      return { ok: true, text: extractResultText(message?.result) }
    } catch (error) {
      const msg = String(error?.message ?? error)
      if (/ECONNREFUSED|fetch failed|timed out|HTTP 401|HTTP 404/i.test(msg)) {
        this.reset()
        this.lastDownAt = Date.now()
        this.lastDownReason = msg
      }
      return { ok: false, reason: msg }
    }
  }
}
