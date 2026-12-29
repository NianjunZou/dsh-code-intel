import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { apply, createCodeIntelEngine } from '../lib/index.js'
import { LspClient } from '../lib/lsp-client.js'
import { ManagedLspPool } from '../lib/lsp-pool.js'
import { OpenIdeaBridge } from '../lib/openidea-bridge.js'
import { resolveWorktreeRoot } from '../lib/worktree.js'

test('OpenIdeaBridge talks Streamable-HTTP MCP and reconnects on changed server.json', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dci-oi-'))
  const serverJson = join(tmp, 'server.json')
  let tokenValue = 'tok-1'
  let calls = 0

  const srv = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${tokenValue}`) {
      res.writeHead(401).end('unauthorized')
      return
    }
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const msg = JSON.parse(body)
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } }))
        return
      }
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202).end('')
        return
      }
      if (msg.method === 'tools/call') {
        calls++
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `ok-${calls}` }] } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } }))
    })
  })

  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const port = srv.address().port
  writeFileSync(serverJson, JSON.stringify({ address: '127.0.0.1', port, token: tokenValue, version: '0.1.62' }))

  try {
    const bridge = new OpenIdeaBridge({ serverJsonPath: serverJson })
    const p1 = await bridge.probe()
    assert.equal(p1.running, true)
    const r1 = await bridge.callTool('search_symbol', { query: 'Foo' })
    assert.deepEqual(r1, { ok: true, text: 'ok-1' })

    // Simulate IDE restart rotating token
    tokenValue = 'tok-2'
    writeFileSync(serverJson, JSON.stringify({ address: '127.0.0.1', port, token: tokenValue, version: '0.1.63' }))
    const r2 = await bridge.callTool('search_symbol', { query: 'Bar' })
    assert.deepEqual(r2, { ok: true, text: 'ok-2' })
  } finally {
    srv.close()
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('LspClient speaks Content-Length JSON-RPC, tracks diagnostics, and syncs external edits', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dci-lsp-'))
  const fileA = join(tmp, 'Main.java')
  writeFileSync(fileA, 'public class Main { void run() {} }\n')

  const mockScript = join(tmp, 'mock-lsp.mjs')
  writeFileSync(mockScript, `
    let buf = Buffer.alloc(0);
    const send = (obj) => {
      const s = JSON.stringify(obj);
      process.stdout.write('Content-Length: ' + Buffer.byteLength(s, 'utf8') + '\\r\\n\\r\\n' + s);
    };
    process.stdin.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        const end = buf.indexOf('\\r\\n\\r\\n');
        if (end === -1) break;
        const hdr = buf.subarray(0, end).toString('ascii');
        const m = hdr.match(/Content-Length:\\s*(\\d+)/i);
        const len = Number(m[1]);
        if (buf.length < end + 4 + len) break;
        const msg = JSON.parse(buf.subarray(end + 4, end + 4 + len).toString('utf8'));
        buf = buf.subarray(end + 4 + len);
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { referencesProvider: true } } });
        } else if (msg.method === 'initialized') {
          send({ jsonrpc: '2.0', method: 'language/status', params: { type: 'ServiceReady' } });
          send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: 'file://${fileA.replace(/\\/g, '/')}', diagnostics: [{ range: { start: { line: 0 } }, severity: 1, message: 'mock err' }] } });
        } else if (msg.method === 'textDocument/references') {
          send({ jsonrpc: '2.0', id: msg.id, result: [{ uri: msg.params.textDocument.uri, range: { start: { line: 0, character: 2 } } }] });
        } else if (msg.method === 'shutdown') {
          send({ jsonrpc: '2.0', id: msg.id, result: null });
        } else if (msg.method === 'exit') {
          process.exit(0);
        }
      }
    });
  `)

  const client = new LspClient({
    command: process.execPath,
    args: [mockScript],
    cwd: tmp,
    serverName: 'jdtls',
  })

  try {
    const ready = await client.waitUntilReady(5000)
    assert.equal(ready, true)
    assert.equal(client.state, 'ready')

    const refs = await client.references(fileA, 1, 2)
    assert.equal(refs.length, 1)
    assert.equal(client.allDiagnostics()[0].message, 'mock err')

    writeFileSync(fileA, 'public class Main { void run2() {} }\n')
    client.syncExternalChanges([fileA])
    assert.equal(client.openedDocs.size, 1)
  } finally {
    await client.close()
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('ManagedLspPool enforces maxJavaLsp=1 LRU eviction cleanly', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dci-pool-'))
  const w1 = join(tmp, 'wt1')
  const w2 = join(tmp, 'wt2')
  mkdirSync(w1, { recursive: true })
  mkdirSync(w2, { recursive: true })
  const closed = []

  const pool = new ManagedLspPool({
    cacheDir: join(tmp, 'cache'),
    getConfig: () => ({ maxJavaLsp: 1, idleMinutes: 10, java: { jdtlsBin: process.execPath } }),
    createClient: ({ cwd }) => {
      const fake = {
        serverName: 'jdtls',
        state: 'ready',
        openedDocs: new Map(),
        lastUsedAt: Date.now(),
        lastError: '',
        touch() { this.lastUsedAt = Date.now() },
        async start() {},
        async waitUntilReady() { return true },
        async close() { closed.push(cwd); this.state = 'closed' },
      }
      return fake
    },
  })

  try {
    await pool.ensureClient('java', resolveWorktreeRoot(w1))
    await new Promise((r) => setTimeout(r, 15))
    await pool.ensureClient('java', resolveWorktreeRoot(w2))
    assert.equal(pool.statusList().length, 1)
    assert.equal(closed.length, 1)
    await pool.shutdown()
    assert.equal(closed.length, 2)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('apply(ctx) registers single code_intel tool, HTTP routes, and cleans up on dispose', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dci-apply-'))
  writeFileSync(join(tmp, 'Main.java'), 'package demo; public class Main { public void ping() {} }\n')

  const tools = []
  const routes = []
  const disposers = []

  const ctx = {
    on: () => {},
    effect: (fn) => { disposers.push(fn()) },
    get: (svc) => (svc === 'workingDirectory' ? { get: () => tmp } : undefined),
    tools: { register: (t) => tools.push(t) },
    inject: (deps, cb) => {
      if (deps.includes('connection')) {
        cb({
          effect: (fn) => disposers.push(fn()),
          connection: { fetch: { register: (r) => { routes.push(r); return () => {} } } },
        })
      }
    },
  }

  const engine = apply(ctx, { javaLspMode: 'off', preferOpenIdea: false, cacheDir: join(tmp, 'cache') })
  try {
    assert.equal(tools.length, 1)
    assert.equal(tools[0].name, 'code_intel')
    assert.equal(routes.length, 3)

    const out = await tools[0].execute({ action: 'symbol', symbol: 'Main' }, { agent: { session: 's1' } })
    assert.ok(out.includes('demo.Main'))

    const statusRes = await routes.find((r) => r.path.endsWith('/status')).fetch()
    const statusJson = await statusRes.json()
    assert.equal(statusJson.backends.l1Graph.available, true)
  } finally {
    for (const d of disposers) {
      if (typeof d === 'function') await d()
    }
    await engine.dispose()
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('createCodeIntelEngine degrades from offline OpenIDEA to L1 immediately in on-demand mode', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dci-deg-'))
  writeFileSync(join(tmp, 'App.java'), 'package demo; public class App { void go() {} }\n')
  const engine = createCodeIntelEngine({
    cacheDir: join(tmp, 'cache'),
    getConfig: () => ({ preferOpenIdea: true, javaLspMode: 'on-demand', openIdeaServerJson: join(tmp, 'missing.json') }),
  })
  try {
    const out = await engine.execute({ action: 'blast_radius', symbol: 'App', projectPath: tmp }, tmp)
    assert.ok(out.includes('[source: L1:java-graph'))
    assert.ok(out.includes('demo.App'))
  } finally {
    await engine.dispose()
    rmSync(tmp, { recursive: true, force: true })
  }
})
