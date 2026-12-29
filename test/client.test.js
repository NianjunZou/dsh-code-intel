import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const clientBundle = readFileSync(join(here, '../client/client.js'), 'utf8')
const require = createRequire(import.meta.url)

function loadClientBundle() {
  const jsx = (type, props, key) => ({ type, props: props ?? {}, key })
  const fakePrimitives = {
    Button: 'Button',
    DisclosureRow: 'DisclosureRow',
    IconChevronDownOutlineRegular: function IconChevronDownOutlineRegular() { return null },
    SettingsForm: 'SettingsForm',
    SettingsValueField: 'SettingsValueField',
  }
  const fakeReact = {
    useEffect: () => {},
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  }
  let loadedModule
  const sandbox = {
    console,
    document: undefined,
    window: {
      __ModuleLoader__: {
        load(spec) {
          loadedModule = spec.factory((id) => {
            if (id === 'react/jsx-runtime') return { jsx, jsxs: jsx }
            if (id === 'react') return fakeReact
            if (id === '@deepseek-ai/dsh-client-ui-primitives') return fakePrimitives
            throw new Error(`unexpected client import: ${id}`)
          })
        },
      },
    },
  }
  vm.runInNewContext(clientBundle, sandbox)
  assert.ok(loadedModule)
  return loadedModule
}

test('client CSS contains zero hardcoded hex/rgb colors', () => {
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(clientBundle), false)
  assert.equal(/\brgba?\s*\(/.test(clientBundle), false)
})

test('CodeIntelCard renders SettingsForm with required labels, badges, mode select, and collapsed Advanced disclosure', () => {
  const mod = loadClientBundle()
  const scope = {
    getSnapshot: () => ({
      status: 'ready',
      revision: 1,
      writable: true,
      value: {
        preferOpenIdea: true,
        javaLspMode: 'auto',
        minAvailableMemoryMb: 2048,
        minMemoryFreePercent: 15,
        maxJavaLsp: 1,
        maxLightLsp: 2,
        idleMinutes: 10,
        maxOutputBytes: 12288,
      },
    }),
    subscribe: () => () => {},
    mutate: async () => true,
  }

  let Component
  mod.apply({
    locale: { bind: () => (k) => k, register: () => {} },
    effect: (fn) => { fn(); return () => {} },
    configForms: { get: () => scope },
    slots: {
      inject: (slot, cb) => {
        const entry = cb()
        if (slot === 'plugins.bundle.config') Component = entry.Component
      },
      register: (options, comp) => ({ options, Component: comp }),
    },
  })

  assert.equal(typeof Component, 'function')
  assert.equal(Component({ view: 'summary', scope }), 'description')

  const rendered = Component({ view: 'page', scope })
  const page = typeof rendered.type === 'function' ? rendered.type(rendered.props) : rendered
  assert.equal(page.type, 'SettingsForm')
  assert.equal(typeof page.props.labels?.unavailable, 'string')
  assert.equal(typeof page.props.labels?.save, 'string')
  assert.equal(page.props.state?.available, true)

  const flat = []
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { for (const x of node) walk(x); return }
    const el = typeof node.type === 'function' ? node.type(node.props) : node
    flat.push(el)
    if (el?.props) {
      walk(el.props.children)
      walk(el.props.headerAccessory)
    }
  }
  walk(page)

  const badges = flat.filter((n) => n.props?.className === 'dci-badge')
  assert.equal(badges.length, 8)

  const selects = flat.filter((n) => n.type === 'select')
  assert.equal(selects.length, 1)
  assert.equal(selects[0].props.value, 'auto')

  const disclosures = flat.filter((n) => n.type === 'DisclosureRow')
  assert.equal(disclosures.length, 1)
  assert.equal(disclosures[0].props.open, false)
})
