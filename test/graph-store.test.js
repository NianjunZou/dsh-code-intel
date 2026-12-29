import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { capTextBytes } from '../lib/format.js'
import { WorktreeGraphStore } from '../lib/graph-store.js'

function setupJavaWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'dci-graph-'))
  mkdirSync(join(root, 'core/src/main/java/com/acme/core'), { recursive: true })
  mkdirSync(join(root, 'service/src/main/java/com/acme/service'), { recursive: true })
  mkdirSync(join(root, 'service/src/main/java/com/acme/other'), { recursive: true })
  mkdirSync(join(root, 'service/src/test/java/com/acme/service'), { recursive: true })
  mkdirSync(join(root, 'service/src/main/resources/mapper'), { recursive: true })

  writeFileSync(join(root, 'pom.xml'), '<project><modules><module>core</module><module>service</module></modules></project>\n')
  writeFileSync(join(root, 'core/pom.xml'), '<project></project>\n')
  writeFileSync(join(root, 'service/pom.xml'), '<project></project>\n')

  writeFileSync(
    join(root, 'core/src/main/java/com/acme/core/Dispatcher.java'),
    [
      'package com.acme.core;',
      'public interface Dispatcher {',
      '  void dispatch(String topic);',
      '}',
    ].join('\n'),
  )
  writeFileSync(
    join(root, 'service/src/main/java/com/acme/service/KafkaDispatcher.java'),
    [
      'package com.acme.service;',
      'import com.acme.core.Dispatcher;',
      'public class KafkaDispatcher implements Dispatcher {',
      '  @Override',
      '  public void dispatch(String topic) {',
      '    validateTopic(topic);',
      '  }',
      '  private void validateTopic(String topic) {}',
      '}',
    ].join('\n'),
  )
  // Another unrelated package defining a same-named Dispatcher to verify import filtering
  writeFileSync(
    join(root, 'service/src/main/java/com/acme/other/Dispatcher.java'),
    [
      'package com.acme.other;',
      'public class Dispatcher {',
      '  public void dispatch(String topic) {}',
      '}',
    ].join('\n'),
  )
  writeFileSync(
    join(root, 'service/src/main/java/com/acme/service/OrderFlow.java'),
    [
      'package com.acme.service;',
      'import com.acme.core.Dispatcher;',
      'public class OrderFlow {',
      '  private final Dispatcher dispatcher;',
      '  public void run(KafkaDispatcher kd) {',
      '    kd.dispatch("orders");',
      '  }',
      '}',
    ].join('\n'),
  )
  writeFileSync(
    join(root, 'service/src/main/java/com/acme/other/NoiseFlow.java'),
    [
      'package com.acme.other;',
      'import com.acme.other.Dispatcher;',
      'public class NoiseFlow {',
      '  public void useOther(Dispatcher d) {',
      '    d.dispatch("other");',
      '  }',
      '}',
    ].join('\n'),
  )
  writeFileSync(
    join(root, 'service/src/test/java/com/acme/service/KafkaDispatcherTest.java'),
    [
      'package com.acme.service;',
      'import com.acme.core.Dispatcher;',
      'public class KafkaDispatcherTest {',
      '  public void testDispatch() {',
      '    Dispatcher d = new KafkaDispatcher();',
      '    d.dispatch("t");',
      '  }',
      '}',
    ].join('\n'),
  )

  execFileSync('git', ['-C', root, 'init', '-q'])
  execFileSync('git', ['-C', root, 'config', 'user.email', 'test@example.com'])
  execFileSync('git', ['-C', root, 'config', 'user.name', 'Tester'])
  execFileSync('git', ['-C', root, 'add', '.'])
  execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'init'])
  return root
}

test('WorktreeGraphStore indexes Maven modules, hierarchy, import-aware blastRadius, and callHierarchy', async () => {
  const root = setupJavaWorkspace()
  const store = new WorktreeGraphStore({ memoryOnly: true })
  try {
    const map = await store.repoMap(root)
    assert.ok(map.modules.core)
    assert.ok(map.modules.service)

    const hier = await store.hierarchy(root, { symbol: 'Dispatcher', direction: 'down' })
    assert.equal(hier.subtypes.some((s) => s.childFqn === 'com.acme.service.KafkaDispatcher'), true)

    const blast = await store.blastRadius(root, { symbol: 'com.acme.core.Dispatcher' })
    assert.equal(blast.definitions.length, 1)
    assert.equal(blast.implementations.some((i) => i.childFqn === 'com.acme.service.KafkaDispatcher'), true)
    assert.equal(blast.prodCallers.some((r) => r.file.endsWith('OrderFlow.java')), true)
    // NoiseFlow explicitly imports com.acme.other.Dispatcher, so it must be filtered out
    assert.equal(blast.prodCallers.some((r) => r.file.endsWith('NoiseFlow.java')), false)
    assert.equal(blast.testCallers.some((r) => r.file.endsWith('KafkaDispatcherTest.java')), true)

    const ch = await store.callHierarchy(root, { symbol: 'com.acme.service.KafkaDispatcher#dispatch', direction: 'both' })
    assert.equal(ch.incoming.some((c) => c.caller === 'com.acme.service.OrderFlow#run'), true)
    assert.equal(ch.outgoing.some((c) => c.callee === 'validateTopic'), true)
  } finally {
    store.closeAll()
    rmSync(root, { recursive: true, force: true })
  }
})

test('WorktreeGraphStore reflects external edits and file deletions on disk immediately', async () => {
  const root = setupJavaWorkspace()
  const store = new WorktreeGraphStore({ memoryOnly: true })
  try {
    await store.sync(root)

    // Modify OrderFlow.java externally without going through any editor plugin
    const flowPath = join(root, 'service/src/main/java/com/acme/service/OrderFlow.java')
    writeFileSync(
      flowPath,
      [
        'package com.acme.service;',
        'public class OrderFlow {',
        '  public void brandNewMethodAfterEdit() {}',
        '}',
      ].join('\n'),
    )
    // Delete NoiseFlow.java
    rmSync(join(root, 'service/src/main/java/com/acme/other/NoiseFlow.java'))

    const syms = await store.findSymbol(root, { query: 'brandNewMethodAfterEdit' })
    assert.equal(syms.matches.length, 1)
    assert.equal(syms.matches[0].startLine, 3)

    const gone = await store.findSymbol(root, { query: 'NoiseFlow' })
    assert.equal(gone.matches.length, 0)
  } finally {
    store.closeAll()
    rmSync(root, { recursive: true, force: true })
  }
})

test('capTextBytes enforces byte ceiling cleanly with UTF-8 multi-byte text', () => {
  const lines = Array.from({ length: 200 }, (_, i) => `- 行号 ${i + 1}: 中文输出截断测试 content_${i}`).join('\n')
  const capped = capTextBytes(lines, 1024, 'narrow query')
  assert.ok(Buffer.byteLength(capped, 'utf8') <= 1024)
  assert.ok(capped.includes('narrow query'))
})
