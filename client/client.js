/*!
 * dsh-code-intel — browser settings UI.
 *
 * Clean two-layer configuration card:
 *   - Layer 1 (default visible): L1/L2 backend health badges, live managed LSP
 *     pool with instant one-click eviction, OpenIDEA reuse toggle, Java LSP mode,
 *     concurrency / idle / output byte caps.
 *   - Layer 2 (collapsed by default): Optional JDK / Maven / Lombok / OpenIDEA /
 *     ast-grep / cacheDir overrides (left blank for auto-detection by default).
 *
 * Uses only host `--dsw-alias-*` / `--dsw-radius-*` tokens and shared UI primitives.
 */
window.__ModuleLoader__.load({
  id: '@pianner/dsh-code-intel',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const { jsx, jsxs } = require('react/jsx-runtime')
    const { useEffect, useState } = require('react')
    const {
      Button, DisclosureRow, IconChevronDownOutlineRegular,
      SettingsForm, SettingsValueField,
    } = require('@deepseek-ai/dsh-client-ui-primitives')

    const NS = 'dsh-code-intel'
    const BUNDLE_ID = '@pianner/dsh-code-intel'
    const STYLE_ID = 'dsh-code-intel-styles'

    const CSS = `
.dci-root { display: flex; flex-direction: column; gap: 12px; }
.dci-intro { margin: 0 0 2px; font-size: 14px; line-height: 22px; color: var(--dsw-alias-label-secondary); }
.dci-note { margin: 0 0 6px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.dci-panel { display: flex; flex-direction: column; gap: 10px; padding: 14px 16px 16px; border-radius: var(--dsw-radius-xl); border: 0.5px solid var(--dsw-alias-settings-card-stroke); background: var(--dsw-alias-settings-card-fill); }
.dci-section { min-width: 0; display: flex; flex-direction: column; gap: 10px; padding-top: 12px; border-top: 0.5px solid var(--dsw-alias-border-l2); }
.dci-panel > .dci-section:first-child { padding-top: 0; border-top: none; }
.dci-sectionHead { display: flex; flex-direction: column; gap: 2px; }
.dci-sectionTitle { font-size: 13px; line-height: 20px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dci-meta { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.dci-badges { display: flex; flex-wrap: wrap; gap: 8px; }
.dci-badge { display: inline-flex; align-items: center; padding: 2px 8px; border-radius: var(--dsw-radius-sm); font-size: 11px; line-height: 16px; border: 0.5px solid var(--dsw-alias-border-l4); color: var(--dsw-alias-label-secondary); }
.dci-badge[data-tone='ok'] { color: var(--dsw-alias-state-success-primary); border-color: var(--dsw-alias-state-success-primary); }
.dci-badge[data-tone='warn'] { color: var(--dsw-alias-state-warning-primary); border-color: var(--dsw-alias-state-warning-primary); }
.dci-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dci-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(240px, 100%), 1fr)); gap: 12px; }
.dci-field { min-width: 0; }
.dci-label { display: block; margin-bottom: 4px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dci-select { box-sizing: border-box; width: 100%; height: 32px; padding: 0 10px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md); font: inherit; font-size: 13px; line-height: 20px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); cursor: pointer; }
.dci-check { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); cursor: pointer; }
.dci-list { display: flex; flex-direction: column; gap: 6px; padding: 10px; border-radius: var(--dsw-radius-lg); border: 0.5px solid var(--dsw-alias-border-l4); }
.dci-poolRow { display: flex; align-items: center; justify-content: space-between; gap: 10px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dci-poolMain { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dci-disclosure { padding: 2px 0; }
.dci-disclosureTitle { font-size: 13px; line-height: 20px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dci-rowMeta { min-width: 0; margin-left: 6px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dci-disclosureBody { display: flex; flex-direction: column; gap: 10px; padding: 8px 0 4px 22px; }
.dci-error { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-error-primary); }
`

    const zh = {
      title: '代码智能',
      description: '免 RAG、Java 优先的双层代码语义引擎：实时分 worktree SQLite 符号图 + ast-grep + OpenIDEA/受控 headless LSP 池。',
      hint: 'L1 在任意 worktree 毫秒级实时同步；L2 在 OpenIDEA 开启时零开销复用，未开时按需启用独立 LSP 并在闲置后自动回收。',
      loading: '正在加载配置…',
      unavailable: '当前配置暂不可用。',
      readonly: '当前配置只读，不可编辑。',
      save: '保存',
      saving: '正在保存…',
      saveFailed: '保存失败，配置可能已在别处更新，请放弃后重改。',
      overridden: '已覆盖',
      reset: '重置',
      invalid: '取值无效',
      backendsTitle: '后端就绪状态与运行时池',
      backendsHint: '展示本机实测到的工具链与当前后台托管的 headless LSP 实例；可随时一键释放内存。',
      refreshStatus: '刷新状态',
      evictAll: '释放全部后台 LSP',
      evictOne: '释放',
      evictedPrefix: '已释放 LSP 实例数：',
      poolEmpty: '当前没有运行中的后台 LSP（0 额外常驻内存；L1 符号图随时秒级可用）。',
      worktreeCountLabel: '本会话已热同步 worktree：',
      routingTitle: 'Java 优先策略与资源上限',
      routingHint: '默认在内存充足时自动启用 L2 深度语义；当可用内存低于阈值时自动优雅降级为 L1 符号图 + ast-grep。',
      preferOpenIdeaLabel: 'OpenIDEA 运行且信任当前 worktree 时优先复用其活索引',
      javaModeLabel: '无 OpenIDEA 时 Java L2（headless jdtls）策略',
      javaModeAuto: '自动启用（推荐 · 内存充足时自动后台预热并启用 jdtls，资源不足自动降级）',
      javaModeOnDemand: '按需启动（默认 L1，仅在 deep/diagnostics 时起单实例 jdtls）',
      javaModeOff: '仅用 L1 符号图 + ast-grep（永不启动独立 JVM）',
      minAvailMemLabel: '启用 L2 LSP 最低可用内存（MB）',
      maxJavaLspLabel: 'Java jdtls 最大并发实例数（1–2）',
      maxLightLspLabel: '轻量 LSP 最大并发实例数（gopls/tsgo/clangd）',
      idleMinutesLabel: '空闲自动回收时长（分钟）',
      maxOutputBytesLabel: '单次 tool 返回最大字节上限',
      advancedTitle: '高级路径与工具链覆盖',
      advancedHint: '留空则自动从 PATH、OpenIDEA 设置与 ~/.m2 探测',
      jdtlsBinLabel: 'jdtls 命令或路径',
      jdtlsJdkLabel: 'JDK 21+ 目录（JAVA_HOME）',
      mavenHomeLabel: 'Maven 目录（MAVEN_HOME）',
      vmHeapLabel: 'jdtls JVM 堆上限参数',
      lombokJarLabel: 'Lombok agent jar 路径',
      astGrepCommandLabel: 'ast-grep 命令或路径',
      openIdeaServerJsonLabel: 'OpenIDEA server.json 路径',
      cacheDirLabel: '索引与 jdtls -data 缓存目录',
    }

    const en = {
      title: 'Code Intelligence',
      description: 'Zero-RAG, Java-first dual-layer engine: real-time per-worktree SQLite symbol graph + ast-grep + OpenIDEA/managed headless LSP pool.',
      hint: 'L1 syncs dirty files on every query with zero daemon memory. L2 reuses OpenIDEA when active or manages idle-reaped headless LSPs.',
      loading: 'Loading configuration…',
      unavailable: 'Configuration is currently unavailable.',
      readonly: 'Configuration is read-only.',
      save: 'Save',
      saving: 'Saving…',
      saveFailed: 'Could not save settings; refresh or discard before retrying.',
      overridden: 'Overridden',
      reset: 'Reset',
      invalid: 'Invalid',
      backendsTitle: 'Backend status & live LSP pool',
      backendsHint: 'Shows detected local toolchains and running headless LSP processes.',
      refreshStatus: 'Refresh status',
      evictAll: 'Evict all LSPs',
      evictOne: 'Evict',
      evictedPrefix: 'Evicted LSP instances: ',
      poolEmpty: 'No active headless LSPs running (0 extra daemon RAM; L1 graph is always ready).',
      worktreeCountLabel: 'Synced worktrees in memory: ',
      routingTitle: 'Java-first policy & resource guardrails',
      routingHint: 'Auto-engages headless LSP when host memory is healthy and gracefully degrades to L1 SQLite + ast-grep under memory pressure.',
      preferOpenIdeaLabel: 'Prefer live OpenIDEA index when running and trusted',
      javaModeLabel: 'Headless Java L2 (jdtls) policy when OpenIDEA is unavailable',
      javaModeAuto: 'Auto-engage (recommended · warm & use jdtls unless low memory)',
      javaModeOnDemand: 'On-demand (L1 default, jdtls only on deep/diagnostics)',
      javaModeOff: 'L1 + ast-grep only (never spawn headless JVM)',
      minAvailMemLabel: 'Min available RAM for L2 LSP (MB)',
      maxJavaLspLabel: 'Max concurrent Java jdtls instances (1–2)',
      maxLightLspLabel: 'Max lightweight LSP instances (gopls/tsgo/clangd)',
      idleMinutesLabel: 'Idle auto-eviction timeout (minutes)',
      maxOutputBytesLabel: 'Max response bytes cap',
      advancedTitle: 'Advanced toolchain & path overrides',
      advancedHint: 'Leave blank for auto-detection from PATH & ~/.m2',
      jdtlsBinLabel: 'jdtls command or path',
      jdtlsJdkLabel: 'JDK 21+ home (JAVA_HOME)',
      mavenHomeLabel: 'Maven home (MAVEN_HOME)',
      vmHeapLabel: 'jdtls JVM heap flag',
      lombokJarLabel: 'Lombok agent jar path',
      astGrepCommandLabel: 'ast-grep command or path',
      openIdeaServerJsonLabel: 'OpenIDEA server.json path',
      cacheDirLabel: 'Cache directory for SQLite & jdtls -data',
    }

    function installStyles() {
      if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return () => {}
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = CSS
      document.head.appendChild(style)
      return () => { style.remove() }
    }

    function configOf(state) {
      return state?.value !== null && typeof state?.value === 'object' ? state.value : {}
    }

    function useForm(provided, scope) {
      const [, setTick] = useState(0)
      const external = provided !== undefined
      useEffect(() => {
        if (external || scope === undefined) return undefined
        return scope.subscribe(() => { setTick((n) => n + 1) })
      }, [external, scope])
      if (external) return provided
      if (scope === undefined) return undefined
      return { state: scope.getSnapshot(), mutate: (ops, revision) => scope.mutate(ops, revision) }
    }

    function CodeIntelCard(props) {
      const { t, view, scope } = props
      const form = useForm(props.form, scope)
      const state = form?.state
      const [draft, setDraft] = useState(null)
      const [saving, setSaving] = useState(false)
      const [failed, setFailed] = useState(false)
      const [advOpen, setAdvOpen] = useState(false)
      const [statusInfo, setStatusInfo] = useState(null)
      const [evictNotice, setEvictNotice] = useState('')

      const fetchStatus = () => {
        if (typeof window === 'undefined' || typeof window.fetch !== 'function') return
        window.fetch('/api/dsh-code-intel/status')
          .then((res) => (res.ok ? res.json() : null))
          .then((data) => { if (data) setStatusInfo(data) })
          .catch(() => {})
      }

      const evict = (key) => {
        if (typeof window === 'undefined' || typeof window.fetch !== 'function') return
        window.fetch('/api/dsh-code-intel/evict', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(key ? { key } : {}),
        })
          .then((res) => (res.ok ? res.json() : null))
          .then((data) => {
            if (data) {
              setEvictNotice(`${t('evictedPrefix')}${data.evicted ?? 0}`)
              fetchStatus()
            }
          })
          .catch(() => {})
      }

      useEffect(() => { fetchStatus() }, [])

      if (view === 'summary') return t('description')
      if (state === undefined) return jsx('p', { className: 'dci-meta', children: t('loading') })

      const cfg = configOf(state)
      const javaCfg = cfg.java !== null && typeof cfg.java === 'object' ? cfg.java : {}
      const accepted = {
        preferOpenIdea: cfg.preferOpenIdea !== false,
        javaLspMode: typeof cfg.javaLspMode === 'string' ? cfg.javaLspMode : 'auto',
        minAvailableMemoryMb: typeof cfg.minAvailableMemoryMb === 'number' ? cfg.minAvailableMemoryMb : 2048,
        minMemoryFreePercent: typeof cfg.minMemoryFreePercent === 'number' ? cfg.minMemoryFreePercent : 15,
        maxJavaLsp: typeof cfg.maxJavaLsp === 'number' ? cfg.maxJavaLsp : 1,
        maxLightLsp: typeof cfg.maxLightLsp === 'number' ? cfg.maxLightLsp : 2,
        idleMinutes: typeof cfg.idleMinutes === 'number' ? cfg.idleMinutes : 10,
        maxOutputBytes: typeof cfg.maxOutputBytes === 'number' ? cfg.maxOutputBytes : 12288,
        cacheDir: String(cfg.cacheDir ?? ''),
        openIdeaServerJson: String(cfg.openIdeaServerJson ?? ''),
        astGrepCommand: String(cfg.astGrepCommand ?? 'ast-grep'),
        java: {
          jdtlsBin: String(javaCfg.jdtlsBin ?? 'jdtls'),
          jdtlsJdk: String(javaCfg.jdtlsJdk ?? ''),
          mavenHome: String(javaCfg.mavenHome ?? ''),
          lombokJar: String(javaCfg.lombokJar ?? ''),
          vmHeap: String(javaCfg.vmHeap ?? '-Xmx2g'),
        },
      }

      const staged = draft ?? accepted
      const writable = state.writable === true && typeof form?.mutate === 'function'
      const disabled = !writable || saving
      const dirty = draft !== null && JSON.stringify(staged) !== JSON.stringify(accepted)

      const stagePatch = (patch) => {
        setDraft({ ...staged, ...patch })
        setFailed(false)
      }
      const stageJava = (patch) => {
        stagePatch({ java: { ...staged.java, ...patch } })
      }

      const save = () => {
        if (!dirty || !writable) return
        const ops = [
          { op: 'set', path: ['preferOpenIdea'], value: staged.preferOpenIdea },
          { op: 'set', path: ['javaLspMode'], value: staged.javaLspMode },
          { op: 'set', path: ['minAvailableMemoryMb'], value: Math.min(32768, Math.max(256, Number(staged.minAvailableMemoryMb) || 2048)) },
          { op: 'set', path: ['minMemoryFreePercent'], value: staged.minMemoryFreePercent },
          { op: 'set', path: ['maxJavaLsp'], value: Math.min(2, Math.max(1, Number(staged.maxJavaLsp) || 1)) },
          { op: 'set', path: ['maxLightLsp'], value: Math.min(4, Math.max(1, Number(staged.maxLightLsp) || 2)) },
          { op: 'set', path: ['idleMinutes'], value: Math.min(120, Math.max(1, Number(staged.idleMinutes) || 10)) },
          { op: 'set', path: ['maxOutputBytes'], value: Math.min(65536, Math.max(2048, Number(staged.maxOutputBytes) || 12288)) },
          { op: 'set', path: ['cacheDir'], value: staged.cacheDir },
          { op: 'set', path: ['openIdeaServerJson'], value: staged.openIdeaServerJson },
          { op: 'set', path: ['astGrepCommand'], value: staged.astGrepCommand },
          { op: 'set', path: ['java'], value: staged.java },
        ]
        setSaving(true)
        form.mutate(ops, state.revision)
          .then((ok) => {
            setSaving(false)
            if (ok) { setDraft(null); setFailed(false); fetchStatus() }
            else setFailed(true)
          })
          .catch(() => { setSaving(false); setFailed(true) })
      }
      const discard = () => { setDraft(null); setFailed(false) }

      const fieldProps = {
        overridden: false,
        invalid: false,
        disabled,
        overriddenLabel: t('overridden'),
        resetLabel: t('reset'),
        invalidLabel: t('invalid'),
      }

      const b = statusInfo?.backends ?? {}
      const tc = b.toolchain ?? {}
      const mem = b.memory
      const badges = [
        { label: 'L1 SQLite', ok: true, text: 'ready' },
        { label: 'ast-grep', ok: Boolean(b.astGrep?.available), text: b.astGrep?.available ? (b.astGrep.version || 'ready') : 'missing' },
        { label: 'OpenIDEA', ok: Boolean(b.openIdea?.running), text: b.openIdea?.running ? `online ${b.openIdea.version || ''}` : 'offline' },
        { label: 'jdtls', ok: Boolean(tc.java?.available), text: tc.java?.available ? `JDK ${tc.java.jdkVersion}${tc.java.lombokJar ? ' + Lombok' : ''}` : 'missing' },
        { label: 'gopls', ok: Boolean(tc.go?.available), text: tc.go?.available ? 'ready' : 'missing' },
        { label: tc.typescript?.flavor || 'ts-lsp', ok: Boolean(tc.typescript?.available), text: tc.typescript?.available ? 'ready' : 'not installed' },
        { label: 'clangd', ok: Boolean(tc.cpp?.available), text: tc.cpp?.available ? 'ready' : 'missing' },
        { label: 'Memory', ok: mem ? mem.ok !== false : true, text: mem ? `${mem.availableMb}MB (${mem.freePercent}%)` : 'unknown' },
      ]
      const activeLsps = Array.isArray(statusInfo?.activeLsps) ? statusInfo.activeLsps : []
      const worktreeCount = Array.isArray(statusInfo?.indexedWorktrees) ? statusInfo.indexedWorktrees.length : 0

      return jsx(SettingsForm, {
        labels: {
          unavailable: t('unavailable'),
          readOnly: t('readonly'),
          saveFailed: t('saveFailed'),
          save: t('save'),
          saving: t('saving'),
        },
        state: { available: true, writable, dirty, invalid: false, saving, failed },
        onSave: save,
        onDiscard: discard,
        children: jsxs('div', { className: 'dci-root', children: [
          jsx('p', { className: 'dci-intro', children: t('description') }),
          jsx('p', { className: 'dci-note', children: t('hint') }),

          jsxs('div', { className: 'dci-panel', children: [
            jsxs('div', { className: 'dci-section', children: [
              jsxs('div', { className: 'dci-sectionHead', children: [
                jsx('div', { className: 'dci-sectionTitle', children: t('backendsTitle') }),
                jsx('p', { className: 'dci-meta', children: t('backendsHint') }),
              ] }),
              jsx('div', {
                className: 'dci-badges',
                children: badges.map((item) => jsx('span', {
                  className: 'dci-badge',
                  'data-tone': item.ok ? 'ok' : 'warn',
                  children: `${item.label}: ${item.text}`,
                }, item.label)),
              }),
              jsx('p', { className: 'dci-meta', children: `${t('worktreeCountLabel')}${worktreeCount}${evictNotice ? ` · ${evictNotice}` : ''}` }),
              jsxs('div', { className: 'dci-list', children: [
                activeLsps.length === 0
                  ? jsx('p', { className: 'dci-meta', children: t('poolEmpty') })
                  : activeLsps.map((row) => jsxs('div', {
                    className: 'dci-poolRow',
                    children: [
                      jsx('span', {
                        className: 'dci-poolMain',
                        children: `${row.serverName} [${row.state}] · ${row.worktreeRoot} · idle ${row.idleSeconds}s`,
                      }),
                      jsx(Button, {
                        size: 'sm',
                        variant: 'ghost',
                        onClick: () => evict(row.key),
                        children: t('evictOne'),
                      }),
                    ],
                  }, row.key)),
              ] }),
              jsxs('div', { className: 'dci-actions', children: [
                jsx(Button, { size: 'sm', variant: 'outline', onClick: fetchStatus, children: t('refreshStatus') }),
                jsx(Button, { size: 'sm', variant: 'outline', disabled: activeLsps.length === 0, onClick: () => evict(), children: t('evictAll') }),
              ] }),
            ] }),

            jsxs('div', { className: 'dci-section', children: [
              jsxs('div', { className: 'dci-sectionHead', children: [
                jsx('div', { className: 'dci-sectionTitle', children: t('routingTitle') }),
                jsx('p', { className: 'dci-meta', children: t('routingHint') }),
              ] }),
              jsxs('label', { className: 'dci-check', children: [
                jsx('input', {
                  type: 'checkbox',
                  checked: staged.preferOpenIdea === true,
                  disabled,
                  onChange: (ev) => stagePatch({ preferOpenIdea: ev.target.checked }),
                }),
                jsx('span', { children: t('preferOpenIdeaLabel') }),
              ] }),
              jsxs('div', { className: 'dci-field', children: [
                jsx('span', { className: 'dci-label', children: t('javaModeLabel') }),
                jsx('select', {
                  className: 'dci-select',
                  value: staged.javaLspMode,
                  disabled,
                  onChange: (ev) => stagePatch({ javaLspMode: ev.target.value }),
                  children: [
                    jsx('option', { value: 'auto', children: t('javaModeAuto') }, 'auto'),
                    jsx('option', { value: 'on-demand', children: t('javaModeOnDemand') }, 'on-demand'),
                    jsx('option', { value: 'off', children: t('javaModeOff') }, 'off'),
                  ],
                }),
              ] }),
              jsxs('div', { className: 'dci-grid', children: [
                jsx(SettingsValueField, {
                  id: 'dci-min-avail-mem',
                  label: t('minAvailMemLabel'),
                  hint: '',
                  text: String(staged.minAvailableMemoryMb),
                  ...fieldProps,
                  onEdit: (v) => stagePatch({ minAvailableMemoryMb: Number(v) || 2048 }),
                  onReset: () => stagePatch({ minAvailableMemoryMb: 2048 }),
                }),
                jsx(SettingsValueField, {
                  id: 'dci-max-java-lsp',
                  label: t('maxJavaLspLabel'),
                  hint: '',
                  text: String(staged.maxJavaLsp),
                  ...fieldProps,
                  onEdit: (v) => stagePatch({ maxJavaLsp: Number(v) || 1 }),
                  onReset: () => stagePatch({ maxJavaLsp: 1 }),
                }),
                jsx(SettingsValueField, {
                  id: 'dci-max-light-lsp',
                  label: t('maxLightLspLabel'),
                  hint: '',
                  text: String(staged.maxLightLsp),
                  ...fieldProps,
                  onEdit: (v) => stagePatch({ maxLightLsp: Number(v) || 2 }),
                  onReset: () => stagePatch({ maxLightLsp: 2 }),
                }),
                jsx(SettingsValueField, {
                  id: 'dci-idle-minutes',
                  label: t('idleMinutesLabel'),
                  hint: '',
                  text: String(staged.idleMinutes),
                  ...fieldProps,
                  onEdit: (v) => stagePatch({ idleMinutes: Number(v) || 10 }),
                  onReset: () => stagePatch({ idleMinutes: 10 }),
                }),
                jsx(SettingsValueField, {
                  id: 'dci-max-output-bytes',
                  label: t('maxOutputBytesLabel'),
                  hint: '',
                  text: String(staged.maxOutputBytes),
                  ...fieldProps,
                  onEdit: (v) => stagePatch({ maxOutputBytes: Number(v) || 12288 }),
                  onReset: () => stagePatch({ maxOutputBytes: 12288 }),
                }),
              ] }),
            ] }),
          ] }),

          jsxs('div', { className: 'dci-panel', children: [
            jsx(DisclosureRow, {
              className: 'dci-disclosure',
              titleClassName: 'dci-disclosureTitle',
              previewChevron: false,
              icon: jsx(IconChevronDownOutlineRegular, { size: 14 }),
              title: t('advancedTitle'),
              open: advOpen,
              expandable: true,
              expandOnRowClick: true,
              onToggle: () => setAdvOpen((v) => !v),
              collapsedContent: jsx('span', { className: 'dci-rowMeta', children: `· ${t('advancedHint')}` }),
              children: jsxs('div', { className: 'dci-disclosureBody', children: [
                jsxs('div', { className: 'dci-grid', children: [
                  jsx(SettingsValueField, {
                    id: 'dci-jdtls-bin',
                    label: t('jdtlsBinLabel'),
                    hint: '',
                    text: staged.java.jdtlsBin,
                    ...fieldProps,
                    onEdit: (v) => stageJava({ jdtlsBin: v }),
                    onReset: () => stageJava({ jdtlsBin: 'jdtls' }),
                  }),
                  jsx(SettingsValueField, {
                    id: 'dci-jdtls-jdk',
                    label: t('jdtlsJdkLabel'),
                    hint: '',
                    text: staged.java.jdtlsJdk,
                    ...fieldProps,
                    onEdit: (v) => stageJava({ jdtlsJdk: v }),
                    onReset: () => stageJava({ jdtlsJdk: '' }),
                  }),
                  jsx(SettingsValueField, {
                    id: 'dci-maven-home',
                    label: t('mavenHomeLabel'),
                    hint: '',
                    text: staged.java.mavenHome,
                    ...fieldProps,
                    onEdit: (v) => stageJava({ mavenHome: v }),
                    onReset: () => stageJava({ mavenHome: '' }),
                  }),
                  jsx(SettingsValueField, {
                    id: 'dci-vm-heap',
                    label: t('vmHeapLabel'),
                    hint: '',
                    text: staged.java.vmHeap,
                    ...fieldProps,
                    onEdit: (v) => stageJava({ vmHeap: v }),
                    onReset: () => stageJava({ vmHeap: '-Xmx2g' }),
                  }),
                  jsx(SettingsValueField, {
                    id: 'dci-lombok-jar',
                    label: t('lombokJarLabel'),
                    hint: '',
                    text: staged.java.lombokJar,
                    ...fieldProps,
                    onEdit: (v) => stageJava({ lombokJar: v }),
                    onReset: () => stageJava({ lombokJar: '' }),
                  }),
                  jsx(SettingsValueField, {
                    id: 'dci-ast-grep-cmd',
                    label: t('astGrepCommandLabel'),
                    hint: '',
                    text: staged.astGrepCommand,
                    ...fieldProps,
                    onEdit: (v) => stagePatch({ astGrepCommand: v }),
                    onReset: () => stagePatch({ astGrepCommand: 'ast-grep' }),
                  }),
                  jsx(SettingsValueField, {
                    id: 'dci-openidea-json',
                    label: t('openIdeaServerJsonLabel'),
                    hint: '',
                    text: staged.openIdeaServerJson,
                    ...fieldProps,
                    onEdit: (v) => stagePatch({ openIdeaServerJson: v }),
                    onReset: () => stagePatch({ openIdeaServerJson: '' }),
                  }),
                  jsx(SettingsValueField, {
                    id: 'dci-cache-dir',
                    label: t('cacheDirLabel'),
                    hint: '',
                    text: staged.cacheDir,
                    ...fieldProps,
                    onEdit: (v) => stagePatch({ cacheDir: v }),
                    onReset: () => stagePatch({ cacheDir: '' }),
                  }),
                ] }),
              ] }),
            }),
          ] }),

          failed ? jsx('p', { className: 'dci-error', children: t('saveFailed') }) : null,
        ] }),
      })
    }

    function apply(ctx) {
      const t = ctx.locale.bind(NS)
      const scope = ctx.configForms.get(NS)
      ctx.effect(installStyles, 'dsh-code-intel: stylesheet')
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-code-intel: dictionaries')

      const page = (props) => CodeIntelCard({ ...props, t, scope })
      ctx.effect(() => ctx.slots.inject('plugins.item', () => ctx.slots.register({
        name: 'plugins.item',
        id: NS,
        order: 62,
        label: () => t('title'),
        locale: NS,
      }, page)), 'dsh-code-intel: built-in settings entry')
      ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: BUNDLE_ID,
        locale: NS,
      }, page)), 'dsh-code-intel: plugin page configuration')
    }

    exports.inject = ['slots', 'locale', 'configForms']
    exports.apply = apply
    exports.name = NS
    return module.exports
  },
})
