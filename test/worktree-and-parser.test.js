import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { parseJavaSource, parseXmlMapperSource, stripCommentsAndStrings } from '../lib/parser.js'
import {
  detectMavenModules,
  isTestPath,
  resolveModuleForRelPath,
  resolveWorktreeRoot,
} from '../lib/worktree.js'

test('resolveWorktreeRoot isolates main repo and linked git worktree cleanly', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dci-wt-'))
  try {
    const repo = join(tmp, 'repo')
    const wt = join(tmp, 'wt-feature')
    mkdirSync(join(repo, 'core', 'src', 'main', 'java'), { recursive: true })
    writeFileSync(join(repo, 'pom.xml'), '<project><modules><module>core</module></modules></project>\n')
    writeFileSync(join(repo, 'core', 'pom.xml'), '<project></project>\n')
    execFileSync('git', ['-C', repo, 'init', '-q'])
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'])
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Tester'])
    execFileSync('git', ['-C', repo, 'add', '.'])
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'init'])
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', 'feat-x', wt])

    const rMain = resolveWorktreeRoot(join(repo, 'core', 'src', 'main', 'java'))
    const rWt = resolveWorktreeRoot(join(wt, 'core', 'src', 'main', 'java'))

    assert.equal(rMain.isWorktree, false)
    assert.equal(rWt.isWorktree, true)
    assert.notEqual(rMain.realRoot, rWt.realRoot)
    assert.notEqual(rMain.key, rWt.key)
    assert.equal(rMain.hasMaven, true)
    assert.equal(rWt.hasMaven, true)

    const mods = detectMavenModules(rWt.root)
    assert.deepEqual(mods.map((m) => m.name), ['core'])
    assert.equal(resolveModuleForRelPath('core/src/main/java/Foo.java', mods), 'core')
    assert.equal(isTestPath('core/src/test/java/FooTest.java'), true)
    assert.equal(isTestPath('core/src/main/java/Foo.java'), false)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('stripCommentsAndStrings preserves exact line numbers', () => {
  const src = [
    'package com.acme;',
    '/* multi',
    ' * line comment with class Fake {}',
    ' */',
    'String s = "class AlsoFake {}";',
    'public class RealClass {}',
  ].join('\n')
  const cleaned = stripCommentsAndStrings(src, 'java')
  assert.equal(cleaned.split('\n').length, src.split('\n').length)
  assert.equal(cleaned.includes('Fake'), false)
  assert.equal(cleaned.includes('RealClass'), true)
})

test('parseJavaSource extracts package, imports, inheritance, annotations, methods, and refs', () => {
  const java = [
    'package com.acme.order;',
    '',
    'import com.acme.core.BaseService;',
    'import com.acme.core.Retryable;',
    'import org.springframework.stereotype.Service;',
    '',
    '@Service',
    'public class OrderService extends BaseService implements Retryable {',
    '  private final OrderMapper orderMapper;',
    '',
    '  @Override',
    '  public OrderDto findOrder(long id) {',
    '    if (id <= 0) return null;',
    '    return orderMapper.selectById(id);',
    '  }',
    '}',
  ].join('\n')

  const parsed = parseJavaSource('order/src/main/java/com/acme/order/OrderService.java', java)
  assert.equal(parsed.packageName, 'com.acme.order')
  assert.equal(parsed.imports.length, 3)
  assert.equal(parsed.inheritance.length, 2)
  assert.deepEqual(
    parsed.inheritance.map((i) => `${i.relation}:${i.parentName}`),
    ['extends:BaseService', 'implements:Retryable'],
  )

  const cls = parsed.symbols.find((s) => s.kind === 'class')
  assert.equal(cls.fqn, 'com.acme.order.OrderService')
  assert.equal(cls.annotations, 'Service')
  assert.equal(cls.startLine, 8)
  assert.equal(cls.endLine, 16)

  const method = parsed.symbols.find((s) => s.kind === 'method')
  assert.equal(method.fqn, 'com.acme.order.OrderService#findOrder')
  assert.equal(method.startLine, 12)
  assert.equal(method.endLine, 15)

  const callRef = parsed.refs.find((r) => r.symbolName === 'selectById')
  assert.ok(callRef)
  assert.equal(callRef.qualifier, 'orderMapper')
  assert.equal(callRef.enclosingFqn, 'com.acme.order.OrderService#findOrder')
  assert.equal(callRef.line, 14)
})

test('parseXmlMapperSource extracts MyBatis namespace and SQL statement links', () => {
  const xml = [
    '<mapper namespace="com.acme.order.OrderMapper">',
    '  <select id="selectById" resultType="OrderDto">',
    '    SELECT * FROM orders WHERE id = #{id}',
    '  </select>',
    '</mapper>',
  ].join('\n')

  const parsed = parseXmlMapperSource('order/src/main/resources/mapper/OrderMapper.xml', xml)
  assert.ok(parsed)
  assert.equal(parsed.symbols.some((s) => s.fqn === 'com.acme.order.OrderMapper#selectById' && s.startLine === 2), true)
  assert.equal(parsed.refs.some((r) => r.symbolName === 'OrderMapper'), true)
})
