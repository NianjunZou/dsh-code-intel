#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const errors = []

function fail(message) { errors.push(message) }

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
const readme = readFileSync(join(root, 'README.md'), 'utf8')
const host = readFileSync(join(root, 'lib/index.js'), 'utf8')
const clientSource = readFileSync(join(root, 'client/client.js'), 'utf8')

if (pkg.name !== '@pianner/dsh-code-intel') fail(`Unexpected package.json name: ${pkg.name}`)
if (!pkg.engines?.dsh || !pkg.engines?.node) fail('package.json missing engines.dsh or engines.node')
if (pkg.license !== 'MIT') fail(`Expected MIT license, got: ${pkg.license}`)
for (const scriptName of ['test', 'check']) {
  if (!pkg.scripts?.[scriptName]) fail(`package.json missing scripts.${scriptName}`)
}

if (!/^\s*name:\s*(['"]?)@pianner\/dsh-code-intel\1\s*$/m.test(patch)) {
  fail("cordis.patch.yml must declare name: '@pianner/dsh-code-intel'")
}
if (!/export\s+const\s+name\s*=/.test(host) || !/export\s+function\s+apply\s*\(/.test(host)) {
  fail('lib/index.js must use named exports (name, apply)')
}
if (!clientSource.includes("id: '@pianner/dsh-code-intel'")) {
  fail("client/client.js module loader id must match '@pianner/dsh-code-intel'")
}
if (/#[0-9a-fA-F]{3,8}\b/.test(clientSource) || /\brgba?\s*\(/.test(clientSource)) {
  fail('client/client.js must use host CSS tokens rather than hex/rgb color literals')
}

if (!readme.includes('PLUGIN-CONTRACT.md') || !readme.includes('CONTRIBUTING.md')) {
  fail('README.md must link PLUGIN-CONTRACT.md and CONTRIBUTING.md')
}

for (const relLocale of ['locale/en.json', 'locale/zh.json']) {
  const localePath = join(root, relLocale)
  const locale = JSON.parse(readFileSync(localePath, 'utf8'))
  if (!locale?.meta?.title || !locale?.meta?.description || !locale?.meta?.detail) {
    fail(`${relLocale} missing meta.title/description/detail`)
  } else {
    const detailPath = join(root, locale.meta.detail)
    try {
      const info = statSync(detailPath)
      if (!info.isFile() || info.size === 0 || info.size > 1024 * 1024) {
        fail(`Invalid detail file size for ${relLocale}: ${locale.meta.detail}`)
      }
    } catch {
      fail(`Missing detail file referenced by ${relLocale}: ${locale.meta.detail}`)
    }
  }
}

const iconStat = statSync(join(root, 'icon.svg'))
if (!iconStat.isFile() || iconStat.size === 0 || iconStat.size > 256 * 1024) {
  fail('icon.svg missing or exceeds 256 KiB')
}

const REQUIRED_DOCS = [
  'AGENTS.md',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'LICENSE',
  'PLUGIN-CONTRACT.md',
  'README.md',
  'SECURITY.md',
  'docs/README.md',
  'docs/DESIGN.md',
  'docs/CONTRACTS.md',
  'docs/STANDARDS.md',
  'docs/DETAIL.md',
  'docs/DETAIL.zh.md',
]
for (const rel of REQUIRED_DOCS) {
  try {
    const info = statSync(join(root, rel))
    if (!info.isFile() || info.size === 0) fail(`Required document is empty: ${rel}`)
  } catch {
    fail(`Missing required document: ${rel}`)
  }
}

const MACHINE_HOME_RE = /(?:\/Users\/[A-Za-z0-9._-]+\/|[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\)/
const PRIVATE_IP_RE = /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})\b/
const INTERNAL_HOST_RE = /\b[a-z0-9.-]+\.(?:corp|internal|localdomain)\b/i
const SECRET_TOKEN_RE = /\b(?:ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/

function collectFilesByExt(dir, exts) {
  const out = []
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) out.push(...collectFilesByExt(full, exts))
      else if (exts.some((ext) => entry.name.endsWith(ext))) out.push(full)
    }
  } catch {
    // ignore missing optional test dir before creation
  }
  return out
}

const markdownFiles = [
  join(root, 'README.md'),
  join(root, 'AGENTS.md'),
  join(root, 'CONTRIBUTING.md'),
  join(root, 'PLUGIN-CONTRACT.md'),
  join(root, 'CHANGELOG.md'),
  join(root, 'SECURITY.md'),
  ...collectFilesByExt(join(root, 'docs'), ['.md']),
]

const codeFiles = [
  ...collectFilesByExt(join(root, 'lib'), ['.js', '.mjs']),
  ...collectFilesByExt(join(root, 'client'), ['.js', '.mjs']),
  ...collectFilesByExt(join(root, 'test'), ['.js', '.mjs']),
  join(root, 'scripts/check.mjs'),
]

for (const file of [...codeFiles, ...markdownFiles, join(root, 'package.json'), join(root, 'cordis.patch.yml')]) {
  const text = readFileSync(file, 'utf8')
  if (MACHINE_HOME_RE.test(text)) fail(`${file} contains a machine-specific absolute home path`)
  if (file !== join(root, 'scripts/check.mjs') && (PRIVATE_IP_RE.test(text) || INTERNAL_HOST_RE.test(text) || SECRET_TOKEN_RE.test(text))) {
    fail(`${file} contains a private IP, internal domain, or secret token pattern`)
  }
}

const MD_LINK_RE = /\[[^\]]*\]\(([^)]+)\)/g
for (const mdFile of markdownFiles) {
  const text = readFileSync(mdFile, 'utf8').replace(/```[\s\S]*?```/g, '')
  for (const match of text.matchAll(MD_LINK_RE)) {
    const rawTarget = match[1].trim()
    if (!rawTarget || /^(?:https?:|mailto:|#)/i.test(rawTarget)) continue
    const cleanPath = rawTarget.split('#')[0].trim()
    if (!cleanPath) continue
    try {
      statSync(resolve(dirname(mdFile), cleanPath))
    } catch {
      fail(`${mdFile}: broken relative link target "${rawTarget}"`)
    }
  }
}

for (const jsFile of codeFiles) {
  try {
    execFileSync(process.execPath, ['--check', jsFile], { stdio: 'pipe' })
  } catch (err) {
    fail(`Syntax check failed for ${jsFile}: ${err.stderr?.toString() || err.message}`)
  }
}

if (errors.length > 0) {
  console.error('CHECK FAILED:\n' + errors.map((e) => `  - ${e}`).join('\n'))
  process.exit(1)
}
console.log('CHECK PASSED: manifest, cordis patch, locale/detail, icon, docs, anti-leak, CSS tokens, and JS syntax verified.')
